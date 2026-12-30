import { KicadNode, atomAt, child, children, head, prop1 } from "./sexp";
import { unescapeKicadString } from "./boardText";
import { mapLocal, layerHasKnockout, numReal, readAt, readLayer, readPts, readStrokeType, readWidth, readXy, readYes, textBoxAnchorMm, textBoxLegacyMarginMm } from "./scanUtil";
import { KicadBoard, KicadText } from "./types";
import { numProp } from "./scanShapes";

/** KiCad bare `hide` / `(hide)` / `(hide yes)` — missing means visible. */
function isTextHidden(node: KicadNode): boolean {
  return readYes(node, "hide");
}

/**
 * KiCad bare `unlocked` / `(unlocked yes)` — missing means keep_upright.
 * 新格式常把裸原子写在 `(at x y [angle] unlocked)` 内（037 R37 等），
 * 只扫 fp_text/property 子节点会漏掉，keep_upright 把 ±90 收成对侧半圈。
 */
function isTextUnlocked(node: KicadNode): boolean {
  if (readYes(node, "unlocked")) return true;
  const at = child(node, "at");
  if (!at) return false;
  return at.kids.some(
    (k) => !k.isList && k.atom.toLowerCase() === "unlocked",
  );
}

/** Keep-upright：收束到 (-90, 90]（与 V5 KicadPcbScan 一致）。 */
function keepUprightDeg(angleDeg: number): number {
  let a = angleDeg;
  while (a > 90) a -= 180;
  while (a <= -90) a += 180;
  return a;
}

export function fpTextDrawAngleDeg(fileAngleDeg: number, unlocked: boolean): number {
  return unlocked ? fileAngleDeg : keepUprightDeg(fileAngleDeg);
}

/** 封装图形目标层（丝印/装配/院子/铜/阻焊/锡膏/Edge.Cuts）。 */
export function isFpGfxLayer(layer: string): boolean {
  const L = layer.toLowerCase();
  return (
    L === "edge.cuts" ||
    L.includes("silk") ||
    L.includes("crtyd") ||
    L.includes("fab") ||
    L.includes("cu") ||
    L.includes("mask") ||
    L.includes("paste")
  );
}

/** 旧版 fp_text 在角色后、板级文字在类型后允许一个裸 locked。 */
export function textPayload(node: KicadNode, index = 1): string {
  const token = node.kids[index];
  if (token && !token.isList && !token.quoted && token.atom === "locked") index++;
  return atomAt(node, index);
}

export function parseTextNode(
  node: KicadNode,
  ownerRef: string,
  isDesignator: boolean,
  parentRotation = 0,
): KicadText | null {
  // (gr_text [locked] "…" (at …) (layer …) (effects (font (size h w) (thickness t)) (justify …)))
  // (fp_text reference|value|user "…" …)
  if (isTextHidden(node)) return null;
  let text = "";
  let kind = head(node);
  let isValue = false;
  if (kind === "fp_text") {
    const role = atomAt(node, 1);
    text = textPayload(node, 2);
    isDesignator = role === "reference";
    isValue = role === "value";
  } else if (kind === "gr_text" || kind === "gr_text_box" || kind === "fp_text_box" || kind === "table_cell") {
    text = textPayload(node);
  } else if (kind === "property") {
    text = atomAt(node, 2);
    const key = atomAt(node, 1);
    isDesignator = key === "Reference";
    isValue = key === "Value";
  } else {
    return null;
  }
  // KiCad 读入 quoted string 后走 UnescapeString（0963 F.Mask `{dblquote}`）。
  text = unescapeKicadString(text);
  // KiCad PlotText 只跳过 IsEmpty()；纯空格 knockout 仍画 hull（0326 空格阴文方块）。
  if (!text) return null;
  let at = readAt(node);
  // 文本框先记下对角与边距；无 (margins) 时用 GetLegacyTextMargin（见下，需字高）。
  let boxCorners: {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    marginL: number;
    marginT: number;
    marginR: number;
    marginB: number;
    marginsExplicit: boolean;
    strokeWidthMm: number;
  } | null = null;
  if (!at && (kind === "gr_text_box" || kind === "fp_text_box" || kind === "table_cell")) {
    const start = readXy(node, "start");
    const end = readXy(node, "end");
    const margins = child(node, "margins");
    if (start && end) {
      // GetWidth()：无 stroke 时为 0（sexpr 哨兵 -1 → max(0,-1)）。
      const strokeW = Math.max(0, readWidth(node, -1));
      boxCorners = {
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        marginL: margins ? numReal(atomAt(margins, 1)) : 0,
        marginT: margins ? numReal(atomAt(margins, 2)) : 0,
        marginR: margins ? numReal(atomAt(margins, 3)) : 0,
        marginB: margins ? numReal(atomAt(margins, 4)) : 0,
        marginsExplicit: !!margins,
        strokeWidthMm: strokeW,
      };
      // parseTextBoxContent 只旋转文字。start/end 已在框的实际位置。
      at = { x: start.x, y: start.y, angle: numProp(node, "angle") };
    }
  }
  if (!at) return null;
  const effects = child(node, "effects");
  const font = effects ? child(effects, "font") : null;
  const size = font ? child(font, "size") : null;
  // KiCad parseEDA_TEXT：v5 之前缺 `(size)` 表示 60 mil = 1.524 mm，不是 1.0。
  const height = size ? numReal(atomAt(size, 1), 1) : 1.524;
  const charWidth = size ? numReal(atomAt(size, 2), height) : height;
  // PCB_TEXTBOX 解析后无 (margins)：GetLegacyTextMargin = stroke/2 + 0.75×H。
  if (boxCorners && !boxCorners.marginsExplicit) {
    const legacy = textBoxLegacyMarginMm(boxCorners.strokeWidthMm, height);
    boxCorners.marginL = legacy;
    boxCorners.marginT = legacy;
    boxCorners.marginR = legacy;
    boxCorners.marginB = legacy;
  }
  // 无 (thickness) 时留 0：写入侧按 KiCad GetEffectiveTextPenWidth。
  // bold 缺省笔宽 = H/5（非 bold 写侧仍用 0.15，避免 002 等板回归）。
  // 若此处默认 0.15，026 size2+(bold yes) 会永远到不了金标 0.4 mm。
  const thickness = font && child(font, "thickness") ? numProp(font, "thickness") : 0;
  const faceNode = font ? child(font, "face") : null;
  const fontFace = faceNode ? atomAt(faceNode, 1).trim() : "";
  // KiCad 新旧两种：裸原子 `bold` / `(bold yes)`（026 大字丝印依赖）。
  // prop1 读列表形；kids 扫裸原子；二者任一命中即真。
  const flagOn = (name: string) => {
    if (!font) return false;
    if (font.kids.some((k) => !k.isList && k.atom.toLowerCase() === name)) {
      return true;
    }
    const v = prop1(font, name).toLowerCase();
    return v === "yes" || v === "true";
  };
  const bold = flagOn("bold");
  const italic = flagOn("italic");
  let textAlign = "center";
  let textBaseline = "middle";
  const justify = effects ? child(effects, "justify") : null;
  if (justify) {
    for (let i = 1; i < justify.kids.length; i++) {
      const j = atomAt(justify, i).toLowerCase();
      if (j === "left" || j === "right" || j === "center") textAlign = j;
      if (j === "top" || j === "bottom" || j === "middle") textBaseline = j;
      if (j === "mirror") {
        /* mirrored via separate flag below */
      }
    }
  }
  const layerNode = child(node, "layer");
  const layer = readLayer(node) || prop1(node, "layer");
  // PCB_TEXTBOX 构造为 left/center；读入 (effects) 时 parseEDA_TEXT 先复位
  // center/center，缺 (justify) 保持居中。0078 铜层表格无 justify 的单元格即此路径。
  if (
    (kind === "gr_text_box" || kind === "fp_text_box" || kind === "table_cell") &&
    !effects
  ) {
    textAlign = "left";
    textBaseline = "middle";
  }
  const mirrored =
    !!justify &&
    justify.kids.some((k) => !k.isList && k.atom.toLowerCase() === "mirror");
  let textBoxColWidthMm: number | undefined;
  if (boxCorners) {
    // GetDrawPos：IsMirrored() 时左右对齐对调（aIsFlipped=false）。
    let drawAlign = textAlign;
    if (mirrored) {
      if (drawAlign === "left") drawAlign = "right";
      else if (drawAlign === "right") drawAlign = "left";
    }
    // PCB_TEXTBOX::GetDrawPos：bbox（半宽外扩）角 + margin。
    // start/end 描述轴对齐矩形，竖排文字先在自身方向计算边距和列宽。
    const { x1, y1, x2, y2 } = boxCorners;
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
    const vertical = Math.abs(at.angle % 180) === 90;
    const w = Math.abs(vertical ? y2 - y1 : x2 - x1);
    const h = Math.abs(vertical ? x2 - x1 : y2 - y1);
    const anchor = textBoxAnchorMm(
      vertical ? cx - w / 2 : x1,
      vertical ? cy - h / 2 : y1,
      vertical ? cx + w / 2 : x2,
      vertical ? cy + h / 2 : y2,
      boxCorners.marginL,
      boxCorners.marginT,
      boxCorners.marginR,
      boxCorners.marginB,
      drawAlign,
      textBaseline,
      boxCorners.strokeWidthMm,
    );
    const pos = at.angle ? mapLocal(anchor.x - cx, anchor.y - cy, cx, cy, at.angle, false) : anchor;
    at = { ...pos, angle: at.angle };
    // GetShownText 的边距依据文字放置后的方向选择。
    const horizontal = (at.angle + parentRotation) % 180 === 0;
    const edge = w + boxCorners.strokeWidthMm;
    textBoxColWidthMm = horizontal
      ? edge - boxCorners.marginL - boxCorners.marginR
      : edge - boxCorners.marginT - boxCorners.marginB;
  }
  return {
    text,
    xMm: at.x,
    yMm: at.y,
    angleDeg: at.angle,
    heightMm: height,
    charWidthMm: charWidth,
    thicknessMm: thickness,
    layer,
    mirrored,
    textAlign,
    textBaseline,
    ownerRef,
    isDesignator,
    isValue,
    knockout: layerHasKnockout(node) || (!!layerNode && atomAt(layerNode, 2) === "knockout"),
    unlocked: isTextUnlocked(node),
    fontFace: fontFace || undefined,
    bold: bold || undefined,
    italic: italic || undefined,
    // 只有真正写出缓存多边形后才允许出图端跳过标签。
    hasRenderCache: false,
    isTextBox: kind === "gr_text_box" || kind === "fp_text_box" || kind === "table_cell",
    textBoxColWidthMm,
  };
}

type TablePoint = { x: number; y: number };

/** 对应 GetCornersInSequence。坐标已在板上，只重排逻辑角点，不重复旋转坐标。 */
function tableCorners(cell: KicadNode, angle: number): TablePoint[] {
  let points: TablePoint[];
  if (angle % 90 === 0) {
    const a = readXy(cell, "start"), b = readXy(cell, "end");
    if (!a || !b) return [];
    const left = Math.min(a.x, b.x), right = Math.max(a.x, b.x);
    const top = Math.min(a.y, b.y), bottom = Math.max(a.y, b.y);
    points = [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }];
  } else {
    // 非正交框在文件中存为 pts。按 KiCad 的顶点顺序取四个极值点，保留相等时的首点。
    const pts = readPts(cell).map(({ xMm: x, yMm: y }) => ({ x, y }));
    if (pts.length < 4) return [];
    points = [
      pts.reduce((a, b) => b.x < a.x ? b : a), pts.reduce((a, b) => b.y < a.y ? b : a),
      pts.reduce((a, b) => b.x > a.x ? b : a), pts.reduce((a, b) => b.y > a.y ? b : a),
    ];
  }
  const quarter = Math.floor(angle / 90);
  return points.map((_, i) => points[(i + 4 - quarter) % 4]!);
}

/**
 * KiCad `(table (column_count N) (layer …) (border (external)(header)(stroke …))
 * (separators (rows)(cols)(stroke …)) (cells (table_cell …)…))`。
 * 单元格正文走文本框路径；边框按单元格边逐段描边（PCB_TABLE::DrawBorders）：
 * external=表外缘四边，header=首行分隔线使用边框样式，rows/cols=单元格之间的水平/竖直分隔线。
 */
export function appendKicadTable(board: KicadBoard, table: KicadNode): void {
  const colCount = Math.max(1, Math.trunc(numReal(atomAt(child(table, "column_count") ?? table, 1), 1)));
  const tableLayer = readLayer(table) || prop1(table, "layer");
  const border = child(table, "border");
  const seps = child(table, "separators");
  const ext = border ? readYes(border, "external") : false;
  const hdr = border ? readYes(border, "header") : false;
  const rowsOn = seps ? readYes(seps, "rows") : false;
  const colsOn = seps ? readYes(seps, "cols") : false;
  const borderW = border ? readWidth(border, 0) : 0;
  const sepW = seps ? readWidth(seps, 0) : 0;
  const borderType = border ? readStrokeType(border) : "";
  const sepType = seps ? readStrokeType(seps) : "";
  const cellsNode = child(table, "cells");
  if (!cellsNode) return;
  const nodes = children(cellsNode, "table_cell");
  if (!nodes.length) return;
  const angle = ((numProp(nodes[0]!, "angle") % 360) + 360) % 360;
  const cells = nodes.map((cell) => {
    const spanNode = child(cell, "span");
    const cs = spanNode ? Math.trunc(numReal(atomAt(spanNode, 1), 1)) : 1;
    const rs = spanNode ? Math.trunc(numReal(atomAt(spanNode, 2), 1)) : 1;
    const t = parseTextNode(cell, "", false);
    if (t) {
      board.texts.push(t);
      appendTextRenderCache(board, cell, t);
    }
    // span 为零的占位格也有行列位置，可能提供外框端点。
    return { corners: tableCorners(cell, angle), cs, rs };
  });
  if (cells.length % colCount || cells.some(c => c.corners.length !== 4)) return;
  const rowCount = cells.length / colCount;
  const line = (a: TablePoint, b: TablePoint, useBorder: boolean) => {
    const widthMm = useBorder ? borderW : sepW;
    if (!(widthMm > 0)) return;
    board.graphics.push({
      x1Mm: a.x, y1Mm: a.y, x2Mm: b.x, y2Mm: b.y, widthMm,
      strokeType: useBorder ? borderType : sepType, layer: tableLayer, ownerRef: "",
    });
  };
  // PCB_TABLE::DrawBorders 先逐列后逐行。表头开关对两种分隔线均优先。
  for (let col = 0; col < colCount - 1; col++) {
    for (let row = 0; row < rowCount; row++) {
      const { corners, cs } = cells[row * colCount + col]!;
      const header = hdr && row === 0;
      if ((header || colsOn) && cs > 0 && col + cs < colCount)
        line(corners[1]!, corners[2]!, header);
    }
  }
  for (let row = 0; row < rowCount - 1; row++) {
    const header = hdr && row === 0;
    if (!header && !rowsOn) continue;
    for (let col = 0; col < colCount; col++) {
      const { corners, rs } = cells[row * colCount + col]!;
      if (rs > 0 && row + rs < rowCount) line(corners[2]!, corners[3]!, header);
    }
  }
  if (ext) {
    const outer = [0, colCount - 1, cells.length - 1, cells.length - colCount]
      .map((index, i) => cells[index]!.corners[i]!);
    outer.forEach((a, i) => line(a, outer[(i + 1) % 4]!, true));
  }
}

export function appendTextRenderCache(
  board: KicadBoard,
  node: KicadNode,
  text: KicadText,
): void {
  const cache = child(node, "render_cache");
  if (!cache) return;
  // parsePCB_TEXT 在板级调用 SetVisible，封装文字和属性调用 SetTextAngle。
  // 两者都会清除字形，阴文与阳文均由正式标签重绘。只有文本框和表格保留缓存。
  if (!text.isTextBox || !text.fontFace) return;
  // EDA_TEXT::GetRenderCache 按文字和旋转角校验。缺少键值或不匹配时重新排版。
  const angle = atomAt(cache, 2);
  // FONT::LinebreakText 用 wxStringSplit 分行，末尾换行不会再添加空行。
  // 只规范缓存键，保留连续换行中的空行和原始标签文字。
  const shown = text.text.endsWith("\n") ? text.text.slice(0, -1) : text.text;
  if (atomAt(cache, 1) !== shown || !angle || Number(angle) !== text.angleDeg) return;
  for (const polygon of children(cache, "polygon")) {
    const pts = readPts(polygon);
    if (pts.length < 3) continue;
    // knockout 的 cache 是字形，不是成图；收尾按 hull−glyphs 做阴文。
    if (text.knockout) {
      if (!text.knockoutGlyphs) text.knockoutGlyphs = [];
      text.knockoutGlyphs.push(pts);
      text.hasRenderCache = true;
      continue;
    }
    text.hasRenderCache = true;
    board.polys.push({
      pts,
      widthMm: 0,
      filled: true,
      layer: text.layer,
      ownerRef: text.ownerRef,
      absolute: true,
      isRenderCache: true,
    });
  }
}
