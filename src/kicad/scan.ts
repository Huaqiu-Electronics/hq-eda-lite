/**
 * @file scan.ts
 * @brief 将 `.kicad_pcb` S 表达式扫成 KicadBoard（板级/封装几何与 setup）。
 *
 * 描边约定（与 V5 / KiCad Gerber 对齐）：
 * - `(stroke (width …) (type …))`：width 经 readStrokeWidth；type 经 readStrokeType。
 * - type 为 dash/dot/dash_dot/dash_dot_dot 时写入 strokeType，write/graphics 再按
 *   pcbplotparams 的 dashed_line_*_ratio（默认 12/3，correction=1 → mark=11w/gap=4w）
 *   在每条边上独立展开为短实线段（KiCad SH_RECT 不跨角连续图案）。
 * - solid/default/缺省不设 strokeType，闭合描边仍走单条 is_closed graphic_path。
 * - 虚线墨段必须各自独立 path：toGerbv.createPolyline 会把同 path 间隙连成实线。
 *
 * 其它扫描注意：
 * - Edge.Cuts 与普通丝印同表，层过滤在 write 阶段。
 * - gr_curve/fp_curve：按 KiCad Gerber 默认弦高 10nm 离散折线；整圆 gr_arc 保留 fullCircle。
 * - knockout / render_cache / zone filled_polygon 另有专用分支，勿与描边虚线混用。
 * - 板级阳文 `gr_text` 在 KiCad 10 解析末尾 `SetVisible(true)` 会清掉文件 cache，出图按字体重建。
 * - 板级 knockout 阴文金标顶点与文件 cache 一致，仍按 cache 做 hull−glyphs。
 * - setup.plotReference / plotValue 入库；Gerber 对齐金标时仍写可见位号/Value（kicad-cli 默认）。
 * - setup.plotParams：完整 pcbplotparams（精度/aux/subtractmask/min_width…）入库。
 * - copperCount 由 stackup / layers 推断，供层 ID 映射；缺省至少双层。
 * - 本文件体量较大：新增描边语义优先落 scanUtil / write/strokeDash / pcbPlotParams。
 * - 修改本文件后请保持注释行占比 ≥5%（仓库硬性约定）。
 * - 双路径回归入口：temp-samples/Kicad_400/_dual_work/run_timed_batch.py。
 * - 文本粗细：缺 thickness 勿填 0.15；`(bold yes)` 须识别（见 parseTextNode）。
 * - knockout 多行整块写入在 write/graphics；有 render_cache 时收尾做 hull−glyphs。
 * - `(version) < 20210606`：`~TEXT` / `~~` 按 `ConvertToNewOverbarNotation` 收成 `~{TEXT}` / `~`。
 * - `(barcode …)`：PlotBarCode 不看 hide，符号铺进 size 框；背面层镜像 X。
 */
import fs from "fs";
import {
  KicadNode,
  atomAt,
  child,
  children,
  head,
  parseKicadSexpr,
} from "./sexp";
import {
  mapLocalIuMm,
  plotKicadArcMm,
  plotKicadCircleMm,
} from "./kicadGerberPlot";
import {
  parseKicadPcbPlotParams,
  parseKicadTentingSides,
} from "./pcbPlotParams";
import { expandImportedBoardText, unescapeKicadString } from "./boardText";
import { readZoneIslands, readZoneThermal } from "./zoneRules";
import { parsePadstack } from "./padstack";
import {
  arcFromSME,
  layerHasKnockout,
  numAtom,
  numInt,
  numReal,
  parseArc,
  parseCircle,
  propertyValue,
  readAt,
  readLayer,
  readNet,
  readNetId,
  readNetName,
  collectCustomPrimitiveRings,
  readPts,
  readStrokeType,
  readStrokeWidth,
  readWidth,
  readXy,
  readYes,
  fontFaceAvailable,
  fontFaceOnReferenceMachine,
  roundedRectStrokePts,
  textBoxAnchorMm,
  textBoxLegacyMarginMm,
  trapezoidPadPts,
} from "./scanUtil";
import {
  chamferedRectPts,
  mergeCustomPadOutline,
  unionRings,
} from "./customPadUnion";
import { cubicBezierPolylineMaxError } from "../geometry/bezier";
import { applyKnockoutRenderCaches } from "./knockoutCache";
import { inflateLegacyZoneFills, LEGACY_STROKED_FILL_MAX_VERSION } from "./legacyZoneFill";
import { appendKicadBarcodes } from "./barcode";
import {
  KicadArc,
  KicadBoard,
  KicadCircle,
  KicadFp,
  KicadFpModel,
  KicadLine,
  KicadNetClass,
  KicadPad,
  KicadPoly,
  KicadSeg,
  KicadStackLayer,
  KicadText,
  KicadVia,
  KicadViaSize,
  KicadZone,
  KicadZoneFill,
  emptyBoard,
} from "./types";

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
function pushLegacyDimension(board: KicadBoard, node: KicadNode): void {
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
    thicknessMm: width,
    arrowLength: 1.27,
    extensionHeightStyle: 1.27 * Math.sin((27.5 * Math.PI) / 180),
    extensionOffset: LEGACY_DIM_EXTENSION_OFFSET,
    layer,
  });
}

/** 旧格式引线自测量点起画（金标 0423/0245/0658：0 比 0.5 更贴）。 */
const LEGACY_DIM_EXTENSION_OFFSET = 0;

function pushAlignedDimension(board: KicadBoard, node: KicadNode): void {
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
  const arrowLength = style ? numProp(style, "arrow_length", 1.27) : 1.27;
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

function emitAlignedDimension(
  board: KicadBoard,
  node: KicadNode,
  o: {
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
  const arrowRad = (27.5 * Math.PI) / 180;
  const drawArrow = (px: number, py: number, anAngle: number) => {
    // RotatePoint((L,0), -anAngle ± 27.5°)
    for (const delta of [arrowRad, -arrowRad]) {
      const a = -anAngle + delta;
      pushSeg(
        px,
        py,
        px + arrowLength * Math.cos(a),
        py + arrowLength * Math.sin(a),
      );
    }
  };
  drawArrow(cbx1, cby1, dimAngle);
  drawArrow(cbx2, cby2, dimAngle + Math.PI);

  for (const gr of children(node, "gr_text")) {
    const t = parseTextNode(gr, "", false);
    if (t) {
      board.texts.push(t);
      appendTextRenderCache(board, gr, t, false);
    }
  }
}

/**
 * `(dimension (type orthogonal) …)` → Pcbnew `PCB_DIM_ORTHOGONAL::updateGeometry`（0835 Edge）。
 * `(orientation 0)`=水平测量，`1`=竖直。
 */
function pushOrthogonalDimension(board: KicadBoard, node: KicadNode): void {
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
  const arrowLength = style ? numProp(style, "arrow_length", 1.27) : 1.27;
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
  const arrowRad = (27.5 * Math.PI) / 180;
  const drawArrow = (px: number, py: number, anAngle: number) => {
    for (const delta of [arrowRad, -arrowRad]) {
      const a = -anAngle + delta;
      pushSeg(
        px,
        py,
        px + arrowLength * Math.cos(a),
        py + arrowLength * Math.sin(a),
      );
    }
  };
  drawArrow(cbx1, cby1, crossBarAngle);
  drawArrow(cbx2, cby2, crossBarAngle + Math.PI);

  for (const gr of children(node, "gr_text")) {
    const t = parseTextNode(gr, "", false);
    if (t) {
      board.texts.push(t);
      appendTextRenderCache(board, gr, t, false);
    }
  }
}

/** `gr_curve` / `fp_curve` 控制点 → graphics 折线段（KiCad Gerber 弦高 10nm）。 */
function pushCubicCurveLines(
  board: KicadBoard,
  ctrl: { xMm: number; yMm: number }[],
  widthMm: number,
  layer: string,
  ownerRef: string,
): void {
  if (ctrl.length < 4) return;
  const p0 = ctrl[0];
  const p1 = ctrl[1];
  const p2 = ctrl[2];
  const p3 = ctrl[3];
  const edgeCuts = /edge\.cuts/i.test(layer);
  // Edge.Cuts：端点拓扑边只拼板框；折线出图且 isTarget，避免短边与拼接容差互伤。
  if (edgeCuts) {
    board.graphics.push({
      x1Mm: p0.xMm,
      y1Mm: p0.yMm,
      x2Mm: p3.xMm,
      y2Mm: p3.yMm,
      widthMm,
      layer,
      ownerRef,
      outlineOnly: true,
    });
  }
  const poly = cubicBezierPolylineMaxError(
    p0.xMm,
    p0.yMm,
    p1.xMm,
    p1.yMm,
    p2.xMm,
    p2.yMm,
    p3.xMm,
    p3.yMm,
  );
  for (let i = 1; i < poly.xs.length; i++) {
    board.graphics.push({
      x1Mm: poly.xs[i - 1],
      y1Mm: poly.ys[i - 1],
      x2Mm: poly.xs[i],
      y2Mm: poly.ys[i],
      widthMm,
      layer,
      ownerRef,
      isTarget: edgeCuts || undefined,
    });
  }
}

function prop1(node: KicadNode, name: string): string {
  const c = child(node, name);
  return c ? atomAt(c, 1) : "";
}

function numProp(node: KicadNode, name: string, fallback = 0): number {
  const v = Number(prop1(node, name));
  return Number.isFinite(v) ? v : fallback;
}

/**
 * 从 `(layers …)` 抽出物理序铜名（与 Gerber L 序一致）。
 * 格式：`(N "Name" signal|power|mixed|jumper)` 或旧式 `(N Name signal)`。
 */
function readCopperLayerNames(layers: KicadNode): string[] {
  const names: string[] = [];
  for (const k of layers.kids.slice(1)) {
    if (!k.isList) continue;
    const a1 = atomAt(k, 1);
    const a2 = atomAt(k, 2);
    const name = /\.Cu/i.test(a1) ? a1 : a2;
    const typ = (/\.Cu/i.test(a1) ? a2 : atomAt(k, 3)).toLowerCase();
    if (!name || !/\.Cu/i.test(name)) continue;
    if (
      typ !== "signal" &&
      typ !== "power" &&
      typ !== "mixed" &&
      typ !== "jumper"
    ) {
      continue;
    }
    names.push(name);
  }
  return names;
}

function countCopper(layers: KicadNode): number {
  return Math.max(2, readCopperLayerNames(layers).length || 2);
}

/**
 * `(layer X)` 或 `(layers A B …)`；多一层推一条。
 * 走线（0765）与图元（0060/0599 Cu+Mask）共用。
 */
function readLayerList(node: KicadNode): string[] {
  const layersN = child(node, "layers");
  if (layersN) {
    const out: string[] = [];
    for (let i = 1; i < layersN.kids.length; i++) {
      const a = atomAt(layersN, i);
      if (a) out.push(a);
    }
    if (out.length) return out;
  }
  const one = prop1(node, "layer");
  return one ? [one] : [];
}

/** 多层层表展开时必须拷点环：共享 pts 会被 flipKicadBoardYToHq 翻两次回到原 Y（0969）。 */
function clonePts(pts: { xMm: number; yMm: number; isArc?: boolean; cxMm?: number; cyMm?: number; radiusMm?: number; clockwise?: boolean }[]) {
  return pts.map((p) => ({ ...p }));
}

function parseArcNode(node: KicadNode): KicadArc | null {
  const parsed = parseArc(node) || arcFromSME(node);
  if (!parsed) return null;
  return {
    ...parsed,
    widthMm: readStrokeWidth(node, 0.15),
    // 层由调用方按 readLayerList 展开；此处仅保留单层兼容字段。
    layer: readLayer(node) || prop1(node, "layer"),
    ownerRef: parsed.ownerRef || "",
  };
}

function readFilled(node: KicadNode): boolean {
  const fill = child(node, "fill");
  return (
    !!fill &&
    (atomAt(fill, 1) === "yes" ||
      atomAt(fill, 1) === "solid" ||
      atomAt(fill, 1) === "true")
  );
}

function parseCircleNode(node: KicadNode): KicadCircle | null {
  const parsed = parseCircle(node);
  if (!parsed) return null;
  return {
    ...parsed,
    widthMm: readStrokeWidth(node, 0.15),
    filled: readFilled(node),
    // 层由调用方按 readLayerList 展开。
    layer: readLayer(node) || prop1(node, "layer"),
    ownerRef: "",
  };
}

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

function fpTextDrawAngleDeg(fileAngleDeg: number, unlocked: boolean): number {
  return unlocked ? fileAngleDeg : keepUprightDeg(fileAngleDeg);
}

/** 封装图形目标层（丝印/装配/院子/铜/阻焊/锡膏/Edge.Cuts）。 */
function isFpGfxLayer(layer: string): boolean {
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

/**
 * 板级 `gr_text` / `gr_text_box` 正文：跳过可选裸原子 `locked`
 * （024：`(gr_text locked "JLCJLCJLCJLC" …)`，否则会把 "locked" 当字画出来）。
 */
function grTextPayload(node: KicadNode): string {
  for (let i = 1; i < node.kids.length; i++) {
    const kid = node.kids[i]!;
    if (kid.isList) break;
    const a = kid.atom;
    if (a.toLowerCase() === "locked") continue;
    return a;
  }
  return "";
}

function parseTextNode(
  node: KicadNode,
  ownerRef: string,
  isDesignator: boolean,
): KicadText | null {
  // (gr_text [locked] "…" (at …) (layer …) (effects (font (size h w) (thickness t)) (justify …)))
  // (fp_text reference|value|user "…" …)
  if (isTextHidden(node)) return null;
  let text = "";
  let kind = head(node);
  let isValue = false;
  if (kind === "fp_text") {
    const role = atomAt(node, 1);
    text = atomAt(node, 2);
    isDesignator = role === "reference";
    isValue = role === "value";
  } else if (kind === "gr_text" || kind === "gr_text_box" || kind === "table_cell") {
    text = grTextPayload(node);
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
  if (!at && (kind === "gr_text_box" || kind === "table_cell")) {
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
      at = { x: start.x, y: start.y, angle: 0 };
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
  // PCB_TEXTBOX 缺省 left/top，与普通 gr_text 的居中不同。
  if ((kind === "gr_text_box" || kind === "table_cell") && !justify) {
    textAlign = "left";
    textBaseline = "top";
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
    const anchor = textBoxAnchorMm(
      boxCorners.x1,
      boxCorners.y1,
      boxCorners.x2,
      boxCorners.y2,
      boxCorners.marginL,
      boxCorners.marginT,
      boxCorners.marginR,
      boxCorners.marginB,
      drawAlign,
      textBaseline,
      boxCorners.strokeWidthMm,
    );
    at = { x: anchor.x, y: anchor.y, angle: at.angle };
    // GetShownText：列宽 = 外扩后边长 − margins。
    const absAng = ((at.angle % 180) + 180) % 180;
    const horizontal = absAng < 45 || absAng > 135;
    const half = Math.max(0, boxCorners.strokeWidthMm) / 2;
    const edgeW = Math.abs(boxCorners.x2 - boxCorners.x1) + 2 * half;
    const edgeH = Math.abs(boxCorners.y2 - boxCorners.y1) + 2 * half;
    textBoxColWidthMm = horizontal
      ? edgeW - boxCorners.marginL - boxCorners.marginR
      : edgeH - boxCorners.marginT - boxCorners.marginB;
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
    hasRenderCache: children(child(node, "render_cache") ?? node, "polygon").length > 0,
    isTextBox: kind === "gr_text_box" || kind === "table_cell",
    textBoxColWidthMm,
  };
}

/**
 * KiCad `(table (column_count N) (layer …) (border (external)(header)(stroke …))
 * (separators (rows)(cols)(stroke …)) (cells (table_cell …)…))`。
 * 单元格正文走文本框路径；边框按单元格边逐段描边（PCB_TABLE::DrawBorders）：
 * external=表外缘四边，header=首行下沿，rows/cols=单元格之间的水平/竖直分隔线。
 */
function appendKicadTable(board: KicadBoard, table: KicadNode): void {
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
  type Cell = { x1: number; y1: number; x2: number; y2: number; row: number; col: number; cs: number; rs: number };
  const cells: Cell[] = [];
  let idx = 0;
  for (const cell of children(cellsNode, "table_cell")) {
    const row = Math.floor(idx / colCount);
    const col = idx % colCount;
    idx++;
    const spanNode = child(cell, "span");
    const cs = spanNode ? Math.trunc(numReal(atomAt(spanNode, 1), 1)) : 1;
    const rs = spanNode ? Math.trunc(numReal(atomAt(spanNode, 2), 1)) : 1;
    const t = parseTextNode(cell, "", false);
    if (t) {
      board.texts.push(t);
      appendTextRenderCache(board, cell, t);
    }
    const a = readXy(cell, "start");
    const b = readXy(cell, "end");
    if (!a || !b || cs <= 0 || rs <= 0) continue;
    cells.push({
      x1: Math.min(a.x, b.x), y1: Math.min(a.y, b.y),
      x2: Math.max(a.x, b.x), y2: Math.max(a.y, b.y),
      row, col, cs, rs,
    });
  }
  if (!cells.length) return;
  const rowCount = Math.floor((idx + colCount - 1) / colCount);
  const line = (x1: number, y1: number, x2: number, y2: number, w: number, type: string) => {
    if (!(w > 0)) return;
    board.graphics.push({
      x1Mm: x1, y1Mm: y1, x2Mm: x2, y2Mm: y2,
      widthMm: w, strokeType: type, layer: tableLayer, ownerRef: "",
    });
  };
  // PCB_TABLE::DrawBorders 的出线顺序（金标 0776 B.SilkS）：
  // 列分隔（按列、自上而下）→ 行分隔（逐格自右向左）→ 表头线 → 外框（TL→TR→BR→BL→TL 整边单段）。
  // 方向影响 2540DPI 圆头栅格化，须与 Pcbnew 一致。
  const byCol = [...cells].sort((a, b) => a.col - b.col || a.row - b.row);
  if (colsOn) {
    for (const c of byCol) {
      if (c.col + c.cs < colCount) line(c.x2, c.y1, c.x2, c.y2, sepW, sepType);
    }
  }
  if (rowsOn) {
    for (const c of cells) {
      if (c.row + c.rs < rowCount) line(c.x2, c.y2, c.x1, c.y2, sepW, sepType);
    }
  } else if (hdr) {
    for (const c of cells) {
      if (c.row === 0 && c.rs < rowCount) line(c.x2, c.y2, c.x1, c.y2, borderW, borderType);
    }
  }
  if (ext) {
    const tx1 = Math.min(...cells.map((c) => c.x1));
    const ty1 = Math.min(...cells.map((c) => c.y1));
    const tx2 = Math.max(...cells.map((c) => c.x2));
    const ty2 = Math.max(...cells.map((c) => c.y2));
    line(tx1, ty1, tx2, ty1, borderW, borderType);
    line(tx2, ty1, tx2, ty2, borderW, borderType);
    line(tx2, ty2, tx1, ty2, borderW, borderType);
    line(tx1, ty2, tx1, ty1, borderW, borderType);
  }
}

function appendTextRenderCache(
  board: KicadBoard,
  node: KicadNode,
  text: KicadText,
  keepFileCache = true,
): void {
  const cache = child(node, "render_cache");
  if (!cache) return;
  // 板级 PCB_TEXT：parsePCB_TEXT 在读完 render_cache 后无条件 SetVisible(true)，
  // EDA_TEXT::SetVisible 调用 ClearRenderCache。随后 PlotText 按 ResolveFont 重建字形。
  // 封装 fp_text / property 与 PCB_TEXTBOX 不走这条路径，文件 cache 仍有效。
  // 阴文 knockout 金标（0451）顶点与文件 cache 一致；阳文（0770）金标是重建轮廓。
  // 本机缺字、金标机有字：重建结果 = 文件 cache，不论 gr_text 是否清 cache 都按 cache 出图。
  const refMachineFont =
    !!text.fontFace &&
    !fontFaceAvailable(text.fontFace) &&
    fontFaceOnReferenceMachine(text.fontFace);
  if (!refMachineFont && !keepFileCache && !text.knockout) {
    text.hasRenderCache = false;
    return;
  }
  // 缺字时 KiCad ResolveFont 替换后重建 cache，文件轮廓不是 Gerber 真源。
  if (!refMachineFont && text.fontFace && !fontFaceAvailable(text.fontFace)) {
    text.hasRenderCache = false;
    return;
  }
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
    board.polys.push({
      pts,
      widthMm: 0,
      filled: true,
      layer: text.layer,
      ownerRef: text.ownerRef,
      absolute: true,
      isRenderCache: true,
      renderCacheFont: text.fontFace || "",
    });
  }
}

function parsePad(node: KicadNode): KicadPad | null {
  const number = atomAt(node, 1);
  const typ = atomAt(node, 2); // thru_hole / smd / …
  const shape = atomAt(node, 3);
  const at = readAt(node);
  if (!at) return null;
  const size = child(node, "size");
  const sizeX = size ? numReal(atomAt(size, 1)) : 0;
  // KiCad Plot Pad CIRCLE 只用 GetSize().x；旧板 size 两轴可不等（0702 3.5×2.5 → C,3.5）。
  const sizeY =
    shape.toLowerCase() === "circle"
      ? sizeX
      : size
        ? numReal(atomAt(size, 2), sizeX)
        : sizeX;
  let drillMm = 0;
  let drillX = 0;
  let drillY = 0;
  let drillOval = false;
  let offX = 0;
  let offY = 0;
  const drill = child(node, "drill");
  if (drill) {
    const oval = atomAt(drill, 1) === "oval";
    if (oval) {
      drillOval = true;
      drillX = numReal(atomAt(drill, 2));
      drillY = numReal(atomAt(drill, 3));
      drillMm = Math.max(drillX, drillY);
    } else {
      drillMm = numReal(atomAt(drill, 1));
    }
    const offset = child(drill, "offset");
    if (offset) {
      offX = numReal(atomAt(offset, 1));
      offY = numReal(atomAt(offset, 2));
    }
  }
  const layersNode = child(node, "layers");
  const layers: string[] = [];
  if (layersNode) {
    for (let i = 1; i < layersNode.kids.length; i++) {
      const a = atomAt(layersNode, i);
      if (a) layers.push(a);
    }
  }
  const roundrect = child(node, "roundrect_rratio");
  const options = child(node, "options");
  const anchor = options ? prop1(options, "anchor") : "";
  const primitives = child(node, "primitives");
  // anchor ∪ primitives（gr_poly 填充 + gr_line/arc 等描边；KiCad MergePrimitivesAsPolygon）。
  // 仅并 prim 再取最大岛会丢掉与锚点共边的侧指（028 Infineon HSOF）。
  // 仅锡膏 custom 密轮廓内缩 0.001（010）；铜/Mask 勿缩（002 NFC）。
  const pasteOnly =
    layers.length > 0 &&
    layers.every((l) => /paste/i.test(l));
  let customPts = primitives
    ? mergeCustomPadOutline(
        anchor || "rect",
        sizeX,
        sizeY,
        collectCustomPrimitiveRings(primitives),
        0,
        pasteOnly ? 0.001 : 0,
      ).map((p) => ({ xMm: p.x, yMm: p.y, isArc: false }))
    : [];
  let outShape = shape;
  let outAnchor = anchor;
  // `(chamfer_ratio)(chamfer …)`：CHAMFERED_RECT → FreePoly（070 有角名；009 空 chamfer 仍密化圆角）。
  const chamferRatioNode = child(node, "chamfer_ratio");
  const chamferNode = child(node, "chamfer");
  if (chamferRatioNode && chamferNode && customPts.length < 3) {
    const ratio = numReal(atomAt(chamferRatioNode, 1));
    const corners: string[] = [];
    for (let i = 1; i < chamferNode.kids.length; i++) {
      const a = atomAt(chamferNode, i);
      if (a) corners.push(a);
    }
    const roundRatio = roundrect ? numReal(atomAt(roundrect, 1)) : 0;
    // 空角名也要 FreePoly（009）；chamfer_ratio=0 切角直角 + 其余圆角（066）。
    if (ratio > 1e-12 || roundRatio > 1e-12) {
      const ring = chamferedRectPts(sizeX, sizeY, ratio, corners, roundRatio);
      if (ring.length >= 3) {
        customPts = ring.map((p) => ({ xMm: p.x, yMm: p.y, isArc: false }));
        outShape = "custom";
        outAnchor = outAnchor || "rect";
      }
    }
  }
  // trapezoid + 非零 `(rect_delta)` → FreePoly（0164 Outline4P）。delta=0 仍按矩形。
  if (customPts.length < 3 && shape.toLowerCase() === "trapezoid") {
    const delta = child(node, "rect_delta");
    const dx = delta ? numReal(atomAt(delta, 1)) : 0;
    const dy = delta ? numReal(atomAt(delta, 2)) : 0;
    if (Math.abs(dx) > 1e-12 || Math.abs(dy) > 1e-12) {
      customPts = trapezoidPadPts(sizeX, sizeY, dx, dy).map((p) => ({
        xMm: p.x,
        yMm: p.y,
        isArc: false,
      }));
      outShape = "custom";
      outAnchor = outAnchor || "rect";
    }
  }

  const zoneConnectRaw = prop1(node, "zone_connect");
  const zoneConnect =
    zoneConnectRaw === "" ? -1 : Number(zoneConnectRaw);
  const thermalGap = child(node, "thermal_gap");
  const thermalWidth = child(node, "thermal_width");
  const smm = child(node, "solder_mask_margin");
  const spm = child(node, "solder_paste_margin");
  const spr = child(node, "solder_paste_margin_ratio") || child(node, "solder_paste_ratio");
  // KiCad 新格式写裸 `(remove_unused_layers)`，旧格式写 yes/true；缺席为 false。
  const removeUnusedLayers = readYes(node, "remove_unused_layers");
  let keepEndLayers = true;
  const zoneLayerConnections: string[] = [];
  if (removeUnusedLayers) {
    // KiCad：SetRemoveUnconnected(true) 置 REMOVE_ALL；仅出现 keep_end_layers 才改保留端层。
    const keepNode = child(node, "keep_end_layers");
    if (!keepNode) {
      keepEndLayers = false;
    } else {
      const ke = atomAt(keepNode, 1).toLowerCase();
      keepEndLayers = !(ke === "no" || ke === "false");
    }
    const zlc = child(node, "zone_layer_connections");
    if (zlc) {
      for (let i = 1; i < zlc.kids.length; i++) {
        const n = atomAt(zlc, i).trim();
        if (n) zoneLayerConnections.push(n);
      }
    }
  }
  // KiCad 10 padstack：front 用顶层 size，Inner/B.Cu 或 custom 层可另写尺寸。
  const padstackNode = child(node, "padstack");
  const padstack = padstackNode ? parsePadstack(padstackNode) : null;

  return {
    number,
    attr: typ,
    shape: outShape,
    xMm: at.x,
    yMm: at.y,
    angleDeg: at.angle,
    sizeXMm: sizeX,
    sizeYMm: sizeY,
    drillMm,
    drillXMm: drillX,
    drillYMm: drillY,
    drillOval,
    drillOffsetXMm: offX,
    drillOffsetYMm: offY,
    roundRatio: roundrect ? numReal(atomAt(roundrect, 1)) : 0,
    layers,
    netId: readNetId(node),
    netName: readNetName(node),
    removeUnusedLayers,
    keepEndLayers,
    zoneLayerConnections,
    zoneConnect: Number.isFinite(zoneConnect) ? zoneConnect : -1,
    thermalGapMm: thermalGap ? numReal(atomAt(thermalGap, 1)) : -1,
    thermalWidthMm: thermalWidth ? numReal(atomAt(thermalWidth, 1)) : -1,
    hasSolderMaskMargin: !!smm,
    solderMaskMarginMm: smm ? numReal(atomAt(smm, 1)) : 0,
    hasSolderPasteMargin: !!spm,
    solderPasteMarginMm: spm ? numReal(atomAt(spm, 1)) : 0,
    hasSolderPasteRatio: !!spr,
    solderPasteRatio: spr ? numReal(atomAt(spr, 1)) : 0,
    customAnchor: outAnchor,
    customPts,
    padstackMode: padstack?.mode || "",
    padstackLayers: padstack && Object.keys(padstack.layers).length ? padstack.layers : undefined,
  };
}

function parseModel(node: KicadNode): KicadFpModel {
  const pathRaw = atomAt(node, 1);
  const offset = child(node, "offset") || child(node, "at");
  const xyz = offset ? child(offset, "xyz") : null;
  const scale = child(node, "scale");
  const sxyz = scale ? child(scale, "xyz") : null;
  const rotate = child(node, "rotate");
  const rxyz = rotate ? child(rotate, "xyz") : null;
  return {
    pathRaw,
    offsetXMm: xyz ? numReal(atomAt(xyz, 1)) : 0,
    offsetYMm: xyz ? numReal(atomAt(xyz, 2)) : 0,
    offsetZMm: xyz ? numReal(atomAt(xyz, 3)) : 0,
    scaleX: sxyz ? numReal(atomAt(sxyz, 1), 1) : 1,
    scaleY: sxyz ? numReal(atomAt(sxyz, 2), 1) : 1,
    scaleZ: sxyz ? numReal(atomAt(sxyz, 3), 1) : 1,
    rotXDeg: rxyz ? numReal(atomAt(rxyz, 1)) : 0,
    rotYDeg: rxyz ? numReal(atomAt(rxyz, 2)) : 0,
    rotZDeg: rxyz ? numReal(atomAt(rxyz, 3)) : 0,
    hidden: readYes(node, "hide"),
  };
}

function parseFootprint(node: KicadNode): KicadFp | null {
  const libId = atomAt(node, 1);
  const at = readAt(node);
  if (!at) return null;
  const layer = readLayer(node) || prop1(node, "layer") || "F.Cu";
  const onBottom = /^B\./i.test(layer);
  const refdes =
    propertyValue(node, "Reference") ||
    (() => {
      for (const t of children(node, "fp_text")) {
        if (atomAt(t, 1) === "reference") return atomAt(t, 2);
      }
      return "";
    })();
  const value =
    propertyValue(node, "Value") ||
    (() => {
      for (const t of children(node, "fp_text")) {
        if (atomAt(t, 1) === "value") return atomAt(t, 2);
      }
      return "";
    })();
  const zoneConnectRaw = prop1(node, "zone_connect");
  const smm = child(node, "solder_mask_margin");
  const spm = child(node, "solder_paste_margin");
  const spr = child(node, "solder_paste_margin_ratio") || child(node, "solder_paste_ratio");
  // `(attr smd exclude_from_bom dnp)`：记录 dnp；锡膏仍写出以对齐多数随包 Gerber。
  const attrNode = child(node, "attr");
  let dnp = false;
  if (attrNode) {
    for (let i = 1; i < attrNode.kids.length; i++) {
      if (atomAt(attrNode, i).toLowerCase() === "dnp") {
        dnp = true;
        break;
      }
    }
  }
  const pads = children(node, "pad")
    .map(parsePad)
    .filter((p): p is KicadPad => !!p);
  const models = children(node, "model")
    .map(parseModel)
    .filter((m) => !m.hidden);

  // 全部 property 入表（含隐藏字段），供 fp_text `${Purpose PinN}` 展开。
  // 可见文字仍只落 Reference/Value；props 仅给 resolveText 做变量表（066）。
  const props: Record<string, string> = {};
  for (const p of children(node, "property")) {
    const k = atomAt(p, 1);
    if (!k) continue;
    // 同名后写覆盖前写，与 KiCad 属性表最后一次声明一致。
    props[k] = atomAt(p, 2);
  }
  return {
    libId,
    refdes,
    value,
    props,
    xMm: at.x,
    yMm: at.y,
    angleDeg: at.angle,
    layer,
    onBottom,
    dnp,
    zoneConnect: zoneConnectRaw === "" ? -1 : Number(zoneConnectRaw),
    hasSolderMaskMargin: !!smm,
    solderMaskMarginMm: smm ? numInt(atomAt(smm, 1)) : 0,
    hasSolderPasteMargin: !!spm,
    solderPasteMarginMm: spm ? numReal(atomAt(spm, 1)) : 0,
    hasSolderPasteRatio: !!spr,
    solderPasteRatio: spr ? numReal(atomAt(spr, 1)) : 0,
    pads,
    models,
  };
}

/**
 * 封装内 fp_line/arc/circle/curve/poly/rect/text → 板坐标图元（调用方已处理 at 变换）。
 * strokeType 原样保留，供丝印虚线框等与板级 gr_* 共用写出路径。
 * 仅收集几何；层合法性与 Edge 拼环在后续 write/outline 阶段处理。
 * fp_poly 填充走 area；带 width 的描边与板级相同，虚线按边重启图案。
 * 文本 knockout / mirror 属性在 parse 文本节点时读取，不在本函数展开笔画。
 */
function addFpGraphics(board: KicadBoard, fp: KicadNode, ownerRef: string) {
  // `(layers A B…)` 一层一条；仅缺层才默认 F.SilkS（勿把 Cu+Mask 误成丝印）。
  for (const gr of children(fp, "fp_line")) {
    const s = readXy(gr, "start");
    const e = readXy(gr, "end");
    if (!s || !e) continue;
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : ["F.SilkS"];
    const widthMm = readStrokeWidth(gr, 0.15);
    const strokeType = readStrokeType(gr);
    for (const layer of resolved) {
      if (!isFpGfxLayer(layer)) continue;
      board.graphics.push({
        x1Mm: s.x,
        y1Mm: s.y,
        x2Mm: e.x,
        y2Mm: e.y,
        widthMm,
        strokeType,
        layer,
        ownerRef,
      });
    }
  }
  for (const gr of children(fp, "fp_arc")) {
    const a = parseArcNode(gr);
    if (!a) continue;
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : ["F.SilkS"];
    for (const layer of resolved) {
      if (!isFpGfxLayer(layer)) continue;
      board.arcs.push({ ...a, layer, ownerRef });
    }
  }
  for (const gr of children(fp, "fp_circle")) {
    const c = parseCircleNode(gr);
    if (!c) continue;
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : ["F.SilkS"];
    for (const layer of resolved) {
      if (!isFpGfxLayer(layer)) continue;
      board.circles.push({ ...c, layer, ownerRef });
    }
  }
  // fp_curve：与 gr_curve 同，KiCad Gerber 弦高 10nm；仅缺层默认 F.SilkS（0546/0817）。
  for (const gr of children(fp, "fp_curve")) {
    const ctrl = readPts(gr);
    if (ctrl.length < 4) continue;
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : ["F.SilkS"];
    const widthMm = readStrokeWidth(gr, 0.15);
    for (const layer of resolved) {
      if (!isFpGfxLayer(layer)) continue;
      pushCubicCurveLines(board, ctrl, widthMm, layer, ownerRef);
    }
  }
  for (const gr of children(fp, "fp_poly")) {
    const pts = readPts(gr);
    if (pts.length < 3) continue;
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : ["F.SilkS"];
    const base = {
      pts,
      widthMm: readStrokeWidth(gr, 0.12),
      strokeType: readStrokeType(gr),
      // 老格式 LOGO 封装（0518）fp_poly 无 (fill)：默认填充；显式 (fill no) 才不填。
      filled: child(gr, "fill") ? readFilled(gr) : true,
      ownerRef,
    };
    for (const layer of resolved) {
      if (!isFpGfxLayer(layer)) continue;
      board.polys.push({ ...base, pts: clonePts(base.pts), layer });
    }
  }
  for (const gr of children(fp, "fp_rect")) {
    const s = readXy(gr, "start");
    const e = readXy(gr, "end");
    if (!s || !e) continue;
    // (radius R)：圆角/胶囊描边；无 radius 仍为直角四边（075 Edge 开槽）。
    const rr = numReal(prop1(gr, "radius"), 0);
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : ["F.SilkS"];
    const base = {
      pts: roundedRectStrokePts(s.x, s.y, e.x, e.y, rr),
      widthMm: readStrokeWidth(gr, 0.12),
      strokeType: readStrokeType(gr),
      filled: readFilled(gr),
      ownerRef,
      fromRect: true as const,
    };
    for (const layer of resolved) {
      if (!isFpGfxLayer(layer)) continue;
      board.polys.push({ ...base, pts: clonePts(base.pts), layer });
    }
  }
  for (const t of children(fp, "fp_text")) {
    const text = parseTextNode(t, ownerRef, atomAt(t, 1) === "reference");
    if (!text) continue;
    if (!isFpGfxLayer(text.layer)) continue;
    board.texts.push(text);
    appendTextRenderCache(board, t, text);
  }
  for (const t of children(fp, "property")) {
    // Reference/Value 以及未 hide 的用户属性（002 的 Label「UART」）都是可见丝印。
    // 无 at / hide / 非图形层的字段仍只作变量表，不落板。
    const key = atomAt(t, 1);
    if (!child(t, "at")) continue;
    const text = parseTextNode(t, ownerRef, key === "Reference");
    if (!text) continue;
    const userField = key !== "Reference" && key !== "Value";
    if (userField) {
      if (!text.layer || !isFpGfxLayer(text.layer)) continue;
    } else if (text.layer && !isFpGfxLayer(text.layer)) continue;
    board.texts.push(text);
    appendTextRenderCache(board, t, text);
  }
}

function parseZone(node: KicadNode, version: number): KicadZone {
  const layersNode = child(node, "layers");
  const layers: string[] = [];
  if (layersNode) {
    for (let i = 1; i < layersNode.kids.length; i++) {
      const a = atomAt(layersNode, i);
      if (a) layers.push(a);
    }
  }
  const layer = prop1(node, "layer") || layers[0] || "";
  const keepout = child(node, "keepout");
  let keepoutRules = "";
  if (keepout) {
    const parts: string[] = [];
    for (const k of keepout.kids.slice(1)) {
      if (!k.isList) continue;
      parts.push(`${head(k)}=${atomAt(k, 1)}`);
    }
    keepoutRules = parts.join(";");
  }
  // 翻转坐标仍遍历同一批点，写 BASE 时按原 polygon 的长度还原独立闭环。
  const polygons = children(node, "polygon").map(poly => readPts(poly));
  const outline = polygons.flat();
  let fills: KicadZoneFill[] = [];
  for (const fp of children(node, "filled_polygon")) {
    fills.push({
      layer: prop1(fp, "layer"),
      pts: readPts(fp),
    });
  }
  // legacy(v5) 描边填充缓存：与 KiCad 读取时一致，实际铜 = 缓存 + min_thickness/2 外扩。
  const strokedNode = child(node, "filled_areas_thickness");
  // 缺 token 且文件格式 ≤ 20241229（本地 KiCad 源码的写出端仍会写 `no`）即旧描边填充；
  // KiCad 10 (20260206) 不再写该 token，其缓存即实际铜，不能再外扩。
  const strokedFill = !(strokedNode && atomAt(strokedNode, 1) === "no") && version <= LEGACY_STROKED_FILL_MAX_VERSION;
  const minThick = Number(prop1(node, "min_thickness") || 0);
  if (strokedFill && !keepout && fills.length) {
    fills = inflateLegacyZoneFills(fills, layer, minThick);
  }
  // 只读取 KiCad 的显式泪滴属性，不根据名称或优先级推断普通铜区。
  const attr = child(node, "attr");
  const rules: Record<string, unknown> = {};
  // 优先级属于整个 zone，各目标层共享。缺省时保留 Lite 的同级排序。
  const priority = prop1(node, "priority");
  if (priority) {
    const value = Number(priority);
    if (!Number.isSafeInteger(value)) throw new Error("KiCad zone priority 无效");
    rules.priority = value;
  }
  for (const key of [
    "connect_pads",
    "min_thickness",
    "filled_areas_thickness",
    "fill",
    "hatch_thickness",
    "hatch_gap",
    "hatch_orientation",
    "hatch_smoothing_level",
    "hatch_smoothing_value",
    "hatch_border_algorithm",
    "hatch_min_hole_area",
  ]) {
    const c = child(node, key);
    if (c) rules[key] = c.kids.slice(1).map((k) => (k.isList ? head(k) : k.atom));
  }
  return {
    rules: { ...rules, ...readZoneThermal(node), ...readZoneIslands(node) },
    uuid: (prop1(node, "uuid") || prop1(node, "tstamp")).toLowerCase(),
    netId: readNetId(node),
    netName: readNetName(node),
    layer,
    layers: layers.length ? layers : layer ? [layer] : [],
    isKeepout: !!keepout,
    keepoutRules,
    outline,
    isTeardrop: !!(attr && child(attr, "teardrop")),
    polygonSizes: polygons.map(points => points.length),
    fills,
  };
}

function parseNetClass(node: KicadNode): KicadNetClass {
  const nc: KicadNetClass = {
    name: atomAt(node, 1) || prop1(node, "name"),
    hasClearance: false,
    clearanceMm: 0,
    hasWidth: false,
    traceWidthMm: 0,
    hasViaDia: false,
    viaDiaMm: 0,
    hasViaDrill: false,
    viaDrillMm: 0,
    hasDpWidth: false,
    dpWidthMm: 0,
    hasDpGap: false,
    dpGapMm: 0,
    hasDpViaGap: false,
    dpViaGapMm: 0,
    hasMicroDia: false,
    microDiaMm: 0,
    hasMicroDrill: false,
    microDrillMm: 0,
    netNames: [],
  };
  const set = (key: string, field: keyof KicadNetClass, has: keyof KicadNetClass) => {
    const c = child(node, key);
    if (!c) return;
    const v = numReal(atomAt(c, 1));
    (nc as any)[has] = true;
    (nc as any)[field] = v;
  };
  set("clearance", "clearanceMm", "hasClearance");
  set("trace_width", "traceWidthMm", "hasWidth");
  set("track_width", "traceWidthMm", "hasWidth");
  set("via_dia", "viaDiaMm", "hasViaDia");
  set("via_diameter", "viaDiaMm", "hasViaDia");
  set("via_drill", "viaDrillMm", "hasViaDrill");
  set("diff_pair_width", "dpWidthMm", "hasDpWidth");
  set("diff_pair_gap", "dpGapMm", "hasDpGap");
  set("diff_pair_via_gap", "dpViaGapMm", "hasDpViaGap");
  set("microvia_dia", "microDiaMm", "hasMicroDia");
  set("microvia_drill", "microDrillMm", "hasMicroDrill");
  for (const a of children(node, "add_net")) {
    const name = atomAt(a, 1);
    if (name) nc.netNames.push(name);
  }
  return nc;
}

function parseSetup(node: KicadNode, board: KicadBoard) {
  const s = board.setup;
  const set = (
    keys: string[],
    apply: (v: number) => void,
  ) => {
    for (const k of keys) {
      const c = child(node, k);
      if (c) {
        apply(numReal(atomAt(c, 1)));
        return;
      }
    }
  };
  set(["trace_clearance", "min_clearance"], (v) => {
    s.hasClearance = true;
    s.clearanceMm = v;
  });
  set(["last_trace_width", "copper_line_width"], (v) => {
    s.hasWidth = true;
    s.traceWidthMm = v;
  });
  set(["via_size"], (v) => {
    s.hasViaDia = true;
    s.viaDiaMm = v;
  });
  set(["via_drill"], (v) => {
    s.hasViaDrill = true;
    s.viaDrillMm = v;
  });
  set(["min_track_width"], (v) => {
    s.hasMinTrack = true;
    s.minTrackMm = v;
  });
  set(["min_hole_to_hole"], (v) => {
    s.hasHoleToHole = true;
    s.holeToHoleMm = v;
  });
  set(["min_copper_edge_clearance"], (v) => {
    s.hasEdgeClearance = true;
    s.edgeClearanceMm = v;
  });
  // KiCad 5/6: solder_mask_margin；KiCad 6+ 常用 pad_to_mask_clearance
  const smm =
    child(node, "solder_mask_margin") || child(node, "pad_to_mask_clearance");
  if (smm) {
    s.hasSolderMaskMargin = true;
    s.solderMaskMarginMm = numReal(atomAt(smm, 1));
  }
  const minMask = child(node, "solder_mask_min_width");
  if (minMask) s.solderMaskMinWidthMm = numReal(atomAt(minMask, 1));
  const spm = child(node, "pad_to_paste_clearance");
  if (spm) {
    s.hasSolderPasteMargin = true;
    s.solderPasteMarginMm = numReal(atomAt(spm, 1));
  }
  const spr = child(node, "pad_to_paste_clearance_ratio");
  if (spr) {
    s.hasSolderPasteRatio = true;
    s.solderPasteRatio = numReal(atomAt(spr, 1));
  }
  // 完整 pcbplotparams + solder_mask_min_width / aux_axis_origin → setup.plotParams。
  // 位号/虚线等旧字段仍同步，供 write/graphics 直接读。
  const plotParams = parseKicadPcbPlotParams(node);
  s.plotParams = plotParams;
  s.plotReference = plotParams.plotReference;
  s.plotValue = plotParams.plotValue;
  s.dashLengthRatio = plotParams.dashLengthRatio;
  s.gapLengthRatio = plotParams.gapLengthRatio;
  if (plotParams.hasPadToMaskClearance && !s.hasSolderMaskMargin) {
    s.hasSolderMaskMargin = true;
    s.solderMaskMarginMm = plotParams.padToMaskClearanceMm;
  }
  const stackup = child(node, "stackup");
  if (stackup) {
    for (const lay of children(stackup, "layer")) {
      const sl: KicadStackLayer = {
        name: atomAt(lay, 1),
        type: prop1(lay, "type"),
        color: prop1(lay, "color"),
        hasThickness: !!child(lay, "thickness"),
        thicknessMm: numProp(lay, "thickness"),
        material: prop1(lay, "material"),
        hasEpsilon: !!child(lay, "epsilon_r"),
        epsilonR: numProp(lay, "epsilon_r"),
        hasLoss: !!child(lay, "loss_tangent"),
        lossTangent: numProp(lay, "loss_tangent"),
        cuRole: "",
      };
      board.stackup.layers.push(sl);
    }
    board.stackup.copperFinish = prop1(stackup, "copper_finish");
    const dc = child(stackup, "dielectric_constraints");
    if (dc) {
      board.stackup.hasDielectricConstraints = true;
      board.stackup.dielectricConstraints = readYes(stackup, "dielectric_constraints");
    }
  }
}

function transformLocalLine(
  line: KicadLine,
  ox: number,
  oy: number,
  angleDeg: number,
): KicadLine {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const map = (x: number, y: number) => ({
    x: ox + x * c + y * s,
    y: oy - x * s + y * c,
  });
  const a = map(line.x1Mm, line.y1Mm);
  const b = map(line.x2Mm, line.y2Mm);
  return { ...line, x1Mm: a.x, y1Mm: a.y, x2Mm: b.x, y2Mm: b.y };
}

function transformLocalArc(
  arc: KicadArc,
  ox: number,
  oy: number,
  angleDeg: number,
): KicadArc {
  const map = (x: number, y: number) => mapLocalIuMm(x, y, ox, oy, angleDeg);
  const a = map(arc.x1Mm, arc.y1Mm);
  const b = map(arc.x2Mm, arc.y2Mm);
  const ctr = map(arc.cxMm, arc.cyMm);
  const mid =
    arc.mxMm != null && arc.myMm != null ? map(arc.mxMm, arc.myMm) : undefined;
  return {
    ...arc,
    x1Mm: a.x,
    y1Mm: a.y,
    x2Mm: b.x,
    y2Mm: b.y,
    cxMm: ctr.x,
    cyMm: ctr.y,
    mxMm: mid?.x,
    myMm: mid?.y,
  };
}

function transformLocalCircle(
  circle: KicadCircle,
  ox: number,
  oy: number,
  angleDeg: number,
): KicadCircle {
  const ctr = mapLocalIuMm(circle.cxMm, circle.cyMm, ox, oy, angleDeg);
  return {
    ...circle,
    cxMm: ctr.x,
    cyMm: ctr.y,
  };
}

function transformLocalText(
  text: KicadText,
  ox: number,
  oy: number,
  angleDeg: number,
  onBottom = false,
): KicadText {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  // 板文件 `(at … angle)` 对封装文字是绝对角；勿加 place.angleDeg。
  // 未 unlocked 时做 keep_upright，与 PCB_TEXT::GetDrawRotation 一致。
  return {
    ...text,
    xMm: ox + text.xMm * c + text.yMm * s,
    yMm: oy - text.xMm * s + text.yMm * c,
    angleDeg: fpTextDrawAngleDeg(text.angleDeg, !!text.unlocked),
    // 镜像只看文本自身 `(justify mirror)`：底面封装里放在 F.SilkS 且未镜像的
    // 位号（051 R504）Pcbnew 照正向画。
    mirrored: text.mirrored,
  };
}

function transformLocalPoly(
  poly: KicadPoly,
  ox: number,
  oy: number,
  angleDeg: number,
): KicadPoly {
  if (poly.absolute) return poly;
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return {
    ...poly,
    pts: poly.pts.map((p) => {
      const x = ox + p.xMm * c + p.yMm * s;
      const y = oy - p.xMm * s + p.yMm * c;
      if (!p.isArc) return { ...p, xMm: x, yMm: y };
      const cx = ox + (p.cxMm ?? 0) * c + (p.cyMm ?? 0) * s;
      const cy = oy - (p.cxMm ?? 0) * s + (p.cyMm ?? 0) * c;
      return { ...p, xMm: x, yMm: y, cxMm: cx, cyMm: cy };
    }),
  };
}

/**
 * Scan a parsed (kicad_pcb …) root into KicadBoard (KiCad coordinates, Y-down).
 */
export function scanKicadBoard(root: KicadNode, sourcePath = ""): KicadBoard {
  if (head(root) !== "kicad_pcb") {
    throw new Error("root is not kicad_pcb");
  }
  const board = emptyBoard();
  board.sourcePath = sourcePath;
  board.version = numProp(root, "version");
  const layers = child(root, "layers");
  if (layers) {
    board.copperLayerNames = readCopperLayerNames(layers);
    board.copperCount = countCopper(layers);
  }

  for (const net of children(root, "net")) {
    // 旧式 `(net N "name")`；KiCad 10 可只写 `(net "/GND")`。
    const parsed = readNet(net);
    if (!parsed.netName.trim() && parsed.netId === 0) continue;
    board.nets.push({ id: parsed.netId, name: parsed.netName });
  }

  for (const seg of children(root, "segment")) {
    const s = readXy(seg, "start");
    const e = readXy(seg, "end");
    if (!s || !e) continue;
    const segNet = (() => {
      const n = child(seg, "net");
      return n ? readNet(n) : { netId: 0, netName: "" };
    })();
    const widthMm = readStrokeWidth(seg, 0.25) || numProp(seg, "width", 0.25);
    const solderMaskMarginMm = numProp(seg, "solder_mask_margin", 0);
    for (const layer of readLayerList(seg)) {
      board.segments.push({
        x1Mm: s.x,
        y1Mm: s.y,
        x2Mm: e.x,
        y2Mm: e.y,
        widthMm,
        layer,
        netId: segNet.netId,
        netName: segNet.netName,
        isArc: false,
        cxMm: 0,
        cyMm: 0,
        radiusMm: 0,
        clockwise: false,
        solderMaskMarginMm,
      });
    }
  }

  for (const arcNode of children(root, "arc")) {
    // track arc
    const a = parseArcNode(arcNode);
    if (!a) continue;
    const arcNet = (() => {
      const n = child(arcNode, "net");
      return n ? readNet(n) : { netId: 0, netName: "" };
    })();
    const widthMm =
      readStrokeWidth(arcNode, 0.25) || numProp(arcNode, "width", 0.25);
    const solderMaskMarginMm = numProp(arcNode, "solder_mask_margin", 0);
    for (const layer of readLayerList(arcNode)) {
      board.segments.push({
        x1Mm: a.x1Mm,
        y1Mm: a.y1Mm,
        x2Mm: a.x2Mm,
        y2Mm: a.y2Mm,
        widthMm,
        layer,
        netId: arcNet.netId,
        netName: arcNet.netName,
        isArc: true,
        cxMm: a.cxMm,
        cyMm: a.cyMm,
        radiusMm: a.radiusMm,
        clockwise: a.clockwise,
        mxMm: a.mxMm,
        myMm: a.myMm,
        solderMaskMarginMm,
      });
    }
  }

  for (const via of children(root, "via")) {
    const at = readAt(via);
    if (!at) continue;
    const layersN = child(via, "layers");
    const viaNet = (() => {
      const n = child(via, "net");
      return n ? readNet(n) : { netId: 0, netName: "" };
    })();
    const item: KicadVia = {
      xMm: at.x,
      yMm: at.y,
      sizeMm: numProp(via, "size", 0.5),
      drillMm: numProp(via, "drill", 0.3),
      layerFrom: layersN ? atomAt(layersN, 1) : "F.Cu",
      layerTo: layersN ? atomAt(layersN, 2) : "B.Cu",
      netId: viaNet.netId,
      netName: viaNet.netName,
      isMicro: false,
      isFree: false,
      removeUnusedLayers: false,
      keepEndLayers: true,
      zoneLayerConnections: [],
      hasTenting: false,
      tentFront: false,
      tentBack: false,
    };
    const micro = prop1(via, "microvia").toLowerCase();
    const viaType = prop1(via, "via_type").toLowerCase();
    let bareMicro = false;
    let bareFree = false;
    for (const k of via.kids) {
      if ((!k.isList && k.atom.toLowerCase() === "micro") || (k.isList && head(k) === "micro")) {
        bareMicro = true;
      }
      if ((!k.isList && k.atom.toLowerCase() === "free") || (k.isList && head(k) === "free")) {
        bareFree = true;
      }
    }
    item.isMicro =
      bareMicro || micro === "yes" || micro === "true" || viaType === "micro";
    const free = prop1(via, "free").toLowerCase();
    item.isFree = bareFree || free === "yes" || free === "true";
    // 与 pad 同口径：裸 `(remove_unused_layers)` 即为启用。
    item.removeUnusedLayers = readYes(via, "remove_unused_layers");
    if (item.removeUnusedLayers) {
      // 与焊盘同口径：缺 keep_end_layers 节点时 KiCad 保持 REMOVE_ALL。
      const keepNode = child(via, "keep_end_layers");
      if (!keepNode) {
        item.keepEndLayers = false;
      } else {
        const ke = atomAt(keepNode, 1).toLowerCase();
        item.keepEndLayers = !(ke === "no" || ke === "false");
      }
      const zlc = child(via, "zone_layer_connections");
      if (zlc) {
        for (let i = 1; i < zlc.kids.length; i++) {
          const n = atomAt(zlc, i).trim();
          if (n) item.zoneLayerConnections.push(n);
        }
      }
    }
    // 单孔 `(tenting …)` 显式 yes/no 覆盖板级；`none` 继承板级（非开窗）。
    const viaTent = parseKicadTentingSides(child(via, "tenting"), { forVia: true });
    if (viaTent) {
      item.hasTenting = true;
      item.tentFront = viaTent.front;
      item.tentBack = viaTent.back;
    }
    board.vias.push(item);
  }

  // 板级直线：含 Edge.Cuts 与普通绘图；虚线 type 写入 strokeType。
  // `(layers A B…)` 一层一条（同走线；0060/0599 Cu+Mask 图元）。
  for (const gr of children(root, "gr_line")) {
    const s = readXy(gr, "start");
    const e = readXy(gr, "end");
    if (!s || !e) continue;
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : [""];
    const widthMm = readStrokeWidth(gr, 0.15);
    const strokeType = readStrokeType(gr);
    for (const layer of resolved) {
      board.graphics.push({
        x1Mm: s.x,
        y1Mm: s.y,
        x2Mm: e.x,
        y2Mm: e.y,
        widthMm,
        strokeType,
        layer,
        ownerRef: "",
      });
    }
  }
  // gr_curve：三次贝塞尔，按 KiCad Gerber 默认弦高 10nm 离散（原固定 12 段过稀）。
  // 034/0635/0695 丝印 logo 大量 gr_curve；漏解析或过稀会少面积。
  for (const gr of children(root, "gr_curve")) {
    const ctrl = readPts(gr);
    if (ctrl.length < 4) continue;
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : [""];
    const widthMm = readStrokeWidth(gr, 0.15);
    for (const layer of resolved) {
      pushCubicCurveLines(board, ctrl, widthMm, layer, "");
    }
  }
  for (const gr of children(root, "gr_arc")) {
    const a = parseArcNode(gr);
    if (!a) continue;
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : [""];
    for (const layer of resolved) {
      board.arcs.push({ ...a, layer });
    }
  }
  for (const gr of children(root, "gr_circle")) {
    const c = parseCircleNode(gr);
    if (!c) continue;
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : [""];
    for (const layer of resolved) {
      board.circles.push({ ...c, layer });
    }
  }
  // PCB_TARGET：Pcbnew PlotPcbTarget = 圆 + 十字。plus：r=size/3、臂 ±size/2；
  // x：r=size/2、斜臂 ±size/2（013 Edge 漏画 ≈1.48 mm²）。
  for (const gr of children(root, "target")) {
    const at = readXy(gr, "at");
    const size = numReal(prop1(gr, "size"));
    if (!at || !(size > 0)) continue;
    const layer = readLayer(gr) || prop1(gr, "layer");
    const widthMm = numReal(prop1(gr, "width")) || readStrokeWidth(gr, 0.15);
    const isX = atomAt(gr, 1) === "x";
    const half = size / 2;
    board.circles.push({
      cxMm: at.x,
      cyMm: at.y,
      radiusMm: isX ? half : size / 3,
      widthMm,
      filled: false,
      layer,
      ownerRef: "",
    });
    const arms = isX
      ? [[half, half, -half, -half], [half, -half, -half, half]]
      : [[-half, 0, half, 0], [0, -half, 0, half]];
    for (const [ax, ay, bx, by] of arms) {
      board.graphics.push({
        x1Mm: at.x + ax,
        y1Mm: at.y + ay,
        x2Mm: at.x + bx,
        y2Mm: at.y + by,
        widthMm,
        layer,
        ownerRef: "",
      });
    }
  }
  // gr_poly / gr_rect：四点矩形亦入 polys，便于与 fp_rect 共用描边/虚线展开。
  // 023 B Silk 虚线框即 gr_rect+(type dash)；fill no + width>0 只描边不铺铜。
  // `(layers A B…)` 一层一条（0969/0599 Cu+Mask）。
  for (const gr of children(root, "gr_poly")) {
    const pts = readPts(gr);
    if (pts.length < 3) continue;
    // 老格式板级 gr_poly 可缺 (fill)：与 fp_poly 同，KiCad 老语义默认填充
    //（0635 F Silk 金标 G36=2；显式 (fill no) 才不填）。
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : [""];
    const base = {
      pts,
      widthMm: readStrokeWidth(gr, 0.12),
      strokeType: readStrokeType(gr),
      filled: child(gr, "fill") ? readFilled(gr) : true,
      ownerRef: "",
    };
    for (const layer of resolved) {
      board.polys.push({ ...base, pts: clonePts(base.pts), layer });
    }
  }
  for (const gr of children(root, "gr_rect")) {
    const s = readXy(gr, "start");
    const e = readXy(gr, "end");
    if (!s || !e) continue;
    // 角序与圆角弧见 roundedRectStrokePts；丝印写出阶段再规范 AA 直角框。
    const rr = numReal(prop1(gr, "radius"), 0);
    const layers = readLayerList(gr);
    const resolved = layers.length ? layers : [""];
    const base = {
      pts: roundedRectStrokePts(s.x, s.y, e.x, e.y, rr),
      widthMm: readStrokeWidth(gr, 0.12),
      strokeType: readStrokeType(gr),
      filled: readFilled(gr),
      ownerRef: "",
      fromRect: true as const,
    };
    for (const layer of resolved) {
      board.polys.push({ ...base, pts: clonePts(base.pts), layer });
    }
  }
  // dimension：嵌套 gr_text 不在根上；须先展开几何+文字（0009/0835 Edge）。
  for (const dim of children(root, "dimension")) {
    const typeNode = child(dim, "type");
    const kind = (typeNode ? atomAt(typeNode, 1) : "aligned").toLowerCase();
    if (!typeNode && /^[0-9.+-]/.test(atomAt(dim, 1))) {
      pushLegacyDimension(board, dim);
    } else if (kind === "aligned" || kind === "") {
      pushAlignedDimension(board, dim);
    } else if (kind === "orthogonal") {
      pushOrthogonalDimension(board, dim);
    }
    // radial/center/leader：后续按 Pcbnew 几何补。
  }
  for (const gr of children(root, "gr_text")) {
    const t = parseTextNode(gr, "", false);
    if (t) {
      board.texts.push(t);
      appendTextRenderCache(board, gr, t, false);
    }
  }
  for (const gr of children(root, "gr_text_box")) {
    const t = parseTextNode(gr, "", false);
    if (t) {
      board.texts.push(t);
      // 与 gr_text 相同：源内 render_cache 字形轮廓入 polys → area_figure。
      // 仅标 hasRenderCache 而不挂多边形时，导出会跳过 addText → Mask/Silk 缺字
      //（0975 F.Mask「PD240W」text_box；全库 ~10 板 text_box+cache）。
      appendTextRenderCache(board, gr, t);
    }
    const start = readXy(gr, "start");
    const end = readXy(gr, "end");
    // PCB_TEXTBOX 边框：显式 `(border yes|no)`；无 token 时按文件版本兼容
    // （sexpr parser：version < 20230825 → stroke.GetWidth() >= 0；否则构造默认 true）。
    // 0760 无 stroke → 旧规则不画框；0625 有 stroke 0.05 → 画 Edge 框。
    const borderTok = child(gr, "border");
    let borderOn = false;
    if (borderTok) {
      borderOn = readYes(gr, "border");
    } else if (board.version > 0 && board.version < 20230825) {
      borderOn = readWidth(gr, -1) >= 0;
    } else {
      borderOn = true;
    }
    const widthMm = readWidth(gr, 0);
    if (start && end && borderOn && widthMm > 0) {
      const layer = readLayer(gr) || prop1(gr, "layer");
      const pts = [start, { x: end.x, y: start.y }, end, { x: start.x, y: end.y }, start];
      for (let i = 0; i < 4; i++) {
        board.graphics.push({
          x1Mm: pts[i].x, y1Mm: pts[i].y,
          x2Mm: pts[i + 1].x, y2Mm: pts[i + 1].y,
          widthMm,
          // 文本框 (stroke (type dash)) 与 gr_rect 共用虚线展开，避免整圈实线。
          strokeType: readStrokeType(gr),
          layer, ownerRef: "",
        });
      }
    }
  }

  // 板级 `(table …)`：单元格文字（PCB_TABLECELL = 文本框，无自带边框）+ 表格边框/分隔线
  // （PCB_TABLE::DrawBorders：external / header / rows / cols）。
  for (const table of children(root, "table")) {
    appendKicadTable(board, table);
  }

  // 板级 barcode：PlotBarCode 只看层掩码，`(hide yes)` 仍画符号。
  appendKicadBarcodes(board, root, "");

  // footprints (and legacy modules)
  const fps = [
    ...children(root, "footprint"),
    ...children(root, "module"),
  ];
  for (const fpNode of fps) {
    const fp = parseFootprint(fpNode);
    if (!fp) continue;
    board.footprints.push(fp);
    // fp graphics are in local coords — convert to board coords now
    const beforeG = board.graphics.length;
    const beforeA = board.arcs.length;
    const beforeC = board.circles.length;
    const beforeP = board.polys.length;
    const beforeT = board.texts.length;
    addFpGraphics(board, fpNode, fp.refdes);
    for (let i = beforeG; i < board.graphics.length; i++) {
      board.graphics[i] = transformLocalLine(
        board.graphics[i],
        fp.xMm,
        fp.yMm,
        fp.angleDeg,
      );
    }
    for (let i = beforeA; i < board.arcs.length; i++) {
      board.arcs[i] = transformLocalArc(
        board.arcs[i],
        fp.xMm,
        fp.yMm,
        fp.angleDeg,
      );
    }
    for (let i = beforeC; i < board.circles.length; i++) {
      board.circles[i] = transformLocalCircle(
        board.circles[i],
        fp.xMm,
        fp.yMm,
        fp.angleDeg,
      );
    }
    for (let i = beforeP; i < board.polys.length; i++) {
      board.polys[i] = transformLocalPoly(
        board.polys[i],
        fp.xMm,
        fp.yMm,
        fp.angleDeg,
      );
    }
    for (let i = beforeT; i < board.texts.length; i++) {
      board.texts[i] = transformLocalText(
        board.texts[i],
        fp.xMm,
        fp.yMm,
        fp.angleDeg,
        fp.onBottom,
      );
    }
    // barcode 在板坐标生成（含背面镜像），勿再走局部 poly 变换。
    appendKicadBarcodes(board, fpNode, fp.refdes, {
      xMm: fp.xMm,
      yMm: fp.yMm,
      angleDeg: fp.angleDeg,
    });
  }

  for (const z of children(root, "zone")) {
    board.zones.push(parseZone(z, board.version));
  }
  for (const nc of children(root, "net_class")) {
    board.netClasses.push(parseNetClass(nc));
  }
  const setup = child(root, "setup");
  if (setup) parseSetup(setup, board);

  const paper = child(root, "paper");
  if (paper) {
    board.sheet.paperName = atomAt(paper, 1) || "A4";
    for (let i = 2; i < paper.kids.length; i++) {
      if (atomAt(paper, i) === "portrait") board.sheet.landscape = false;
    }
  }
  const tb = child(root, "title_block");
  if (tb) {
    board.sheet.title = prop1(tb, "title");
    board.sheet.date = prop1(tb, "date");
    board.sheet.revision = prop1(tb, "rev");
    board.sheet.company = prop1(tb, "company");
    for (const c of children(tb, "comment")) {
      board.sheet.comments.push(atomAt(c, 2) || atomAt(c, 1));
    }
  }
  // 板级文本变量：041 的 F.Mask 标题用 ${COMPANY}/${CREATION_DATE}，值在 property 上。
  board.sheet.textVars = {};
  for (const prop of children(root, "property")) {
    const name = atomAt(prop, 1);
    if (!name || child(prop, "at")) continue;
    board.sheet.textVars[name] = atomAt(prop, 2);
  }
  // ${COMPANY} 等在导入时替换，写出只使用展开后的正文。
  expandImportedBoardText(board);
  // 封装文字已变换到板坐标后再做 knockout hull（cache 本身已是绝对坐标）。
  applyKnockoutRenderCaches(board);
  // 板坐标齐后按 Pcbnew Gerber 出图重建弧端点与圆半径（0369 Edge）。
  applyKicadGerberPlotGeometry(board);

  return board;
}

/** 封装已落到板坐标后，按 KiCad 10 ThickArc/ThickCircle 量子化。 */
function applyKicadGerberPlotGeometry(board: KicadBoard): void {
  for (const arc of board.arcs) {
    if (arc.fullCircle) continue;
    const plotted = plotKicadArcMm(
      arc.x1Mm,
      arc.y1Mm,
      arc.x2Mm,
      arc.y2Mm,
      arc.cxMm,
      arc.cyMm,
      arc.mxMm != null && arc.myMm != null
        ? { xMm: arc.mxMm, yMm: arc.myMm }
        : undefined,
    );
    if (!plotted) continue;
    arc.x1Mm = plotted.x1Mm;
    arc.y1Mm = plotted.y1Mm;
    arc.x2Mm = plotted.x2Mm;
    arc.y2Mm = plotted.y2Mm;
    arc.cxMm = plotted.cxMm;
    arc.cyMm = plotted.cyMm;
    arc.radiusMm = plotted.radiusMm;
  }
  for (const circle of board.circles) {
    const plotted = plotKicadCircleMm(circle.cxMm, circle.cyMm, circle.radiusMm);
    circle.cxMm = plotted.cxMm;
    circle.cyMm = plotted.cyMm;
    circle.radiusMm = plotted.radiusMm;
  }
}

export function loadKicadBoardFile(filePath: string): KicadBoard {
  const text = fs.readFileSync(filePath, "utf8");
  const root = parseKicadSexpr(text);
  return scanKicadBoard(root, filePath);
}
