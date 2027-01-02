import { emptyText } from "./asciiText.js";
import { altiumLayerFromName } from "./primScan.js";
import type { AltiumBoard, AltiumLine } from "./types.js";
import { type PropMap } from "./util.js";

/** 轴向、自动居中、内箭头的线性标注。源数据不满足该定义时不构造替代线段。 */
export function appendCopperDimension(board: AltiumBoard, row: PropMap): boolean {
  const val = (key: string) => row.get(key)?.trim() ?? "";
  const layer = altiumLayerFromName(val("DIMENSIONLAYER") || val("LAYER"));
  // MultiLayer 在每一个实际信号层生成完整标注，跳过负片和未启用的层号。
  const overlay = layer === 33 || layer === 34;
  const targets = overlay ? [{ altiumIndex: layer }] : board.stack.copper.filter(c => !c.isPlane && (layer === 74 || c.altiumIndex === layer));
  // 仅换算标注数值，箭头、引线和文字锚点仍以工程毫米坐标定位。
  const units = val("TEXTDIMENSIONUNIT");
  const unit = units === "Millimeters" ? "mm" : units === "Centimeters" ? "cm" : units === "Mils" ? "mil" : "";
  if (!targets.length ||
      val("DIMENSIONKIND") !== "1" || val("REFERENCES_COUNT") !== "2" ||
      val("TEXTPOSITION") !== "Auto" || val("ARROWPOSITION") !== "Inside" ||
      !unit || !["10", "10mil"].includes(val("TEXTFORMAT")) ||
      !/^\d$/.test(val("TEXTPRECISION")) || val("TEXT1MIRROR") !== "FALSE") return false;
  const angle = Number(val("TEXT1ANGLE"));
  const vertical = angle === 90;
  if (!val("ANGLE") || !val("TEXT1ANGLE") || !(angle === 0 || vertical) ||
      !Number.isFinite(Number(val("ANGLE"))) || (Number(val("ANGLE")) - angle) % 180 !== 0) return false;
  const ttf = val("USETTFONTS") === "TRUE";
  if (!ttf && val("FONT") !== "DEFAULT") return false;
  // u 是沿标注的坐标，v 是垂直标注的坐标。只量取两参考点在标注轴上的投影。
  const u = vertical ? "Y" : "X", v = vertical ? "X" : "Y";
  const mm = (k: string) => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:mil|mm)$/i.test(val(k)) ?
    Number.parseFloat(val(k)) * (/mil$/i.test(val(k)) ? 0.0254 : 1) : NaN;
  const axis = mm(v + "1"), arrow = mm("ARROWSIZE"), width = mm("ARROWLINEWIDTH");
  const extension = mm("EXTENSIONOFFSET"), extWidth = mm("EXTENSIONLINEWIDTH");
  const gap = mm("TEXTGAP"), pen = mm("TEXTLINEWIDTH"), height = mm("TEXTHEIGHT");
  const tx = mm("TEXT1X"), ty = mm("TEXT1Y"), pickup = mm("EXTENSIONPICKGAP");
  if (![axis, tx, ty, arrow, width, extension, extWidth, gap, pen, height, pickup].every(Number.isFinite) ||
      Math.min(width, extWidth, arrow, height) <= 0 || Math.min(extension, gap, pickup, pen) < 0) return false;
  const refs: { u: number; v: number; inset: number }[] = [];
  for (const prefix of ["REFERENCE0", "REFERENCE1"]) {
    const a = mm(prefix + "POINT" + u), b = mm(prefix + "POINT" + v);
    const owner = val(prefix + "OBJECTSTRING");
    if (!Number.isFinite(a) || !Number.isFinite(b) || b === axis) return false;
    let inset = pickup;
    // 自由坐标没有图元边界。焊盘锚点额外扣除顶层焊盘及其显式阻焊外扩。
    if (owner === "NoObject") inset = 0;
    else if (owner === "Pad") {
      const id = val(prefix + "PRIM");
      const pad = /^\d+$/.test(id) && board.pads[Number(id)];
      if (!pad || (layer !== 1 && layer !== 33) || pad.angleDeg !== 0 || val(prefix + "ANCHOR") !== "1") return false;
      inset += (vertical ? pad.sizeTopXMm : pad.sizeTopYMm) / 2 + Math.max(0, pad.solderExpMm);
    } else if (overlay && (owner === "Track" || owner === "Arc")) {
      // 参考点在图元中心线上，延伸线从线边缘再退拾取间隙。
      const width = board.dimensionWidths?.get(owner.toLowerCase() + val(prefix + "PRIM"));
      if (!width || width <= 0) return false;
      inset += width / 2;
    } else if (owner !== "Poly" && owner !== "BoardOutline" && !(overlay && owner === "PolyRegion")) return false;
    if (inset >= Math.abs(axis - b)) return false;
    refs.push({u: a, v: b, inset});
  }
  refs.sort((a,b) => a.u - b.u);
  const left = refs[0]!.u, right = refs[1]!.u;
  // Default 字形大写高度为六格。旧版自动标注用四格加笔宽定位，新版用三格。
  // 按 0.0001 mil 源精度核对两坐标的差，避免改写其它锚点和 TrueType 文字。
  const grid = height / 6.00194;
  const normal = vertical ? tx - axis : axis - ty;
  const shift = !ttf && Math.abs(normal - pen - 4 * grid) <= 2 * 0.0001 * 0.0254 ? grid : 0;
  // 文字沿标注轴前进半格，法向移一格。两端尺寸线共用调整后的文字起点。
  const baseline = (vertical ? ty : tx) + shift / 2;
  // 自动居中的文本起点确定两侧留白。笔画字体的落笔点还包括笔宽。
  const margin = gap + (ttf ? 0 : pen);
  const limits = [baseline - margin, left + right - baseline - margin];
  // 两翼相交且自动文字已移至两参考点外时，短尺寸用源箭杆长度向外引出。
  const outside = right > left && right - left < 2 * arrow && baseline < left;
  if (outside) {
    const length = mm("ARROWLENGTH");
    if (!(length > 0 && Number.isFinite(length))) return false;
    limits[0] = left - length;
    limits[1] = right + length;
  } else if (!(left + arrow < limits[0]! && limits[0]! < limits[1]! && limits[1]! < right - arrow)) return false;
  const lines: AltiumLine[] = [];
  const draw = (a: number, b: number, c: number, d: number, widthMm: number) =>
    lines.push({ x1Mm: vertical ? b : a, y1Mm: vertical ? a : b, x2Mm: vertical ? d : c,
      y2Mm: vertical ? c : d, widthMm, altiumLayer: layer, keepout: false });
  for (const [i, ref] of refs.entries()) {
    const dir = Math.sign(axis - ref.v), tip = ref.u + (outside ? -1 : 1) * (i ? -arrow : arrow);
    draw(ref.u, ref.v + dir * ref.inset, ref.u, axis + dir * extension, extWidth);
    draw(ref.u, axis, limits[i]!, axis, width);
    // 箭头两翼在尺寸线两侧对称，轴向长度为 ARROWSIZE。
    for (const side of [-1, 1]) draw(ref.u, axis, tip, axis + side * arrow / 3, width);
  }
  const label = emptyText();
  const measured = (right - left) / (unit === "cm" ? 10 : unit === "mil" ? 0.0254 : 1);
  const suffix = val("TEXTFORMAT") === "10mil" ? unit : "";
  label.text = val("TEXTPREFIX") + measured.toFixed(Number(val("TEXTPRECISION"))) + suffix + val("TEXTSUFFIX");
  label.altiumLayer = layer;
  label.xMm = vertical ? tx - shift : baseline;
  label.yMm = vertical ? baseline : ty + shift;
  label.angleDeg = angle; label.heightMm = height;
  label.fmt.fontType = ttf ? 1 : 0; label.fmt.strokeWidthMm = pen;
  label.fmt.bold = val("BOLD") === "TRUE"; label.fmt.italic = val("ITALIC") === "TRUE";
  if (ttf) label.fontFamily = val("FONTNAME");
  // 两条引线、两组箭头和文字共用同一批目标层，不生成跨层引用。
  for (const { altiumIndex: altiumLayer } of targets) {
    for (const line of lines) board.lines.push({ ...line, altiumLayer });
    board.texts.push({ ...label, fmt: { ...label.fmt }, altiumLayer });
  }
  return true;
}

/** 中心和距离标注均要求源长度携带单位。 */
function dimensionMm(value: string): number {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:mil|mm)$/i.test(value) ?
    Number.parseFloat(value) * (/mil$/i.test(value) ? 0.0254 : 1) : NaN;
}

/** 中心标注：以 X1/Y1 为圆心，按 HEIGHT 全长和 ANGLE 画出互相垂直的两臂。 */
export function appendCenterDimension(board: AltiumBoard, row: PropMap): boolean {
  const val = (key: string) => row.get(key)?.trim() ?? "";
  if (val("DIMENSIONKIND") !== "7") return false;
  const layer = altiumLayerFromName(val("DIMENSIONLAYER") || val("LAYER"));
  if (layer <= 0) return false;
  const mm = (k: string) => dimensionMm(val(k));
  const cx = mm("X1"), cy = mm("Y1"), height = mm("HEIGHT"), width = mm("LINEWIDTH");
  const angle = Number(val("ANGLE"));
  if (![cx, cy, height, width, angle].every(Number.isFinite) || !(height > 0) || !(width > 0)) return false;
  // 十字两臂共用源 HEIGHT 的一半。ANGLE 把水平臂转到源声明的方向。
  const half = height / 2, rad = angle * Math.PI / 180;
  const hx = half * Math.cos(rad), hy = half * Math.sin(rad);
  const arms: AltiumLine[] = [
    { x1Mm: cx - hx, y1Mm: cy - hy, x2Mm: cx + hx, y2Mm: cy + hy, widthMm: width, altiumLayer: layer, keepout: false },
    { x1Mm: cx + hy, y1Mm: cy - hx, x2Mm: cx - hy, y2Mm: cy + hx, widthMm: width, altiumLayer: layer, keepout: false },
  ];
  board.lines.push(...arms);
  return true;
}

/** 旧 ASCII 独立距离标注。二进制已有子图元，此处只处理 Dimension 记录。 */
export function appendDistanceLines(board: AltiumBoard, row: PropMap): boolean {
  const val = (key: string) => row.get(key)?.trim() ?? "";
  const layer = altiumLayerFromName(val("DIMENSIONLAYER"));
  if (val("DIMENSIONKIND") !== "8" || val("REFERENCES_COUNT") !== "0" ||
      val("STYLE") !== "Brackets" || val("ARROWPOSITION") !== "Inside" ||
      val("TEXTPOSITION") !== "Auto" || val("TEXT1MIRROR") !== "FALSE" ||
      (layer !== 33 && layer !== 34)) return false;
  const ax = dimensionMm(val("X1")), ay = dimensionMm(val("Y1"));
  const bx = dimensionMm(val("X2")), by = dimensionMm(val("Y2"));
  const tx = dimensionMm(val("TEXT1X")), ty = dimensionMm(val("TEXT1Y"));
  const pen = dimensionMm(val("LINEWIDTH")), gap = dimensionMm(val("TEXTGAP"));
  const arrow = dimensionMm(val("ARROWSIZE")), arrowPen = dimensionMm(val("ARROWLINEWIDTH"));
  const ext = dimensionMm(val("EXTENSIONOFFSET")), extPen = dimensionMm(val("EXTENSIONLINEWIDTH"));
  const length = Math.hypot(bx - ax, by - ay);
  if (![length, tx, ty, pen, gap, arrow, arrowPen, ext, extPen].every(Number.isFinite) ||
      !(length > 0 && gap >= 0 && pen > 0 && arrow > 0 && arrowPen > 0 && ext > 0 && extPen > 0)) return false;
  // TEXT1 是基线起点。投影到尺寸轴，消去垂直偏移，另一断点由 Auto 对称给出。
  const ux = (bx - ax) / length, uy = (by - ay) / length;
  const half = length / 2;
  const run = half - Math.abs((tx - ax) * ux + (ty - ay) * uy - half) - gap;
  if (!(run > arrow && run < half)) return false;
  for (const [x, y, sign] of [[ax, ay, 1], [bx, by, -1]] as const) {
    const line = (s: number, t: number, end: number, offset: number, widthMm: number) => board.lines.push({
      x1Mm: x + s * ux - t * uy, y1Mm: y + s * uy + t * ux,
      x2Mm: x + end * ux - offset * uy, y2Mm: y + end * uy + offset * ux,
      altiumLayer: layer, widthMm, keepout: false,
    });
    // 尺寸线、端部短线和内箭头各用自己的笔宽。没有测量字符串时保留文字空隙。
    line(0, 0, sign * run, 0, pen);
    line(0, -ext, 0, ext, extPen);
    for (const side of [-1, 1]) line(0, 0, sign * arrow, side * arrow / 3, arrowPen);
  }
  return true;
}
