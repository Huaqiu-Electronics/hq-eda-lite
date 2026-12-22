import { KicadNode, child, children, prop1 } from "./sexp";
import { readLayer, readPts } from "./scanUtil";
import { KicadBoard, KicadText } from "./types";
import { numProp } from "./scanShapes";
import { parseTextNode } from "./scanText";

/** VECTOR2 Resize：保向改长（可负，负则反向）。 */
function resizeVec(
  x: number,
  y: number,
  newLen: number,
): { x: number; y: number } {
  const len = Math.hypot(x, y);
  if (!(len > 1e-18)) return { x: 0, y: 0 };
  return { x: (x * newLen) / len, y: (y * newLen) / len };
}

/**
 * `(dimension (type aligned) …)` → 引线/尺寸线/箭头 + 嵌套 `gr_text`。
 * 对齐 Pcbnew `PCB_DIM_ALIGNED::updateGeometry`（0009/0835 Edge）。
 * 尺寸线暂不按文字框敲空（CollectKnockedOutSegments）；先出全段。
 */
/**
 * KiCad 5 旧格式 `(dimension 181.0 (width 0.15) (layer F.SilkS) (gr_text …) (feature1 (pts …)) …)`：
 * Pcbnew parseDIMENSION 读入为 PCB_DIM_ALIGNED：start/end=feature1/feature2 首点，
 * height 由 crossbar 相对 start 的有向垂距求得（UpdateHeight），线宽=width，其余取默认样式。
 */
export function pushLegacyDimension(board: KicadBoard, node: KicadNode): void {
  const f1 = child(node, "feature1");
  const f2 = child(node, "feature2");
  const cb = child(node, "crossbar");
  if (!f1 || !f2 || !cb) return;
  const p1 = readPts(child(f1, "pts") ?? f1);
  const p2 = readPts(child(f2, "pts") ?? f2);
  const pc = readPts(child(cb, "pts") ?? cb);
  if (!p1.length || !p2.length || !pc.length) return;
  const start = p1[0]!;
  const end = p2[0]!;
  const dx = end.xMm - start.xMm;
  const dy = end.yMm - start.yMm;
  const len = Math.hypot(dx, dy);
  if (!(len > 1e-12)) return;
  // 有向垂距：沿 height>0 时的延伸方向 (-dy,dx) 投影。
  const px = pc[0]!.xMm - start.xMm;
  const py = pc[0]!.yMm - start.yMm;
  const height = (px * -dy + py * dx) / len;
  const width = numProp(node, "width", 0.15) || 0.15;
  const layer = readLayer(node) || prop1(node, "layer");
  if (!layer) return;
  emitAlignedDimension(board, node, {
    start,
    end,
    height,
    legacy: true,
    thicknessMm: width,
    arrowLength: 1.27,
    extensionHeightStyle: 1.27 * Math.sin((27.5 * Math.PI) / 180),
    extensionOffset: LEGACY_DIM_EXTENSION_OFFSET,
    layer,
  });
}

/** 旧格式引线自测量点起画（金标 0423/0245/0658：0 比 0.5 更贴）。 */
const LEGACY_DIM_EXTENSION_OFFSET = 0;

export function pushAlignedDimension(board: KicadBoard, node: KicadNode): void {
  const ptsNode = child(node, "pts");
  if (!ptsNode) return;
  const pts = readPts(ptsNode);
  if (pts.length < 2) return;
  const start = pts[0]!;
  const end = pts[1]!;
  const height = numProp(node, "height");
  const style = child(node, "style");
  const thicknessMm = style
    ? numProp(style, "thickness", 0.1) || 0.1
    : 0.1;
  const arrowLength = style && child(style, "arrow_length") ? numProp(style, "arrow_length") : 1.27;
  const extensionHeightStyle = style
    ? numProp(style, "extension_height", arrowLength * Math.sin((27.5 * Math.PI) / 180))
    : arrowLength * Math.sin((27.5 * Math.PI) / 180);
  const extensionOffset = style ? numProp(style, "extension_offset", 0.5) : 0.5;
  const layer = readLayer(node) || prop1(node, "layer");
  if (!layer) return;
  emitAlignedDimension(board, node, {
    start,
    end,
    height,
    thicknessMm,
    arrowLength,
    extensionHeightStyle,
    extensionOffset,
    layer,
  });
}

/** 旧式对齐标注按 KiCad 10 的 PCB_DIM_ALIGNED 默认格式和 OUTSIDE 布局重建。 */
function updateLegacyDimensionText(
  item: KicadText, x: number, y: number, dx: number, dy: number,
): void {
  const round = (v: number) => Math.sign(v) * Math.round(Math.abs(v));
  const nx = round(dx * 1e6), ny = round(dy * 1e6);
  // 长度先舍入整数纳米，旧 gr_text 由 Update 重新生成。
  const length = round(Math.hypot(nx, ny));
  item.text = (length / 25400000).toFixed(4) + " in";
  const hx = Math.trunc(nx / 2), hy = Math.trunc(ny / 2);
  const half = Math.hypot(hx, hy);
  if (!half) return;

  // 与 GetEffectiveTextPenWidth 相同，笔宽上限为短边的四分之一。
  const h = round(item.heightMm * 1e6);
  const w = item.charWidthMm > 0 ? round(item.charWidthMm * 1e6) : h;
  let pen = round(item.thicknessMm * 1e6);
  if (pen <= 1) pen = round(w / (item.bold ? 5 : 8));
  const offset = h + Math.min(pen, round(Math.min(w, h) / 4));

  // 可读方向的上方，竖直尺寸取左侧。
  const sign = (hx === 0 ? hy > 0 : hx < 0) ? -1 : 1;
  item.xMm = (round(x * 1e6) + hx + round(sign * hy * offset / half)) / 1e6;
  item.yMm = (round(y * 1e6) + hy - round(sign * hx * offset / half)) / 1e6;
  item.angleDeg = Math.atan2(-sign * hy, sign * hx) * 180 / Math.PI;
}

function emitAlignedDimension(
  board: KicadBoard,
  node: KicadNode,
  o: {
    legacy?: boolean;
    start: { xMm: number; yMm: number };
    end: { xMm: number; yMm: number };
    height: number;
    thicknessMm: number;
    arrowLength: number;
    extensionHeightStyle: number;
    extensionOffset: number;
    layer: string;
  },
): void {
  const { start, end, height, thicknessMm, arrowLength, extensionHeightStyle, extensionOffset, layer } = o;

  const dx = end.xMm - start.xMm;
  const dy = end.yMm - start.yMm;
  let extX: number;
  let extY: number;
  if (height > 0) {
    extX = -dy;
    extY = dx;
  } else {
    extX = dy;
    extY = -dx;
  }
  const extensionHeight =
    Math.abs(height) - extensionOffset + extensionHeightStyle;
  const pushSeg = (x1: number, y1: number, x2: number, y2: number) => {
    board.graphics.push({
      x1Mm: x1,
      y1Mm: y1,
      x2Mm: x2,
      y2Mm: y2,
      widthMm: thicknessMm,
      layer,
      ownerRef: "",
    });
  };
  const off0 = resizeVec(extX, extY, extensionOffset);
  const offH = resizeVec(extX, extY, extensionHeight);
  pushSeg(
    start.xMm + off0.x,
    start.yMm + off0.y,
    start.xMm + off0.x + offH.x,
    start.yMm + off0.y + offH.y,
  );
  pushSeg(
    end.xMm + off0.x,
    end.yMm + off0.y,
    end.xMm + off0.x + offH.x,
    end.yMm + off0.y + offH.y,
  );

  // KiCad：sign(h)*extension.Resize(h) 在上述 ext 分支下 ≡ extension.Resize(|h|)
  const crossDist = resizeVec(extX, extY, Math.abs(height));
  const cbx1 = start.xMm + crossDist.x;
  const cby1 = start.yMm + crossDist.y;
  const cbx2 = end.xMm + crossDist.x;
  const cby2 = end.yMm + crossDist.y;
  pushSeg(cbx1, cby1, cbx2, cby2);

  const dimAngle = Math.atan2(dy, dx);
  drawDimensionArrows(node, pushSeg, arrowLength, cbx1, cby1, cbx2, cby2, dimAngle);

  for (const gr of children(node, "gr_text")) {
    const t = parseTextNode(gr, "", false);
    if (t) {
      if (o.legacy) updateLegacyDimensionText(t, cbx1, cby1, dx, dy);
      board.texts.push(t);
    }
  }
}

/**
 * `(dimension (type orthogonal) …)` → Pcbnew `PCB_DIM_ORTHOGONAL::updateGeometry`（0835 Edge）。
 * `(orientation 0)`=水平测量，`1`=竖直。
 */
export function pushOrthogonalDimension(board: KicadBoard, node: KicadNode): void {
  const ptsNode = child(node, "pts");
  if (!ptsNode) return;
  const pts = readPts(ptsNode);
  if (pts.length < 2) return;
  const start = pts[0]!;
  const end = pts[1]!;
  const height = numProp(node, "height");
  const orientation = numProp(node, "orientation"); // 0=H, 1=V
  const style = child(node, "style");
  const thicknessMm = style
    ? numProp(style, "thickness", 0.1) || 0.1
    : 0.1;
  const arrowLength = style && child(style, "arrow_length") ? numProp(style, "arrow_length") : 1.27;
  const extensionHeightStyle = style
    ? numProp(
        style,
        "extension_height",
        arrowLength * Math.sin((27.5 * Math.PI) / 180),
      )
    : arrowLength * Math.sin((27.5 * Math.PI) / 180);
  const extensionOffset = style ? numProp(style, "extension_offset", 0.5) : 0.5;
  const layer = readLayer(node) || prop1(node, "layer");
  if (!layer) return;

  const pushSeg = (x1: number, y1: number, x2: number, y2: number) => {
    board.graphics.push({
      x1Mm: x1,
      y1Mm: y1,
      x2Mm: x2,
      y2Mm: y2,
      widthMm: thicknessMm,
      layer,
      ownerRef: "",
    });
  };

  let extX = 0;
  let extY = 0;
  if (orientation === 0) {
    extX = 0;
    extY = height;
  } else {
    extX = height;
    extY = 0;
  }
  let extensionHeight =
    Math.abs(height) - extensionOffset + extensionHeightStyle;
  const off0 = resizeVec(extX, extY, extensionOffset);
  const offH = resizeVec(extX, extY, extensionHeight);
  pushSeg(
    start.xMm + off0.x,
    start.yMm + off0.y,
    start.xMm + off0.x + offH.x,
    start.yMm + off0.y + offH.y,
  );

  const crossDist = resizeVec(extX, extY, Math.abs(height));
  const cbx1 = start.xMm + crossDist.x;
  const cby1 = start.yMm + crossDist.y;
  let cbx2: number;
  let cby2: number;
  if (orientation === 0) {
    cbx2 = end.xMm;
    cby2 = cby1;
  } else {
    cbx2 = cbx1;
    cby2 = end.yMm;
  }
  pushSeg(cbx1, cby1, cbx2, cby2);

  // 第二引线：从 crossbar 端点回到 end
  if (orientation === 0) {
    extX = 0;
    extY = end.yMm - cby2;
  } else {
    extX = end.xMm - cbx2;
    extY = 0;
  }
  const extLen = Math.hypot(extX, extY);
  extensionHeight = extLen - extensionOffset + extensionHeightStyle;
  const offH2 = resizeVec(extX, extY, extensionHeight);
  const offTip = resizeVec(extX, extY, extensionHeightStyle);
  // KiCad：extStart = crossBarEnd - extension.Resize(extension_height_style)
  const extStartX = cbx2 - offTip.x;
  const extStartY = cby2 - offTip.y;
  pushSeg(extStartX, extStartY, extStartX + offH2.x, extStartY + offH2.y);

  const crossBarAngle = Math.atan2(cby2 - cby1, cbx2 - cbx1);
  drawDimensionArrows(node, pushSeg, arrowLength, cbx1, cby1, cbx2, cby2, crossBarAngle);

  for (const gr of children(node, "gr_text")) {
    const t = parseTextNode(gr, "", false);
    if (t) {
      board.texts.push(t);
    }
  }
}


/** KiCad 的 RotatePoint 使用顺时针正角。这里仍是板文件坐标，稍后统一翻转 Y。 */
function drawDimensionArrows(
  node: KicadNode,
  line: (x1: number, y1: number, x2: number, y2: number) => void,
  length: number, x1: number, y1: number, x2: number, y2: number, angle: number,
): void {
  const style = child(node, "style");
  const inward = style && prop1(style, "arrow_direction") === "inward";
  const halfAngle = 27.5 * Math.PI / 180;
  const arrow = (x: number, y: number, direction: number) => {
    const axis = direction + (inward ? Math.PI : 0);
    // PCB_DIMENSION_BASE::drawAnArrow 仅内向箭头附加两倍箭头长度的尾线。
    const ray = (a: number, len: number) => line(x, y, x + len * Math.cos(a), y + len * Math.sin(a));
    if (inward && length) ray(axis, 2 * length);
    ray(axis - halfAngle, length);
    ray(axis + halfAngle, length);
  };
  arrow(x1, y1, angle);
  arrow(x2, y2, angle + Math.PI);
}
