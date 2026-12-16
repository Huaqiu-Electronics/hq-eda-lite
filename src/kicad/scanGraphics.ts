/** 板级图元、文本与封装共用的扫描方法，坐标仍为 KiCad 毫米。 */
import { KicadNode, atomAt, child, children, head } from "./sexp";
import {
  arcFromSME, layerHasKnockout, numInt, numReal, parseArc,
  propertyValue, readAt, readLayer, readNetId, readNetName,
  collectCustomPrimitiveRings, readPts, readStrokeType, readStrokeWidth, readXy,
  readYes, roundedRectStrokePts, textBoxAnchorMm,
} from "./scanUtil";
import { chamferedRectPts, mergeCustomPadOutline } from "./customPadUnion";
import { cubicBezierPolylineMaxError } from "../geometry/bezier";
import { KicadArc, KicadBoard, KicadCircle, KicadFp, KicadFpModel, KicadPad, KicadText } from "./types";
/** `gr_curve` / `fp_curve` 控制点 → graphics 折线段（KiCad Gerber 弦高 10nm）。 */
export function pushCubicCurveLines(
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
    });
  }
}

export function prop1(node: KicadNode, name: string): string {
  const c = child(node, name);
  return c ? atomAt(c, 1) : "";
}

export function numProp(node: KicadNode, name: string, fallback = 0): number {
  const v = Number(prop1(node, name));
  return Number.isFinite(v) ? v : fallback;
}

/**
 * 从 `(layers …)` 抽出物理序铜名（与 Gerber L 序一致）。
 * 格式：`(N "Name" signal|power|mixed|jumper)` 或旧式 `(N Name signal)`。
 */
export function readCopperLayerNames(layers: KicadNode): string[] {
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

export function countCopper(layers: KicadNode): number {
  return Math.max(2, readCopperLayerNames(layers).length || 2);
}

export function parseArcNode(node: KicadNode): KicadArc | null {
  const parsed = parseArc(node) || arcFromSME(node);
  if (!parsed) return null;
  return {
    ...parsed,
    widthMm: readStrokeWidth(node, 0.15),
    layer: readLayer(node) || prop1(node, "layer"),
    ownerRef: parsed.ownerRef || "",
  };
}

export function readFilled(node: KicadNode): boolean {
  const fill = child(node, "fill");
  return (
    !!fill &&
    (atomAt(fill, 1) === "yes" ||
      atomAt(fill, 1) === "solid" ||
      atomAt(fill, 1) === "true")
  );
}

export function parseCircleNode(node: KicadNode): KicadCircle | null {
  const center = readXy(node, "center");
  const end = readXy(node, "end");
  if (!center || !end) return null;
  return {
    cxMm: center.x,
    cyMm: center.y,
    radiusMm: Math.hypot(end.x - center.x, end.y - center.y),
    widthMm: readStrokeWidth(node, 0.15),
    filled: readFilled(node),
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

export function fpTextDrawAngleDeg(fileAngleDeg: number, unlocked: boolean): number {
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

export function parseTextNode(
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
  } else if (kind === "gr_text" || kind === "gr_text_box") {
    text = grTextPayload(node);
  } else if (kind === "property") {
    text = atomAt(node, 2);
    const key = atomAt(node, 1);
    isDesignator = key === "Reference";
    isValue = key === "Value";
  } else {
    return null;
  }
  if (!text.trim()) return null;
  let at = readAt(node);
  // 文本框先记下对角与边距，对齐读完后再落到对应内角。
  let boxCorners: {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    marginL: number;
    marginT: number;
    marginR: number;
    marginB: number;
    borderInset: number;
  } | null = null;
  if (!at && kind === "gr_text_box") {
    const start = readXy(node, "start");
    const end = readXy(node, "end");
    const margins = child(node, "margins");
    if (start && end) {
      boxCorners = {
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        marginL: margins ? numReal(atomAt(margins, 1)) : 0,
        marginT: margins ? numReal(atomAt(margins, 2)) : 0,
        marginR: margins ? numReal(atomAt(margins, 3)) : 0,
        marginB: margins ? numReal(atomAt(margins, 4)) : 0,
        borderInset: readStrokeWidth(node, 0) * 0.5,
      };
      at = { x: start.x, y: start.y, angle: 0 };
    }
  }
  if (!at) return null;
  const effects = child(node, "effects");
  const font = effects ? child(effects, "font") : null;
  const size = font ? child(font, "size") : null;
  const height = size ? numReal(atomAt(size, 1), 1) : 1;
  const charWidth = size ? numReal(atomAt(size, 2), height) : height;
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
  if (kind === "gr_text_box" && !justify) {
    textAlign = "left";
    textBaseline = "top";
  }
  if (boxCorners) {
    const anchor = textBoxAnchorMm(
      boxCorners.x1,
      boxCorners.y1,
      boxCorners.x2,
      boxCorners.y2,
      boxCorners.marginL,
      boxCorners.marginT,
      boxCorners.marginR,
      boxCorners.marginB,
      textAlign,
      textBaseline,
      boxCorners.borderInset,
    );
    at = { x: anchor.x, y: anchor.y, angle: at.angle };
  }
  const mirrored =
    !!justify &&
    justify.kids.some((k) => !k.isList && k.atom.toLowerCase() === "mirror");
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
    isTextBox: kind === "gr_text_box",
  };
}

export function appendTextRenderCache(
  board: KicadBoard,
  node: KicadNode,
  text: KicadText,
): void {
  const cache = child(node, "render_cache");
  if (!cache) return;
  for (const polygon of children(cache, "polygon")) {
    const pts = readPts(polygon);
    if (pts.length < 3) continue;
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
  const sizeY = size ? numReal(atomAt(size, 2)) : sizeX;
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

  const zoneConnectRaw = prop1(node, "zone_connect");
  const zoneConnect =
    zoneConnectRaw === "" ? -1 : Number(zoneConnectRaw);
  const thermalGap = child(node, "thermal_gap");
  const thermalWidth = child(node, "thermal_width");
  const smm = child(node, "solder_mask_margin");
  const spm = child(node, "solder_paste_margin");
  const spr = child(node, "solder_paste_margin_ratio") || child(node, "solder_paste_ratio");
  const ru = prop1(node, "remove_unused_layers").toLowerCase();
  const removeUnusedLayers = ru === "yes" || ru === "true";
  let keepEndLayers = true;
  const zoneLayerConnections: string[] = [];
  if (removeUnusedLayers) {
    const ke = prop1(node, "keep_end_layers").toLowerCase();
    keepEndLayers = !(ke === "no" || ke === "false");
    const zlc = child(node, "zone_layer_connections");
    if (zlc) {
      for (let i = 1; i < zlc.kids.length; i++) {
        const n = atomAt(zlc, i).trim();
        if (n) zoneLayerConnections.push(n);
      }
    }
  }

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

export function parseFootprint(node: KicadNode): KicadFp | null {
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
export function addFpGraphics(board: KicadBoard, fp: KicadNode, ownerRef: string) {
  for (const gr of children(fp, "fp_line")) {
    const s = readXy(gr, "start");
    const e = readXy(gr, "end");
    if (!s || !e) continue;
    board.graphics.push({
      x1Mm: s.x,
      y1Mm: s.y,
      x2Mm: e.x,
      y2Mm: e.y,
      widthMm: readStrokeWidth(gr, 0.15),
      strokeType: readStrokeType(gr),
      layer: readLayer(gr) || prop1(gr, "layer"),
      ownerRef,
    });
  }
  for (const gr of children(fp, "fp_arc")) {
    const a = parseArcNode(gr);
    if (a) {
      a.ownerRef = ownerRef;
      board.arcs.push(a);
    }
  }
  for (const gr of children(fp, "fp_circle")) {
    const c = parseCircleNode(gr);
    if (c) {
      c.ownerRef = ownerRef;
      board.circles.push(c);
    }
  }
  // fp_curve：与 gr_curve 同，KiCad Gerber 弦高 10nm；缺层默认 F.SilkS（0546/0817）。
  for (const gr of children(fp, "fp_curve")) {
    const ctrl = readPts(gr);
    if (ctrl.length < 4) continue;
    pushCubicCurveLines(
      board,
      ctrl,
      readStrokeWidth(gr, 0.15),
      readLayer(gr) || prop1(gr, "layer") || "F.SilkS",
      ownerRef,
    );
  }
  for (const gr of children(fp, "fp_poly")) {
    const pts = readPts(gr);
    if (pts.length < 3) continue;
    board.polys.push({
      pts,
      widthMm: readStrokeWidth(gr, 0.12),
      strokeType: readStrokeType(gr),
      // 老格式 LOGO 封装（0518 Mixed Lib:CPM12deg）fp_poly 无 (fill)：
      // KiCad 老语义多边形默认填充（金标 G36 实证）；显式 (fill no) 才不填。
      filled: child(gr, "fill") ? readFilled(gr) : true,
      // 老格式 fp_* 图元可缺 (layer)：KiCad 默认 F.SilkS（0518 金标 F 丝印实证）。
      layer: readLayer(gr) || prop1(gr, "layer") || "F.SilkS",
      ownerRef,
    });
  }
  for (const gr of children(fp, "fp_rect")) {
    const s = readXy(gr, "start");
    const e = readXy(gr, "end");
    if (!s || !e) continue;
    // (radius R)：圆角/胶囊描边；无 radius 仍为直角四边（075 Edge 开槽）。
    const rr = numReal(prop1(gr, "radius"), 0);
    board.polys.push({
      pts: roundedRectStrokePts(s.x, s.y, e.x, e.y, rr),
      widthMm: readStrokeWidth(gr, 0.12),
      strokeType: readStrokeType(gr),
      filled: readFilled(gr),
      layer: readLayer(gr) || prop1(gr, "layer"),
      ownerRef,
      fromRect: true,
    });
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
