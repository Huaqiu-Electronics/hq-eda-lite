/** Helpers: child named, xy/at/arc/net/width/stroke parsing. */

import { execFileSync } from "child_process";
import {
  KicadNode,
  atomAt,
  child,
  children,
  head,
  prop1,
} from "./sexp";
import type { KicadArc, KicadCircle, KicadPad, KicadPt } from "./types";
import { kiRound, mmToIu, iuToMm } from "./kicadGerberPlot";
import { emptyPt } from "./types";
import type polygonClipping from "polygon-clipping";
import {
  chamferedRectPts,
  mergeCustomPadOutline,
  multisFromPrimitiveKind,
  sampleArcSME,
  unionRings,
  type Pt2,
} from "./customPadUnion";

export { resolveBoardText } from "./boardText";

const fontFaceAvailCache = new Map<string, boolean>();

/**
 * KiCad FONTCONFIG：请求族须出现在 fc-match 返回族名中。
 * 缺字时 pcbnew 替换 Verdana 并重建 render_cache（0586 Microdigital）。
 */
export function fontFaceAvailable(family: string): boolean {
  const key = String(family || "").trim().toLowerCase();
  if (!key) return false;
  const hit = fontFaceAvailCache.get(key);
  if (hit !== undefined) return hit;
  let ok = false;
  try {
    const out = execFileSync("fc-match", ["-f", "%{family}\n", String(family).trim()], {
      encoding: "utf8",
      timeout: 2000,
    });
    ok = String(out || "")
      .split(/[,\n]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .some((f) => f === key || f.startsWith(`${key} `) || f.startsWith(`${key}-`));
  } catch {
    ok = false;
  }
  fontFaceAvailCache.set(key, ok);
  return ok;
}

/**
 * 金标（Gerber/ 同目录）生成机的已装字体，仅收经金标逐族验证过的族
 * （Yu Gothic/Calibri/Consolas/Bahnschrift/Century Gothic 用 cache 反而变差，如 0684 21→787，故不收）。
 * 本机缺字但金标机有字时，pcbnew 用真字体重建 = 文件 render_cache 轮廓（0257 Malgun Gothic）；
 * 金标机也没有的族（Microdigital/Cooper Black…）则替换 Verdana，文件 cache 不可信。
 */
const REFERENCE_MACHINE_FONTS = new Set(
  [
    "Malgun Gothic",
    "Yu Gothic",
    "Calibri",
    "Consolas",
    "Bahnschrift",
  ].map((f) => f.toLowerCase()),
);

export function fontFaceOnReferenceMachine(family: string): boolean {
  return REFERENCE_MACHINE_FONTS.has(String(family || "").trim().toLowerCase());
}

/** Parse a decimal atom; non-finite → fallback. */
export function numReal(text: string, fallback = 0): number {
  const v = Number.parseFloat(String(text).trim());
  return Number.isFinite(v) ? v : fallback;
}

/** Parse an integer atom; non-finite → fallback. */
export function numInt(text: string, fallback = 0): number {
  const v = Number.parseInt(String(text).trim(), 10);
  return Number.isFinite(v) ? v : fallback;
}

/** `(net id name)` or bare net name → numeric id + name. */
export function readNet(
  net: KicadNode,
): { netId: number; netName: string } {
  const first = atomAt(net, 1).trim();
  const second = atomAt(net, 2).trim();
  if (/^-?\d+$/.test(first)) {
    return { netId: Number.parseInt(first, 10), netName: second };
  }
  return { netId: 0, netName: first };
}

/** `(at x y [angle])` placement; angle defaults to 0. */
export function readAt(
  node: KicadNode,
): { x: number; y: number; angle: number } | undefined {
  const at = head(node) === "at" ? node : child(node, "at");
  if (!at) return undefined;
  return {
    x: numReal(atomAt(at, 1)),
    y: numReal(atomAt(at, 2)),
    angle: numReal(atomAt(at, 3), 0),
  };
}

/** Named `(start|mid|end|center …)` xy pair under parent. */
export function readXy(
  parent: KicadNode,
  name: string,
): { x: number; y: number } | undefined {
  const n = child(parent, name);
  if (!n) return undefined;
  return { x: numReal(atomAt(n, 1)), y: numReal(atomAt(n, 2)) };
}

/** Stroke width from `(stroke (width …))` or bare `(width …)`. */
export function readWidth(parent: KicadNode, fallback: number): number {
  const stroke = child(parent, "stroke");
  if (stroke) {
    const w = prop1(stroke, "width");
    if (w) return numReal(w, fallback);
  }
  const w = prop1(parent, "width");
  if (w) return numReal(w, fallback);
  return fallback;
}

/** `(stroke (type dash|dot|…))`；无 type 时返回空串（按实线）。 */
export function readStrokeType(parent: KicadNode): string {
  const stroke = child(parent, "stroke");
  if (!stroke) return "";
  return prop1(stroke, "type").trim().toLowerCase();
}

export { arcMidFromCenterCw } from "../geom/arcMid";

/**
 * Circle through three points. Returns undefined when points are collinear
 * (including the start≈end full-circle case — use diameter fallback there).
 */
export function circleFrom3(
  sx: number,
  sy: number,
  mx: number,
  my: number,
  ex: number,
  ey: number,
): { cx: number; cy: number; radius: number; clockwise: boolean } | undefined {
  const determinant = sx * (my - ey) + mx * (ey - sy) + ex * (sy - my);
  if (Math.abs(determinant) < 1e-12) return undefined;
  const startNorm = sx * sx + sy * sy;
  const midNorm = mx * mx + my * my;
  const endNorm = ex * ex + ey * ey;
  const cx =
    (startNorm * (my - ey) + midNorm * (ey - sy) + endNorm * (sy - my)) /
    (2 * determinant);
  const cy =
    (startNorm * (ex - mx) + midNorm * (sx - ex) + endNorm * (mx - sx)) /
    (2 * determinant);
  const radius = Math.hypot(sx - cx, sy - cy);
  if (!(radius > 0) || !Number.isFinite(radius) || !Number.isFinite(cx) || !Number.isFinite(cy)) {
    return undefined;
  }
  const cross = (mx - sx) * (ey - sy) - (my - sy) * (ex - sx);
  return { cx, cy, radius, clockwise: cross < 0 };
}

/**
 * KiCad 360° mid-arc: start==end and mid is the opposite point on the ring.
 * Three-point circleFrom3 degenerates (det=0); recover center as the diameter midpoint.
 */
export function circleFromFullArcSME(
  sx: number,
  sy: number,
  mx: number,
  my: number,
): { cx: number; cy: number; radius: number; clockwise: boolean } | undefined {
  const cx = (sx + mx) * 0.5;
  const cy = (sy + my) * 0.5;
  const radius = Math.hypot(sx - cx, sy - cy);
  if (!(radius > 0) || !Number.isFinite(radius) || !Number.isFinite(cx) || !Number.isFinite(cy)) {
    return undefined;
  }
  return { cx, cy, radius, clockwise: false };
}

/** KiCad `(effects (font (size H …)))` → height mm. */
export function fontHeight(parent: KicadNode, fallback: number): number {
  const effects = child(parent, "effects");
  const font = effects && child(effects, "font");
  const size = font && child(font, "size");
  // 与 parseEDA_TEXT 一致：缺 size 时用 legacy 60 mil，忽略调用方 1.0 兜底。
  if (!size) return 1.524;
  return numReal(atomAt(size, 1), fallback);
}

/** KiCad font size second dimension → width mm. */
export function fontWidth(parent: KicadNode, fallback: number): number {
  const effects = child(parent, "effects");
  const font = effects && child(effects, "font");
  const size = font && child(font, "size");
  // 缺 size：legacy 默认宽=高=1.524。
  if (!size) return 1.524;
  const w = atomAt(size, 2);
  return w ? numReal(w, fallback) : fallback;
}

/** KiCad `(thickness …)` stroke; independent of size. */
export function fontStroke(parent: KicadNode, fallback: number): number {
  const effects = child(parent, "effects");
  const font = effects && child(effects, "font");
  if (!font) return fallback;
  const stroke = prop1(font, "thickness");
  return stroke ? numReal(stroke, fallback) : fallback;
}

export function parseArc(node: KicadNode): KicadArc | undefined {
  const s = readXy(node, "start");
  const m = readXy(node, "mid");
  const e = readXy(node, "end");
  // 新格式：start/mid/end 在圆周上。
  if (s && m && e) {
    // 011 F.Silk：两条 start==end 的 gr_arc（logo 小环）曾被 circleFrom3 整段丢掉。
    const fullCircle = Math.hypot(s.x - e.x, s.y - e.y) <= 1e-9;
    let c = circleFrom3(s.x, s.y, m.x, m.y, e.x, e.y);
    if (!c && fullCircle) c = circleFromFullArcSME(s.x, s.y, m.x, m.y);
    if (!c) return undefined;
    return {
      x1Mm: s.x,
      y1Mm: s.y,
      x2Mm: e.x,
      y2Mm: e.y,
      cxMm: c.cx,
      cyMm: c.cy,
      radiusMm: c.radius,
      clockwise: c.clockwise,
      widthMm: 0.15,
      layer: "",
      ownerRef: "",
      fullCircle: fullCircle || undefined,
      mxMm: m.x,
      myMm: m.y,
    };
  }
  // 旧格式：`(start cx cy) (end x y) (angle deg)`。
  // Pcbnew：start=圆心，end=弧起点；SetArcAngleAndEnd 将起点绕圆心 RotatePoint(-angle)，
  // 负角再交换起终点（0366 Edge 金标 G02 接缝）。
  if (!s || !e) return undefined;
  const angleRaw = prop1(node, "angle");
  if (!angleRaw) return undefined;
  const angleDeg = numReal(angleRaw, 0);
  if (!(Math.abs(angleDeg) > 0) || !Number.isFinite(angleDeg)) return undefined;
  const cxIu = mmToIu(s.x);
  const cyIu = mmToIu(s.y);
  let sx = mmToIu(e.x);
  let sy = mmToIu(e.y);
  const radiusIu = Math.hypot(sx - cxIu, sy - cyIu);
  if (!(radiusIu > 0) || !Number.isFinite(radiusIu)) return undefined;
  const rotated = rotatePointIu(sx - cxIu, sy - cyIu, -normalize720(angleDeg));
  let ex = rotated.x + cxIu;
  let ey = rotated.y + cyIu;
  if (angleDeg < 0) {
    const tx = sx;
    const ty = sy;
    sx = ex;
    sy = ey;
    ex = tx;
    ey = ty;
  }
  const arcAngle = arcAngleDeg(sx - cxIu, sy - cyIu, ex - cxIu, ey - cyIu);
  const midRel = rotatePointIu(sx - cxIu, sy - cyIu, -arcAngle / 2);
  const mx = midRel.x + cxIu;
  const my = midRel.y + cyIu;
  const orient = (mx - sx) * (ey - sy) - (my - sy) * (ex - sx);
  return {
    x1Mm: iuToMm(sx),
    y1Mm: iuToMm(sy),
    x2Mm: iuToMm(ex),
    y2Mm: iuToMm(ey),
    cxMm: iuToMm(cxIu),
    cyMm: iuToMm(cyIu),
    radiusMm: iuToMm(kiRound(radiusIu)),
    clockwise: orient < 0,
    widthMm: 0.15,
    layer: "",
    ownerRef: "",
  };
}

/** KiCad EDA_ANGLE::Normalize720：落到 [-360, 360)。 */
function normalize720(deg: number): number {
  let a = deg;
  while (a < -360) a += 360;
  while (a >= 360) a -= 360;
  return a;
}

/** KiCad RotatePoint（Y 向下，IU）。 */
function rotatePointIu(
  x: number,
  y: number,
  deg: number,
): { x: number; y: number } {
  let a = deg;
  while (a < 0) a += 360;
  while (a >= 360) a -= 360;
  if (a === 0) return { x, y };
  if (a === 90) return { x: y, y: -x };
  if (a === 180) return { x: -x, y: -y };
  if (a === 270) return { x: -y, y: x };
  const rad = (a * Math.PI) / 180;
  const s = Math.sin(rad);
  const c = Math.cos(rad);
  return { x: kiRound(y * s + x * c), y: kiRound(y * c - x * s) };
}

/** KiCad EDA_ANGLE(VECTOR2D)，Y 向下。 */
function angleFromVecDeg(x: number, y: number): number {
  if (x === 0 && y === 0) return 0;
  if (y === 0) return x >= 0 ? 0 : -180;
  if (x === 0) return y >= 0 ? 90 : -90;
  if (x === y) return x >= 0 ? 45 : -135;
  if (x === -y) return x >= 0 ? -45 : 135;
  return (Math.atan2(y, x) * 180) / Math.PI;
}

/** KiCad EDA_SHAPE::GetArcAngle：终点角减起点角，必要时加 360。 */
function arcAngleDeg(sx: number, sy: number, ex: number, ey: number): number {
  const start = angleFromVecDeg(sx, sy);
  let end = angleFromVecDeg(ex, ey);
  if (end === start) end = start + 360;
  while (end < start) end += 360;
  return end - start;
}

/** Parse `gr_circle`/`fp_circle` center+end into a parametric circle. */
export function parseCircle(node: KicadNode): KicadCircle | undefined {
  const center = readXy(node, "center");
  const end = readXy(node, "end");
  if (!center || !end) return undefined;
  // Pcbnew：坐标先入 IU，半径 KiROUND(center.Distance(end))。
  const radiusMm = iuToMm(
    Math.max(
      1,
      kiRound(
        Math.hypot(mmToIu(end.x) - mmToIu(center.x), mmToIu(end.y) - mmToIu(center.y)),
      ),
    ),
  );
  if (!(radiusMm > 0)) return undefined;
  const fill = prop1(node, "fill").toLowerCase();
  return {
    cxMm: iuToMm(mmToIu(center.x)),
    cyMm: iuToMm(mmToIu(center.y)),
    radiusMm,
    widthMm: readWidth(node, 0.15),
    filled: fill === "solid" || fill === "yes" || fill === "true",
    layer: prop1(node, "layer"),
    ownerRef: "",
  };
}

/**
 * 展开封装文本变量（对齐 FOOTPRINT::ResolveTextVar / ExpandTextVars）。
 * 变量名**大小写不敏感**：`${Value}`/`${value}`/`${VALUE}` 都指向 Value 字段
 * （0414 金标对 `${Value}` 画出展开值；旧实现只认全大写，混合大小写落成字面量）。
 * Reference/Value 内建键优先；自定义 property 不覆盖内建。未知 `${…}` 保留原文。
 * 另：`%R`→位号、`%V`→值、`%%`→`%`（0353 等 `fp_text user %R` 丝印；禁启发式）。
 */
export function resolveText(
  raw: string,
  refdes: string,
  value: string,
  props?: Record<string, string>,
): string {
  // 无 `$`/`%` 时短路，避免无意义的多轮替换。
  if (!raw.includes("$") && !raw.includes("%")) return raw;
  const vars = new Map<string, string>();
  vars.set("reference", refdes);
  vars.set("value", value);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      const lk = k.trim().toLowerCase();
      // 内建占位符已处理；勿用 property 原文再盖一次。
      if (lk === "reference" || lk === "value") continue;
      if (!vars.has(lk)) vars.set(lk, v);
    }
  }
  let out = raw.replace(/\$\{([^{}]+)\}/g, (tok, name: string) => {
    const hit = vars.get(name.trim().toLowerCase());
    return hit === undefined ? tok : hit;
  });
  // KiCad 旧式占位：先锁 %%，再替换 %R/%V（大小写敏感，与 Pcbnew 一致）。
  out = out.replace(/%%/g, "\0");
  out = out.replace(/%R/g, refdes).replace(/%V/g, value);
  return out.replace(/\0/g, "%");
}

export function readTextEffects(node: KicadNode): {
  mirrored: boolean;
  textAlign: string;
  textBaseline: string;
} {
  let mirrored = false;
  let textAlign = "center";
  let textBaseline = "middle";
  const effects = child(node, "effects");
  if (!effects) return { mirrored, textAlign, textBaseline };
  if (child(effects, "mirror") || prop1(effects, "mirror")) mirrored = true;
  for (const kid of effects.kids) {
    if (!kid.isList) continue;
    const h = head(kid);
    if (h === "justify") {
      for (let i = 1; i < kid.kids.length; i++) {
        const a = atomAt(kid, i).toLowerCase();
        if (a === "left" || a === "right" || a === "center") textAlign = a;
        if (a === "top" || a === "bottom" || a === "middle") textBaseline = a;
        if (a === "mirror") mirrored = true;
      }
    }
  }
  return { mirrored, textAlign, textBaseline };
}

/**
 * KiCad `PAD_SHAPE::TRAPEZOID` 四角（文件 Y 向下）。
 * 与 `pad.cpp` `buildEffectiveShape` 一致：`trap_delta = rect_delta / 2`。
 * 点环随后经 `flipKicadBoardYToHq` 取反 Y，对齐金标 `%AMOutline4P`。
 */
export function trapezoidPadPts(
  sizeXMm: number,
  sizeYMm: number,
  deltaXMm: number,
  deltaYMm: number,
): { x: number; y: number }[] {
  const hx = sizeXMm * 0.5;
  const hy = (sizeYMm || sizeXMm) * 0.5;
  const dx = deltaXMm * 0.5;
  const dy = deltaYMm * 0.5;
  return [
    { x: -hx - dy, y: hy + dx },
    { x: hx + dy, y: hy - dx },
    { x: hx - dy, y: -hy + dx },
    { x: -hx + dy, y: -hy - dx },
  ];
}

/** custom：全部 gr_poly 布尔并集（对齐 V5 / KiCad MergePrimitivesAsPolygon）。 */
export function parsePad(padNode: KicadNode): KicadPad | undefined {
  if (!padNode.isList) return undefined;
  const pad: KicadPad = {
    number: atomAt(padNode, 1),
    attr: atomAt(padNode, 2),
    shape: atomAt(padNode, 3),
    xMm: 0,
    yMm: 0,
    angleDeg: 0,
    sizeXMm: 0,
    sizeYMm: 0,
    drillMm: 0,
    drillXMm: 0,
    drillYMm: 0,
    drillOval: false,
    drillOffsetXMm: 0,
    drillOffsetYMm: 0,
    roundRatio: 0,
    layers: [],
    netId: 0,
    netName: "",
    removeUnusedLayers: false,
    keepEndLayers: true,
    zoneLayerConnections: [],
    zoneConnect: -1,
    thermalGapMm: -1,
    thermalWidthMm: -1,
    hasSolderMaskMargin: false,
    solderMaskMarginMm: 0,
    hasSolderPasteMargin: false,
    solderPasteMarginMm: 0,
    hasSolderPasteRatio: false,
    solderPasteRatio: 0,
    customAnchor: "",
    customPts: [],
  };
  const at = readAt(padNode);
  if (at) {
    pad.xMm = at.x;
    pad.yMm = at.y;
    pad.angleDeg = at.angle;
  }
  const size = child(padNode, "size");
  if (size) {
    pad.sizeXMm = numReal(atomAt(size, 1));
    pad.sizeYMm = numReal(atomAt(size, 2), pad.sizeXMm);
  }
  const drill = child(padNode, "drill");
  if (drill) {
    if (atomAt(drill, 1).toLowerCase() === "oval") {
      pad.drillOval = true;
      pad.drillXMm = numReal(atomAt(drill, 2));
      pad.drillYMm = numReal(atomAt(drill, 3), pad.drillXMm);
      pad.drillMm = Math.max(pad.drillXMm, pad.drillYMm);
    } else {
      pad.drillMm = numReal(atomAt(drill, 1));
    }
    const offset = child(drill, "offset");
    if (offset) {
      pad.drillOffsetXMm = numReal(atomAt(offset, 1));
      pad.drillOffsetYMm = numReal(atomAt(offset, 2));
    }
  }
  pad.roundRatio = numReal(prop1(padNode, "roundrect_rratio"), 0);
  const layers = child(padNode, "layers");
  if (layers) {
    for (let i = 1; i < layers.kids.length; i++) {
      const layer = atomAt(layers, i);
      if (layer) pad.layers.push(layer);
    }
  }
  const net = child(padNode, "net");
  if (net) {
    const n = readNet(net);
    pad.netId = n.netId;
    pad.netName = n.netName;
  }
  const options = child(padNode, "options");
  if (options) {
    const anchor = prop1(options, "anchor").toLowerCase();
    if (anchor === "circle" || anchor === "rect") pad.customAnchor = anchor;
  }
  if (pad.shape.toLowerCase() === "custom" && !pad.customAnchor) {
    pad.customAnchor = "rect";
  }
  const primitives = child(padNode, "primitives");
  if (primitives) {
    const rings = collectCustomPrimitiveRings(primitives);
    // anchor ∪ prims；勿只并 prim 再取最大岛（会丢与锚点共边的侧指）。
    // 仅锡膏密轮廓 shrinkDense 0.001（010）；铜层勿缩（002 NFC）。
    const pasteOnly =
      pad.layers.length > 0 &&
      pad.layers.every((l) => /paste/i.test(l));
    pad.customPts = mergeCustomPadOutline(
      pad.customAnchor || "rect",
      pad.sizeXMm,
      pad.sizeYMm || pad.sizeXMm,
      rings,
      0,
      pasteOnly ? 0.001 : 0,
    ).map((p) => emptyPt(p.x, p.y));
  }
  // 切角矩形 → FreePoly（与 scan.parsePad / KiCad Outline5P 一致；009 空 chamfer 亦密化）。
  if (pad.customPts.length < 3) {
    const chamferRatioNode = child(padNode, "chamfer_ratio");
    const chamferNode = child(padNode, "chamfer");
    if (chamferRatioNode && chamferNode) {
      const ratio = numReal(atomAt(chamferRatioNode, 1));
      const corners: string[] = [];
      for (let i = 1; i < chamferNode.kids.length; i++) {
        const a = atomAt(chamferNode, i);
        if (a) corners.push(a);
      }
      const roundRatio = pad.roundRatio || 0;
      // 空角名也要 FreePoly（009）；chamfer_ratio=0 切角直角 + 其余圆角（066）。
      if (ratio > 1e-12 || roundRatio > 1e-12) {
        const ring = chamferedRectPts(
          pad.sizeXMm,
          pad.sizeYMm || pad.sizeXMm,
          ratio,
          corners,
          roundRatio,
        );
        if (ring.length >= 3) {
          pad.customPts = ring.map((p) => emptyPt(p.x, p.y));
          pad.shape = "custom";
          if (!pad.customAnchor) pad.customAnchor = "rect";
        }
      }
    }
  }
  // trapezoid + 非零 `(rect_delta)` → FreePoly。delta=0 与 rect 同形，保持矩形 flash。
  if (
    pad.customPts.length < 3 &&
    pad.shape.toLowerCase() === "trapezoid"
  ) {
    const delta = child(padNode, "rect_delta");
    const dx = delta ? numReal(atomAt(delta, 1)) : 0;
    const dy = delta ? numReal(atomAt(delta, 2)) : 0;
    if (Math.abs(dx) > 1e-12 || Math.abs(dy) > 1e-12) {
      pad.customPts = trapezoidPadPts(
        pad.sizeXMm,
        pad.sizeYMm || pad.sizeXMm,
        dx,
        dy,
      ).map((p) => emptyPt(p.x, p.y));
      pad.shape = "custom";
      if (!pad.customAnchor) pad.customAnchor = "rect";
    }
  }
  // 与 scan.ts / V5 同口径：裸 `(remove_unused_layers)` 即为启用。
  pad.removeUnusedLayers = readYes(padNode, "remove_unused_layers");
  if (pad.removeUnusedLayers) {
    // 与 scan.ts 同口径：缺 keep_end_layers 时 KiCad 为 REMOVE_ALL。
    const keepNode = child(padNode, "keep_end_layers");
    if (!keepNode) {
      pad.keepEndLayers = false;
    } else {
      const ke = atomAt(keepNode, 1).toLowerCase();
      pad.keepEndLayers = !(ke === "no" || ke === "false");
    }
    const zlc = child(padNode, "zone_layer_connections");
    if (zlc) {
      for (let i = 1; i < zlc.kids.length; i++) {
        const n = atomAt(zlc, i).trim();
        if (n) pad.zoneLayerConnections.push(n);
      }
    }
  }
  return pad;
}

/**
 * custom `(primitives …)`：gr_poly 填充 + gr_line/arc/circle/rect 描边 → MultiPolygon。
 * 空心 gr_circle/gr_rect 保留内孔（供 merge 末尾 keyhole）。
 */
export function collectCustomPrimitiveRings(
  primitives: KicadNode,
): polygonClipping.MultiPolygon[] {
  const multis: polygonClipping.MultiPolygon[] = [];
  for (const kid of primitives.kids) {
    if (!kid.isList) continue;
    const kind = head(kid);
    if (kind === "gr_poly" || kind === "fp_poly") {
      const ptsNode = child(kid, "pts");
      if (!ptsNode) continue;
      // 支持 (xy) 与 (arc start/mid/end) 混排（053 B0QFN 等仅 arc 轮廓）。
      const ring: Pt2[] = [];
      const pushPt = (p: Pt2) => {
        if (
          ring.length > 0 &&
          Math.hypot(ring[ring.length - 1]!.x - p.x, ring[ring.length - 1]!.y - p.y) < 1e-4
        ) {
          return;
        }
        ring.push(p);
      };
      for (const node of ptsNode.kids) {
        if (!node.isList) continue;
        if (head(node) === "xy") {
          pushPt({ x: numReal(atomAt(node, 1)), y: numReal(atomAt(node, 2)) });
          continue;
        }
        if (head(node) !== "arc") continue;
        const s = readXy(node, "start");
        const m = readXy(node, "mid");
        const e = readXy(node, "end");
        if (!s || !m || !e) continue;
        for (const p of sampleArcSME(s.x, s.y, m.x, m.y, e.x, e.y)) pushPt(p);
      }
      const fill = prop1(kid, "fill").toLowerCase();
      const filled = fill === "" || fill === "solid" || fill === "yes" || fill === "true";
      multis.push(
        ...multisFromPrimitiveKind(kind, {
          pts: ring,
          widthMm: readWidth(kid, 0),
          filled,
        }),
      );
      continue;
    }
    if (kind === "gr_line" || kind === "fp_line") {
      const s = readXy(kid, "start");
      const e = readXy(kid, "end");
      if (!s || !e) continue;
      multis.push(
        ...multisFromPrimitiveKind(kind, {
          start: s,
          end: e,
          widthMm: readWidth(kid, 0),
        }),
      );
      continue;
    }
    if (kind === "gr_arc" || kind === "fp_arc") {
      // 须走 parseArc：旧格式 `(start cx cy)(end)(angle)` 无 mid（0596 线框焊盘等）。
      // 仅读 start/mid/end 会整段丢掉弧，只剩第一条 gr_line → FreePoly 残条。
      const arc = parseArc(kid);
      const w = readWidth(kid, 0);
      if (!arc || !(w > 1e-12) || !(arc.radiusMm > 0)) continue;
      const a0 = Math.atan2(arc.y1Mm - arc.cyMm, arc.x1Mm - arc.cxMm);
      const a1 = Math.atan2(arc.y2Mm - arc.cyMm, arc.x2Mm - arc.cxMm);
      let sweep = a1 - a0;
      if (arc.clockwise && sweep > 0) sweep -= 2 * Math.PI;
      if (!arc.clockwise && sweep < 0) sweep += 2 * Math.PI;
      if (arc.fullCircle && Math.abs(sweep) < 1e-9) {
        sweep = arc.clockwise ? -2 * Math.PI : 2 * Math.PI;
      }
      const amid = a0 + sweep * 0.5;
      const mid = {
        x: arc.cxMm + arc.radiusMm * Math.cos(amid),
        y: arc.cyMm + arc.radiusMm * Math.sin(amid),
      };
      multis.push(
        ...multisFromPrimitiveKind(kind, {
          start: { x: arc.x1Mm, y: arc.y1Mm },
          mid,
          end: { x: arc.x2Mm, y: arc.y2Mm },
          widthMm: w,
        }),
      );
      continue;
    }
    if (kind === "gr_circle" || kind === "fp_circle") {
      const c = readXy(kid, "center");
      const e = readXy(kid, "end");
      if (!c || !e) continue;
      const fill = prop1(kid, "fill").toLowerCase();
      const filled = fill === "solid" || fill === "yes" || fill === "true";
      multis.push(
        ...multisFromPrimitiveKind(kind, {
          center: c,
          circleEnd: e,
          widthMm: readWidth(kid, 0),
          filled,
        }),
      );
      continue;
    }
    if (kind === "gr_rect" || kind === "fp_rect") {
      const s = readXy(kid, "start");
      const e = readXy(kid, "end");
      if (!s || !e) continue;
      const fill = prop1(kid, "fill").toLowerCase();
      const filled = fill === "" || fill === "solid" || fill === "yes" || fill === "true";
      multis.push(
        ...multisFromPrimitiveKind(kind, {
          start: s,
          end: e,
          widthMm: readWidth(kid, 0),
          filled,
        }),
      );
    }
  }
  return multis.filter((m) => m.length > 0);
}


/**
 * `(fp_rect|gr_rect (radius R))` 描边轮廓：直线边 + 圆角弧（KiCad Y 向上局部）。
 * R≥半宽/半高时收成胶囊（两端半圆），对齐 Pcbnew Edge.Cuts 开槽（075）。
 */
export function roundedRectStrokePts(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  radiusMm: number,
): KicadPt[] {
  const left = Math.min(x1, x2);
  const right = Math.max(x1, x2);
  const bottom = Math.min(y1, y2);
  const top = Math.max(y1, y2);
  const w = right - left;
  const h = top - bottom;
  let r = Math.max(0, Number(radiusMm) || 0);
  // 退化矩形（零宽/零高）仍出四点：025 等板用 start.y==end.y 的 gr_rect 当丝印线段；
  // 早退空数组会整段丢失（V5 parseRectLocal 同样保留四点）。
  if (!(r > 1e-12) || !(w > 1e-12) || !(h > 1e-12)) {
    // 直角框保持 start→end 绕向（041：收成 left/top 起笔会与 KiCad 相反，
    // 2540 DPI 下填充矩形整圈差 1px → F/B Mask≈0.61、Edge≈0.47）。
    return [
      emptyPt(x1, y1),
      emptyPt(x2, y1),
      emptyPt(x2, y2),
      emptyPt(x1, y2),
    ];
  }
  r = Math.min(r, w * 0.5, h * 0.5);
  const eps = 1e-9;
  // 竖直胶囊：半宽圆角 → 顶/底半圆 + 左右竖边。
  if (r >= w * 0.5 - eps) {
    const midX = (left + right) * 0.5;
    const yTop = top - r;
    const yBot = bottom + r;
    return [
      emptyPt(left, yTop),
      {
        xMm: right,
        yMm: yTop,
        isArc: true,
        cxMm: midX,
        cyMm: yTop,
        radiusMm: r,
        clockwise: true,
      },
      emptyPt(right, yBot),
      {
        xMm: left,
        yMm: yBot,
        isArc: true,
        cxMm: midX,
        cyMm: yBot,
        radiusMm: r,
        clockwise: true,
      },
    ];
  }
  // 水平胶囊：半高圆角。
  if (r >= h * 0.5 - eps) {
    const midY = (top + bottom) * 0.5;
    const xLeft = left + r;
    const xRight = right - r;
    return [
      emptyPt(xLeft, top),
      emptyPt(xRight, top),
      {
        xMm: xRight,
        yMm: bottom,
        isArc: true,
        cxMm: xRight,
        cyMm: midY,
        radiusMm: r,
        clockwise: true,
      },
      emptyPt(xLeft, bottom),
      {
        xMm: xLeft,
        yMm: top,
        isArc: true,
        cxMm: xLeft,
        cyMm: midY,
        radiusMm: r,
        clockwise: true,
      },
    ];
  }
  // 普通圆角矩形：顶边起、四角弧在终点点上（graphics 写段读 b.isArc）。
  const tl = { cx: left + r, cy: top - r };
  const tr = { cx: right - r, cy: top - r };
  const br = { cx: right - r, cy: bottom + r };
  const bl = { cx: left + r, cy: bottom + r };
  return [
    {
      xMm: left + r,
      yMm: top,
      isArc: true,
      cxMm: tl.cx,
      cyMm: tl.cy,
      radiusMm: r,
      clockwise: true,
    },
    emptyPt(right - r, top),
    {
      xMm: right,
      yMm: top - r,
      isArc: true,
      cxMm: tr.cx,
      cyMm: tr.cy,
      radiusMm: r,
      clockwise: true,
    },
    emptyPt(right, bottom + r),
    {
      xMm: right - r,
      yMm: bottom,
      isArc: true,
      cxMm: br.cx,
      cyMm: br.cy,
      radiusMm: r,
      clockwise: true,
    },
    emptyPt(left + r, bottom),
    {
      xMm: left,
      yMm: bottom + r,
      isArc: true,
      cxMm: bl.cx,
      cyMm: bl.cy,
      radiusMm: r,
      clockwise: true,
    },
    emptyPt(left, top - r),
  ];
}

export function mapLocal(
  lx: number,
  ly: number,
  ox: number,
  oy: number,
  angleDeg: number,
  mirrorX: boolean,
): { x: number; y: number } {
  if (mirrorX) lx = -lx;
  const rad = angleDeg * 0.017453292519943295;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: ox + lx * c + ly * s, y: oy - lx * s + ly * c };
}


/** Compatibility aliases for scan.ts variants. */
export function numAtom(text: string, fallback = 0): number {
  return numReal(text, fallback);
}
export function readStrokeWidth(node: KicadNode, fallback = 0.15): number {
  return readWidth(node, fallback);
}
export function readLayer(node: KicadNode): string {
  return prop1(node, "layer");
}
export function readNetId(node: KicadNode): number {
  const net = child(node, "net");
  return net ? readNet(net).netId : numInt(prop1(node, "net"));
}
export function readNetName(node: KicadNode): string {
  const net = child(node, "net");
  return net ? readNet(net).netName : "";
}
export function readYes(node: KicadNode, name: string): boolean {
  const v = prop1(node, name).toLowerCase();
  if (!v) {
    // bare atom flag
    for (const kid of node.kids) {
      if (!kid.isList && kid.atom.toLowerCase() === name.toLowerCase()) return true;
      if (kid.isList && head(kid).toLowerCase() === name.toLowerCase()) {
        const a = atomAt(kid, 1).toLowerCase();
        return !a || a === "yes" || a === "true";
      }
    }
    return false;
  }
  return v === "yes" || v === "true";
}
export function propertyValue(fp: KicadNode, key: string): string {
  for (const prop of fp.kids) {
    if (!prop.isList || head(prop) !== "property") continue;
    if (atomAt(prop, 1) === key) return atomAt(prop, 2);
  }
  return "";
}
export function layerHasKnockout(parent: KicadNode): boolean {
  const layer = child(parent, "layer");
  if (!layer) return false;
  for (let i = 2; i < layer.kids.length; i++) {
    if (atomAt(layer, i).toLowerCase() === "knockout") return true;
  }
  return false;
}
/**
 * 文本框锚点（KiCad Y 向下，毫米）= PCB_TEXTBOX::GetDrawPos（0° 轴对齐）。
 * GetCornersInSequence 来自 getBoundingBox（按 stroke 半宽外扩）；再加减 margins。
 * 缺省 GetLegacyTextMargin=stroke/2+0.75×H 时，半宽对消 → 净内缩 0.75×H。
 * center/middle 不加 margin；left/right/top/bottom 才加减。
 */
export function textBoxAnchorMm(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  marginL: number,
  marginT: number,
  marginR: number,
  marginB: number,
  align: string,
  baseline: string,
  strokeWidthMm = 0,
): { x: number; y: number } {
  const half = Math.max(0, strokeWidthMm) / 2;
  const left = Math.min(x1, x2) - half;
  const right = Math.max(x1, x2) + half;
  const top = Math.min(y1, y2) - half;
  const bottom = Math.max(y1, y2) + half;
  const h = align.toLowerCase();
  const v = baseline.toLowerCase();
  let x: number;
  if (h === "right") x = right - marginR;
  else if (h === "center") x = (left + right) / 2;
  else x = left + marginL;
  let y: number;
  if (v === "bottom") y = bottom - marginB;
  else if (v === "middle" || v === "center") y = (top + bottom) / 2;
  else y = top + marginT;
  return { x, y };
}

/** PCB_TEXTBOX::GetLegacyTextMargin：stroke/2 + 0.75×字高（无 (margins) 时；stroke&lt;0 视为 0）。 */
export function textBoxLegacyMarginMm(strokeWidthMm: number, heightMm: number): number {
  const stroke = strokeWidthMm > 0 ? strokeWidthMm : 0;
  return stroke * 0.5 + Math.max(0, heightMm) * 0.75;
}

export function arcFromSME(node: KicadNode): KicadArc | undefined {
  return parseArc(node);
}
export function readPts(ptsNode: KicadNode): KicadPt[] {
  const out: KicadPt[] = [];
  if (!ptsNode?.isList) return out;
  // Accept (pts …) or a parent that contains (pts …) such as polygon / filled_polygon / gr_poly.
  const node =
    head(ptsNode) === "pts" ? ptsNode : child(ptsNode, "pts") || ptsNode;
  for (const kid of node.kids) {
    if (!kid.isList) continue;
    if (head(kid) === "xy") {
      out.push(emptyPt(numReal(atomAt(kid, 1)), numReal(atomAt(kid, 2))));
      continue;
    }
    if (head(kid) === "arc") {
      const arc = parseArc(kid);
      if (!arc) continue;
      // 与 V5 readPts 一致：弧段先落起点（若与上一点不重合），终点带 isArc。
      // 仅含 (arc…) 的 fp_poly（如 USB-C 锡膏胶囊）否则只有 2 点会被丢弃。
      const kEpsMm = 1e-4;
      if (
        out.length === 0
        || Math.hypot(out[out.length - 1].xMm - arc.x1Mm, out[out.length - 1].yMm - arc.y1Mm)
          > kEpsMm
      ) {
        out.push(emptyPt(arc.x1Mm, arc.y1Mm));
      }
      if (arc.fullCircle && arc.radiusMm > 0) {
        // 与 V5 readPts 一致：360° 整圆弧精确拆分为 4 段 90° 原生圆弧，
        // 满足全链路闭合环 ≥3 顶点契约，避免 zone BASE 退化后回退 filled_polygon。
        const rx = arc.x1Mm - arc.cxMm;
        const ry = arc.y1Mm - arc.cyMm;
        const sign = arc.clockwise ? -1 : 1;
        const pushQuarter = (xMm: number, yMm: number) => {
          out.push({
            xMm,
            yMm,
            isArc: true,
            cxMm: arc.cxMm,
            cyMm: arc.cyMm,
            radiusMm: arc.radiusMm,
            clockwise: arc.clockwise,
          });
        };
        pushQuarter(arc.cxMm - sign * ry, arc.cyMm + sign * rx);
        pushQuarter(arc.cxMm - rx, arc.cyMm - ry);
        pushQuarter(arc.cxMm + sign * ry, arc.cyMm - sign * rx);
        pushQuarter(arc.x2Mm, arc.y2Mm);
        continue;
      }
      out.push({
        xMm: arc.x2Mm,
        yMm: arc.y2Mm,
        isArc: true,
        cxMm: arc.cxMm,
        cyMm: arc.cyMm,
        radiusMm: arc.radiusMm,
        clockwise: arc.clockwise,
      });
    }
  }
  return out;
}
