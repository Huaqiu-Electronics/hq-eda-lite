import Clipper from "../kicadToVenus/vendor/clipper.cjs";
import { cellInt, cellNum } from "../../orm";
import { altiumTraceArc } from "./gerbvTraces";
import { buildTraceParentLookup } from "../board/copperClearance";
import { conductorLayers, normalizeCopperLayerId } from "../board/layerSpan";
import { viaAntipadDiametersByLayer, viaThermalDiametersByLayer } from "../board/objectViews";
import { pinGeometry } from "../board/pinGeometry";
import type { GerbvImage } from "./gerbvNative";
import {
  chainSegments,
  kicadMaskCirclePoly,
  KICAD_MASK_MAX_ERROR_DBU,
  type SegInput,
} from "./geomSample";
import { createGerbvPadFlash } from "./gerbvPadFlash";
import {
  MM_TO_DBU,
  mm,
  MASK_LAYER_TOP,
  MASK_LAYER_BOTTOM,
  type GerbvDrillLayer,
  solderMaskMinWidthMm,
} from "./gerbvCommon";
import { segFromRow, resolveTraceArcCenter } from "./gerbvShapeGeometry";
import { pointInOrOnRing } from "./gerbvShapeGeometry";
import type { GerbvSession } from "./gerbvSession";
import type { GerbvCopperState } from "./gerbvCopperPours";

export type PinPadGeom = ReturnType<ReturnType<typeof pinGeometry>["projectPin"]>["pads"][number];

/** 准备引脚与过孔共享的 padstack、阻焊及钻孔状态。 */
export function createGerbvPadState(context: GerbvSession & GerbvCopperState) {
  const {
    proj,
    gerbv,
    imageOpts,
    netIdPresent,
    viaOnIslandCopper,
    kicadPlot,
    exportProfile,
    sampleOpts,
    pins,
    fromKicad,
    pourIslandsByLayer,
    holeContains,
  } = context;
  // —— pads ——
  const copperOrder = conductorLayers(proj);
  // 导体层 id 集合：禁布/keepout 不得作为正铜墨水进入 ETCH Gerber。
  const copperIdSet = new Set(
    copperOrder.map((id) => Number(normalizeCopperLayerId(id))).filter((n) => Number.isFinite(n)),
  );
  const isCopperKeepoutPlot = (layerId: number, usage: string, figureType?: number) => {
    if (!copperIdSet.has(layerId)) return false;
    if (figureType === 2) return true;
    return usage.includes("keepout");
  };
  const throughFrom = copperOrder.length ? Number(copperOrder[0]) : 0;
  const throughTo = copperOrder.length
    ? Number(copperOrder[copperOrder.length - 1])
    : 1;
  const drillGroups = new Map<
    string,
    GerbvDrillLayer & { sortA: number; sortB: number }
  >();
  const ensureDrill = (
    key: string,
    name: string,
    fromLayer: number,
    toLayer: number,
    through: boolean,
    plated: boolean,
    sortA: number,
    sortB: number,
  ): GerbvImage => {
    let entry = drillGroups.get(key);
    if (!entry) {
      entry = {
        name,
        fromLayer,
        toLayer,
        through,
        plated,
        image: gerbv.createImage(imageOpts),
        sortA,
        sortB,
      };
      drillGroups.set(key, entry);
    }
    return entry.image;
  };
  function drillForSpan(plated: boolean, span: string[] = copperOrder) {
    const kind = plated ? "pth" : "npth";
    const prefix = plated ? "Drill" : "Drill_NPTH";
    if (span.length === copperOrder.length) {
      return ensureDrill("through:" + kind, prefix + ".TXT", throughFrom, throughTo,
        true, plated, plated ? -2 : -1, -1);
    }
    const from = span[0];
    const to = span[span.length - 1];
    return ensureDrill(`span:${from}-${to}:${kind}`, `${prefix}_L${from}-L${to}.TXT`,
      Number(from), Number(to), false, plated, copperOrder.indexOf(from), copperOrder.indexOf(to));
  }

  // AntiPad (pad_use_type=3) for plane CLEAR — pins and vias share padstack_def.
  const viaLayerAntipads = viaAntipadDiametersByLayer(proj);
  // Thermal (pad_use_type=4, slot+2 type23)：PlotNeg 同网 CLEAR 用源热径，非 AntiPad。
  const viaLayerThermals = viaThermalDiametersByLayer(proj);
  /**
   * PlotNeg CLEAR 径：同网热径 / 异网 AntiPad。
   * 同网=落在同 net 的 pour 岛铜上（viaOnIslandCopper），非「层上任意 pour 网」——
   * 多网平面（09 POWER06）否则会把穿岛异网 via 误收成 0.12 热径。
   */
  const plotNegClearMm = (
    stackId: string,
    layerKey: string,
    lid: number,
    netId: string,
    xMm: number,
    yMm: number,
    fallbackMm: number,
  ): number => {
    const antiDbu = viaLayerAntipads.get(stackId)?.get(layerKey);
    const antiMm = antiDbu && antiDbu > 0 ? mm(antiDbu) : 0;
    const sameNet =
      netIdPresent(netId) && viaOnIslandCopper(lid, xMm, yMm, netId);
    if (sameNet) {
      const thermDbu = viaLayerThermals.get(stackId)?.get(layerKey);
      if (thermDbu && thermDbu > 0) return mm(thermDbu);
      // 同网无热径：不闪满 AntiPad（全接触 / 仅信 ACTUAL 孔）。
      return 0;
    }
    return antiMm > 0 ? antiMm : fallbackMm;
  };
  // 仅 min_width>0 且 profile 允许时把阻焊圆角改 G36；其余保持 AM。
  const maskMinW = solderMaskMinWidthMm(kicadPlot);
  const maskAsPoly = exportProfile.mergeMaskMinWidth && maskMinW > 0;
  // 先合并按最小桥宽外扩的开窗，再回缩并叠加原始开窗。孔与外环共同参与偏移。
  type NmPt = { X: number; Y: number };
  // 每次偏移都可能拆成外环、孔和岛。内孔保持负绕向，孔内的独立开窗保持正绕向。
  type MaskOpening = { exact: NmPt[][]; inflated: NmPt[][] };
  const maskOpenings = new Map<number, MaskOpening[]>();
  // KiCad GenerateLayerPoly 先在整数纳米下取半宽，再减 1 nm，
  // 使间距恰等于最小桥宽的开窗保持分离。弦误差不随桥宽调整。
  const maskHalfNm = maskAsPoly ? Math.max(0, Math.trunc(Math.round(maskMinW * MM_TO_DBU) / 2) - 1) : 0;
  const maskMaxErrDbu = KICAD_MASK_MAX_ERROR_DBU;
  /** Clipper NonZero 并集：外环须同向。FreePoly 段表常为 CW，offset 结果为 CCW，
   * 混并会正负抵消成薄边（0193 TDSON 仅 Mask custom ≈18 mm²→8 条缝）。
   * 并须保留 PolyTree 孔与孔内岛（0830 QFN 引脚环+中心 EP；只取外环会填实中心）。 */
  type MaskMergedPoly = { outer: NmPt[]; holes: NmPt[][] };
  const ringSignedAreaNm2 = (ring: NmPt[]): number => {
    let a = 0;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i]!;
      const q = ring[(i + 1) % ring.length]!;
      a += p.X * q.Y - q.X * p.Y;
    }
    return a * 0.5;
  };
  const orientRingCcw = (ring: NmPt[]): NmPt[] =>
    ringSignedAreaNm2(ring) >= 0 ? ring : ring.slice().reverse();
  const orientRingCw = (ring: NmPt[]): NmPt[] =>
    ringSignedAreaNm2(ring) <= 0 ? ring : ring.slice().reverse();
  /** PolyTree → 外环+孔；孔内岛递归为独立开窗（对齐金标分岛 G36）。 */
  const polyTreeToMerged = (tree: {
    Childs: () => {
      Contour: () => NmPt[];
      Childs: () => unknown[];
      IsHole: () => boolean;
    }[];
  }): MaskMergedPoly[] => {
    const out: MaskMergedPoly[] = [];
    type PolyNode = {
      Contour: () => NmPt[];
      Childs: () => PolyNode[];
      IsHole: () => boolean;
    };
    const walkOuter = (node: PolyNode) => {
      const contour = node.Contour() || [];
      if (contour.length < 3) return;
      const outer = orientRingCcw(contour);
      const holes: NmPt[][] = [];
      const islands: PolyNode[] = [];
      for (const child of node.Childs()) {
        if (!child.IsHole()) continue;
        const hc = child.Contour() || [];
        if (hc.length >= 3) holes.push(orientRingCw(hc));
        for (const island of child.Childs()) {
          if (!island.IsHole()) islands.push(island);
        }
      }
      // 先写外环+孔，再写孔内岛：Gerber LPD/LPC 顺序下，若先岛后环，
      // 环的 LPC 孔会清掉中心岛（0830 QFN 热焊盘 Mask 岛被引脚环挖空）。
      out.push({ outer, holes });
      for (const island of islands) walkOuter(island);
    };
    for (const child of tree.Childs() as PolyNode[]) {
      if (!child.IsHole()) walkOuter(child);
    }
    return out;
  };
  const flattenMergedPaths = (polys: MaskMergedPoly[]): NmPt[][] => {
    const paths: NmPt[][] = [];
    for (const p of polys) {
      if (p.outer.length >= 3) paths.push(orientRingCcw(p.outer));
      for (const h of p.holes) {
        if (h.length >= 3) paths.push(orientRingCw(h));
      }
    }
    return paths;
  };
  const clipperUnionPolys = (src: NmPt[][]): MaskMergedPoly[] => {
    // NonZero：正面积=外环、负面积=孔。flatten 已按此前约定给孔 CW；
    // 切勿再统一 CCW，否则环孔被填实、孔内岛消失（0830 QFN）。
    // 仅对「全为正」的输入（单层 exact 开窗）统一 CCW，避免混向抵消薄边。
    const raw = src.filter((p) => p.length >= 3);
    if (!raw.length) return [];
    const anyHole = raw.some((p) => ringSignedAreaNm2(p) < 0);
    const paths = anyHole ? raw : raw.map((p) => orientRingCcw(p));
    if (paths.length === 1 && ringSignedAreaNm2(paths[0]!) >= 0) {
      return [{ outer: orientRingCcw(paths[0]!), holes: [] }];
    }
    const engine = new Clipper.Clipper();
    engine.AddPaths(paths, Clipper.PolyType.ptSubject, true);
    const tree = new Clipper.PolyTree();
    engine.Execute(
      Clipper.ClipType.ctUnion,
      tree,
      Clipper.PolyFillType.pftNonZero,
      Clipper.PolyFillType.pftNonZero,
    );
    return polyTreeToMerged(tree);
  };
  /** Clipper1 offset；ArcTolerance 对齐 KiCad inflate2(absδ·(1-cos(π/seg)))。 */
  const clipperOffset = (
    src: NmPt[][],
    deltaNm: number,
    joinType: number,
  ): NmPt[][] => {
    if (!src.length || deltaNm === 0) return src;
    const ad = Math.abs(deltaNm);
    // GetArcToSegmentCount(ad, maskMaxErr) → ArcTolerance（与 mask 弦化同口径）
    const rel = Math.min(1, maskMaxErrDbu / Math.max(1, ad));
    let arcInc = ((180 / Math.PI) * Math.acos(1 - rel)) * 2;
    arcInc = Math.min(360 / 8, arcInc);
    let seg = Math.floor(360 / Math.max(1e-9, arcInc) + 0.5);
    seg = Math.max(8, Math.ceil(Math.max(seg, 2) / 8) * 8);
    const arcTol = Math.max(1, Math.round(ad * (1 - Math.cos(Math.PI / seg))));
    const offset = new Clipper.ClipperOffset(2, arcTol);
    offset.AddPaths(src, joinType, Clipper.EndType.etClosedPolygon);
    const out: NmPt[][] = [];
    offset.Execute(out, deltaNm);
    return out.filter((p) => p.length >= 3);
  };

  const mergeMaskOpenings = (openings: MaskOpening[]): MaskMergedPoly[] => {
    // 只在收集独立开窗时统一外环绕向。偏移结果和层内并集必须保留有向孔。
    const exact = openings.flatMap(o => o.exact);
    if (!exact.length) return [];
    if (maskHalfNm <= 0) return clipperUnionPolys(exact);
    // 先合并所有放大的开窗，再统一回缩，最后叠加原始轮廓及不参与胀缩的图形。
    let merged = clipperUnionPolys(openings.flatMap(o => o.inflated));
    if (merged.length) {
      const deflated = clipperOffset(
        flattenMergedPaths(merged),
        -maskHalfNm,
        Clipper.JoinType.jtSquare,
      );
      merged = clipperUnionPolys(deflated);
    }
    return clipperUnionPolys([...flattenMergedPaths(merged), ...exact]);
  };
  /** 输入已按外环正向、内孔反向组织。偏移后保留所有路径，不能只取第一条外环。 */
  const pushMaskPaths = (lid: number, exact: NmPt[][], inflated?: NmPt[][], artwork = false) => {
    const list = maskOpenings.get(lid) ?? [];
    list.push({
      exact,
      inflated: artwork ? [] : inflated ?? clipperOffset(exact, maskHalfNm, Clipper.JoinType.jtRound),
    });
    maskOpenings.set(lid, list);
  };
  // 面的直属孔与外环一起偏移。反绕向仅在同一开窗内扣孔，独立焊盘仍能正常露铜。
  const pushMaskArea = (lid: number, outer: NmPt[], holes: NmPt[][]) => {
    if (outer.length < 3) return;
    pushMaskPaths(lid, [orientRingCcw(outer), ...holes.filter(h => h.length >= 3).map(orientRingCw)]);
  };
  const pushMaskOpening = (lid: number, exact: NmPt[], inflated?: NmPt[], artwork = false) => {
    if (exact.length < 3) return;
    const expanded = inflated && inflated.length >= 3 ? [orientRingCcw(inflated)] : undefined;
    pushMaskPaths(lid, [orientRingCcw(exact)], expanded, artwork);
  };
  /** min_width>0：Mask 描边先收成开窗多边形，再与焊盘同一批胀缩合并。 */
  const pushMaskStrokeCircle = (
    lid: number,
    ox: number,
    oy: number,
    diamMm: number,
    widthMm: number,
  ) => {
    if (!(diamMm > 0) || !(widthMm > 0)) return;
    const rGeom = (diamMm * MM_TO_DBU) / 2;
    const halfW = (widthMm * MM_TO_DBU) / 2;
    const outerR = rGeom + halfW;
    const ring = (radius: number) => {
      const poly = kicadMaskCirclePoly(ox, oy, radius, maskMaxErrDbu);
      return poly.xs.map((x, j) => ({
        X: Math.round(x),
        Y: Math.round(poly.ys[j]!),
      }));
    };
    const exact = ring(outerR);
    // GenerateLayerPoly 把 clearance 加进笔宽后再 TransformRingToPolygon。
    // 外扩圆按加大后的半径重新弦化，不能对已弦化的 16 边形做 Clipper 圆角偏移，
    // 否则轴向伸出超过 KiCad 外扩圆，间距刚好比最小桥宽小的开窗会被误并。
    const inflatedOuter = maskHalfNm > 0 ? ring(outerR + maskHalfNm) : exact;
    // 描边的内径由原始直径和笔宽决定。内孔能否在合并后留存由实际偏移量决定。
    const innerR = rGeom - halfW;
    if (innerR <= 0) {
      pushMaskOpening(lid, exact, inflatedOuter);
      return;
    }
    const hole = ring(innerR);
    const inflatedInner = innerR - maskHalfNm;
    if (!(inflatedInner > 0)) {
      pushMaskOpening(lid, exact, inflatedOuter);
      return;
    }
    pushMaskPaths(
      lid,
      [orientRingCcw(exact), orientRingCw(hole)],
      [orientRingCcw(inflatedOuter), orientRingCw(ring(inflatedInner))],
    );
  };
  /** 未盖油过孔：KiCad 按盘半径加阻焊扩张做实心圆，再进入 min_width 合并。 */
  const pushMaskViaCircle = (
    lid: number,
    xMm: number,
    yMm: number,
    diamMm: number,
  ) => {
    if (!(diamMm > 0)) return;
    const radius = (diamMm * MM_TO_DBU) / 2;
    const ring = (extra: number) => {
      const poly = kicadMaskCirclePoly(
        xMm * MM_TO_DBU,
        yMm * MM_TO_DBU,
        radius + extra,
        maskMaxErrDbu,
      );
      return poly.xs.map((x, j) => ({
        X: Math.round(x),
        Y: Math.round(poly.ys[j]!),
      }));
    };
    const exact = ring(0);
    pushMaskOpening(lid, exact, maskHalfNm > 0 ? ring(maskHalfNm) : exact);
  };
  const pushMaskStrokeSegs = (
    lid: number,
    segs: SegInput[],
    widthMm: number,
    closed: boolean,
  ) => {
    if (!segs.length || !(widthMm > 0)) return;
    const halfW = Math.max(1, Math.round((widthMm * MM_TO_DBU) / 2));
    if (closed) {
      const poly = chainSegments(segs, sampleOpts);
      if (poly.xs.length < 3) return;
      const ring = poly.xs.map((x, j) => ({
        X: Math.round(x),
        Y: Math.round(poly.ys[j]!),
      }));
      const thick = clipperOffset([orientRingCcw(ring)], halfW, Clipper.JoinType.jtRound);
      for (const p of thick) pushMaskOpening(lid, p);
      return;
    }
    const pts: NmPt[] = [];
    const poly = chainSegments(segs, sampleOpts);
    for (let i = 0; i < poly.xs.length; i++) {
      pts.push({ X: Math.round(poly.xs[i]!), Y: Math.round(poly.ys[i]!) });
    }
    if (pts.length < 2) return;
    const offset = new Clipper.ClipperOffset(2, Math.max(1, maskMaxErrDbu));
    offset.AddPath(pts, Clipper.JoinType.jtRound, Clipper.EndType.etOpenRound);
    const out: NmPt[][] = [];
    offset.Execute(out, halfW);
    for (const p of out) {
      if (p.length >= 3) pushMaskOpening(lid, p);
    }
  };
  if (maskAsPoly) {
    // AD 的连通性来自正式路径，即使未分配网络也不能以 JSON 重写。
  const adPaths = context.fromAltiumVendor ? buildTraceParentLookup(proj) : null;
  for (const row of proj.rows("trace_segment")) {
      const lid = cellInt(row, "layer_id");
      if (lid !== MASK_LAYER_TOP && lid !== MASK_LAYER_BOTTOM) continue;
      // KiCad 的正式线宽也是光圈直径，细线不能按显示下限加粗。
      const width = mm(cellNum(row, "width_mm"));
      if (fromKicad && !(width > 0)) continue;
      const w = fromKicad ? width : Math.max(0.05, width || 0.2);
      const seg = resolveTraceArcCenter(
        segFromRow(
          row,
          "x1_mm",
          "y1_mm",
          "x2_mm",
          "y2_mm",
          "cx_mm",
          "cy_mm",
          "radius_mm",
          "extra_json",
        ),
      );
      pushMaskStrokeSegs(lid, [seg], w, false);
    }
  }
  const flashPadOntoImage = createGerbvPadFlash(context, maskHalfNm, maskMaxErrDbu, pushMaskOpening);
  // Altium 导入 padstack 名以 ad_ 开头；AD 仍会画出 pad≤drill 的铜，不能按 KiCad 规则丢弃。
  const altiumPadstacks = new Set(
    proj
      .rows("padstack_def")
      .filter((r) => String(r.padstack_name || "").toLowerCase().startsWith("ad_"))
      .map((r) => String(r.id)),
  );
  // Allegro padstack 关闭 Suppress unconnected internal pads → usage_raw 正式字段。
  const allegroKeepUnusedInternal = new Set(
    proj
      .rows("padstack_def")
      .filter((r) => String(r.usage_raw || "") === "keep_unused_internal")
      .map((r) => String(r.id)),
  );
  // `_um01…`：Pad/Via REMOVEDPADS —— mid 几何可保留供铺铜开窗，暗闪按铜层序号跳过。
  // Via 禁止板级 `_ru1`/走线触及启发（AD046：正式字段与金标 C0.4 闪数逐层对齐）。
  const unusedMidByStack = new Map<string, boolean[]>();
  for (const r of proj.rows("padstack_def")) {
    const m = /_um([01]+)/.exec(String(r.padstack_name || ""));
    if (!m) continue;
    unusedMidByStack.set(
      String(r.id),
      [...m[1]!].map((c) => c === "1"),
    );
  }
  // 走线（供 via remove_unused 与 Altium unused-pad 共用）。
  // DYNAMIC 只认同层同网的正式子段端点。多段路径的中间节点也可直接接孔。
  // 比较双方均由整数 DBU 除以相同尺度得到，禁止用焊盘半径或公差吸附。
  const dynamicEnds = new Set<string>();
  const endpoint = (layer: string, net: string, x: number, y: number) =>
    `${layer}/${net}/${x}/${y}`;
  const tracesByLayer = new Map<
    string,
    Array<{ x1: number; y1: number; x2: number; y2: number; net: string }>
  >();
  // KiCad、Allegro 与 AD 的网络由正式路径声明。旧 Allegro 工程需重新导入，空网不得从载荷恢复。
  const paths = fromKicad || context.fromAltiumVendor || context.exportProfile.vendor === "allegro"
    ? buildTraceParentLookup(proj) : null;
  for (const row of proj.rows("trace_segment")) {
    const layer = normalizeCopperLayerId(row.layer_id);
    let list = tracesByLayer.get(layer);
    if (!list) {
      list = [];
      tracesByLayer.set(layer, list);
    }
    let net = String(row.net_id ?? "");
    if (paths) {
      const path = paths.parentObjOf.get(row.id);
      if (path) net = paths.routesById.get(path)?.net_id ?? net;
    } else if (!net) {
      // 仅保留其它来源已有的历史网号兼容。
      try {
        const j = JSON.parse(String(row.raw_geom_json || "{}")) as {
          netId?: string | number;
        };
        if (j.netId != null && String(j.netId) !== "") net = String(j.netId);
      } catch {
        /* ignore */
      }
    }
    const segment = {
      x1: mm(cellNum(row, "x1_mm")),
      y1: mm(cellNum(row, "y1_mm")),
      x2: mm(cellNum(row, "x2_mm")),
      y2: mm(cellNum(row, "y2_mm")),
      net,
    };
    // 内层制片取真实笔宽与有限弧段。网络只由父路径确定，不按端点距离吸附。
    if (context.midCopper && (context.viaSuppressLayerIds.has(Number(layer)) ||
        context.pinSuppressLayerIds.has(Number(layer)))) {
      const route = segFromRow(row, "x1_mm","y1_mm","x2_mm","y2_mm","cx_mm","cy_mm","radius_mm");
      // 接触测试与出片使用相同的弧中点定义，120 度弧的中点不能误读成圆心。
      const edge = context.fromAltiumVendor && route.st === 2 ? altiumTraceArc(route) : resolveTraceArcCenter(route);
      context.midCopper.addRoute(Number(layer),net,edge,cellNum(row,"width_mm"));
    }
    list.push(segment);
    if (context.dynamicSuppressLayerIds.has(Number(layer)) && netIdPresent(net) && net !== "-1") {
      dynamicEnds.add(endpoint(layer, net, segment.x1, segment.y1));
      dynamicEnds.add(endpoint(layer, net, segment.x2, segment.y2));
    }
  }
  const distPointToSeg2 = (
    x: number,
    y: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
  ): number => {
    const vx = x2 - x1;
    const vy = y2 - y1;
    const len2 = vx * vx + vy * vy;
    if (len2 < 1e-24) {
      const dx = x - x1;
      const dy = y - y1;
      return dx * dx + dy * dy;
    }
    let t = ((x - x1) * vx + (y - y1) * vy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const px = x1 + t * vx;
    const py = y1 + t * vy;
    const dx = x - px;
    const dy = y - py;
    return dx * dx + dy * dy;
  };
  const layerHasTraceAt = (
    layer: string,
    x: number,
    y: number,
    padRadiusMm: number,
    netId?: string,
  ): boolean => {
    const list = tracesByLayer.get(layer);
    if (!list) return false;
    const lim2 = Math.max(padRadiusMm, 0.01) ** 2;
    const wantNet = netId != null && netId !== "" ? String(netId) : null;
    for (const s of list) {
      // 有网盘/孔只认同网走线。空名 NET 段不是任意网的连通（50 S1 空名 ETCH
      // 贴 VCCA_1V8 过孔，金标不闪该内层盘）。
      if (wantNet && s.net !== wantNet) continue;
      if (distPointToSeg2(x, y, s.x1, s.y1, s.x2, s.y2) <= lim2) return true;
    }
    return false;
  };
  /**
   * Suppress YES|DYNAMIC 连通判定（全部取自段表/padstack，无启发）：
   * 1) 同网走线接触；2) 同网 pour 岛铜（VOID 感知）；
   * 3) 同网热焊盘 relief：同网 pour 外环含盘心，且盘心所在孔跨度 ≤ padstack
   *    THERMAL OD（type4）或 AntiPad OD（type3）。Cadence ACTUAL 热孔常按 AntiPad
   *    开窗；仅认 type4 会在无 THERMAL 槽时把同网 Direct/Flash 误杀（30 L6）。
   *    大于 AntiPad/THERMAL 的孔是真实 VOID（未连通）。
   */
  const suppressConnected = (
    lid: number,
    layerKey: string,
    x: number,
    y: number,
    netId: string,
    stackId: string,
    padRadiusMm: number,
  ): boolean => {
    // 无网脚：本层走线触及仍算连通（14 net0 盘旁 GND 走线，金标内层仍闪）。
    // 不把任意铺铜当成连通，避免空网脚在平面上过闪。
    if (!netIdPresent(netId)) {
      return layerHasTraceAt(layerKey, x, y, padRadiusMm);
    }
    if (layerHasTraceAt(layerKey, x, y, padRadiusMm, netId)) return true;
    if (viaOnIslandCopper(lid, x, y, netId)) return true;
    const thermDbu = viaLayerThermals.get(stackId)?.get(layerKey) ?? 0;
    const antiDbu = viaLayerAntipads.get(stackId)?.get(layerKey) ?? 0;
    const reliefDbu = Math.max(thermDbu, antiDbu);
    if (!(reliefDbu > 0)) return false;
    const reliefMm = mm(reliefDbu);
    const want = String(netId).trim();
    const list = pourIslandsByLayer.get(lid);
    if (!list) return false;
    let inRelief = false;
    for (const pour of list) {
      if (pour.netId && pour.netId !== want) continue;
      let inside = false;
      for (const o of pour.outers) {
        if (x < o.minX || x > o.maxX || y < o.minY || y > o.maxY) continue;
        if (pointInOrOnRing(x, y, o.xs, o.ys)) {
          inside = true;
          break;
        }
      }
      if (!inside) continue;
      for (const h of pour.holes) {
        if (!holeContains(h, x, y)) continue;
        const span = Math.max(h.maxX - h.minX, h.maxY - h.minY);
        // 弦化误差容差 2%；超过 AntiPad/THERMAL 的孔是挖空区，不是热焊盘 relief。
        if (span <= reliefMm * 1.02 + 0.01) inRelief = true;
        else return false;
      }
    }
    return inRelief;
  };
  /**
   * AD 制片索引检测物理笔画和所属铜岛，其他导入器沿用各自的同网连接定义。
   * 紧凑 Antipad 孔不等于热焊盘：30 L6 (174.53,65.99) 金标只有 Clear、无辐条、无 Dark。
   */
  const viaSuppressConnected = (
    lid: number,
    layerKey: string,
    x: number,
    y: number,
    netId: string,
    padRadiusMm: number,
  ): boolean => {
    if (context.midCopper) {
      const diameter = Math.round(padRadiusMm * 2 * MM_TO_DBU);
      return context.midCopper.connected(lid,netId,{ x:Math.round(x*MM_TO_DBU), y:Math.round(y*MM_TO_DBU),
        shape:"circle", w:diameter, h:diameter, angle:0 });
    }
    if (context.dynamicSuppressLayerIds.has(lid)) {
      // 导入的实铜岛已按孔洞分组。掠过孔心附近的走线不构成节点连接。
      return netIdPresent(netId) && netId !== "-1" &&
        (dynamicEnds.has(endpoint(layerKey, netId, x, y)) || viaOnIslandCopper(lid, x, y, netId));
    }
    if (!netIdPresent(netId)) {
      return layerHasTraceAt(layerKey, x, y, padRadiusMm);
    }
    if (layerHasTraceAt(layerKey, x, y, padRadiusMm, netId)) return true;
    return viaOnIslandCopper(lid, x, y, netId);
  };
  const outerCopperKeys = new Set<string>();
  if (copperOrder.length >= 1) outerCopperKeys.add(copperOrder[0]!);
  if (copperOrder.length >= 2) {
    outerCopperKeys.add(copperOrder[copperOrder.length - 1]!);
  }
  /** Via/Pad `_um`：跳过已移除内层暗闪（正式 REMOVEDPADS，非走线启发）。 */
  const viaUnusedMidSkip = (padstackDefId: string, layerKey: string): boolean => {
    const umBits = unusedMidByStack.get(padstackDefId);
    if (!umBits) return false;
    if (!copperOrder.includes(layerKey) || outerCopperKeys.has(layerKey)) return false;
    const cidx = copperOrder.indexOf(layerKey);
    return cidx >= 0 && !!umBits[cidx];
  };
  const pourCopperKeys = new Set<string>();
  for (const row of proj.rows("copper_pour")) {
    pourCopperKeys.add(normalizeCopperLayerId(row.layer_id));
  }

  return {
    copperOrder,
    altiumPadstacks,
    plotNegClearMm,
    unusedMidByStack,
    outerCopperKeys,
    layerHasTraceAt,
    allegroKeepUnusedInternal,
    suppressConnected,
    flashPadOntoImage,
    maskAsPoly,
    maskHalfNm,
    maskMaxErrDbu,
    drillForSpan,
    viaSuppressConnected,
    viaUnusedMidSkip,
    pushMaskStrokeCircle,
    pushMaskViaCircle,
    isCopperKeepoutPlot,
    pushMaskStrokeSegs,
    pushMaskOpening,
    pushMaskArea,
    pushMaskPaths,
    maskOpenings,
    mergeMaskOpenings,
    drillGroups,
  };
}

export type GerbvPadState = ReturnType<typeof createGerbvPadState>;
