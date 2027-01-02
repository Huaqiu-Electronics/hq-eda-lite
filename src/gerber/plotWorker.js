// 独立工作线程处理光圈宏和大面积填充，格式错误或超时不影响其他 HTTP 会话。
const { parentPort } = require("node:worker_threads");
const convert = require("gerber-to-svg");

// Allegro 可以在一个参数块内同时声明 IR、IP、OF、MI、SF。只移除已实际执行的指令。
function imageParams(source, image) {
  const block = /(?<![^*%\s])%(?:IP|IR|MI|OF|SF)[^%]*\*%/gi;
  return source.replace(block, (text, index) => {
    // G04 注释内的示例参数不属于指令。
    let prev = index - 1;
    while (prev >= 0 && /\s/.test(source[prev])) prev--;
    if (prev >= 0 && !/[*%]/.test(source[prev])) return text;
    const rest = [];
    for (const command of text.slice(1, -2).split("*")) {
      const code = command.trim().toUpperCase();
      if (/^IP(?:NEG|POS)$/.test(code)) {
        if (image.ip) throw Error("图像极性 IP 只能声明一次");
        image.ip = code;
      } else if (/^MI(?:A[01])?(?:B[01])?$/.test(code)) {
        image.mx = code.includes("A1") ? -1 : 1;
        image.my = code.includes("B1") ? -1 : 1;
      } else if (/^OF(?:A[+-]?(?:\d+\.?\d*|\.\d+))?(?:B[+-]?(?:\d+\.?\d*|\.\d+))?$/.test(code)) {
        image.dx = 1000 * Number(code.match(/A([+\d.-]+)/)?.[1] || 0);
        image.dy = 1000 * Number(code.match(/B([+\d.-]+)/)?.[1] || 0);
      } else if (!/^IR0$|^SFA1(?:\.0+)?B1(?:\.0+)?$/.test(code)) rest.push("%" + command + "*%");
    }
    return rest.join("");
  });
}

// 源坐标仍是千分之一文件单位。镜像和偏移作用于整幅图像，光圈与 LPC 孔一起变换。
function placeImage(stream, image) {
  const [x, y, w, h] = stream.viewBox;
  const { mx, my, dx, dy } = image;
  if (mx === 1 && my === 1 && !dx && !dy) return false;
  stream.viewBox = [(mx < 0 ? -x - w : x) + dx, (my < 0 ? -y - h : y) + dy, w, h];
  stream.layer = [`<g transform="translate(${dx},${dy}) scale(${mx},${my})">${stream.layer.join("")}</g>`];
  return true;
}

// 单独的水平或竖直走线没有二维中心线包围盒，蒙版必须使用实际曝光矩形。
function maskBounds(def, nested) {
  return def.replace(/(<mask id="film_clear-\d+"[^>]*)><g><rect (x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)")/g,
    (_, tag, rect, x, y, w, h) => {
      // 多次 LPC 会将同一边缘的抗锯齿覆盖率反复相乘。只把蒙版和白底外扩，
      // 让边缘落在图形外。黑色清除路径、实际曝光及整层 viewBox 均不变化。
      if (nested) {
        const pad = Math.max(+w, +h) * 0.01;
        rect = 'x="' + (x - pad) + '" y="' + (y - pad) + '" width="' + (+w + 2 * pad) + '" height="' + (+h + 2 * pad) + '"';
      }
      return tag + ' maskUnits="userSpaceOnUse" ' + rect + '><g><rect ' + rect;
    });
}

// 相邻且完全相同的填充曝光只着色一次，否则细尖角的半透明边缘会被反复加深。
// 只比较转换器输出的独立实心路径。蒙版、分组、重新曝光或其它图元都隔断比较。
function collapseRepeatedFills(svg) {
  let last, end = -1;
  return svg.replace(/<path d="[^"]+"\/>/g, (path, start) => {
    const repeated = start === end && path === last;
    last = path;
    end = start + path.length;
    return repeated ? "" : path;
  });
}

// KiCad 圆心写到有符号整数极值时失去有效半径。按弦到达真实终点，并恢复前一条插补模式。
function repairArcs(source, notes) {
  if (!/[IJ](?:2147483647|-2147483648)(?!\d)/.test(source)) return source;
  let mode = "G01";
  return source.replace(/(?:^|(?<=[*%]))\s*(G0*[123](?!\d))?((?:[XYIJ][+-]?\d+)*)(D0?1)?\*/g,
    (block, g, coords, op) => {
      if (g) mode = g;
      if (!/[IJ](?:2147483647|-2147483648)(?!\d)/.test(coords)) return block;
      notes.add("圆心偏移溢出，已按弦连接端点");
      return "G01" + coords.replace(/[IJ][+-]?\d+/g, "") + (op || "D01") + "*" + mode + "*";
    });
}

// 多象限圆弧的 I/J 有符号。斜向直径在某个轴上为奇数时，圆心最多偏离中点半个末位。
// 在计算包围盒之前修正偏移。两端已经等距的普通弧、整圆和单象限弧保持原样。
function correctArcOffset(stream, coord) {
  const plot = stream.plotter;
  if (plot._arc !== "m" || (plot._mode !== "cw" && plot._mode !== "ccw") || coord.a) return;
  const [x, y] = plot._pos;
  const relative = plot.format.nota === "I";
  const dx = coord.x == null ? 0 : coord.x - (relative ? 0 : x);
  const dy = coord.y == null ? 0 : coord.y - (relative ? 0 : y);
  const i = coord.i || 0, j = coord.j || 0;
  if ((!dx && !dy) || (!i && !j)) return;
  const step = 10 ** -stream.parser.format.places[1];
  const r = Math.hypot(i, j);
  const delta = Math.abs(r - Math.hypot(dx - i, dy - j));
  if (delta <= r * 1e-12) return;
  if (Math.abs(dx - 2 * i) <= step * 1.000001 && Math.abs(dy - 2 * j) <= step * 1.000001) {
    coord.i = dx / 2;
    coord.j = dy / 2;
  } else if (delta <= 2 * Math.SQRT2 * step && dx * dx + dy * dy >= 2 * r * r) {
    // 起点、终点和 I/J 每轴各有半个末位误差。起始半径受 I/J 影响，
    // 终止半径还包含两端之差，两个半径之差的误差上界为 2√2 个末位。
    // 大角度弧若仅半径有末位误差，将圆心投影到弦的中垂线。保留圆心距弦的
    // 有符号距离，避免 SVG 只按起点半径反推时放大误差或丢失超过半周的部分。
    const along = (dx * i + dy * j) / (dx * dx + dy * dy) - 0.5;
    coord.i = i - along * dx;
    coord.j = j - along * dy;
  }
}

// 有些 SVG 光栅器把 90° 圆弧转为一段三次贝塞尔，最大径向误差约为半径的 0.0273%。
// 超过线宽的 1/32 或 V5 的 0.002 mm 弦高上限时，沿原始圆心等分为至多 45° 的 SVG 圆弧。
function appendShortArcs(parts, arc) {
  const [cx, cy] = arc.center;
  const angle = Math.atan2(arc.start[1] - cy, arc.start[0] - cx);
  const count = Math.ceil(arc.sweep / (Math.PI / 4));
  const sweep = arc.sweep / count;
  const step = arc.dir === "ccw" ? sweep : -sweep;
  let start = arc.start;
  for (let j = 1; j <= count; j++) {
    // 不累计旋转误差，末端使用原片坐标，与紧随的线或弧保持连接。
    const a = angle + j * step;
    const end = j === count ? arc.end : [cx + arc.radius * Math.cos(a), cy + arc.radius * Math.sin(a)];
    parts.push({ ...arc, start, end, sweep });
    start = end;
  }
}

// SVG 根据起终点和半径反推圆心。半圆半径向上舍入也会引入横向偏移。
function prepareSvgArcs(command, units) {
  if (!command.path) return;
  let parts, first = 0;
  const single = v => Math.fround(Math.round(v * 1e10) / 1e7);
  for (let i = 0; i < command.path.length; i++) {
    const arc = command.path[i];
    if (arc.type !== "arc") continue;
    // 粗线也可能有很大的半径。绝对误差按文件单位换算，与线宽的相对约束同时生效。
    const limit = units === "in" ? 0.002 / 25.4 : 0.002;
    if (command.type === "stroke" && arc.sweep > Math.PI / 4 &&
        arc.radius * 0.000273 > Math.min(command.width / 32, limit)) {
      parts ??= [];
      for (; first < i; first++) parts.push(command.path[first]);
      appendShortArcs(parts, arc);
      first = i + 1;
      continue;
    }
    // 接近整周时，短弦的量化误差会放大为明显的圆心偏移。按 I/J 画前三个象限，
    // 余弧至少留 45°。整圆也走这条路径，避免序列化成两个半圆后再反推圆心。
    const longArc = arc.sweep >= 7 * Math.PI / 4;
    if (!longArc && Math.abs(arc.sweep - Math.PI) > 1e-10) continue;
    const [x, y] = arc.start;
    const [u, v] = longArc ? [2 * arc.center[0] - x, 2 * arc.center[1] - y] : arc.end;
    if (!longArc) {
      // 转换器将源单位放大 1000 倍并保留 7 位。向下取整后 SVG 自动以弦长一半为下限。
      const dx = Math.round(u * 1e10) - Math.round(x * 1e10);
      const dy = Math.round(v * 1e10) - Math.round(y * 1e10);
      arc.radius = Math.floor(Math.hypot(dx, dy) / 2) / 1e10;
      // 浏览器还会把两个端点分别乘以半径的倒数，转到单位圆求圆心。
      // 即使原始直径完全精确，归一化后的单精度弦长也可能小于 2，导致圆心偏移。
      const radius = single(arc.radius);
      const scale = Math.fround(1 / radius);
      const unit = a => Math.fround(single(a) * scale);
      if (!radius || (Math.hypot(single(u) - single(x), single(v) - single(y)) >= 2 * radius &&
          Math.hypot(unit(u) - unit(x), unit(v) - unit(y)) >= 2)) continue;
    }
    // 将起始半径沿扫掠方向旋转 90° 求弧中点。
    const sign = arc.dir === "ccw" ? 1 : -1;
    const mid = [(x + u + sign * (v - y)) / 2, (y + v - sign * (u - x)) / 2];
    parts ??= [];
    // 只替换当前弧，保留相邻线段和抬笔位置，不拆分整个曝光路径。
    for (; first < i; first++) parts.push(command.path[first]);
    const quarter = { ...arc, sweep: Math.PI / 2 };
    parts.push({ ...quarter, end: mid });
    if (longArc) {
      // 用中心对称取得第三个象限点。最后一段保留原终点，不能把近整周强制闭合。
      const opposite = [u, v];
      const other = [x + u - mid[0], y + v - mid[1]];
      parts.push({ ...quarter, start: mid, end: opposite }, { ...quarter, start: opposite, end: other },
        { ...quarter, start: other, sweep: arc.sweep - 3 * Math.PI / 2 });
    } else parts.push({ ...quarter, start: mid });
    first = i + 1;
  }
  if (parts) command.path = parts.concat(command.path.slice(first));
}

// 只检查同一条填充边界上的原始直线。交点必须落在两段内部，回切、共边和端点接触均允许。
function crossing(lines) {
  lines.sort((a, b) => a[0][0] - b[0][0]);
  for (let i = 0; i < lines.length; i++) {
    const [[x, y], [u, v]] = lines[i];
    // 按左端点排序，右侧的线段和 Y 范围不交的线段无需计算交点。
    for (let j = i + 1; j < lines.length && lines[j][0][0] < u; j++) {
      const [[a, b], [c, d]] = lines[j];
      if (Math.max(b, d) <= Math.min(y, v) || Math.min(b, d) >= Math.max(y, v)) continue;
      // 尖点两边接近共线，直接排除共享的起点或终点，避免极小分母放大误差。
      if ((x === a && y === b) || (x === c && y === d) ||
          (u === a && v === b) || (u === c && v === d)) continue;
      const det = (u - x) * (d - b) - (v - y) * (c - a);
      if (!det) continue;
      const t = ((a - x) * (d - b) - (b - y) * (c - a)) / det;
      const s = ((a - x) * (v - y) - (b - y) * (u - x)) / det;
      // 留出浮点端点误差，尤其是累加过增量坐标的闭合轮廓。
      if (Math.min(t, 1 - t, s, 1 - s) <= 1e-10) continue;
      // 短斜边折回时，端点可能落在另一段中间。文件坐标转浮点的误差会被小行列式放大。
      // 将各轴的舍入量投影到对边法向，与端点到对边的叉积绝对值比较，不设固定物理容差。
      const ex = 4 * Number.EPSILON * Math.max(Math.abs(x), Math.abs(u), Math.abs(a), Math.abs(c));
      const ey = 4 * Number.EPSILON * Math.max(Math.abs(y), Math.abs(v), Math.abs(b), Math.abs(d));
      if (Math.min(t, 1 - t) * Math.abs(det) <= ex * Math.abs(d - b) + ey * Math.abs(c - a) ||
          Math.min(s, 1 - s) * Math.abs(det) <= ex * Math.abs(v - y) + ey * Math.abs(u - x)) continue;
      return [x + t * (u - x), y + t * (v - y)];
    }
  }
}

function regionCrossing(path) {
  let last, lines = [];
  for (const { type, start, end } of path) {
    // 抬笔后的子轮廓独立检查。圆弧只更新连续性，不能拿其弦来判断自交。
    if (last && (last[0] !== start[0] || last[1] !== start[1])) {
      const hit = crossing(lines);
      if (hit) return hit;
      lines = [];
    }
    if (type === "line") lines.push(start[0] <= end[0] ? [start, end] : [end, start]);
    last = end;
  }
  return crossing(lines);
}

// 停车坐标只移动机台。先截断程序，再检测位宽、展开重复孔，避免读取下一个程序。
function drillProgram(source) {
  // 按行处理消息、格式和坐标之前，统一旧式 CR、CRLF 与 LF，避免相邻指令合并。
  source = source.replace(/\r\n?/g, "\n");
  // N 行号可以直接接指令。须在过滤消息、判断结束行和展开重复孔之前还原程序块。
  // 与 V5 一样，保留注释、换行和字段内部的数字。
  source = source.replace(/^[ \t]*N[0-9]+[ \t]*(?=[GMRT][0-9]|[XY][+-]?[0-9.])/gm, "");
  // M47 是单行操作员消息，M45 可以用反斜杠续行。正文可能包含坐标、M30 或格式提示。
  if (/^[ \t]*M4[57],/m.test(source)) {
    let continued = false;
    source = source.split("\n").map(line => {
      const multi = continued || /^[ \t]*M45,/.test(line);
      if (!multi && !/^[ \t]*M47,/.test(line)) return line;
      continued = multi && line.trimEnd().endsWith("\\");
      return "";
    }).join("\n");
  }
  // 保留独立的格式注释。其余行的分号后不再解析刀号、坐标或格式指令。
  // 只合并逗号两侧及两个字段之间的空白，不能把分开的数字拼成一个坐标。
  const gap = /(?<=,)[ \t]+|(?<=\S)[ \t]+(?=,)|(?<=[\d.])[ \t]+(?=[CGFSXYIJZUR][+-]?[\d.])/g;
  source = source.replace(/^[ \t]*([^; \t\n][^;\n]*)(?:;[^\n]*)?/gm, (_, code) => code.trimEnd().replace(gap, ""));
  // 只认头部的 FMAT，格式 2 的 M02 用于图案，格式 1 的 M00 仅暂停。
  const legacy = /^[ \t]*(?:FMAT,[ \t]*([12])|%|M95)[ \t]*(?=;|\r?$)/m.exec(source)?.[1] === "1";
  const end = legacy ? /^[ \t]*M(?:30|02)[ \t]*(?=[XY;]|\r?$)/m : /^[ \t]*M(?:30|00)[ \t]*(?=[XY;]|\r?$)/m;
  const at = source.search(end);
  if (at >= 0) source = source.slice(0, at) + "M30\n";
  // 检查停机和可选停机可以带机台坐标，不能当成加工孔或重置钻铣模式。
  const pause = legacy ? /^[ \t]*M0[01][ \t]*(?=[XY;]|\r?$).*$/gm : /^[ \t]*M0[69][ \t]*(?=[XY;]|\r?$).*$/gm;
  source = source.replace(pause, "");
  // gerber-parser 默认读格式 2。旧格式在槽后使用 G81 恢复逐孔钻削。
  return legacy ? source.replace(/^[ \t]*G81[ \t]*(?:;[^\r\n]*)?(?=\r?$)/gm, "G05") : source;
}

// 精简钻孔头可以省略 FORMAT。仅当每个坐标都自带小数点时，省零方向才不影响结果。
function drillCoordinates(source) {
  const unit = /^(?:METRIC|INCH|M71|M72)\b[^;\r\n]*/m.exec(source)?.[0] || "";
  // LZ 从右侧补零。格式注释、单位行显式位宽和默认值的优先级与 V5 一致。
  const hint = /^;(?:FILE_FORMAT=|FORMAT=\{)(\d):(\d)/m.exec(source);
  const mask = /,(0+)\.(0+)/.exec(unit);
  const width = hint ? Number(hint[1]) + Number(hint[2]) : mask ? mask[1].length + mask[2].length : 6;
  const trailing = /,LZ\b/.test(unit);
  let found = false, fixed = false;
  // 跳过注释，检查单轴落点和 G85 两端。符号不占位，显式小数不受位宽限制。
  for (const [token, value] of source.matchAll(/;[^\r\n]*|[XYIJ][+-]?([\d.]+)/gm)) {
    if (token[0] === ";") continue;
    found = true;
    if (value.includes(".")) continue;
    if (trailing && value.length > width && /^[XY]/.test(token)) return { overflow: true };
    fixed = true;
  }
  return { decimal: found && !fixed, places: hint && [Number(hint[1]), Number(hint[2])] };
}

// Excellon 的 R 给出相对上一孔的步距，坐标仍使用文件本身的单位、位宽及省零方向。
function repeatHoles(source) {
  if (!/^[ \t]*R\d/m.test(source)) return source;
  let incremental = false, remaining = 100000;
  const repeat = /^R(\d{1,4})((?:X[+-]?(?:\d+(?:\.\d*)?|\.\d+))?(?:Y[+-]?(?:\d+(?:\.\d*)?|\.\d+))?)$/;
  return source.replace(/^[ \t]*(?:G9[01]|R\d[^\r\n;]*)[ \t]*(?=;|\r?$)/gm, line => {
    const block = line.trim();
    if (block === "G90" || block === "G91") incremental = block === "G91";
    if (!block.startsWith("R")) return line;
    // 最多四位次数，整层限制新增孔数及展开长度，不能把 R…M02 图案偏移当成孔距。
    const match = repeat.exec(block);
    const count = Number(match?.[1]);
    if (!match?.[2] || count > remaining || match[2].length > 128) {
      throw Error("重复孔指令无效或超出展开上限，请核对 R 指令");
    }
    if (!count) return "";
    remaining -= count;
    // 只在本行展开期间使用增量坐标，下一条单轴指令仍继承最后一个孔位。
    const holes = ("G05" + match[2] + "\n").repeat(count);
    return incremental ? holes : "G91\n" + holes + "G90\n";
  });
}

// gerber-parser 只识别与坐标同行的钻铣模式。KiCad 在 M16 后单列 G05，换刀后仍为钻孔。
function drillModes(source) {
  // ICI 是头部初始值。将最后一条有效声明放在钻身开头，后续 G90、G91 仍按原顺序执行。
  const end = /^(?:%|M95)[ \t]*\r?$/m.exec(source);
  if (end) {
    const start = end.index + end[0].length;
    let initial = "";
    for (const [, value] of source.slice(0, end.index).matchAll(/^[ \t]*ICI,[ \t]*(ON|OFF)[ \t]*\r?$/gim)) {
      initial = value.toUpperCase() === "ON" ? "G91" : "G90";
    }
    if (initial) source = source.slice(0, start) + "\n" + initial + source.slice(start);
  }
  // 先落实 ICI 的起始模式，再展开 R，避免错误地恢复成绝对坐标。
  source = repeatHoles(source);
  // 同行换刀后还可能有空移或钻孔。先分出刀号，让后面的 G00 等模式位于行首。
  source = source.replace(/^(T\d+)[ \t]*(?=(?:G0[01235])?[XY][+-]?[\d.])/gm, "$1\n");
  // G87 的 Z、U 只决定分步进深，俯视几何与相同起终点和刀径的 G85 一致。
  source = source.replace(/^((?:[XY][+-]?[\d.]+){1,2})G87(?=[XY])/gm, "$1G85");
  let mode = "";
  return source.replace(/^(G0[01235])?(?=[XY]|[ \t]*\r?$)/gm, (match, g, at) => {
    if (g) mode = g;
    if (!/[XY]/.test(source[at + match.length] || "")) return match;
    const prefix = mode;
    mode = "";
    return prefix;
  });
}

// gerber-parser 会把 G93 当作普通运动。沿用它的位宽和省零解码，再按展开后的行号区分零点。
function trackWorkZero(stream, source) {
  const zero = /^[ \t]*G93[XY]/m;
  if (!zero.test(source)) return;
  const lines = new Set();
  source.split("\n").forEach((block, i) => {
    if (zero.test(block)) lines.add(i + 1);
  });
  let x = 0, y = 0, positioned = false;
  stream.parser.prependListener("data", command => {
    if (command.type !== "op") return;
    const coord = command.coord;
    const relative = stream.plotter.nota === "I";
    if (lines.has(command.line)) {
      // G93 始终相对机器原点，不能累计。首次运动前让增量起点跟随工作零点。
      command.op = "move";
      const nextX = coord.x ?? 0, nextY = coord.y ?? 0;
      command.coord = positioned ? {} : { x: nextX - (relative ? x : 0), y: nextY - (relative ? y : 0) };
      x = nextX;
      y = nextY;
      return;
    }
    // 只偏移绝对坐标中实际给出的轴。孔距、增量、圆心偏移都不重复平移。
    positioned = true;
    if (relative) return;
    if (coord.x != null) coord.x += x;
    if (coord.y != null) coord.y += y;
  });
}

// AD0165 的首个 D02 只有 Y，默认 X=0 到下一点的跨度大于直径。
// 若已知轴恰好沿扫掠方向移动一个半径，终点处切线平行于缺省轴，圆心可唯一确定。
function recoverCorner(plot, coord, missing, notes) {
  const { x, y, i = 0, j = 0 } = coord;
  if (plot._arc !== "m" || plot.format.nota !== "A" || x == null || y == null || coord.a) return;
  if (plot._mode !== "cw" && plot._mode !== "ccw") return;
  const needX = missing === "X", sign = plot._mode === "ccw" ? 1 : -1;
  const along = needX ? i : j, across = needX ? j : i, target = needX ? x : y;
  if (!along || across || Math.abs(target) <= 2 * Math.abs(along)) return;
  const delta = needX ? y - plot._pos[1] : x - plot._pos[0];
  if (Math.abs(delta - (needX ? -sign : sign) * along) > Math.abs(along) * 1e-12) return;
  // 在画线和计算边界之前恢复起点。显式坐标和后续抬笔的模态坐标都不改写。
  plot._pos[needX ? 0 : 1] = target - along;
  notes.add("首个 D02 省略 " + missing + "，按首段直角弧还原起点");
}

// AD 机械层和 Allegro 孔位图包含零直径构造线。保留落点和模态 D 码，不让它们撑大图幅。
function trackCommands(stream, drill, notes) {
  const emptyMacros = new Set(), emptyTools = new Set();
  let region = false, empty = false, last, mode;
  let first = true, missing, skipped = 0;
  stream.parser.prependListener("data", command => {
    if (command.type === "set") {
      // gerber-plotter 4 的增量分支读取 nota，解析器设置的却是 format.nota。
      if (command.prop === "nota" || command.prop === "backupNota") stream.plotter.nota = command.value;
      if (command.prop === "tool") empty = emptyTools.has(command.value);
      if (command.prop === "region") region = command.value;
      if (command.prop === "mode") mode = command.value;
    } else if (command.type === "macro") {
      // 零宽的旋转矩形会被转换器当作垂直向量，从而生成错误的横向范围。
      command.blocks = command.blocks.filter(b => b.dia !== 0 && b.width !== 0 && b.height !== 0);
      if (!command.blocks.length) emptyMacros.add(command.name);
    } else if (command.type === "tool") {
      const { shape, params } = command.tool;
      empty = (shape === "circle" && params[0] === 0) || emptyMacros.has(shape);
      if (empty) emptyTools.add(command.code);
      else emptyTools.delete(command.code);
    } else if (command.type === "op") {
      if (command.op !== "last") last = command.op;
      else if (last) command.op = last;
      if (first) {
        first = false;
        if (!drill && !region && command.op === "move" && stream.plotter.format.nota === "A") {
          const { x, y } = command.coord;
          if ((x == null) !== (y == null)) missing = x == null ? "X" : "Y";
        }
      } else if (missing) {
        if (!region && command.op === "int") recoverCorner(stream.plotter, command.coord, missing, notes);
        missing = undefined;
      }
      // G36/G37 按轮廓填充，不要求有效笔宽。
      if (empty && !region) {
        // 仅提示钻铣动作，换刀、空移和 Gerber 零宽构造线均不计入。
        if (drill && (command.op === "flash" || command.op === "int")) skipped++;
        command.op = "move";
      }
      if (drill || command.op !== "int") return;
      const plot = stream.plotter;
      // AD 圆弧区域结束后可能直接换笔画直线。I/J 不继承，零半径按弦连接，
      // 避免转换器把直线坐标接在 SVG A 参数后。下次有圆心时仍用原 G02/G03。
      if (mode === "cw" || mode === "ccw") {
        const { i, j, a } = command.coord;
        plot._mode = i || j || a ? mode : "i";
      }
      if (region && (plot._mode == null || plot._mode === "i")) {
        // G36 中原地 D01 只更新模态，零长边会撑大图幅并让纯线图失去最小显示线宽。
        // 增量坐标以零位移为准。区域外的圆点和带 I/J 的整圆仍需要曝光。
        const { x, y } = command.coord;
        const relative = plot.format.nota === "I";
        if ((x == null || x === (relative ? 0 : plot._pos[0])) &&
            (y == null || y === (relative ? 0 : plot._pos[1]))) command.op = "move";
      } else correctArcOffset(stream, command.coord);
    }
  });
  // 文件解析完成后一次性汇总，避免大量过孔逐条生成重复提示。
  return () => skipped;
}

// 平移会改变单精度端点的舍入方向。弦长达到直径时，SVG 规范用弦中点作圆心，
// 直接据此分段，避免浏览器重新反推圆心，也能限制高倍率下的贝塞尔逼近误差。
function localArc(out, params, start, end) {
  const [rx, ry, , , direction] = params;
  const diameter = Math.hypot(end[0] - start[0], end[1] - start[1]);
  if (rx !== ry || !(+rx > 0) || Math.round(diameter * 1e7) < Math.round(2 * rx * 1e7)) {
    out.push(...params, ...end);
    return;
  }
  const center = start.map((v, i) => (v + end[i]) / 2);
  const parts = [];
  appendShortArcs(parts, {
    start, end, center, radius: diameter / 2, sweep: Math.PI, dir: direction === "1" ? "ccw" : "cw",
  });
  for (const part of parts) {
    out.push(rx, ry, 0, 0, direction, ...part.end.map(v => Math.round(v * 1e7) / 1e7));
  }
}

// 单精度路径放大后，远离原点的小多边形会坍缩，圆弧描边甚至会被整段裁掉。
// 仅调整独立的绝对路径。蒙版、反相层和图像变换仍用共享坐标，叠层仍按原始毫米位置对齐。
function localPaths(stream) {
  const [x, y, w, h] = stream.viewBox;
  const offset = Math.max(Math.abs(x), Math.abs(y)) / Math.max(w, h);
  // 约 1000 像素的视口放大 100 倍后，原点偏移 16 个图幅就只剩约 1/8 像素精度。
  if (stream.defs.length || offset <= 16) return false;
  if (offset <= 4096 && !stream.layer.some(path => path.includes(" A "))) return false;
  const paths = [];
  for (const path of stream.layer) {
    const match = path.match(/^<path d="(M [MLA\d .e+-]+)"(?: fill="none" stroke-width="[\d.e+-]+")?\/>$/);
    if (!match) return false;
    // gerber-to-svg 省略连续同类命令。A 的前五项为半径、旋转和标志，只平移最后的端点。
    const args = match[1].split(" "), out = [];
    let arc = false, start;
    for (let i = 0; i < args.length;) {
      if (/^[MLA]$/.test(args[i])) {
        arc = args[i] === "A";
        out.push(args[i++]);
      }
      const params = arc ? args.slice(i, i + 5) : null;
      if (arc) i += 5;
      const u = Number(args[i++]), v = Number(args[i++]);
      if (!Number.isFinite(u) || !Number.isFinite(v)) return false;
      // 按转换器的七位小数精度取整，避免引入大坐标的浮点尾差。
      const end = [Math.round((u - x) * 1e7) / 1e7, Math.round((v - y) * 1e7) / 1e7];
      if (arc) localArc(out, params, start, end);
      else out.push(...end);
      start = end;
    }
    paths.push(path.replace(match[1], out.join(" ")));
  }
  stream.layer = paths;
  stream.viewBox = [0, 0, w, h];
  return true;
}

// 超大丝印会把数千条独立笔画写到同一 d 属性，超过部分 XML 读取器的 10 MB 上限。
// 只在抬笔 M 处分开无填充路径。闭合填充和连续笔画不能拆，否则会改变孔洞或端帽。
function splitStrokes(stream, bytes) {
  if (bytes < 8 * 1024 * 1024) return false;
  // 流式 XML 读取也会限制连续前瞻长度，给其它属性和相邻元素留出空间。
  const limit = 256 * 1024;
  const prefix = '<path d="';
  let changed = false;
  for (let i = 0; i < stream.layer.length; i++) {
    const path = stream.layer[i];
    if (path.length < limit || !path.startsWith(prefix + 'M ')) continue;
    const end = path.indexOf('"', prefix.length);
    if (!path.startsWith('" fill="none"', end)) continue;
    const parts = [];
    let start = prefix.length;
    while (end - start > limit) {
      const cut = path.lastIndexOf(" M ", start + limit);
      if (cut <= start) break;
      parts.push(path.slice(start, cut));
      start = cut + 1;
    }
    if (parts.length) {
      parts.push(path.slice(start, end));
      stream.layer[i] = parts.map(d => prefix + d + path.slice(end)).join("");
      changed = true;
    }
  }
  return changed;
}

parentPort.on("message", ({ data, drill, color }) => {
  let source = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8").replace(/^\uFEFF/, "");
  const fail = error => parentPort.postMessage({ error: String(error.message || error).slice(0, 200) });
  if (!source.trim() || source.includes("\0")) return fail("空文件或二进制文件");
  const hasHeader = /^[ \t]*M48[ \t]*(?:;[^\r\n]*)?\r?$/im.test(source);
  // 后缀可能是 TXT。先区分光绘与钻孔，勿用钻孔注释规则裁掉 Gerber 参数。
  const format = !hasHeader && /%FS[^*%]*X\d\dY\d\d/i.test(source);
  drill = !format && (drill || hasHeader);
  if (!drill && !format) return fail("缺少 RS-274X 坐标格式 FS");
  const image = { mx: 1, my: 1, dx: 0, dy: 0 };
  const notes = new Set();
  const attributes = { color };
  let zero, places, intersection, disk;
  let dark = true, exposed = false;
  if (drill) {
    source = drillProgram(source);
    // KiCad 在分号后留空格，gerber-parser 仅识别紧邻分号的 FORMAT。
    // 保留原始位数和省零方式，避免完整定点值被当作默认的 3.3 或 2.4。
    source = source.replace(/^[ \t]*;[ \t]*(?=FORMAT=\{\d:\d\/|FILE_FORMAT=\d:\d)/gm, ";");
    // 显式小数不需要根据前几个孔猜测零抑制方式。
    const coords = drillCoordinates(source);
    if (coords.overflow) return fail("LZ 钻孔坐标超出定点位数，请核对格式或用小数坐标重新出片");
    if (coords.decimal) zero = "L";
    // 单位行先于 FILE_FORMAT 时，解析器会提前采用默认位数。先传入独立声明的格式。
    if (coords.places) places = coords.places;
    // V5 NcDrillExport 默认输出 3.5 完整定点数，不带 FILE_FORMAT。按实际字宽保留末两位。
    if (/^G92\s+M48\s+(?:METRIC|INCH)\s+FMAT,2\s/m.test(source) && /^DETECT,ON\s+ATC,ON\s+%/m.test(source)) {
      const digits = source.match(/^[XY][+-]?(\d{8})(?=[XY]|\s|$)/m);
      if (digits && !places) {
        places = [3, 5];
        zero = "L";
      }
    }
    try { source = drillModes(source); }
    catch (error) { return fail(error); }
  } else {
    // 仅把已知钻铣功能传递给 SVG 预览，保留 RS-274X 格式及原始毫米几何。
    const role = source.match(/(?<![^*%\s])%TF\.FileFunction,(Plated|NonPlated),[^*%]*\*%/);
    if (role) attributes["data-file-function"] = role[1];
    // X2 属性值可以以 D1/D2/D3 结束，例如 KiCad 0094 的 ProjectId。不能让它们更新模态 D 码。
    source = source.replace(/(?<![^*%\s])%T[FAOD][^*%]*\*%/g, "");
    try { source = repairArcs(imageParams(source, image), notes); }
    catch (error) { return fail(error); }
  }
  const stream = convert(source, {
    id: "film", filetype: drill ? "drill" : "gerber", zero, places, attributes,
  }, (err, svg) => {
    if (err) return fail(err);
    // 只有一个独立整圆时直接填充外径，避免浏览器大倍率描边在弧端留下缺口。
    // 含其他路径、蒙版或重复块时保留原曝光及细线显示规则。
    const solid = disk && stream.layer.length === 1 && !stream.defs.length;
    if (solid) stream.layer[0] = disk;
    const split = splitStrokes(stream, svg.length);
    const moved = placeImage(stream, image);
    const [x, y, w, h] = stream.viewBox;
    // LPC 本身只会生成空的蒙版分组，正片还需有实际的暗曝光。整层反相则仍有底色。
    if (!exposed && image.ip !== "IPNEG") return fail("没有可显示的几何");
    if (!stream.layer.length || !(w > 0 && h > 0) || !stream.viewBox.every(Number.isFinite)) {
      return fail("没有可显示的几何");
    }
    const skipped = skippedDrills();
    if (skipped) notes.add(`已跳过 ${skipped} 条零刀径钻铣指令，请核对刀具表`);
    const unit = stream.units;
    const k = (unit === "in" ? 25.4 : 1) / 1000;
    if (intersection) {
      // 路径坐标用文件单位，图像平移用千分之一文件单位。提示与查看器光标均使用毫米。
      const [x, y] = intersection;
      const px = (image.mx * x * 1000 + image.dx) * k;
      const py = (image.my * y * 1000 + image.dy) * k;
      notes.add(`G36 轮廓自交，交点 (${px.toFixed(4)}, ${py.toFixed(4)}) mm。请核对源板。`);
    }
    const places = stream.parser.format.places;
    const clear = stream.defs.some(def => def.includes('id="film_clear-'));
    if (clear) {
      const nested = stream.defs.some(def => def.includes('id="film_clear-2"'));
      stream.defs = stream.defs.map(def => maskBounds(def, nested));
    }
    // 负片待所有层给出范围后再合成。正片和钻孔只在实际变换或修正蒙版时重新序列化。
    const drawing = image.ip === "IPNEG"
      ? { defs: collapseRepeatedFills(stream.defs.join("")), artwork: collapseRepeatedFills(stream.layer.join("")) }
      : { svg: collapseRepeatedFills(solid || moved || clear || split || localPaths(stream) ? convert.render(stream, attributes) : svg) };
    parentPort.postMessage({
      ...drawing, drill, unit, format: places ? places.join(".") : "", notes: [...notes],
      x: x * k, y: y * k, w: w * k, h: h * k,
    });
  });
  const skippedDrills = trackCommands(stream, drill, notes);
  if (drill) trackWorkZero(stream, source);
  stream.plotter.prependListener("data", command => {
    if (command.type === "polarity") {
      dark = command.polarity === "dark";
      // 首段清除没有可遮盖的曝光，转换器此时的包围盒是无穷值。只将这个空蒙版限定为空矩形，
      // 保留清除图元的模态落点及整层范围，便于后续 LPD 和 IPNEG 继续绘制。
      if (!dark && !exposed) command.box = [0, 0, 0, 0];
    } else if (dark && (command.type === "pad" || command.type === "fill" || command.type === "stroke")) {
      exposed = true;
    }
    if (command.type === "stroke" && command.path.length === 1) {
      const arc = command.path[0];
      // 圆笔的半径覆盖中心线半径时内孔才消失。使用与转换器相同的千分单位和七位小数。
      if (arc.type === "arc" && arc.sweep === 2 * Math.PI && command.width >= 2 * arc.radius) {
        const shift = v => Math.round(v * 1e10) / 1e7;
        const [x, y] = arc.center;
        disk = `<circle cx="${shift(x)}" cy="${shift(y)}" r="${shift(arc.radius + command.width / 2)}"/>`;
      }
    }
    prepareSvgArcs(command, stream.plotter.format.units);
    // 只报告首个确定的交点。保留文件的曝光路径，不根据间距猜测电气连接。
    if (!intersection && command.type === "fill") intersection = regionCrossing(command.path);
  });
  stream.on("warning", ({ message }) => {
    if (/deprecated|assuming linear|notation not set|block "%(?:T[FAOD]|IN|LN)/i.test(message)) return;
    if (notes.size < 4) notes.add(message.slice(0, 160));
  });
});
