/** 原有贴装轮廓与丝印几何辅助函数，独立制片在写出入口按正式层处理。 */
import type { AllegroComp, AllegroGfx, AllegroPt } from "../types.js";
import type { WriteCtx } from "./context.js";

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
export function expandToPadPlaceBound(ctx: WriteCtx, gfx: AllegroGfx, pts: AllegroGfx["pts"]): AllegroGfx["pts"] {
  if (pts.length < 3 || !isAxisAlignedRect(pts)) return pts;
  const box = gfxAabb(pts);
  const target = padPlaceBoundSize(ctx, gfx, box.w, box.h, box.cx, box.cy);
  if (!target) return pts;
  const mx = (target.w - box.w) / 2;
  const my = (target.h - box.h) / 2;
  if (mx < 1e-4 && my < 1e-4) return pts;
  return expandAxisAlignedRect(pts, mx, my);
}

/** 实心小圆：半径 0.18–0.35 且线宽 ≥1.5·r（自交成盘）。 */
export function isSolidSmallCircle(gfx: AllegroGfx): boolean {
  const r = gfx.radiusMm || 0;
  if (r < 0.18 || r > 0.35) return false;
  const lw = gfx.widthMm || 0;
  return lw >= 1.5 * r;
}

export function sameSolidCircle(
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

export function shouldSkipDuplicateSolidCircle(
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
export function hasSilkOpenTwin(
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
export function hasAssemblyOpenTwin(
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
export function isAxisAlignedRect(pts: AllegroGfx["pts"]): boolean {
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

export function expandAxisAlignedRect(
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

export function largerSilkPlaceCover(ctx: WriteCtx, gfx: AllegroGfx, bw: number, bh: number, cx: number, cy: number): boolean {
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
export function padBoundNearFaFill(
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
