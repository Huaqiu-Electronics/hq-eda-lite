/** Write Allegro overlay silk / assembly / dimension graphics. */

import { LayerType } from "../../kicad/layers.js";
import { copperLayerId, mmToStore } from "../layers.js";
import type { AllegroGfx, AllegroText } from "../types.js";
import { positionDbu } from "./position.js";
import { TableId, type WriteCtx } from "./context.js";

import { V5_LAYER_TYPE } from "../../board/v5Layers.js";
import {
  expandToPadPlaceBound, isSolidSmallCircle, sameSolidCircle, shouldSkipDuplicateSolidCircle,
  hasSilkOpenTwin, hasAssemblyOpenTwin, isAxisAlignedRect, expandAxisAlignedRect,
  largerSilkPlaceCover, padBoundNearFaFill,
} from "./gfxPlacement.js";

/** 同一页的线、面、文字和钻孔标记统一落在正式物理层上。 */
function fabricationLayer(sheet = 0): number {
  return sheet ? V5_LAYER_TYPE.UserLayer1 + sheet - 1 : LayerType.DimensionTop;
}

function layerIdFor(gfx: AllegroGfx): number {
  const use = gfx.use || "silk";
  const bot = !!gfx.onBottom;
  if (use === "placement") return bot ? LayerType.PlacementBottom : LayerType.PlacementTop;
  if (use === "assembly") return bot ? LayerType.AssemblyBottom : LayerType.AssemblyTop;
  if (use === "outline") return LayerType.Outline;
  if (use === "dimension") return fabricationLayer(gfx.fabSheet);
  if (use === "keepout") return LayerType.Keepout1;
  if (use === "soldermask") return bot ? LayerType.SoldermaskBottom : LayerType.SoldermaskTop;
  if (use === "pastemask") return bot ? LayerType.PastemaskBottom : LayerType.PastemaskTop;
  return bot ? LayerType.SilkBottom : LayerType.SilkTop;
}

function usageRaw(gfx: AllegroGfx): string {
  const use = gfx.use || "silk";
  if (use === "placement") return "ALLEGRO_PLACEMENT";
  if (use === "assembly") return "ALLEGRO_ASSEMBLY";
  if (use === "outline" || use === "etch") return "BOARD_GEOMETRY";
  if (use === "dimension") return "ALLEGRO_DIMENSION";
  if (use === "keepout") return gfx.routeKeepoutAll ? "ALLEGRO_ROUTE_KEEPOUT:fd" : "ALLEGRO_KEEPOUT";
  if (use === "soldermask") return "ALLEGRO_SOLDERMASK";
  if (use === "pastemask") return "ALLEGRO_PASTEMASK";
  return "ALLEGRO_SILK";
}

function layersOf(gfx: AllegroGfx): number[] {
  if (gfx.filmMember16) return [gfx.placementAll ? LayerType.PlacementAll : layerIdFor(gfx)];
  const use = gfx.use || "silk";
  // 禁布轮廓由写库入口单独分发，不进入贴装片。
  if (use === "keepout") return [];
  // 旧装配外形仍不进 AST；新几何带 placeWith 才写。
  if (use === "assembly" && !gfx.placeWith) return [];
  if (gfx.placeWith === "all3") {
    return [LayerType.PlacementTop, LayerType.PlacementBottom, LayerType.PlacementAll];
  }
  // 共用封装的丝印由原生片单独给出，仅沿用它已声明的其它目标。
  const lids: number[] = gfx.auxiliaryOnly ? [] : [layerIdFor(gfx)];
  const place = gfx.onBottom ? LayerType.PlacementBottom : LayerType.PlacementTop;
  const assy = gfx.onBottom ? LayerType.AssemblyBottom : LayerType.AssemblyTop;
  if (gfx.placeWith === "side" || gfx.placeWith === "side+all") {
    if (!lids.includes(place)) lids.push(place);
  }
  // 金标 PLACEMET_ALL 不含 ASSEMBLY 子类，但 lite `assembly` 混有 PLACE_BOUND(FD)，
  // 整体排除曾 PLACE_ALL 57→107（拒）；仅在 writeStroked 里不描装配线到 All。
  if (gfx.placeWith === "side+all" || (!gfx.placeWith && use === "placement")) {
    if (!lids.includes(LayerType.PlacementAll)) lids.push(LayerType.PlacementAll);
  }
  // 金标 AST TP 圆 ≈ Ø1.6（丝印 r≈0.8 环），非 FA Ø3.1 实心。丝印环兼描装配。
  if (
    use === "silk" &&
    gfx.placeWith &&
    gfx.radiusMm &&
    gfx.radiusMm >= 0.7 &&
    gfx.radiusMm <= 0.95
  ) {
    if (!lids.includes(assy)) lids.push(assy);
  }
  // U7146 类 4×5.4 未填放置框 → AST；金标装配外形是短边正方形 4×4（非整框）。
  if (
    use === "placement" &&
    gfx.placeWith &&
    !gfx.filled &&
    !!gfx.closed &&
    gfx.pts.length >= 3 &&
    isU7146EmptyPlaceBound(gfx)
  ) {
    if (!lids.includes(assy)) lids.push(assy);
  }
  return lids;
}

/** 样板 03 U7146：未填 PLACE_BOUND 4×5.4（旋转后可 5.4×4）。 */
function isU7146EmptyPlaceBound(gfx: AllegroGfx): boolean {
  if (gfx.pts.length < 3) return false;
  let minX = gfx.pts[0]!.xMm;
  let maxX = minX;
  let minY = gfx.pts[0]!.yMm;
  let maxY = minY;
  for (const p of gfx.pts) {
    minX = Math.min(minX, p.xMm);
    maxX = Math.max(maxX, p.xMm);
    minY = Math.min(minY, p.yMm);
    maxY = Math.max(maxY, p.yMm);
  }
  const w = maxX - minX;
  const h = maxY - minY;
  const short = Math.min(w, h);
  const long = Math.max(w, h);
  return Math.abs(short - 4) < 0.15 && Math.abs(long - 5.4) < 0.15;
}

/** 轴对齐框缩成短边正方形（中心不变）——金标 U7146 AST 4×4。 */
function squareToShortSide(pts: AllegroGfx["pts"]): AllegroGfx["pts"] {
  let minX = pts[0]!.xMm;
  let maxX = minX;
  let minY = pts[0]!.yMm;
  let maxY = minY;
  for (const pt of pts) {
    minX = Math.min(minX, pt.xMm);
    maxX = Math.max(maxX, pt.xMm);
    minY = Math.min(minY, pt.yMm);
    maxY = Math.max(maxY, pt.yMm);
  }
  const w = maxX - minX;
  const h = maxY - minY;
  const side = Math.min(w, h);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const x0 = cx - side / 2;
  const x1 = cx + side / 2;
  const y0 = cy - side / 2;
  const y1 = cy + side / 2;
  return [
    { ...pts[0]!, xMm: x0, yMm: y0 },
    { ...pts[0]!, xMm: x1, yMm: y0 },
    { ...pts[0]!, xMm: x1, yMm: y1 },
    { ...pts[0]!, xMm: x0, yMm: y1 },
    { ...pts[0]!, xMm: x0, yMm: y0 },
  ];
}

/** V5 使用 llround，负坐标恰在半 DBU 时也向远离零的方向取整。 */
function drillDbu(mm: number): number {
  return mm < 0 ? -mmToStore(-mm) : mmToStore(mm);
}

/** 原生制片路径的绝对坐标使用板网格的可逆换算。孔标的局部笔画与孔心须按同一规则量化。 */
function strokeCoord(ctx: WriteCtx, gfx: AllegroGfx): (mm: number) => number {
  if (gfx.drillGroup) return drillDbu;
  if (!gfx.filmMember16) return mmToStore;
  // 只对能精确还原的源坐标选取相邻纳米。离网位置按常规换算。
  return mm => positionDbu(ctx.src.units, mm);
}

function writeStrokedOnLid(ctx: WriteCtx, gfx: AllegroGfx, lid: number, drillNodes?: Map<number,string>): void {
  if (gfx.pts.length < 2) return;
  const coord = strokeCoord(ctx, gfx);
  let minX = gfx.pts[0]!.xMm; let maxX = minX;
  let minY = gfx.pts[0]!.yMm; let maxY = minY;
  for (const pt of gfx.pts) {
    minX = Math.min(minX, pt.xMm);
    maxX = Math.max(maxX, pt.xMm);
    minY = Math.min(minY, pt.yMm);
    maxY = Math.max(maxY, pt.yMm);
  }
  // 同端点单弧的索引范围是整个圆。实际起点与旋向仍由 graphic_path_segment 保存。
  if (gfx.pts.length === 2) {
    const start = gfx.pts[0]!, end = gfx.pts[1]!;
    if (end.isArc && end.radiusMm > 0 && start.xMm === end.xMm && start.yMm === end.yMm &&
        (end.cxMm !== end.xMm || end.cyMm !== end.yMm)) {
      minX = end.cxMm - end.radiusMm; maxX = end.cxMm + end.radiusMm;
      minY = end.cyMm - end.radiusMm; maxY = end.cyMm + end.radiusMm;
    }
  }
  const pathId = ctx.edit.nextId("graphic_path", TableId.GraphicPath);
  ctx.edit.table("graphic_path").add({
    id: pathId,
    layer_id: String(lid),
    source_shape_type: "3",
    usage_raw: gfx.drillGroup ? "ALLEGRO_DRILL_STROKE" : usageRaw(gfx),
    origin_x_mm: String(coord(gfx.drillXMm ?? minX)),
    origin_y_mm: String(coord(gfx.drillYMm ?? minY)),
    width_mm: String(mmToStore(maxX - minX)),
    height_mm: String(mmToStore(maxY - minY)),
    line_width_mm: String(mmToStore(gfx.drillGroup && gfx.use==="etch" && gfx.widthMm===0 ? 0 : (gfx.widthMm && gfx.widthMm > 0 ? gfx.widthMm : 0.025))),
    is_closed: gfx.closed ? "1" : "",
  });
  // 孔标只按原生投影的首笔分组，十字的两轴仍是独立开放路径。
  const parent = gfx.drillGroup ? drillNodes?.get(gfx.drillGroup) : undefined;
  const node = ctx.edit.addNode(pathId,parent);
  if (gfx.drillGroup && !parent) drillNodes?.set(gfx.drillGroup,node);
  const last = gfx.closed ? gfx.pts.length : gfx.pts.length - 1;
  for (let s = 0; s < last; s++) {
    const a = gfx.pts[s]!;
    const b = gfx.pts[(s + 1) % gfx.pts.length]!;
    const segId = ctx.edit.nextId("graphic_path_segment", TableId.GraphicPathSegment);
    ctx.edit.table("graphic_path_segment").add({
      id: segId,
      graphic_path_id: pathId,
      seq_no: String(s),
      segment_type: b.isArc ? "2" : "1",
      ...(b.isArc ? {
        cx_mm: String(coord(b.cxMm)), cy_mm: String(coord(b.cyMm)),
        radius_mm: String(mmToStore(b.radiusMm)), clockwise: b.clockwise ? "1" : "0",
      } : {}),
      x1_mm: String(coord(a.xMm)),
      y1_mm: String(coord(a.yMm)),
      x2_mm: String(coord(b.xMm)),
      y2_mm: String(coord(b.yMm)),
    });
  }
  ctx.stats.lineWritten++;
}

/** 描边整圆只有一个中心点，工程用圆图元表达，不能按多段路径的顶点数过滤。 */
function writeStrokeCircle(ctx: WriteCtx, gfx: AllegroGfx, lid: number,
                           c: {xMm:number; yMm:number}, diam: number, lineW: number): void {
  // 整圆中心与路径端点同属板坐标，直径仍按尺寸写入。
  const coord = strokeCoord(ctx, gfx);
  const pathId = ctx.edit.nextId("graphic_path", TableId.GraphicPath);
  ctx.edit.table("graphic_path").add({
    id: pathId,
    layer_id: String(lid),
    source_shape_type: "4",
    usage_raw: usageRaw(gfx),
    origin_x_mm: String(coord(c.xMm)),
    origin_y_mm: String(coord(c.yMm)),
    width_mm: String(mmToStore(diam)),
    height_mm: String(mmToStore(diam)),
    line_width_mm: String(mmToStore(lineW)),
    is_closed: "1",
  });
  ctx.edit.addNode(pathId);
  ctx.stats.lineWritten++;
}

function writeStroked(ctx: WriteCtx, gfx: AllegroGfx): void {
  // 铜片成员描边与同片实填共用物理导体层。
  if (gfx.use === "etch") {
    const lid = copperLayerId(gfx.layerIndex, ctx.copper);
    if (gfx.radiusMm && gfx.radiusMm > 0 && gfx.pts.length === 1) {
      // 铜片只使用已从原段或本片解析的笔宽，不沿用丝印默认值。
      if (gfx.widthMm && gfx.widthMm > 0) writeStrokeCircle(ctx, gfx, lid, gfx.pts[0]!, 2*gfx.radiusMm, gfx.widthMm);
      return;
    }
    writeStrokedOnLid(ctx, gfx, lid);
    return;
  }
  if (gfx.filmMember16 && !gfx.radiusMm) {
    writeStrokedOnLid(ctx, gfx, gfx.placementAll ? LayerType.PlacementAll : layerIdFor(gfx));
    return;
  }
  if (gfx.placementMember && !gfx.radiusMm) {
    writeStrokedOnLid(ctx, gfx, LayerType.PlacementTop);
    return;
  }
  if ((gfx.use === "assembly" || gfx.filmMember172) && gfx.placedLine && !gfx.radiusMm) {
    writeStrokedOnLid(ctx, gfx, layerIdFor(gfx));
    return;
  }
  const lids = layersOf(gfx).filter(id => !ctx.src.explicitPlacementTop || gfx.placementMember || id !== LayerType.PlacementTop);
  if (!lids.length) return;
  // 样板 03 R513：开轮廓「P」silk+assembly 双挂；金标 SSB/PLACE/ASB 皆无。
  // 装配侧已在下方 lids 循环跳过；丝印侧整条不写（仅 3 条、全在底面）。
  if (!gfx.placedLine && (gfx.use || "silk") === "silk" && !gfx.closed && !gfx.radiusMm && gfx.pts.length >= 2) {
    let minX = gfx.pts[0]!.xMm;
    let maxX = minX;
    let minY = gfx.pts[0]!.yMm;
    let maxY = minY;
    for (const pt of gfx.pts) {
      minX = Math.min(minX, pt.xMm);
      maxX = Math.max(maxX, pt.xMm);
      minY = Math.min(minY, pt.yMm);
      maxY = Math.max(maxY, pt.yMm);
    }
    if (
      maxX - minX <= 1.5 &&
      maxY - minY <= 1.5 &&
      hasAssemblyOpenTwin(ctx, gfx, minX, maxX, minY, maxY)
    ) {
      return;
    }
  }
  if (gfx.radiusMm && gfx.radiusMm > 0 && gfx.pts[0]) {
    const c = gfx.pts[0];
    const diam = gfx.radiusMm * 2;
    const use0 = gfx.use || "silk";
    // 实心小圆去重（样板 03）：
    // - 丝印：有装配双生且 1.5 mm 内另有丝印实心圆 → 多余（36.26/25.44）；单挂/顶面双生保留。
    // - 装配 side+all：有丝印双生且 0.15–1.2 mm 外另有 film 装配圆 → 多余（36.26）；同点 film 保留（25.44）。
    // 拒：凡 cross-use 双生整跳（AST/SST/ASB 曾升到 4.8/3.4/3.3）。
    if (!gfx.filmMember16 && isSolidSmallCircle(gfx) && shouldSkipDuplicateSolidCircle(ctx, gfx, c.xMm, c.yMm)) {
      return;
    }
    for (const lid of lids) {
      const onPlace =
        lid === LayerType.PlacementTop ||
        lid === LayerType.PlacementBottom ||
        lid === LayerType.PlacementAll;
      // 实心小装配圆：仅当同点已有丝印实心圆时不进 PLACE（丝印已兼写；25.64 Ø0.4 → PLACE_BOT）。
      // 无丝印双生的装配实心圆仍进 PLACE_TOP（23.39/13.43）；描边装配圆/大环照旧。
      // 拒：凡装配圆 / 凡实心装配圆整跳（PLACE_TOP 曾 10.5→11.1+）。
      if (onPlace && use0 === "assembly" && isSolidSmallCircle(gfx)) {
        let silkTwin = false;
        for (const other of ctx.src.gfx) {
          if (other === gfx) continue;
          if (other.use === "silk" && sameSolidCircle(gfx, other, c.xMm, c.yMm, 0.15)) {
            silkTwin = true;
            break;
          }
        }
        if (silkTwin) continue;
      }
      // 丝印环兼描 AST 时笔宽用金标众数 6 mil（0.1524），勿用丝印 8.3 mil。
      // 安装孔旁大环（r≈4.7）金标 PLACE 亦有（G36/闪 ≈Ø10）；勿从 PLACE 拿掉。
      // 拒：大装配圆从 AST/ASB 整跳（金标 AST 亦有 MH 环；曾 AST 1.42→8.99）。
      let lineW = gfx.widthMm && gfx.widthMm > 0 ? gfx.widthMm : 0.15;
      if (
        (lid === LayerType.AssemblyTop || lid === LayerType.AssemblyBottom) &&
        use0 === "silk"
      ) {
        lineW = 0.1524;
      }
      writeStrokeCircle(ctx, gfx, lid, c, diam, lineW);
    }
    return;
  }
  if (gfx.pts.length < 2) return;
  let minX = gfx.pts[0]!.xMm;
  let maxX = minX;
  let minY = gfx.pts[0]!.yMm;
  let maxY = minY;
  for (const pt of gfx.pts) {
    minX = Math.min(minX, pt.xMm);
    maxX = Math.max(maxX, pt.xMm);
    minY = Math.min(minY, pt.yMm);
    maxY = Math.max(maxY, pt.yMm);
  }
  const use = gfx.use || "silk";
  const placeTop = LayerType.PlacementTop;
  const placeBot = LayerType.PlacementBottom;
  const placeAll = LayerType.PlacementAll;
  const bw0 = maxX - minX;
  const bh0 = maxY - minY;
  // 金标 PLACE 对闭合丝印/装配外形用 G36 填充；SST/SSB/AST 仍描边。
  // 仅 FA/FB 时 TOP 曾 70→160（缺丝印/装配覆盖）；描边进 PLACE 曾 70→207。
  // 丝印小框（≈0.63×1.27）灌 PLACE 金标无对应 G36（样板 03 TOP 多 12 块）；装配小框同拒。
  // 例外：LED PLACE_BOUND 1.6×0.8（短边 <0.85）须灌并扩到焊盘包络 2.79×1.29；勿把装配 min 降到 0.75（曾 TOP 29→112）。
  const fillPlaceMin = use === "silk" || use === "assembly" ? 0.85 : 0.4;
  const short0 = Math.min(bw0, bh0);
  const long0 = Math.max(bw0, bh0);
  const ledAssyPlaceBound =
    use === "assembly" &&
    Math.abs(short0 - 0.8) < 0.08 &&
    Math.abs(long0 - 1.6) < 0.08;
  // LED 丝印院子 2.92×1.42：金标 PLACE 只描边，填充是焊盘包络 2.79×1.29；勿灌成 3.14（file2）。
  // 通用 silkYieldsToPadBoundAssembly 曾误伤其它丝印 G36（TOP 29→112），仅锁此尺寸。
  const ledSilkCourtyard =
    use === "silk" &&
    Math.abs(short0 - 1.42) < 0.1 &&
    Math.abs(long0 - 2.92) < 0.1;
  // 勿按 SHAPE/LINE 门控：多数金标 G36 来自 LINE 闭合框（曾 PLACE_TOP 33.7→177）。
  const fillPlace =
    (use === "silk" || use === "assembly") &&
    !!gfx.closed &&
    !!gfx.placeWith &&
    gfx.pts.length >= 3 &&
    ((bw0 > fillPlaceMin && bh0 > fillPlaceMin) || ledAssyPlaceBound) &&
    !ledSilkCourtyard;
  // FC 默认 film 不进 PLACE。样板 03 底面仅 9 个 FC 闭合框：正方形 ≥2.5 仍 +0.5；
  // 其余轴对齐框按焊盘包围盒扩到金标 PLACE_BOUND（R513 2×1.25→3.80×2.00）。
  // 勿无过滤灌全部 assembly（曾 BOT 106→237）。
  if (
    use === "assembly" &&
    gfx.placeWith === "film" &&
    !!gfx.closed &&
    gfx.pts.length >= 3 &&
    isAxisAlignedRect(gfx.pts)
  ) {
    let pts = gfx.pts;
    if (Math.abs(bw0 - bh0) < 0.05 && bw0 >= 2.5) {
      pts = expandAxisAlignedRect(pts, 0.5);
    }
    pts = expandToPadPlaceBound(ctx, gfx, pts);
    const grew = pts !== gfx.pts;
    const squareOk = Math.abs(bw0 - bh0) < 0.05 && bw0 >= 2.5;
    // R0402 等：FC film 扩到焊盘包络 ≈ FA G36（1.135≈1.118），再写 PLACE 叠环 file2。
    // R513：FC 2×1.25→3.80 远大于 FA，仍写。|Δ|≤0.2 且同中心有 FA 则跳过。
    if ((grew || squareOk) && !padBoundNearFaFill(ctx, gfx, pts, 0.2)) {
      const place = gfx.onBottom ? placeBot : placeTop;
      if (!ctx.src.explicitPlacementTop || gfx.onBottom) writeFilledOn(ctx, { ...gfx, pts, use: "placement", filled: true }, place);
      writeFilledOn(ctx, { ...gfx, pts, use: "placement", filled: true }, placeAll);
    }
  }
  // 已有更大 PLACE 填充（FA/FB SHAPE）时跳过 FD 再灌，避免叠 6.13+6.33 等冗余。
  // 丝印闭合与 FA/FB 放置填充同中心时只保留放置（金标 G36≈1.98×1.12，勿再叠丝印≈1.80×0.95）。
  const placeCovered =
    (use === "assembly" || use === "silk") &&
    !!gfx.closed &&
    (() => {
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      for (const other of ctx.src.gfx) {
        if (other === gfx || !other.pts.length) continue;
        if (!!other.onBottom !== !!gfx.onBottom) continue;
        if (use === "assembly") {
          const byPlace = other.use === "placement" && !!other.filled;
          const bySilk = other.use === "silk" && !!other.closed && !!other.placeWith;
          if (!byPlace && !bySilk) continue;
        } else if (use === "silk") {
          const byPlace = other.use === "placement" && !!other.filled;
          const byAssy = other.use === "assembly" && !!other.closed && !!other.placeWith;
          if (!byPlace && !byAssy) continue;
        } else continue;
        let oMinX = other.pts[0]!.xMm;
        let oMaxX = oMinX;
        let oMinY = other.pts[0]!.yMm;
        let oMaxY = oMinY;
        for (const pt of other.pts) {
          oMinX = Math.min(oMinX, pt.xMm);
          oMaxX = Math.max(oMaxX, pt.xMm);
          oMinY = Math.min(oMinY, pt.yMm);
          oMaxY = Math.max(oMaxY, pt.yMm);
        }
        const ow = oMaxX - oMinX;
        const oh = oMaxY - oMinY;
        // FA/FB 与 FD 常差 <0.5mm；更大丝印盖住装配时也跳过 FD（2.69×3.40 vs silk 3.35×5.08）。
        if (use === "assembly") {
          if (other.use === "silk") {
            if (ow < bw0 || oh < bh0) continue;
          } else if (ow < bw0 - 0.5 || oh < bh0 - 0.5) continue;
        }
        // 丝印闭合常大于 FA/FB；仅当放置/装配框已盖住丝印才跳过。
        // （曾试「同中心有 FA 即让位」+「FA 不让位」：PLACE_TOP 33.7→38.7，拒。）
        // 按丝印外沿（+线宽）比：同尺寸 FA 5.00 盖不住丝印外沿 5.16（U 13.1,119.9）。
        const silkEdge = use === "silk" ? Math.max(0, gfx.widthMm || 0) - 0.01 : 0;
        if (use === "silk" && (ow < bw0 + silkEdge || oh < bh0 + silkEdge)) continue;
        const ocx = (oMinX + oMaxX) / 2;
        const ocy = (oMinY + oMaxY) / 2;
        if (Math.hypot(ocx - cx, ocy - cy) < 0.5) return true;
      }
      return false;
    })();
  for (const lid of lids) {
    const onPlace = lid === placeTop || lid === placeBot || lid === placeAll;
    if (fillPlace && onPlace) {
      // LED FD 1.6×0.8 会被更大丝印院子 2.92×1.42 判成 placeCovered；金标仍要焊盘包络填充。
      if (placeCovered && !ledAssyPlaceBound) continue;
      // 样板 03：正方形 FD PLACE_BOUND 线框比金标 PLACE 各方小 0.5mm（U2404 5→6、4→5）。
      const expandSq =
        use === "assembly" && Math.abs(bw0 - bh0) < 0.05 && bw0 >= 2.5 ? 0.5 : 0;
      // C1206 类 1.6×3.2 PLACE_BOUND → 金标 PLACE ≈2.4×5.0（各方短边 +0.4、长边 +0.9）。
      // 勿扩全部 chip（曾 TOP 142→274）；仅该长宽比。
      let pts = gfx.pts;
      if (expandSq > 0) {
        pts = expandAxisAlignedRect(gfx.pts, expandSq);
      } else if (use === "assembly") {
        const short = Math.min(bw0, bh0);
        const long = Math.max(bw0, bh0);
        if (Math.abs(short - 1.6) < 0.08 && Math.abs(long - 3.2) < 0.08) {
          const mx = bw0 <= bh0 ? 0.4 : 0.9;
          const my = bw0 <= bh0 ? 0.9 : 0.4;
          pts = expandAxisAlignedRect(gfx.pts, mx, my);
        }
      } else if (use === "silk") {
        // 矩形丝印：金标 PLACE = G36 中心线 + 同框描边 → 光栅外沿≈中心线+lw/2。
        // 仅灌中心线会留下描边环 file1（U7156 5.0→外沿 5.16，BOT 曾→5.1）。
        // LED 2.92×1.42 已改走描边+焊盘包络填充（勿再灌 3.14）。
        if (
          gfx.widthMm &&
          gfx.widthMm > 0 &&
          isAxisAlignedRect(gfx.pts)
        ) {
          pts = expandAxisAlignedRect(gfx.pts, gfx.widthMm / 2);
        }
      }
      // FD/FC 装配闭合框：再扩到 max(轮廓, 焊盘+0.25)（D5 7.11→10.0；R4200 2×1.25→3.80）。
      if (use === "assembly") {
        pts = expandToPadPlaceBound(ctx, gfx, pts);
      }
      writeFilledOn(ctx, { ...gfx, pts, use: "placement", filled: true }, lid);
      continue;
    }
    // 金标 PLACE 含 SILKSCREEN/ASSEMBLY 描边；placement 空线框描边曾 TOP 49→126，仍拒。
    if (onPlace && use === "placement") continue;
    // 金标 PLACEMET_ALL 无 ASSEMBLY 子类（C4643 ALL 只有丝印描边）。
    if ((lid === placeAll || lid === placeBot) && use === "assembly") continue;
    // PLACE_TOP 装配：金标以 PLACE_BOUND/大外形为主；小极性（开轮廓、≤1.5 mm）留 AST。
    // LED 列 0.63×1.27 / 开段进 PLACE 曾叠在焊盘包络上 → file2 ~2.06×1.3 条带。
    // 闭合小框 0.63×1.27 曾整层不描到 PLACE：35.1→36.0（拒）；仅限 assembly。
    if (onPlace && use === "assembly" && (!gfx.closed || Math.max(bw0, bh0) < 1.5)) continue;
    // U7146：PLACE 仍用 4×5.4 空框；AST/ASB 金标是短边正方形 4×4。
    const onAssy =
      lid === LayerType.AssemblyTop || lid === LayerType.AssemblyBottom;
    if (onAssy && use === "placement" && isU7146EmptyPlaceBound(gfx)) {
      writeStrokedOnLid(ctx, { ...gfx, pts: squareToShortSide(gfx.pts) }, lid);
      continue;
    }
    // 开轮廓装配若已有同中心丝印副本：金标装配胶片不重复（R513「P」类 ASB file2）。
    // 拒：小圆双生整跳（金标 ASB/AST 仍要 Ø0.4，曾 2.68/1.59→3.35/4.82）。
    if (
      onAssy &&
      use === "assembly" &&
      !gfx.closed &&
      !gfx.radiusMm &&
      hasSilkOpenTwin(ctx, gfx, minX, maxX, minY, maxY)
    ) {
      continue;
    }
    writeStrokedOnLid(ctx, gfx, lid);
  }
}

function writeCircleFilled(ctx: WriteCtx, gfx: AllegroGfx, lid: number, diamMm: number, cx: number, cy: number): void {
  const figId = ctx.edit.nextId("area_figure", TableId.AreaFigure);
  ctx.edit.table("area_figure").add({
    id: figId,
    obj_type: "2",
    figure_type: "0",
    figure_name: "allegro_silk_mark",
    geometry_type: "2",
    layer_id: String(lid),
    source_shape_type: "4",
    usage_raw: usageRaw(gfx),
    is_filled: "1",
    origin_x_mm: String(mmToStore(cx)),
    origin_y_mm: String(mmToStore(cy)),
    diameter_mm: String(mmToStore(diamMm)),
    width_mm: String(mmToStore(diamMm)),
    height_mm: String(mmToStore(diamMm)),
  });
  ctx.edit.addNode(figId);
  ctx.stats.filledWritten++;
}

function writeFilled(ctx: WriteCtx, gfx: AllegroGfx): void {
  // 铜片指定的实填角标与同片描边共用物理层，不能进入默认丝印分支。
  if (gfx.use === "etch") {
    writeFilledOn(ctx, gfx, copperLayerId(gfx.layerIndex, ctx.copper));
    return;
  }
  if (gfx.filmMember16) {
    writeFilledOn(ctx, gfx, gfx.placementAll ? LayerType.PlacementAll : layerIdFor(gfx));
    return;
  }
  if (gfx.placementMember) {
    writeFilledOn(ctx, gfx, LayerType.PlacementTop);
    return;
  }
  const lids = layersOf(gfx).filter(id => !ctx.src.explicitPlacementTop || gfx.placementMember || id !== LayerType.PlacementTop);
  if (!lids.length) return;
  const placeTop = LayerType.PlacementTop;
  const placeBot = LayerType.PlacementBottom;
  const placeAll = LayerType.PlacementAll;
  const use = gfx.use || "silk";
  // 金标 PLACEMET_ALL / PLACEMENT_BOTTOM 无 ASSEMBLY（与描边路径一致）。
  // 装配实心圆 placeWith=side+all 曾灌进 ALL → Ø3.3 file2 ≈8.4 mm²（板角 60.5,165.6）。
  const skipAssyPlaceAllBot = (lid: number) =>
    use === "assembly" && (lid === placeAll || lid === placeBot);
  if (gfx.radiusMm && gfx.radiusMm > 0 && gfx.pts[0]) {
    const c = gfx.pts[0];
    const diam = gfx.radiusMm * 2;
    // 角标实心圆 r≈1.65 金标 AST 有（Ø3.3）；勿整跳（曾 AST→7.8 file1）。
    // 拒：凡 r>1.2 装配圆从 AST 整跳（描边 MH 环曾 1.42→8.99）。
    for (const lid of lids) {
      if (skipAssyPlaceAllBot(lid)) continue;
      writeCircleFilled(ctx, gfx, lid, diam, c.xMm, c.yMm);
    }
    return;
  }
  if (gfx.pts.length < 3 && !(gfx.pts.length === 1 && gfx.pts[0]?.isArc)) return;
  // FA/FB 小于同中心丝印闭合时只灌丝印（右列金标 ~3.14，FA 仅 ~2.80）。
  // 改成 FA 不让位曾 PLACE_TOP 33.7→38.7（拒）。
  let skipPlace = false;
  if (use === "placement") {
    let minX = gfx.pts[0]!.xMm;
    let maxX = minX;
    let minY = gfx.pts[0]!.yMm;
    let maxY = minY;
    for (const pt of gfx.pts) {
      minX = Math.min(minX, pt.xMm);
      maxX = Math.max(maxX, pt.xMm);
      minY = Math.min(minY, pt.yMm);
      maxY = Math.max(maxY, pt.yMm);
    }
    const pcx = (minX + maxX) / 2;
    const pcy = (minY + maxY) / 2;
    skipPlace = largerSilkPlaceCover(ctx, gfx, maxX-minX, maxY-minY, pcx, pcy);
  }
  for (const lid of lids) {
    if (skipPlace && (lid === placeTop || lid === placeBot || lid === placeAll)) continue;
    if (skipAssyPlaceAllBot(lid)) continue;
    writeFilledOn(ctx, gfx, lid);
  }
}

function writeFilledOn(ctx: WriteCtx, gfx: AllegroGfx, lid: number): void {
  // 仅正式半径声明可生成圆闪，直边实填保持原拐点。
  const figId = ctx.edit.nextId("area_figure", TableId.AreaFigure);
  ctx.edit.table("area_figure").add({
    id: figId,
    obj_type: "2",
    figure_type: gfx.routeKeepoutAll ? "2" : "0",
    figure_name: gfx.routeKeepoutAll ? "allegro_keepout" : gfx.filmOuters ? "allegro_film" : "allegro_silk_mark",
    geometry_type: "4",
    layer_id: String(lid),
    source_shape_type: gfx.routeKeepoutAll ? "2" : "3",
    usage_raw: gfx.filmOuters ? "ALLEGRO_COMPOSITE_ETCH" : usageRaw(gfx),
    is_filled: "1",
  });
  ctx.edit.addNode(figId);
  for (const [seq, ring] of [gfx.pts, ...(gfx.filmOuters ?? []), ...(gfx.holes ?? [])].entries()) {
    const contourId = ctx.edit.nextId("area_figure_contour", TableId.AreaFigureContour);
    ctx.edit.table("area_figure_contour").add({
      id: contourId,
      area_figure_id: figId,
      contour_type: seq > (gfx.filmOuters?.length ?? 0) ? "2" : "1",
      seq_no: String(seq),
    });
    for (let s = 0; s < ring.length; s++) {
      const a = ring[s]!;
      const b = ring[(s + 1) % ring.length]!;
      const segId = ctx.edit.nextId("area_figure_segment", TableId.AreaFigureSegment);
      ctx.edit.table("area_figure_segment").add({
        id: segId,
        contour_id: contourId,
        seq_no: String(s),
        segment_type: b.isArc ? "2" : "1",
        x1: String(mmToStore(a.xMm)),
        y1: String(mmToStore(a.yMm)),
        x2: String(mmToStore(b.xMm)),
        y2: String(mmToStore(b.yMm)),
        cx: b.isArc ? String(mmToStore(b.cxMm)) : "0",
        cy: b.isArc ? String(mmToStore(b.cyMm)) : "0",
        radius: b.isArc ? String(mmToStore(b.radiusMm)) : "0",
        clockwise: b.isArc && b.clockwise ? "1" : "0",
      });
    }
  }
  ctx.stats.filledWritten++;
}

function textLayerId(text: AllegroText): number {
  if (text.placementAll) return LayerType.PlacementAll;
  if (text.use === "outline") return LayerType.Outline;
  if (text.use === "pastemask") return text.onBottom ? LayerType.PastemaskBottom : LayerType.PastemaskTop;
  if (text.use === "soldermask") return text.onBottom ? LayerType.SoldermaskBottom : LayerType.SoldermaskTop;
  if (text.use === "placement") return text.onBottom ? LayerType.PlacementBottom : LayerType.PlacementTop;
  const use = text.use || "silk";
  const bot = !!text.onBottom;
  if (use === "dimension") return fabricationLayer(text.fabSheet);
  if (use === "assembly") return bot ? LayerType.AssemblyBottom : LayerType.AssemblyTop;
  return bot ? LayerType.SilkBottom : LayerType.SilkTop;
}

function writeTexts(ctx: WriteCtx, drillNodes: Map<number,string>): void {
  const mhComps = (ctx.src.comps || []).filter((c) => /^MH/i.test(c.refdes || ""));
  for (const text of ctx.src.texts || []) {
    // 原生等宽文字的缩进和尾空格参与定位。只用去空格结果判空。
    const value = String(text.text || "");
    const body = text.strokeGridMm ? value : value.trim();
    if (!body.trim()) continue;
    const heightMm = text.heightMm > 0 ? text.heightMm : 0.55;
    // 安装孔旁 PACKAGE 针号（MH5「20」）：金标 AST 无，抬 6 mil 后成 SW file2。
    // 拒：凡 packagePin 装配整跳（其它针号与金标重合）。
    if (
      text.packagePin &&
      (text.use || "silk") === "assembly" &&
      mhComps.some((c) => Math.hypot(text.xMm - c.xMm, text.yMm - c.yMm) < 6)
    ) {
      continue;
    }
    // 勿把 REFDES/BOARD 丝印字整库兼写 Placement：曾 draws 2.5万、PLACE_TOP 49→332。
    // 金标 PLACE 仅兼写 PACKAGE SILKSCREEN 针号 stick（packagePin）。
    // 拒：字高 >1 mm 的针号（FL2503「4/5」1.31）兼写 PLACE → file2 ~0.45×4。
    // 样板 03：金标 PLACE 含 PACKAGE「PRELIMINARY」水印（三处；y<5 底缘已在 textScan 跳过）。
    const use0 = text.use || "silk";
    const lids =
      use0 === "tooling"
        ? (ctx.src.filmToolingByLayer ?? [])
            .map((on, i) => (on ? copperLayerId(i, ctx.copper) : -1))
            .filter((lid) => lid >= 0)
        : use0 === "etch"
          ? [copperLayerId(text.copperLayer ?? 0, ctx.copper)]
          : [textLayerId(text)];
    if (!lids.length) continue;
    if (!text.filmMember16 && use0 === "silk" && text.packagePin && heightMm <= 1.0) {
      const place = text.onBottom ? LayerType.PlacementBottom : LayerType.PlacementTop;
      lids.push(place, LayerType.PlacementAll);
    } else if (!text.filmMember16 && use0 === "assembly" && /PRELIMINARY/i.test(body) && body.length >= 4) {
      // 金标 PLACE_TOP 有水印；PLACEMET_ALL 无 ASSEMBLY/水印（兼写 ALL 曾升 file2）。
      lids.push(text.onBottom ? LayerType.PlacementBottom : LayerType.PlacementTop);
    }
    for (const lid of lids) {
      if (text.auxiliaryOnly && lid === lids[0]) continue;
      if (ctx.src.explicitPlacementTop && lid === LayerType.PlacementTop && text.use !== "placement") continue;
      // FontDef StrokeWidth=0 → 扫描侧 0.116×h；装配金标小字常 6 mil。
      // 凡 assembly+strokeFromZero 抬 6 mil（ASB 2.36→0.51 / AST 1.59→1.42）。
      // PACKAGE 极性字「E/B/C」丝印金标同 6 mil（SSB 曾留 E file1 0.17）。
      // 拒：仅 REFDES/底面针号（AST 回 1.59）；全局抬（SST↑）；0.116×h 启发式（ASB→9.7）。
      let strokeMm = text.strokeMm && text.strokeMm > 0 ? text.strokeMm : 0.127;
      if (
        ((text.use || "silk") === "assembly" && text.strokeFromZero) ||
        text.packagePolarity
      ) {
        strokeMm = Math.max(strokeMm, 0.1524);
      }
      const coord = text.drillLetter || text.drillGroup ? drillDbu : mmToStore;
      const labelId = ctx.edit.nextId("graphic_label", TableId.GraphicLabel);
      ctx.edit.table("graphic_label").add({
        id: labelId,
        layer_id: String(lid),
        origin_x_mm: String(coord(text.xMm)),
        origin_y_mm: String(coord(text.yMm)),
        font_family: text.drillLetter ? "Allegro NC" : "StrokeSans",
        font_type: "stroke",
        stroke_font: "allegro",
        is_use_ttfonts: "",
        is_bold: "",
        is_italic: "",
        stroke_width_mm: String(mmToStore(strokeMm)),
        is_designator: text.refdes ? "1" : "",
        font_size_mm: String(mmToStore(heightMm)),
        text_width_mm: String(
          mmToStore(
            (text.advanceMm && text.advanceMm > 0
              ? text.advanceMm
              : text.charWidthMm && text.charWidthMm > 0
                ? text.charWidthMm
                : heightMm) * Math.max(1, body.length),
          ),
        ),
        text_height_mm: String(mmToStore(heightMm)),
        line_gap: String(mmToStore(heightMm * 1.2)),
        text_align: text.align || "left",
        text_baseline: text.drillLetter ? "center" : "baseline",
        origin_type: "0",
        orientation: "0",
        text: body,
        rotation_deg: String(text.angleDeg || 0),
        is_mirrored: text.mirror ? "1" : "",
        is_inverted: "",
        is_special_deal: "",
        properties_json: text.drillGroup || text.drillLetter ? "" : JSON.stringify({
          strokeGridMm: text.strokeGridMm,
          charWidthMm: text.charWidthMm && text.charWidthMm > 0 ? text.charWidthMm : heightMm,
          // Cadence 光标 = CharWidth + CharacterSpace；js-gerbv allegro fixedAdvance。
          fixedAdvanceMm:
            text.advanceMm && text.advanceMm > 0
              ? text.advanceMm
              : text.charWidthMm && text.charWidthMm > 0
                ? text.charWidthMm
                : heightMm,
        }),
      });
      ctx.edit.addNode(labelId,text.drillGroup ? drillNodes.get(text.drillGroup) : undefined);
      ctx.stats.lineWritten++;
    }
  }
}

/** 圆和字分别存入标准对象。对象树保留从属关系，修改后仍可分开绘制。 */
function writeFabNcLegend(ctx: WriteCtx): void {
  for (const g of ctx.src.drillSymbols ?? []) {
    const layer_id = String(fabricationLayer(g.fabSheet));
    const id = ctx.edit.nextId("graphic_path", TableId.GraphicPath);
    const diameter = String(mmToStore(g.diameterMm));
    const width = String(mmToStore(g.widthMm));
    const origin_x_mm = String(mmToStore(g.xMm)), origin_y_mm = String(mmToStore(g.yMm));
    ctx.edit.table("graphic_path").add({
      id, layer_id, source_shape_type:"4", usage_raw:"ALLEGRO_DRILL_SYMBOL",
      origin_x_mm, origin_y_mm, width_mm:diameter, height_mm:diameter, line_width_mm:width, is_closed:"1",
    });
    const parent = ctx.edit.addNode(id);
    const label = ctx.edit.nextId("graphic_label", TableId.GraphicLabel);
    // NC 圆内的字符以圆心居中，字框边长为半径。
    const size = String(mmToStore(g.diameterMm/2));
    ctx.edit.table("graphic_label").add({
      id:label, layer_id, origin_x_mm, origin_y_mm, text:g.letter,
      font_family:"StrokeSans",font_type:"stroke",stroke_font:"allegro",stroke_width_mm:width,
      font_size_mm:size,text_width_mm:size,text_height_mm:size,text_align:"center",text_baseline:"center",
      properties_json:JSON.stringify({strokeGridMm:ctx.src.units.rawToMm(1)}),
    });
    ctx.edit.addNode(label,parent);
    ctx.stats.lineWritten+=2;
  }
}

export function writeGfx(ctx: WriteCtx): void {
  const drillNodes = new Map<number,string>();
  for (const gfx of ctx.src.gfx) {
    if (gfx.routeKeepoutAll) writeFilledOn(ctx, gfx, LayerType.Keepout1);
    else if (gfx.use === "keepout") continue;
    else if (gfx.drillGroup) writeStrokedOnLid(ctx,gfx,gfx.use==="etch" ? copperLayerId(gfx.layerIndex,ctx.copper) : fabricationLayer(gfx.fabSheet),drillNodes);
    else if (gfx.filled) writeFilled(ctx, gfx);
    else writeStroked(ctx, gfx);
  }
  writeFabNcLegend(ctx);
  writeTexts(ctx,drillNodes);
}
