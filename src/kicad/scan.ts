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
 * - setup.plotReference / plotValue 控制位号与 Value 是否落丝印（与 V5 一致）。
 * - setup.plotParams：完整 pcbplotparams（精度/aux/subtractmask/min_width…）入库。
 * - copperCount 由 stackup / layers 推断，供层 ID 映射；缺省至少双层。
 * - 本文件体量较大：新增描边语义优先落 scanUtil / write/strokeDash / pcbPlotParams。
 * - 修改本文件后请保持注释行占比 ≥5%（仓库硬性约定）。
 * - 双路径回归入口：temp-samples/Kicad_400/_dual_work/run_timed_batch.py。
 * - 文本粗细：缺 thickness 勿填 0.15；`(bold yes)` 须识别（见 parseTextNode）。
 * - knockout 多行整块写入在 write/graphics，本文件只置 knockout 标志。
 */
import fs from "fs";
import { KicadNode, atomAt, child, children, head, parseKicadSexpr } from "./sexp";
import { parseKicadPcbPlotParams, parseKicadTentingSides } from "./pcbPlotParams";
import { expandImportedBoardText } from "./boardText";
import { readZoneThermal } from "./zoneRules";
import {
  numReal, readAt, readLayer, readNet, readNetId,
  readNetName, readPts, readStrokeType, readStrokeWidth, readXy,
  readYes, roundedRectStrokePts,
} from "./scanUtil";
import {
  KicadArc, KicadBoard, KicadCircle, KicadLine, KicadNetClass,
  KicadPoly, KicadSeg, KicadStackLayer, KicadText, KicadVia,
  KicadZone, emptyBoard,
} from "./types";
import {
  pushCubicCurveLines, prop1, numProp, readCopperLayerNames, countCopper,
  parseArcNode, readFilled, parseCircleNode, fpTextDrawAngleDeg, parseTextNode,
  appendTextRenderCache, parseFootprint, addFpGraphics,
} from "./scanGraphics";

function parseZone(node: KicadNode): KicadZone {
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
  const fills = [];
  for (const fp of children(node, "filled_polygon")) {
    fills.push({
      layer: prop1(fp, "layer"),
      pts: readPts(fp),
    });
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
    rules: { ...rules, ...readZoneThermal(node) },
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
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const map = (x: number, y: number) => ({
    x: ox + x * c + y * s,
    y: oy - x * s + y * c,
  });
  const a = map(arc.x1Mm, arc.y1Mm);
  const b = map(arc.x2Mm, arc.y2Mm);
  const ctr = map(arc.cxMm, arc.cyMm);
  return {
    ...arc,
    x1Mm: a.x,
    y1Mm: a.y,
    x2Mm: b.x,
    y2Mm: b.y,
    cxMm: ctr.x,
    cyMm: ctr.y,
  };
}

function transformLocalCircle(
  circle: KicadCircle,
  ox: number,
  oy: number,
  angleDeg: number,
): KicadCircle {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return {
    ...circle,
    cxMm: ox + circle.cxMm * c + circle.cyMm * s,
    cyMm: oy - circle.cxMm * s + circle.cyMm * c,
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
    board.segments.push({
      x1Mm: s.x,
      y1Mm: s.y,
      x2Mm: e.x,
      y2Mm: e.y,
      widthMm: readStrokeWidth(seg, 0.25) || numProp(seg, "width", 0.25),
      layer: prop1(seg, "layer"),
      netId: segNet.netId,
      netName: segNet.netName,
      isArc: false,
      cxMm: 0,
      cyMm: 0,
      radiusMm: 0,
      clockwise: false,
    });
  }

  for (const arcNode of children(root, "arc")) {
    // track arc
    const a = parseArcNode(arcNode);
    if (!a) continue;
    const arcNet = (() => {
      const n = child(arcNode, "net");
      return n ? readNet(n) : { netId: 0, netName: "" };
    })();
    const item: KicadSeg = {
      x1Mm: a.x1Mm,
      y1Mm: a.y1Mm,
      x2Mm: a.x2Mm,
      y2Mm: a.y2Mm,
      widthMm: readStrokeWidth(arcNode, 0.25) || numProp(arcNode, "width", 0.25),
      layer: prop1(arcNode, "layer"),
      netId: arcNet.netId,
      netName: arcNet.netName,
      isArc: true,
      cxMm: a.cxMm,
      cyMm: a.cyMm,
      radiusMm: a.radiusMm,
      clockwise: a.clockwise,
    };
    board.segments.push(item);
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
    const ru = prop1(via, "remove_unused_layers").toLowerCase();
    item.removeUnusedLayers = ru === "yes" || ru === "true";
    if (item.removeUnusedLayers) {
      const ke = prop1(via, "keep_end_layers").toLowerCase();
      item.keepEndLayers = !(ke === "no" || ke === "false");
      const zlc = child(via, "zone_layer_connections");
      if (zlc) {
        for (let i = 1; i < zlc.kids.length; i++) {
          const n = atomAt(zlc, i).trim();
          if (n) item.zoneLayerConnections.push(n);
        }
      }
    }
    // 单孔 `(tenting …)` 覆盖板级默认（KiCad 9+）。
    const viaTent = parseKicadTentingSides(child(via, "tenting"));
    if (viaTent) {
      item.hasTenting = true;
      item.tentFront = viaTent.front;
      item.tentBack = viaTent.back;
    }
    board.vias.push(item);
  }

  // 板级直线：含 Edge.Cuts 与普通绘图；虚线 type 写入 strokeType。
  for (const gr of children(root, "gr_line")) {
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
      ownerRef: "",
    });
  }
  // gr_curve：三次贝塞尔，按 KiCad Gerber 默认弦高 10nm 离散（原固定 12 段过稀）。
  // 034/0635/0695 丝印 logo 大量 gr_curve；漏解析或过稀会少面积。
  for (const gr of children(root, "gr_curve")) {
    const ctrl = readPts(gr);
    if (ctrl.length < 4) continue;
    pushCubicCurveLines(
      board,
      ctrl,
      readStrokeWidth(gr, 0.15),
      readLayer(gr) || prop1(gr, "layer"),
      "",
    );
  }
  for (const gr of children(root, "gr_arc")) {
    const a = parseArcNode(gr);
    if (a) board.arcs.push(a);
  }
  for (const gr of children(root, "gr_circle")) {
    const c = parseCircleNode(gr);
    if (c) board.circles.push(c);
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
  for (const gr of children(root, "gr_poly")) {
    const pts = readPts(gr);
    if (pts.length < 3) continue;
    // 老格式板级 gr_poly 可缺 (fill)：与 fp_poly 同，KiCad 老语义默认填充
    //（0635 F Silk 金标 G36=2；显式 (fill no) 才不填）。
    board.polys.push({
      pts,
      widthMm: readStrokeWidth(gr, 0.12),
      strokeType: readStrokeType(gr),
      filled: child(gr, "fill") ? readFilled(gr) : true,
      layer: readLayer(gr) || prop1(gr, "layer"),
      ownerRef: "",
    });
  }
  for (const gr of children(root, "gr_rect")) {
    const s = readXy(gr, "start");
    const e = readXy(gr, "end");
    if (!s || !e) continue;
    // 角序与圆角弧见 roundedRectStrokePts；丝印写出阶段再规范 AA 直角框。
    const rr = numReal(prop1(gr, "radius"), 0);
    board.polys.push({
      pts: roundedRectStrokePts(s.x, s.y, e.x, e.y, rr),
      widthMm: readStrokeWidth(gr, 0.12),
      strokeType: readStrokeType(gr),
      filled: readFilled(gr),
      layer: readLayer(gr) || prop1(gr, "layer"),
      ownerRef: "",
      fromRect: true,
    });
  }
  for (const gr of children(root, "gr_text")) {
    const t = parseTextNode(gr, "", false);
    if (t) {
      board.texts.push(t);
      appendTextRenderCache(board, gr, t);
    }
  }
  for (const gr of children(root, "gr_text_box")) {
    const t = parseTextNode(gr, "", false);
    if (t) board.texts.push(t);
    const border = child(gr, "border");
    const start = readXy(gr, "start");
    const end = readXy(gr, "end");
    if (start && end && (!border || readYes(gr, "border"))) {
      const layer = readLayer(gr) || prop1(gr, "layer");
      const widthMm = readStrokeWidth(gr, 0.15);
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
  }

  for (const z of children(root, "zone")) {
    board.zones.push(parseZone(z));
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

  return board;
}

export function loadKicadBoardFile(filePath: string): KicadBoard {
  const text = fs.readFileSync(filePath, "utf8");
  const root = parseKicadSexpr(text);
  return scanKicadBoard(root, filePath);
}
