/**
 * @file scan.ts
 * @brief 将 `.kicad_pcb` S 表达式扫成 KicadBoard（板级/封装几何与 setup）。
 *
 * 描边约定（与 V5 / KiCad Gerber 对齐）：
 * - `(stroke (width …) (type …))`：width 经 readStrokeWidth；type 经 readStrokeType。
 * - type 为 dash/dot/dash_dot/dash_dot_dot 时写入 strokeType，write/graphics 再按
 *   pcbplotparams 的 dashed_line_*_ratio（默认 12/3，correction=1 → mark=11w/gap=4w）
 *   在每条边上独立展开为短实线段（KiCad SH_RECT 不跨角连续图案）。
 *   虚线圆/弧按 STROKE_PARAMS::Stroke(SH_ARC) 从起笔点沿圆周展开。
 * - solid/default/缺省不设 strokeType，闭合描边仍走单条 is_closed graphic_path。
 * - 虚线墨段必须各自独立 path：toGerbv.createPolyline 会把同 path 间隙连成实线。
 *
 * 其它扫描注意：
 * - Edge.Cuts 与普通丝印同表，层过滤在 write 阶段。
 * - gr_curve/fp_curve：按 KiCad Gerber 默认弦高 10nm 离散折线；整圆 gr_arc 保留 fullCircle。
 * - knockout / render_cache / zone filled_polygon 另有专用分支，勿与描边虚线混用。
 * - 板级文字 `gr_text` 在 KiCad 10 解析末尾 `SetVisible(true)` 会清掉文件 cache，出图按字体重建。
 * - 封装文字恢复相对角时 SetTextAngle 同样清除缓存，即使角度没变也要重绘。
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
import { KicadNode, atomAt, child, children, head, parseKicadSexpr, prop1 } from "./sexp";
import { mapLocalIuMm, plotKicadCircleMm } from "./kicadGerberPlot";
import { parseKicadPcbPlotParams, parseKicadTentingSides, resolveKicadViaTenting } from "./pcbPlotParams";
import { expandImportedBoardText } from "./boardText";
import { parseNetClass, parseZone, readCopperLayerNames } from "./scanZoneRules";
import { numReal, readAt, readLayer, readNet, readPts, readStrokeType, readStrokeWidth, readWidth, readXy, readYes, roundedRectStrokePts } from "./scanUtil";
import { applyKnockoutRenderCaches } from "./knockoutCache";
import { appendKicadBarcodes } from "./barcode";
import { KicadArc, KicadBoard, KicadCircle, KicadLine, KicadPoly, KicadStackLayer, KicadText, KicadVia, emptyBoard } from "./types";
import { pushLegacyDimension, pushAlignedDimension, pushOrthogonalDimension } from "./scanDimensions";
import { pushCubicCurveLines, numProp, readLayerList, clonePts, parseArcNode, readFilled, readHatch, closedShapePaint, polygonPlotWidth, parseCircleNode } from "./scanShapes";
import { isFpGfxLayer, fpTextDrawAngleDeg, parseTextNode, appendKicadTable, appendTextRenderCache } from "./scanText";
import { parseFootprint, addFpGraphics } from "./scanFootprints";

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
  const start =
    circle.startXMm != null && circle.startYMm != null
      ? mapLocalIuMm(circle.startXMm, circle.startYMm, ox, oy, angleDeg)
      : undefined;
  return {
    ...circle,
    cxMm: ctr.x,
    cyMm: ctr.y,
    startXMm: start?.x,
    startYMm: start?.y,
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
    // fp_text_box 采用局部角度，随封装旋转，不应用普通标签的自动翻正。
    angleDeg: text.isTextBox ? (text.angleDeg + angleDeg) % 360
      : fpTextDrawAngleDeg(text.angleDeg, !!text.unlocked),
    // 镜像只看文本自身 `(justify mirror)`：底面封装里放在 F.SilkS 且未镜像的
    // 位号（051 R504）Pcbnew 照正向画。
    mirrored: text.mirrored,
  };
}

/** 在板坐标中处理实心铜矩形。圆角和非铜层保留独立的绘制规则。 */
function normalizeCopperRect(poly: KicadPoly, angleDeg: number): KicadPoly {
  if (!poly.fromRect || !poly.filled || poly.pts.length !== 4 || poly.pts[0].isArc ||
      !/\.Cu$/i.test(poly.layer)) return poly;
  // EDA_SHAPE::rotate 将斜放矩形转成多边形，进入单图形非零绕数求并。
  if (angleDeg % 90 !== 0) return { ...poly, fromRect: false };
  const [a, , b] = poly.pts;
  // 直角旋转完成后再规范起止角，首边按 GetRectCorners 从左上角向右。
  return { ...poly, pts: roundedRectStrokePts(Math.min(a.xMm, b.xMm), Math.min(a.yMm, b.yMm),
    Math.max(a.xMm, b.xMm), Math.max(a.yMm, b.yMm), 0) };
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
  return normalizeCopperRect({
    ...poly,
    pts: poly.pts.map((p) => {
      const x = ox + p.xMm * c + p.yMm * s;
      const y = oy - p.xMm * s + p.yMm * c;
      if (!p.isArc) return { ...p, xMm: x, yMm: y };
      const cx = ox + (p.cxMm ?? 0) * c + (p.cyMm ?? 0) * s;
      const cy = oy - (p.cxMm ?? 0) * s + (p.cyMm ?? 0) * c;
      return { ...p, xMm: x, yMm: y, cxMm: cx, cyMm: cy };
    }),
  }, angleDeg);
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
    board.copperCount = Math.max(2, board.copperLayerNames.length);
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

  // 先确定板级盖油，单孔只覆盖源文件明确指定的一面。
  const setup = child(root, "setup");
  if (setup) parseSetup(setup, board);
  const defaults = resolveKicadViaTenting({}, board.setup.plotParams);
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
      drillMm: numProp(via, "drill", 0),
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
        item.hasZoneLayerConnections = true;
        for (let i = 1; i < zlc.kids.length; i++) {
          const n = atomAt(zlc, i).trim();
          if (n) item.zoneLayerConnections.push(n);
        }
      }
    }
    // 单孔 `(tenting …)` 显式 yes/no 覆盖板级；`none` 继承板级（非开窗）。
    const viaTent = parseKicadTentingSides(child(via, "tenting"), { forVia: true, defaults });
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
      hatch: readHatch(gr),
      filled: child(gr, "fill") ? readFilled(gr) : true,
      ownerRef: "",
    };
    for (const layer of resolved) {
      const widthMm = polygonPlotWidth(gr, resolved, layer, base.widthMm, board.setup.solderMaskMarginMm);
      board.polys.push({ ...base, pts: clonePts(base.pts), layer, widthMm });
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
      ...closedShapePaint(gr),
      strokeType: readStrokeType(gr),
      ownerRef: "",
      fromRect: true as const,
    };
    for (const layer of resolved) {
      const widthMm = polygonPlotWidth(gr, resolved, layer, base.widthMm, board.setup.solderMaskMarginMm);
      // 各层单独转换，避免影响共用源矩形的其他层。
      board.polys.push(normalizeCopperRect({ ...base, pts: clonePts(base.pts), layer, widthMm }, 0));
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
    }
  }
  // 板级和封装文本框共用边框规则。局部几何稍后与 fp_line 一起放置。
  const scanTextBox = (gr: KicadNode, ownerRef = "", rotation = 0) => {
    if (readYes(gr, "hide") || (ownerRef && !isFpGfxLayer(readLayer(gr)))) return;
    const t = parseTextNode(gr, ownerRef, false, rotation);
    if (t) {
      board.texts.push(t);
      // 文本框保留有效源缓存，字形轮廓入 polys → area_figure。
      // 仅标 hasRenderCache 而不挂多边形时，导出会跳过 addText → Mask/Silk 缺字
      //（0975 F.Mask「PD240W」text_box；全库 ~10 板 text_box+cache）。
      // KiCad 读入封装框时调用 Rotate/SetTextAngle，原始字形不再有效。
      if (!ownerRef) appendTextRenderCache(board, gr, t);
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
          layer, ownerRef,
        });
      }
    }
  };
  for (const gr of children(root, "gr_text_box")) scanTextBox(gr);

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
    for (const box of children(fpNode, "fp_text_box")) scanTextBox(box, fp.refdes, fp.angleDeg);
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
    // 板文件中的封装 zone 已使用板坐标和实际层范围（含背面封装）。
    // 不走 fp 图形的局部变换，否则会重复旋转、平移或交换禁铺层。
    for (const z of children(fpNode, "zone")) {
      // PlotBoardLayers 只输出板级普通区。封装内仅保留禁布规则，不能把缓存岛当成板级开窗或铜面。
      if (child(z, "keepout")) board.zones.push(parseZone(z, board));
    }
  }

  for (const z of children(root, "zone")) {
    board.zones.push(parseZone(z, board));
  }
  for (const nc of children(root, "net_class")) {
    board.netClasses.push(parseNetClass(nc));
  }
  // PCB_VIA::GetDrillValue 在缺少正钻径时使用所属网络类。旧板直接在板内声明类。
  for (const via of board.vias) {
    if (via.drillMm > 0) continue;
    const name = via.netName || board.nets.find(n => n.id === via.netId && n.id > 0)?.name;
    const assigned = name && board.netClasses.find(c => c.netNames.includes(name));
    const standard = board.netClasses.find(c => c.name === "Default");
    // setup 初始化 Default，显式类属性优先。微孔和普通孔各自使用 KiCad 初始值。
    const field = via.isMicro ? "uvia_drill" : "via_drill";
    const initial = via.isMicro ? 0.1 : 0.3;
    via.drillMm = setup ? numProp(setup, field, initial) || initial : initial;
    for (const cls of [standard, assigned]) {
      if (!cls) continue;
      const drill = via.isMicro ? cls.microDrillMm : cls.viaDrillMm;
      if (drill > 0) via.drillMm = drill;
    }
  }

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
      // COMMENTn 按标题栏的显式编号取值，允许缺号、乱序和空字符串。
      const index = Number(atomAt(c, 1));
      if (!Number.isInteger(index) || index < 1 || index > 9) continue;
      while (board.sheet.comments.length < index) board.sheet.comments.push("");
      board.sheet.comments[index - 1] = atomAt(c, 2);
    }
  }
  // 板级文本变量：041 的 F.Mask 标题用 ${COMPANY}/${CREATION_DATE}，值在 property 上。
  board.sheet.textVars = {};
  for (const prop of children(root, "property")) {
    const name = atomAt(prop, 1);
    if (!name || child(prop, "at")) continue;
    // 内建 CURRENT_DATE 在正文展开时确定，不能由同名旧属性覆盖。
    if (name !== "CURRENT_DATE") board.sheet.textVars[name] = atomAt(prop, 2);
  }
  // ${COMPANY} 等在导入时替换，写出只使用展开后的正文。
  expandImportedBoardText(board);
  // 封装文字已变换到板坐标后再做 knockout hull（cache 本身已是绝对坐标）。
  applyKnockoutRenderCaches(board);
  // 板坐标齐后按 Pcbnew Gerber 出图重建弧端点与圆半径（0369 Edge）。
  applyKicadGerberPlotGeometry(board);

  return board;
}

/** 封装已落到板坐标后，按 KiCad 10 ThickCircle 量子化圆。弧的出图量子化在写入描边时进行。 */
function applyKicadGerberPlotGeometry(board: KicadBoard): void {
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
