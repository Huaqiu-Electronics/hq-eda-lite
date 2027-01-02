import { padFace } from "./padFace";
import { KicadNode, atomAt, child, children, prop1 } from "./sexp";
import { parsePadstack } from "./padstack";
import { numInt, numReal, parseArc, propertyValue, readAt, readLayer, readNetId, readNetName, readWidth, collectCustomPrimitiveRings, readPts, readStrokeType, readStrokeWidth, readXy, readYes, roundedRectStrokePts, trapezoidPadPts } from "./scanUtil";
import { chamferedRectPts, mergeCustomPadOutline } from "./customPadUnion";
import { KicadBoard, KicadFp, KicadFpModel, KicadPad } from "./types";
import { pushCubicCurveLines, readLayerList, clonePts, parseArcNode, readFilled, readHatch, closedShapePaint, polygonPlotWidth, parseCircleNode } from "./scanShapes";
import { isFpGfxLayer, parseTextNode, textPayload } from "./scanText";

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
    ? (padFace(primitives, anchor || "rect", sizeX, sizeY, readWidth, parseArc) ?? mergeCustomPadOutline(
        anchor || "rect",
        sizeX,
        sizeY,
        collectCustomPrimitiveRings(primitives),
        0,
        pasteOnly ? 0.001 : 0,
      )).map((p) => ({ xMm: p.x, yMm: p.y, isArc: false }))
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
      const ring = chamferedRectPts(sizeX, sizeY, ratio, corners, roundRatio, at.angle);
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
  const padstack = padstackNode ? parsePadstack(padstackNode, sizeX, sizeY) : null;

  return {
    number,
    attr: typ,
    shape: outShape,
    polygonFromStandardPad: outShape !== shape || undefined,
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
    hasZoneLayerConnections: !!child(node, "zone_layer_connections"),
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
    // 旧格式非板框多边形省略 fill 时仍为实心。只记录有笔宽的直边轮廓。
    maskStrokes: primitives && !padstackNode ? children(primitives, "gr_poly").flatMap(poly => {
      const widthIu = Math.round(readWidth(poly, 0) * 1e6);
      const fill = prop1(poly, "fill");
      if (widthIu <= 0 || (fill && fill !== "yes")) return [];
      const points = readPts(poly);
      if (points.length < 3 || points.some(p => p.isArc)) return [];
      return [{ widthIu, points }];
    }) : undefined,
    padstackMode: padstack?.mode || "",
    padstackLayers: padstack && Object.keys(padstack.layers).length ? padstack.layers : undefined,
  };
}

function parseModel(node: KicadNode): KicadFpModel {
  const pathRaw = atomAt(node, 1);
  const offset = child(node, "offset") || child(node, "at");
  // KiCad 旧版 model.at 的单位为英寸，model.offset 使用毫米。
  const factor = child(node, "offset") ? 1 : 25.4;
  const xyz = offset ? child(offset, "xyz") : null;
  const scale = child(node, "scale");
  const sxyz = scale ? child(scale, "xyz") : null;
  const rotate = child(node, "rotate");
  const rxyz = rotate ? child(rotate, "xyz") : null;
  return {
    pathRaw,
    offsetXMm: xyz ? factor * numReal(atomAt(xyz, 1)) : 0,
    offsetYMm: xyz ? factor * numReal(atomAt(xyz, 2)) : 0,
    offsetZMm: xyz ? factor * numReal(atomAt(xyz, 3)) : 0,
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
        if (atomAt(t, 1) === "reference") return textPayload(t, 2);
      }
      return "";
    })();
  const value =
    propertyValue(node, "Value") ||
    (() => {
      for (const t of children(node, "fp_text")) {
        if (atomAt(t, 1) === "value") return textPayload(t, 2);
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
      hatch: readHatch(gr),
      filled: child(gr, "fill") ? readFilled(gr) : true,
      ownerRef,
    };
    for (const layer of resolved) {
      if (!isFpGfxLayer(layer)) continue;
      const widthMm = polygonPlotWidth(gr, resolved, layer, base.widthMm, board.setup.solderMaskMarginMm);
      board.polys.push({ ...base, pts: clonePts(base.pts), layer, widthMm });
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
      ...closedShapePaint(gr),
      strokeType: readStrokeType(gr),
      ownerRef,
      fromRect: true as const,
    };
    for (const layer of resolved) {
      if (!isFpGfxLayer(layer)) continue;
      const widthMm = polygonPlotWidth(gr, resolved, layer, base.widthMm, board.setup.solderMaskMarginMm);
      board.polys.push({ ...base, pts: clonePts(base.pts), layer, widthMm });
    }
  }
  for (const t of children(fp, "fp_text")) {
    const text = parseTextNode(t, ownerRef, atomAt(t, 1) === "reference");
    if (!text) continue;
    if (!isFpGfxLayer(text.layer)) continue;
    board.texts.push(text);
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
  }
}
