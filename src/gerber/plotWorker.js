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

// 单独的水平或竖直走线没有二维中心线包围盒。让局部蒙版沿用转换器给出的实际曝光矩形。
function maskBounds(def) {
  return def.replace(/<mask id="film_clear-\d+"[^>]*>(?=<g><rect (x="[^"]+" y="[^"]+" width="[^"]+" height="[^"]+"))/g,
    (tag, rect) => tag.slice(0, -1) + ' maskUnits="userSpaceOnUse" ' + rect + '>');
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

// SVG 根据起终点和半径反推圆心。半圆的 I/J 取整误差会被放大成横向偏移。
// 仅修正确定为半周的弧段，其余弧段和整圆仍使用原始圆心及方向。
function centerSemicircles(command) {
  if (!command.path) return;
  for (const arc of command.path) {
    if (arc.type !== "arc" || Math.abs(arc.sweep - Math.PI) > 1e-10) continue;
    const [x, y] = arc.start;
    arc.radius = Math.hypot(arc.end[0] - x, arc.end[1] - y) / 2;
  }
}

// gerber-parser 只识别与坐标同行的钻铣模式。KiCad 在 M16 后单列 G05，换刀后仍为钻孔。
function drillModes(source) {
  let mode = "";
  return source.replace(/^(G0[01235])?(?=[XY]|[ \t]*\r?$)/gm, (match, g, at) => {
    if (g) mode = g;
    if (!/[XY]/.test(source[at + match.length] || "")) return match;
    const prefix = mode;
    mode = "";
    return prefix;
  });
}

// AD 机械层和 Allegro 孔位图包含零直径构造线。保留落点和模态 D 码，不让它们撑大图幅。
function trackCommands(stream) {
  const emptyMacros = new Set(), emptyTools = new Set();
  let region = false, empty = false, last;
  stream.parser.prependListener("data", command => {
    if (command.type === "set") {
      // gerber-plotter 4 的增量分支读取 nota，解析器设置的却是 format.nota。
      if (command.prop === "nota" || command.prop === "backupNota") stream.plotter.nota = command.value;
      if (command.prop === "tool") empty = emptyTools.has(command.value);
      if (command.prop === "region") region = command.value;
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
      // G36/G37 按轮廓填充，不要求有效笔宽。
      if (empty && !region) command.op = "move";
    }
  });
}

parentPort.on("message", ({ data, drill, color }) => {
  let source = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8").replace(/^\uFEFF/, "");
  const fail = error => parentPort.postMessage({ error: String(error.message || error).slice(0, 200) });
  if (!source.trim() || source.includes("\0")) return fail("空文件或二进制文件");
  const format = /%FS[^*%]*X\d\dY\d\d/i.test(source);
  drill = !format && (drill || /^\s*M48\s*$/im.test(source));
  if (!drill && !format) return fail("缺少 RS-274X 坐标格式 FS");
  const image = { mx: 1, my: 1, dx: 0, dy: 0 };
  const notes = new Set();
  let zero, places;
  if (drill) {
    // 显式小数不需要根据前几个孔猜测零抑制方式。
    if (/^;\s*FORMAT=.*\/\s*decimal\s*}/im.test(source) && !/[XY][+-]?\d+(?![\d.])/.test(source)) zero = "L";
    // V5 NcDrillExport 默认输出 3.5 完整定点数，不带 FILE_FORMAT。按实际字宽保留末两位。
    if (/^G92\s+M48\s+(?:METRIC|INCH)\s+FMAT,2\s/m.test(source) && /^DETECT,ON\s+ATC,ON\s+%/m.test(source)) {
      const digits = source.match(/^[XY][+-]?(\d{8})(?=[XY]|\s|$)/m);
      if (digits && !/;FILE_FORMAT=/.test(source)) {
        places = [3, 5];
        zero = "L";
      }
    }
    source = drillModes(source);
  } else {
    // X2 属性值可以以 D1/D2/D3 结束，例如 KiCad 0094 的 ProjectId。不能让它们更新模态 D 码。
    source = source.replace(/(?<![^*%\s])%T[FAOD][^*%]*\*%/g, "");
    try { source = repairArcs(imageParams(source, image), notes); }
    catch (error) { return fail(error); }
  }
  const stream = convert(source, {
    id: "film", filetype: drill ? "drill" : "gerber", zero, places, attributes: { color },
  }, (err, svg) => {
    if (err) return fail(err);
    const moved = placeImage(stream, image);
    const [x, y, w, h] = stream.viewBox;
    if (!stream.layer.length || !(w > 0 && h > 0) || !stream.viewBox.every(Number.isFinite)) {
      return fail("没有可显示的几何");
    }
    const unit = stream.units;
    const k = (unit === "in" ? 25.4 : 1) / 1000;
    const places = stream.parser.format.places;
    const clear = stream.defs.some(def => def.includes('id="film_clear-'));
    if (clear) stream.defs = stream.defs.map(maskBounds);
    // 负片待所有层给出范围后再合成。正片和钻孔只在实际变换或修正蒙版时重新序列化。
    const drawing = image.ip === "IPNEG" ? { defs: stream.defs.join(""), artwork: stream.layer.join("") }
      : { svg: moved || clear ? convert.render(stream, { color }) : svg };
    parentPort.postMessage({
      ...drawing, drill, unit, format: places ? places.join(".") : "", notes: [...notes],
      x: x * k, y: y * k, w: w * k, h: h * k,
    });
  });
  trackCommands(stream);
  stream.plotter.prependListener("data", centerSemicircles);
  stream.on("warning", ({ message }) => {
    if (/deprecated|assuming linear|notation not set|block "%(?:T[FAOD]|IN|LN)/i.test(message)) return;
    if (notes.size < 4) notes.add(message.slice(0, 160));
  });
});
