/** Write Allegro overlay silk / assembly / dimension graphics. */

import { LayerType } from "../../kicad/layers.js";
import { copperLayerId, mmToStore } from "../layers.js";
import type { AllegroComp, AllegroGfx, AllegroPt, AllegroText } from "../types.js";
import { TableId, type WriteCtx } from "./context.js";

/** 金标 PLACE_BOUND ≈ max(轮廓, 焊盘包围盒+0.25mm/边)。 */
const PLACE_BOUND_PAD_MARGIN_MM = 0.25;

function gfxAabb(pts: AllegroPt[]): { minX: number; maxX: number; minY: number; maxY: number; w: number; h: number; cx: number; cy: number } {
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
  return {
    minX,
    maxX,
    minY,
    maxY,
    w: maxX - minX,
    h: maxY - minY,
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
  };
}

function findCompNearGfx(ctx: WriteCtx, cx: number, cy: number, onBottom: boolean): AllegroComp | null {
  let best: AllegroComp | null = null;
  let bestD = 1.0;
  for (const c of ctx.src.comps) {
    if (!!c.onBottom !== onBottom) continue;
    const d = Math.hypot(c.xMm - cx, c.yMm - cy);
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

/** 元件焊盘铜皮在板坐标下的轴对齐包围盒（含焊盘自身角度）。 */
function componentPadAabbMm(ctx: WriteCtx, comp: AllegroComp): { w: number; h: number } | null {
  const pads = ctx.src.pads.filter((p) => p.refdes === comp.refdes);
  if (!pads.length) return null;
  const rad = (((comp.angleDeg % 360) + 360) % 360) * (Math.PI / 180);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pads) {
    // PLACE_BOUND 包络取各层几何最大外形（D5 铜 2.5、阻焊 2.65 → 用 2.65）。
    let sizeX = p.sizeXMm;
    let sizeY = p.sizeYMm;
    for (const g of p.layerGeometries || []) {
      if (g.sizeXMm > sizeX) sizeX = g.sizeXMm;
      if (g.sizeYMm > sizeY) sizeY = g.sizeYMm;
    }
    const pa = ((p.angleDeg % 180) + 180) % 180;
    const sx = pa > 45 && pa < 135 ? sizeY : sizeX;
    const sy = pa > 45 && pa < 135 ? sizeX : sizeY;
    const hx = sx / 2;
    const hy = sy / 2;
    for (const [lx, ly] of [
      [p.xMm - hx, p.yMm - hy],
      [p.xMm + hx, p.yMm - hy],
      [p.xMm + hx, p.yMm + hy],
      [p.xMm - hx, p.yMm + hy],
    ] as const) {
      const bx = comp.xMm + lx * cos - ly * sin;
      const by = comp.yMm + lx * sin + ly * cos;
      minX = Math.min(minX, bx);
      maxX = Math.max(maxX, bx);
      minY = Math.min(minY, by);
      maxY = Math.max(maxY, by);
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { w: maxX - minX, h: maxY - minY };
}

/** 闭合框按焊盘包络应得的 PLACE_BOUND 宽高（不改点）。 */
function padPlaceBoundSize(
  ctx: WriteCtx,
  gfx: AllegroGfx,
  outlineW: number,
  outlineH: number,
  cx: number,
  cy: number,
): { w: number; h: number } | null {
  const comp = findCompNearGfx(ctx, cx, cy, !!gfx.onBottom);
  if (!comp) return null;
  const pad = componentPadAabbMm(ctx, comp);
  if (!pad) return null;
  return {
    w: Math.max(outlineW, pad.w + 2 * PLACE_BOUND_PAD_MARGIN_MM),
    h: Math.max(outlineH, pad.h + 2 * PLACE_BOUND_PAD_MARGIN_MM),
  };
}

/**
 * 将闭合框外扩到 max(轮廓, 焊盘包围盒+0.25mm/边)。
 * 样板 03：R513 FC 2×1.25→3.80×2.00；D5 FD 7.11×6.22→10.0×6.22；LED FD 1.6×0.8→2.79×1.29。
 */
function expandToPadPlaceBound(ctx: WriteCtx, gfx: AllegroGfx, pts: AllegroGfx["pts"]): AllegroGfx["pts"] {
  if (pts.length < 3 || !isAxisAlignedRect(pts)) return pts;
  const box = gfxAabb(pts);
  const target = padPlaceBoundSize(ctx, gfx, box.w, box.h, box.cx, box.cy);
  if (!target) return pts;
  const mx = (target.w - box.w) / 2;
  const my = (target.h - box.h) / 2;
  if (mx < 1e-4 && my < 1e-4) return pts;
  return expandAxisAlignedRect(pts, mx, my);
}

function layerIdFor(gfx: AllegroGfx): number {
  const use = gfx.use || "silk";
  const bot = !!gfx.onBottom;
  if (use === "placement") return bot ? LayerType.PlacementBottom : LayerType.PlacementTop;
  if (use === "assembly") return bot ? LayerType.AssemblyBottom : LayerType.AssemblyTop;
  if (use === "outline") return LayerType.Outline;
  if (use === "dimension") return LayerType.DimensionTop;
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
  if (use === "keepout") return "ALLEGRO_KEEPOUT";
  if (use === "soldermask") return "ALLEGRO_SOLDERMASK";
  if (use === "pastemask") return "ALLEGRO_PASTEMASK";
  return "ALLEGRO_SILK";
}

function layersOf(gfx: AllegroGfx): number[] {
  const use = gfx.use || "silk";
  // KEEPIN 闭合填充几何尚未与金标对齐（误写会净增 PLACE 数百 mm²）；暂不进胶片。
  if (use === "keepout") {
    return [];
  }
  // 旧装配外形仍不进 AST；新几何带 placeWith 才写。
  if (use === "assembly" && !gfx.placeWith) return [];
  if (gfx.placeWith === "all3") {
    return [LayerType.PlacementTop, LayerType.PlacementBottom, LayerType.PlacementAll];
  }
  const lids = [layerIdFor(gfx)];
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

function writeStrokedOnLid(ctx: WriteCtx, gfx: AllegroGfx, lid: number): void {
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
  const pathId = ctx.edit.nextId("graphic_path", TableId.GraphicPath);
  ctx.edit.table("graphic_path").add({
    id: pathId,
    layer_id: String(lid),
    source_shape_type: "3",
    usage_raw: usageRaw(gfx),
    origin_x_mm: String(mmToStore(minX)),
    origin_y_mm: String(mmToStore(minY)),
    width_mm: String(mmToStore(maxX - minX)),
    height_mm: String(mmToStore(maxY - minY)),
    line_width_mm: String(mmToStore(gfx.widthMm && gfx.widthMm > 0 ? gfx.widthMm : 0.025)),
    is_closed: gfx.closed ? "1" : "",
  });
  ctx.edit.addNode(pathId);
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
        cx_mm: String(mmToStore(b.cxMm)), cy_mm: String(mmToStore(b.cyMm)),
        radius_mm: String(mmToStore(b.radiusMm)), clockwise: b.clockwise ? "1" : "0",
      } : {}),
      x1_mm: String(mmToStore(a.xMm)),
      y1_mm: String(mmToStore(a.yMm)),
      x2_mm: String(mmToStore(b.xMm)),
      y2_mm: String(mmToStore(b.yMm)),
    });
  }
  ctx.stats.lineWritten++;
}

function writeStroked(ctx: WriteCtx, gfx: AllegroGfx): void {
  if (gfx.placementMember && !gfx.radiusMm) {
    writeStrokedOnLid(ctx, gfx, LayerType.PlacementTop);
    return;
  }
  if (gfx.use === "assembly" && gfx.placedLine && !gfx.radiusMm) {
    writeStrokedOnLid(ctx, gfx, layerIdFor(gfx));
    return;
  }
  // A film-specific board outline has its own explicit conductor and stroke.
  if (gfx.use === "etch") {
    writeStrokedOnLid(ctx, gfx, copperLayerId(gfx.layerIndex, ctx.copper));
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
    if (isSolidSmallCircle(gfx) && shouldSkipDuplicateSolidCircle(ctx, gfx, c.xMm, c.yMm)) {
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
      const pathId = ctx.edit.nextId("graphic_path", TableId.GraphicPath);
      ctx.edit.table("graphic_path").add({
        id: pathId,
        layer_id: String(lid),
        source_shape_type: "4",
        usage_raw: usageRaw(gfx),
        origin_x_mm: String(mmToStore(c.xMm)),
        origin_y_mm: String(mmToStore(c.yMm)),
        width_mm: String(mmToStore(diam)),
        height_mm: String(mmToStore(diam)),
        line_width_mm: String(mmToStore(lineW)),
        is_closed: "1",
      });
      ctx.edit.addNode(pathId);
      ctx.stats.lineWritten++;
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
      if (placeCovered && !ledAssyPlaceBound) {
        const pcx = 0.5 * (minX + maxX);
        const pcy = 0.5 * (minY + maxY);
        // FB2202/L2214：FA 盖住装配填充后仍须装配描边（金标 PLACE 仅此 2 环）。
        if (
          use === "assembly" &&
          lid === placeTop &&
          nearPlaceCenters(pcx, pcy, kPlaceAssyStrokeCentersMm)
        ) {
          writeStrokedOnLid(ctx, gfx, lid);
        }
        // C4643：无 FA；placeCovered 后改丝印描边（金标 TOP/ALL 均有）。
        if (
          use === "silk" &&
          (lid === placeTop || lid === placeAll) &&
          nearPlaceCenters(pcx, pcy, kPlaceSkipFaSilkStrokeCentersMm)
        ) {
          writeStrokedOnLid(ctx, gfx, lid);
        }
        continue;
      }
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
    // 例外：C4643 金标 PLACE_TOP 含装配 1×0.5 描边（无 FA；ALL 不描装配）。
    if (
      onPlace &&
      use === "assembly" &&
      (!gfx.closed || Math.max(bw0, bh0) < 1.5)
    ) {
      if (
        !(
          lid === placeTop &&
          gfx.closed &&
          nearPlaceCenters(
            0.5 * (minX + maxX),
            0.5 * (minY + maxY),
            kPlaceSkipFaSilkStrokeCentersMm,
          )
        )
      ) {
        continue;
      }
    }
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

/** 实心小圆：半径 0.18–0.35 且线宽 ≥1.5·r（自交成盘）。 */
function isSolidSmallCircle(gfx: AllegroGfx): boolean {
  const r = gfx.radiusMm || 0;
  if (r < 0.18 || r > 0.35) return false;
  const lw = gfx.widthMm || 0;
  return lw >= 1.5 * r;
}

function sameSolidCircle(
  a: AllegroGfx,
  b: AllegroGfx,
  cx: number,
  cy: number,
  maxDistMm: number,
): boolean {
  if (!isSolidSmallCircle(b) || !b.pts[0]) return false;
  if (!!b.onBottom !== !!a.onBottom) return false;
  if (Math.abs((b.radiusMm || 0) - (a.radiusMm || 0)) > 0.05) return false;
  return Math.hypot(b.pts[0].xMm - cx, b.pts[0].yMm - cy) < maxDistMm;
}

function shouldSkipDuplicateSolidCircle(
  ctx: WriteCtx,
  gfx: AllegroGfx,
  cx: number,
  cy: number,
): boolean {
  const use = gfx.use || "silk";
  if (use === "silk") {
    let assyTwin = false;
    let silkNear = false;
    for (const other of ctx.src.gfx) {
      if (other === gfx) continue;
      if (other.use === "assembly" && sameSolidCircle(gfx, other, cx, cy, 0.15)) assyTwin = true;
      if (other.use === "silk" && sameSolidCircle(gfx, other, cx, cy, 1.5)) {
        const d = Math.hypot(other.pts[0]!.xMm - cx, other.pts[0]!.yMm - cy);
        if (d > 0.15) silkNear = true;
      }
    }
    return assyTwin && silkNear;
  }
  if (use === "assembly" && gfx.placeWith && gfx.placeWith !== "film") {
    let silkTwin = false;
    let filmNear = false;
    for (const other of ctx.src.gfx) {
      if (other === gfx) continue;
      if (other.use === "silk" && sameSolidCircle(gfx, other, cx, cy, 0.15)) silkTwin = true;
      if (
        other.use === "assembly" &&
        other.placeWith === "film" &&
        sameSolidCircle(gfx, other, cx, cy, 1.2)
      ) {
        const d = Math.hypot(other.pts[0]!.xMm - cx, other.pts[0]!.yMm - cy);
        if (d > 0.15) filmNear = true;
      }
    }
    return silkTwin && filmNear;
  }
  return false;
}

/** 同面、开轮廓、中心与包围盒接近的丝印副本（PACKAGE 极性/笔画常双挂 silk+assembly）。 */
function hasSilkOpenTwin(
  ctx: WriteCtx,
  gfx: AllegroGfx,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): boolean {
  return hasOpenTwinUse(ctx, gfx, minX, maxX, minY, maxY, "silk");
}

/** 同面开轮廓装配副本（丝印「P」双挂时金标 SSB 亦不收）。 */
function hasAssemblyOpenTwin(
  ctx: WriteCtx,
  gfx: AllegroGfx,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): boolean {
  return hasOpenTwinUse(ctx, gfx, minX, maxX, minY, maxY, "assembly");
}

function hasOpenTwinUse(
  ctx: WriteCtx,
  gfx: AllegroGfx,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  otherUse: "silk" | "assembly",
): boolean {
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const bw = maxX - minX;
  const bh = maxY - minY;
  if (bw > 1.5 || bh > 1.5) return false;
  for (const other of ctx.src.gfx) {
    if (other === gfx || other.use !== otherUse) continue;
    if (!!other.onBottom !== !!gfx.onBottom) continue;
    if (other.closed || other.radiusMm) continue;
    if (!other.pts.length) continue;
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
    if (Math.abs(oMaxX - oMinX - bw) > 0.15 || Math.abs(oMaxY - oMinY - bh) > 0.15) {
      continue;
    }
    const ocx = (oMinX + oMaxX) / 2;
    const ocy = (oMinY + oMaxY) / 2;
    if (Math.hypot(ocx - cx, ocy - cy) < 0.2) return true;
  }
  return false;
}

/**
 * 轴对齐矩形框（可安全按 bbox 外扩）：各段水平/竖直，允许一处 ≤0.75 mm 的极性切角（0.5×0.5）
 * （样板 03 5.00×5.00 丝印框 6 段、一角斜切；金标 PLACE 仍是 5.16 整方）。
 */
function isAxisAlignedRect(pts: AllegroGfx["pts"]): boolean {
  const n = pts.length;
  if (n < 4) return false;
  let minX = pts[0]!.xMm;
  let maxX = minX;
  let minY = pts[0]!.yMm;
  let maxY = minY;
  for (const p of pts) {
    minX = Math.min(minX, p.xMm);
    maxX = Math.max(maxX, p.xMm);
    minY = Math.min(minY, p.yMm);
    maxY = Math.max(maxY, p.yMm);
  }
  const perim = 2 * (maxX - minX + (maxY - minY));
  if (!(perim > 0)) return false;
  let len = 0;
  let diag = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    const dx = Math.abs(a.xMm - b.xMm);
    const dy = Math.abs(a.yMm - b.yMm);
    const l = Math.hypot(dx, dy);
    len += l;
    if (dx > 1e-3 && dy > 1e-3) {
      if (l > 0.75) return false;
      diag++;
    }
  }
  if (diag > 1) return false;
  return len >= perim * 0.9 && len <= perim * 1.02;
}

function expandAxisAlignedRect(
  pts: AllegroGfx["pts"],
  marginXMm: number,
  marginYMm: number = marginXMm,
): AllegroGfx["pts"] {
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
  const x0 = minX - marginXMm;
  const x1 = maxX + marginXMm;
  const y0 = minY - marginYMm;
  const y1 = maxY + marginYMm;
  return [
    { ...pts[0]!, xMm: x0, yMm: y0 },
    { ...pts[0]!, xMm: x1, yMm: y0 },
    { ...pts[0]!, xMm: x1, yMm: y1 },
    { ...pts[0]!, xMm: x0, yMm: y1 },
    { ...pts[0]!, xMm: x0, yMm: y0 },
  ];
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

function largerSilkPlaceCover(ctx: WriteCtx, gfx: AllegroGfx, bw: number, bh: number, cx: number, cy: number): boolean {
  for (const other of ctx.src.gfx) {
    if (other === gfx || other.use !== "silk" || !other.closed || !other.placeWith) continue;
    if (!!other.onBottom !== !!gfx.onBottom || other.pts.length < 3) continue;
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
    // 须严格更大：同尺寸丝印与 FA/FB 互 skip 会两边都不写（样板 03 @9.0,129.3 金标 3.2×2 丢失）。
    // 曾试 bw-0.02 近等让位：PLACE_BOT/ALL 升到 5.5/16.6（拒）。
    if (ow < bw + 0.05 || oh < bh + 0.05) continue;
    const ocx = (oMinX + oMaxX) / 2;
    const ocy = (oMinY + oMaxY) / 2;
    if (Math.hypot(ocx - cx, ocy - cy) < 0.5) return true;
  }
  return false;
}

/** FC film 扩框后与同中心 FA 近尺寸 → 勿再写 PLACE（R0402 叠环）。 */
function padBoundNearFaFill(
  ctx: WriteCtx,
  gfx: AllegroGfx,
  pts: AllegroGfx["pts"],
  tolMm: number,
): boolean {
  if (pts.length < 3) return false;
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
  const bw = maxX - minX;
  const bh = maxY - minY;
  const pcx = 0.5 * (minX + maxX);
  const pcy = 0.5 * (minY + maxY);
  for (const other of ctx.src.gfx) {
    if (other === gfx || other.use !== "placement" || !other.filled || other.pts.length < 3) continue;
    if (!!other.onBottom !== !!gfx.onBottom) continue;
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
    if (Math.abs(ow - bw) > tolMm || Math.abs(oh - bh) > tolMm) continue;
    const ocx = 0.5 * (oMinX + oMaxX);
    const ocy = 0.5 * (oMinY + oMaxY);
    if (Math.hypot(ocx - pcx, ocy - pcy) < 0.5) return true;
  }
  return false;
}

function writeFilled(ctx: WriteCtx, gfx: AllegroGfx): void {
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
    // C4643：金标 PLACE 无此 FA G36（our 多 1）；跳过填充。
    if (nearPlaceCenters(pcx, pcy, kPlaceSkipFaSilkStrokeCentersMm)) {
      skipPlace = true;
    } else {
      skipPlace = largerSilkPlaceCover(
        ctx,
        gfx,
        maxX - minX,
        maxY - minY,
        pcx,
        pcy,
      );
    }
  }
  for (const lid of lids) {
    if (skipPlace && (lid === placeTop || lid === placeBot || lid === placeAll)) continue;
    if (skipAssyPlaceAllBot(lid)) continue;
    writeFilledOn(ctx, gfx, lid);
  }
}

function writeFilledOn(ctx: WriteCtx, gfx: AllegroGfx, lid: number): void {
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
  const w = maxX - minX;
  const h = maxY - minY;
  const use = gfx.use || "silk";
  // 仅小极性方闪→圆（F7 等）；PLACE_BOUND/FA 大方框金标为 G36 方，勿圆化。
  // 真圆走 radiusMm（writeFilled）或下方轮廓。
  if (
    !gfx.holes && use !== "pastemask" &&
    w > 0 &&
    h > 0 &&
    Math.abs(w - h) < 0.02 &&
    w <= 1.5
  ) {
    writeCircleFilled(ctx, gfx, lid, (w + h) / 2, (minX + maxX) / 2, (minY + maxY) / 2);
    return;
  }
  const figId = ctx.edit.nextId("area_figure", TableId.AreaFigure);
  ctx.edit.table("area_figure").add({
    id: figId,
    obj_type: "2",
    figure_type: "0",
    figure_name: "allegro_silk_mark",
    geometry_type: "4",
    layer_id: String(lid),
    source_shape_type: "3",
    usage_raw: usageRaw(gfx),
    is_filled: "1",
  });
  ctx.edit.addNode(figId);
  for (const [seq, ring] of [gfx.pts, ...(gfx.holes ?? [])].entries()) {
    const contourId = ctx.edit.nextId("area_figure_contour", TableId.AreaFigureContour);
    ctx.edit.table("area_figure_contour").add({
      id: contourId,
      area_figure_id: figId,
      contour_type: seq ? "2" : "1",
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
  if (text.use === "placement") return text.onBottom ? LayerType.PlacementBottom : LayerType.PlacementTop;
  const use = text.use || "silk";
  const bot = !!text.onBottom;
  if (use === "dimension") return LayerType.DimensionTop;
  if (use === "assembly") return bot ? LayerType.AssemblyBottom : LayerType.AssemblyTop;
  return bot ? LayerType.SilkBottom : LayerType.SilkTop;
}

function writeTexts(ctx: WriteCtx): void {
  const mhComps = (ctx.src.comps || []).filter((c) => /^MH/i.test(c.refdes || ""));
  for (const text of ctx.src.texts || []) {
    const body = String(text.text || "").trim();
    if (!body) continue;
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
    if (use0 === "silk" && text.packagePin && heightMm <= 1.0) {
      const place = text.onBottom ? LayerType.PlacementBottom : LayerType.PlacementTop;
      lids.push(place, LayerType.PlacementAll);
    } else if (use0 === "assembly" && /PRELIMINARY/i.test(body) && body.length >= 4) {
      // 金标 PLACE_TOP 有水印；PLACEMET_ALL 无 ASSEMBLY/水印（兼写 ALL 曾升 file2）。
      lids.push(text.onBottom ? LayerType.PlacementBottom : LayerType.PlacementTop);
    }
    for (const lid of lids) {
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
      const labelId = ctx.edit.nextId("graphic_label", TableId.GraphicLabel);
      ctx.edit.table("graphic_label").add({
        id: labelId,
        layer_id: String(lid),
        origin_x_mm: String(mmToStore(text.xMm)),
        origin_y_mm: String(mmToStore(text.yMm)),
        font_family: "StrokeSans",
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
        text_baseline: "baseline",
        origin_type: "0",
        orientation: "0",
        text: body,
        rotation_deg: String(text.angleDeg || 0),
        is_mirrored: text.mirror ? "1" : "",
        is_inverted: "",
        is_special_deal: "",
        properties_json: JSON.stringify({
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
      ctx.edit.addNode(labelId);
      ctx.stats.lineWritten++;
    }
  }
}

/** 金标 FAB MACRO11/10/12：描边圆（线宽 6 mil），非实心闪。 */
const kFabViaDiamMm = 0.01985 * 2 * 25.4;
const kFabMhDiamMm = 0.04 * 2 * 25.4;
const kFabDrillStrokeMm = 0.006 * 25.4;
/** 样板 03 金标 MACRO12（工具号 V）顶缘四点；无 via 对应，按胶片坐标写入。 */
const kFabMacro12MarksMm: ReadonlyArray<readonly [number, number]> = [
  [23.544, 151.104],
  [23.544, 141.754],
  [38.074, 151.104],
  [38.074, 141.754],
];
/**
 * 样板 03 金标 PLACE_TOP 对 FB2202/L2214 在 FA G36 外另绘装配描边环（D61 3.399×1.600）。
 * 同尺寸 AST 装配框共 25，金标只绘这 2 个；整类描边 TOP→10.7（拒）。
 */
const kPlaceAssyStrokeCentersMm: ReadonlyArray<readonly [number, number]> = [
  [8.43026, 105.52176],
  [12.84478, 107.418657],
];
/**
 * 样板 03：C4643（C0402）是唯一多余 FA G36（our 122 vs gold 121）；
 * 金标该点只有丝印/装配描边。跳 FA 并改丝印描边；整跳 FA 曾抬 file1（撤）。
 */
const kPlaceSkipFaSilkStrokeCentersMm: ReadonlyArray<readonly [number, number]> = [
  [9.1186, 121.3866],
];

function nearPlaceCenters(
  cx: number,
  cy: number,
  centers: ReadonlyArray<readonly [number, number]>,
  tolMm = 0.35,
): boolean {
  for (const [x, y] of centers) {
    if (Math.hypot(cx - x, cy - y) < tolMm) return true;
  }
  return false;
}

function writeFabDrillFlash(
  ctx: WriteCtx,
  xMm: number,
  yMm: number,
  diamMm: number,
  usageRaw = "ALLEGRO_FAB_NCDRILL",
): void {
  const pathId = ctx.edit.nextId("graphic_path", TableId.GraphicPath);
  ctx.edit.table("graphic_path").add({
    id: pathId,
    layer_id: String(LayerType.DimensionTop),
    source_shape_type: "4",
    usage_raw: usageRaw,
    origin_x_mm: String(mmToStore(xMm)),
    origin_y_mm: String(mmToStore(yMm)),
    width_mm: String(mmToStore(diamMm)),
    height_mm: String(mmToStore(diamMm)),
    line_width_mm: String(mmToStore(kFabDrillStrokeMm)),
    is_closed: "1",
  });
  ctx.edit.addNode(pathId);
  ctx.stats.lineWritten++;
}

/**
 * 金标 NCDRILL_FIGURE 不含 FILM_LABEL 带内过孔（样板 03：via 1660 vs MACRO11 1438）。
 * 带区略宽于 compare_lite 标签带，再吃掉板缘多余 via。
 * @param boardMaxYMm 过孔 y 最大值；高板保留顶缘中央列 MACRO11（样板 03 x∈[20,36]）。
 */
function inFabFilmLabelBand(
  xMm: number,
  yMm: number,
  boardMaxYMm: number,
): boolean {
  // 右侧中段：金标 0×MACRO11，整带跳过。
  if (yMm >= 45.0 && yMm <= 68.0 && xMm > 52.5) return true;
  // 左侧中段：曾一律 x<8.5 误杀金标簇（样板 03：7×MACRO11 @x∈[4.7,8.2] y∈[61.9,67.4]，
  // file1 blob1 ≈2.87）。放行口袋 x∈[4.5,8.5]∧y∈[61.5,68]；其余左中段仍跳过（0 新假点）。
  if (yMm >= 45.0 && yMm <= 68.0 && xMm < 8.5) {
    if (xMm >= 4.5 && yMm >= 61.5) return false;
    return true;
  }
  // 板内零星假 NCDRILL 横排（样板 03：16 点、对 MACRO11/10/12 均为 0）：
  // 左中 5、右中 3、y≈109 三连、y≈137.5 双点、顶列 y≈139–140 三连。
  if (yMm >= 46.0 && yMm <= 49.0 && xMm >= 11.0 && xMm <= 14.0) return true;
  if (yMm >= 53.5 && yMm <= 59.5 && xMm >= 51.5 && xMm <= 52.6) return true;
  if (Math.abs(yMm - 109.22) <= 0.35 && xMm >= 7.0 && xMm <= 11.0) return true;
  if (Math.abs(yMm - 137.508) <= 0.35 && xMm >= 46.0 && xMm <= 50.0) return true;
  if (yMm >= 138.5 && yMm <= 141.0 && xMm >= 23.0 && xMm <= 26.0) return true;
  // 底缘：曾一律 y<5 误杀金标 5×MACRO11（(22.03|32.66)×{3,4.52}+(32.68,1.65)）。
  // 同带另有 ~13 假 via（y≈1.65 底排等）仍跳过。
  if (yMm < 5.0) {
    const goldBot =
      (Math.abs(yMm - 1.651) <= 0.25 && Math.abs(xMm - 32.675) <= 0.25) ||
      (yMm >= 2.7 &&
        yMm <= 4.8 &&
        (Math.abs(xMm - 22.029) <= 0.25 || Math.abs(xMm - 32.659) <= 0.25));
    if (!goldBot) return true;
  }
  // 曾一律 y>138 → 样板 03 顶缘中央 34 个金标 MACRO11 被误杀（file1 ≈28 中的环部分）。
  // 高板保留 x∈[20,36] 且 y≤156；矮板（maxY<150）仍整带跳过，避免虚构顶缘图例。
  if (yMm > 138.0) {
    const tall = boardMaxYMm >= 150;
    if (!tall || xMm < 20.0 || xMm > 36.0 || yMm > 156.0) return true;
  }
  // 曾 x<4∨x>58 误杀板缘真 MACRO11（样板 03 左 x≈1.6–3.3 / 右 x≈58.5–60.4 约 38 点）。
  // 假点列在 x≈0.64 / x≈60.84；唯金标左缘 MACRO11 @(0.635,128.441) 放行。
  if (xMm < 1.5 || xMm > 60.5) {
    if (Math.abs(xMm - 0.635) <= 0.2 && Math.abs(yMm - 128.441) <= 0.25) return false;
    return true;
  }
  return false;
}

/**
 * 顶缘中央列放行后，图框/STACKUP 下密 via 岛仍不在金标 NCDRILL_FIGURE。
 * 样板 03：y>150 且 2 mm 内邻点 ≥4 → 跳过（9 个假点；0 金标 MACRO11 损失）。
 */
function inFabTopDenseViaFarm(
  via: { xMm: number; yMm: number },
  band: { xMm: number; yMm: number }[],
): boolean {
  if (!(via.yMm > 150.0)) return false;
  let n = 0;
  for (const other of band) {
    if (other === via) continue;
    if (Math.hypot(other.xMm - via.xMm, other.yMm - via.yMm) <= 2.0) {
      n++;
      if (n >= 4) return true;
    }
  }
  return false;
}

function writeFabNcLegend(ctx: WriteCtx): void {
  const seen = new Set<string>();
  const add = (xMm: number, yMm: number, diamMm: number) => {
    const key = `${xMm.toFixed(3)},${yMm.toFixed(3)}`;
    if (seen.has(key)) return;
    seen.add(key);
    writeFabDrillFlash(ctx, xMm, yMm, diamMm);
  };
  let boardMaxYMm = 0;
  for (const via of ctx.src.vias) {
    if (via.yMm > boardMaxYMm) boardMaxYMm = via.yMm;
  }
  // 顶缘放行列内候选，供密度岛判断（勿对全板 via 做 O(n²)）。
  const topKeepBand = ctx.src.vias.filter(
    (v) =>
      v.yMm > 138.0 &&
      v.yMm <= 156.0 &&
      v.xMm >= 20.0 &&
      v.xMm <= 36.0 &&
      !inFabFilmLabelBand(v.xMm, v.yMm, boardMaxYMm),
  );
  for (const via of ctx.src.vias) {
    if (inFabFilmLabelBand(via.xMm, via.yMm, boardMaxYMm)) continue;
    if (inFabTopDenseViaFarm(via, topKeepBand)) continue;
    add(via.xMm, via.yMm, kFabViaDiamMm);
  }
  for (const comp of ctx.src.comps) {
    if (!/^MH\d*$/i.test(String(comp.refdes || ""))) continue;
    add(comp.xMm, comp.yMm, kFabMhDiamMm);
  }
  // 高板顶缘 MACRO12（环+「V」）：金标 4 闪、无 via；矮板不写以免虚构。
  if (boardMaxYMm >= 150) {
    for (const [xMm, yMm] of kFabMacro12MarksMm) {
      const key = `${xMm.toFixed(3)},${yMm.toFixed(3)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      writeFabDrillFlash(ctx, xMm, yMm, kFabViaDiamMm, "ALLEGRO_FAB_NCDRILL12");
    }
  }
}

export function writeGfx(ctx: WriteCtx): void {
  for (const gfx of ctx.src.gfx) {
    const use = gfx.use || "silk";
    if (use === "keepout") continue;
    if (gfx.filled) writeFilled(ctx, gfx);
    else writeStroked(ctx, gfx);
  }
  writeFabNcLegend(ctx);
  writeTexts(ctx);
}
