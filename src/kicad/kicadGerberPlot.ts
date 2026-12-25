/**
 * KiCad 10 Pcbnew Gerber 出图几何：IU=1nm。
 * 圆弧按 CalcArcCenter + ThickArc 重建端点；圆半径取 KiROUND(Distance)。
 * 与随包金标 Edge/丝印笔画对齐，不在导出侧改坐标。
 */

const IU_PER_MM = 1e6;

/** KiCad KiROUND：半值远离 0，再向 0 截断。 */
export function kiRound(v: number): number {
  return Math.trunc(v < 0 ? v - 0.5 : v + 0.5);
}

export function mmToIu(mm: number): number {
  return kiRound(mm * IU_PER_MM);
}

export function iuToMm(iu: number): number {
  return iu / IU_PER_MM;
}

/** KiCad RotatePoint（Y 向下，整数 nm）。0/90/180/270 走精确轴交换。 */
export function kicadRotateIu(
  x: number,
  y: number,
  angleDeg: number,
): { x: number; y: number } {
  let a = angleDeg;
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

/**
 * KiCad FlashPadCustom：局部轮廓先按焊盘绝对角转到板坐标，再转回局部写 AM。
 * 非正交角两次 KiROUND 会留下 1 nm 差（0198 LPS4018 225° → 1.014999）。
 * 入参/出参为 HQ Y-up 毫米。
 */
export function kicadFreePolyPlotLocalMm(
  pts: { x: number; y: number }[],
  orientDeg: number,
): { x: number; y: number }[] {
  return pts.map((p) => {
    const down = kicadRotateIu(mmToIu(p.x), mmToIu(-p.y), orientDeg);
    const local = kicadRotateIu(down.x, down.y, -orientDeg);
    return { x: iuToMm(local.x), y: iuToMm(-local.y) };
  });
}

/** KiCad RotatePoint（Y 向下）：封装局部 IU 点绕原点旋转后再加板坐标。 */
export function mapLocalIuMm(
  lxMm: number,
  lyMm: number,
  oxMm: number,
  oyMm: number,
  angleDeg: number,
): { x: number; y: number } {
  const rotated = kicadRotateIu(mmToIu(lxMm), mmToIu(lyMm), angleDeg);
  return { x: oxMm + iuToMm(rotated.x), y: oyMm + iuToMm(rotated.y) };
}

function hypot2(x: number, y: number): number {
  return Math.hypot(x, y);
}

/**
 * KiCad CalcArcCenter(VECTOR2D)。除零走 IEEE Inf/NaN：
 * start.y==end.y 时不确定度为 NaN，100nm 吸附条件失败，圆心保持原值。
 */
export function calcArcCenterIu(
  sx: number,
  sy: number,
  mx: number,
  my: number,
  ex: number,
  ey: number,
): { x: number; y: number } {
  const minX = Math.min(sx, mx, ex);
  const maxX = Math.max(sx, mx, ex);
  const minY = Math.min(sy, my, ey);
  const maxY = Math.max(sy, my, ey);
  if (maxX - minX < 5 && maxY - minY < 5) {
    return { x: (sx + mx + ex) / 3, y: (sy + my + ey) / 3 };
  }
  let yDelta21 = my - sy;
  let xDelta21 = mx - sx;
  const yDelta32 = ey - my;
  let xDelta32 = ex - mx;
  if ((xDelta21 === 0 && yDelta32 === 0) || (yDelta21 === 0 && xDelta32 === 0)) {
    return { x: (sx + ex) / 2, y: (sy + ey) / 2 };
  }
  const eps = Number.EPSILON;
  if (xDelta21 === 0) xDelta21 = eps;
  if (xDelta32 === 0) xDelta32 = -eps;
  let aSlope = yDelta21 / xDelta21;
  let bSlope = yDelta32 / xDelta32;
  const daSlope = aSlope * hypot2(0.5 / yDelta21, 0.5 / xDelta21);
  const dbSlope = bSlope * hypot2(0.5 / yDelta32, 0.5 / xDelta32);
  if (aSlope === bSlope) {
    if (sx === ex && sy === ey) {
      return { x: (sx + mx) / 2, y: (sy + my) / 2 };
    }
    aSlope += eps;
    bSlope -= eps;
  }
  if (aSlope === 0) aSlope = 1e-10;
  if (bSlope === 0) bSlope = 1e-10;
  const abSlopeStartEndY = aSlope * bSlope * (sy - ey);
  const dabSlopeStartEndY =
    abSlopeStartEndY *
    Math.sqrt(
      (daSlope / aSlope) * (daSlope / aSlope) +
        (dbSlope / bSlope) * (dbSlope / bSlope) +
        (Math.SQRT1_2 / (sy - ey)) * (Math.SQRT1_2 / (sy - ey)),
    );
  const bSlopeStartMidX = bSlope * (sx + mx);
  const dbSlopeStartMidX =
    bSlopeStartMidX *
    Math.sqrt(
      (dbSlope / bSlope) * (dbSlope / bSlope) +
        (Math.SQRT1_2 / (sx + mx)) * (Math.SQRT1_2 / (sx + mx)),
    );
  const aSlopeMidEndX = aSlope * (mx + ex);
  const daSlopeMidEndX =
    aSlopeMidEndX *
    Math.sqrt(
      (daSlope / aSlope) * (daSlope / aSlope) +
        (Math.SQRT1_2 / (mx + ex)) * (Math.SQRT1_2 / (mx + ex)),
    );
  const twiceBASlopeDiff = 2 * (bSlope - aSlope);
  const dtwiceBASlopeDiff = 2 * Math.sqrt(dbSlope * dbSlope + daSlope * daSlope);
  const centerNumeratorX =
    abSlopeStartEndY + bSlopeStartMidX - aSlopeMidEndX;
  const dCenterNumeratorX = Math.sqrt(
    dabSlopeStartEndY * dabSlopeStartEndY +
      dbSlopeStartMidX * dbSlopeStartMidX +
      daSlopeMidEndX * daSlopeMidEndX,
  );
  const centerX = centerNumeratorX / twiceBASlopeDiff;
  const dCenterX =
    centerX *
    Math.sqrt(
      (dCenterNumeratorX / centerNumeratorX) *
        (dCenterNumeratorX / centerNumeratorX) +
        (dtwiceBASlopeDiff / twiceBASlopeDiff) *
          (dtwiceBASlopeDiff / twiceBASlopeDiff),
    );
  const centerNumeratorY = (sx + mx) / 2 - centerX;
  const dCenterNumeratorY = Math.sqrt(1 / 8 + dCenterX * dCenterX);
  const centerFirstTerm = centerNumeratorY / aSlope;
  const dcenterFirstTermY =
    centerFirstTerm *
    Math.sqrt(
      (dCenterNumeratorY / centerNumeratorY) *
        (dCenterNumeratorY / centerNumeratorY) +
        (daSlope / aSlope) * (daSlope / aSlope),
    );
  const centerY = centerFirstTerm + (sy + my) / 2;
  const dCenterY = Math.sqrt(dcenterFirstTermY * dcenterFirstTermY + 1 / 8);
  const rounded100CenterX = Math.floor((centerX + 50) / 100) * 100;
  const rounded100CenterY = Math.floor((centerY + 50) / 100) * 100;
  const rounded10CenterX = Math.floor((centerX + 5) / 10) * 10;
  const rounded10CenterY = Math.floor((centerY + 5) / 10) * 10;
  if (
    Math.abs(rounded100CenterX - centerX) < dCenterX &&
    Math.abs(rounded100CenterY - centerY) < dCenterY
  ) {
    return { x: rounded100CenterX, y: rounded100CenterY };
  }
  if (
    Math.abs(rounded10CenterX - centerX) < dCenterX &&
    Math.abs(rounded10CenterY - centerY) < dCenterY
  ) {
    return { x: rounded10CenterX, y: rounded10CenterY };
  }
  return { x: centerX, y: centerY };
}

function angleFromVec(x: number, y: number): number {
  if (x === 0 && y === 0) return 0;
  if (y === 0) return x >= 0 ? 0 : -180;
  if (x === 0) return y >= 0 ? 90 : -90;
  if (x === y) return x >= 0 ? 45 : -135;
  if (x === -y) return x >= 0 ? -45 : 135;
  return (Math.atan2(y, x) * 180) / Math.PI;
}

function normalizeDeg(a: number): number {
  let v = a;
  while (v < 0) v += 360;
  while (v >= 360) v -= 360;
  return v;
}

function normalizeNegDeg(a: number): number {
  let v = a;
  while (v <= -360) v += 360;
  while (v > 0) v -= 360;
  return v;
}

function cosEda(deg: number): number {
  const t = normalizeDeg(deg);
  if (t === 0) return 1;
  if (t === 180) return -1;
  if (t === 90 || t === 270) return 0;
  if (t === 45 || t === 315) return Math.SQRT1_2;
  if (t === 135 || t === 225) return -Math.SQRT1_2;
  return Math.cos((deg * Math.PI) / 180);
}

function sinEda(deg: number): number {
  const t = normalizeDeg(deg);
  if (t === 0 || t === 180) return 0;
  if (t === 45 || t === 135) return Math.SQRT1_2;
  if (t === 225 || t === 315) return -Math.SQRT1_2;
  if (t === 90) return 1;
  if (t === 270) return -1;
  return Math.sin((deg * Math.PI) / 180);
}

export type PlottedArc = {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  clockwise: boolean;
};

/**
 * 按 Pcbnew ThickArc/GERBER plotArc 重建板坐标圆弧。
 * 无 mid 的旧格式弧使用已存圆心。
 */
export function plotKicadArcMm(
  x1Mm: number,
  y1Mm: number,
  x2Mm: number,
  y2Mm: number,
  cxMm: number,
  cyMm: number,
  mid?: { xMm: number; yMm: number },
): PlottedArc | undefined {
  const sx = mmToIu(x1Mm);
  const sy = mmToIu(y1Mm);
  const ex = mmToIu(x2Mm);
  const ey = mmToIu(y2Mm);
  if (sx === ex && sy === ey) return undefined;
  let icx: number;
  let icy: number;
  let mx = 0;
  let my = 0;
  if (mid) {
    mx = mmToIu(mid.xMm);
    my = mmToIu(mid.yMm);
    const c = calcArcCenterIu(sx, sy, mx, my, ex, ey);
    icx = kiRound(c.x);
    icy = kiRound(c.y);
  } else {
    icx = mmToIu(cxMm);
    icy = mmToIu(cyMm);
    mx = sx;
    my = sy;
  }
  const startAngle = angleFromVec(sx - icx, sy - icy);
  const endAngle = angleFromVec(ex - icx, ey - icy);
  let angle = endAngle - startAngle;
  const det = mid
    ? (ex - sx) * (my - sy) - (ey - sy) * (mx - sx)
    : (ex - sx) * (sy - icy) - (ey - sy) * (sx - icx);
  // 扫角方向只决定重建端点；入库 clockwise 仍由 parseArc + Y 翻转负责。
  const cwSweep = det <= 0;
  angle = cwSweep ? normalizeDeg(angle) : normalizeNegDeg(angle);
  const radius = hypot2(sx - icx, sy - icy);
  if (!(radius > 0) || !Number.isFinite(radius)) return undefined;
  const ea = startAngle + angle;
  const psx = kiRound(icx + radius * cosEda(startAngle));
  const psy = kiRound(icy + radius * sinEda(startAngle));
  const pex = kiRound(icx + radius * cosEda(ea));
  const pey = kiRound(icy + radius * sinEda(ea));
  return {
    x1Mm: iuToMm(psx),
    y1Mm: iuToMm(psy),
    x2Mm: iuToMm(pex),
    y2Mm: iuToMm(pey),
    cxMm: iuToMm(icx),
    cyMm: iuToMm(icy),
    radiusMm: radius / IU_PER_MM,
    clockwise: cwSweep,
  };
}

/** 圆心/端点先入 IU，半径 KiROUND(Distance)，直径 = 2×半径。 */
export function plotKicadCircleMm(
  cxMm: number,
  cyMm: number,
  radiusMm: number,
): { cxMm: number; cyMm: number; radiusMm: number } {
  const cx = mmToIu(cxMm);
  const cy = mmToIu(cyMm);
  const r = Math.max(1, kiRound(radiusMm * IU_PER_MM));
  return { cxMm: iuToMm(cx), cyMm: iuToMm(cy), radiusMm: iuToMm(r) };
}
