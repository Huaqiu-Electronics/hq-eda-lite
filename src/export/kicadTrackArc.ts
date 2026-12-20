/**
 * KiCad PCB_ARC 走线 → Gerber 弧：与 pcbnew/plot_board_layers.cpp + GERBER_plotter::Arc 同构。
 *
 *   center = CalcArcCenter(start, mid, end)  （VECTOR2I，含 10/100 nm 圆整规则）
 *   R      = center.Distance(start)
 *   a0     = EDA_ANGLE(start-center).Normalize(); sweep = GetAngle()
 *   start' = KiROUND(center + R·cos/sin(a0)); end' = KiROUND(center + R·cos/sin(a0+sweep))
 *   I/J    = center − start'
 *
 * 输入/输出均为 HQ 坐标 mm（Y 向上）；KiCad 内部 IU=nm、Y 向下，这里取反还原。
 * 无启发式：每一步都是 KiCad 源码里的确定性运算。
 */

const DEG2RAD = Math.PI / 180;

type V = { x: number; y: number };

function kiRound(v: number): number {
  const r = v < 0 ? v - 0.5 : v + 0.5;
  return Math.trunc(r);
}

function normalize(a: number): number {
  while (a < -0.0) a += 360;
  while (a >= 360) a -= 360;
  return a;
}

function normalize180(a: number): number {
  while (a <= -180) a += 360;
  while (a > 180) a -= 360;
  return a;
}

/** EDA_ANGLE(VECTOR2D) 度数。 */
function angleOfDeg(x: number, y: number): number {
  if (x === 0 && y === 0) return 0;
  if (y === 0) return x >= 0 ? 0 : -180;
  if (x === 0) return y >= 0 ? 90 : -90;
  if (x === y) return x >= 0 ? 45 : -180 + 45;
  if (x === -y) return x >= 0 ? -45 : 180 - 45;
  return Math.atan2(y, x) / DEG2RAD;
}

function angCos(deg: number): number {
  const t = normalize(deg);
  if (t === 0) return 1;
  if (t === 180) return -1;
  if (t === 90 || t === 270) return 0;
  if (t === 45 || t === 315) return Math.SQRT1_2;
  if (t === 135 || t === 225) return -Math.SQRT1_2;
  return Math.cos(deg * DEG2RAD);
}

function angSin(deg: number): number {
  const t = normalize(deg);
  if (t === 0 || t === 180) return 0;
  if (t === 45 || t === 135) return Math.SQRT1_2;
  if (t === 225 || t === 315) return -Math.SQRT1_2;
  if (t === 90) return 1;
  if (t === 270) return -1;
  return Math.sin(deg * DEG2RAD);
}

/** trigo.cpp CalcArcCenter(VECTOR2D, VECTOR2D, VECTOR2D)。 */
function calcArcCenterD(s: V, m: V, e: V): V {
  const eps = Number.EPSILON;
  let yDelta21 = m.y - s.y;
  let xDelta21 = m.x - s.x;
  const yDelta32 = e.y - m.y;
  let xDelta32 = e.x - m.x;

  if (
    (xDelta21 === 0 && yDelta32 === 0) ||
    (yDelta21 === 0 && xDelta32 === 0)
  ) {
    return { x: (s.x + e.x) / 2, y: (s.y + e.y) / 2 };
  }
  if (xDelta21 === 0) xDelta21 = eps;
  if (xDelta32 === 0) xDelta32 = -eps;

  let aSlope = yDelta21 / xDelta21;
  let bSlope = yDelta32 / xDelta32;
  const norm = (a: number, b: number) => Math.hypot(a, b);
  const daSlope = aSlope * norm(0.5 / yDelta21, 0.5 / xDelta21);
  const dbSlope = bSlope * norm(0.5 / yDelta32, 0.5 / xDelta32);

  if (aSlope === bSlope) {
    if (s.x === e.x && s.y === e.y) {
      return { x: (s.x + m.x) / 2, y: (s.y + m.y) / 2 };
    }
    aSlope += eps;
    bSlope -= eps;
  }
  if (aSlope === 0) aSlope = 1e-10;
  if (bSlope === 0) bSlope = 1e-10;

  const abSlopeStartEndY = aSlope * bSlope * (s.y - e.y);
  const dabSlopeStartEndY =
    abSlopeStartEndY *
    Math.sqrt(
      ((daSlope / aSlope) * daSlope) / aSlope +
        ((dbSlope / bSlope) * dbSlope) / bSlope +
        ((Math.SQRT1_2 / (s.y - e.y)) * Math.SQRT1_2) / (s.y - e.y),
    );

  const bSlopeStartMidX = bSlope * (s.x + m.x);
  const dbSlopeStartMidX =
    bSlopeStartMidX *
    Math.sqrt(
      ((dbSlope / bSlope) * dbSlope) / bSlope +
        ((Math.SQRT1_2 / (s.x + m.x)) * Math.SQRT1_2) / (s.x + m.x),
    );

  const aSlopeMidEndX = aSlope * (m.x + e.x);
  const daSlopeMidEndX =
    aSlopeMidEndX *
    Math.sqrt(
      ((daSlope / aSlope) * daSlope) / aSlope +
        ((Math.SQRT1_2 / (m.x + e.x)) * Math.SQRT1_2) / (m.x + e.x),
    );

  const twiceBASlopeDiff = 2 * (bSlope - aSlope);
  const dtwiceBASlopeDiff = 2 * Math.sqrt(dbSlope * dbSlope + daSlope * daSlope);

  const centerNumeratorX = abSlopeStartEndY + bSlopeStartMidX - aSlopeMidEndX;
  const dCenterNumeratorX = Math.sqrt(
    dabSlopeStartEndY * dabSlopeStartEndY +
      dbSlopeStartMidX * dbSlopeStartMidX +
      daSlopeMidEndX * daSlopeMidEndX,
  );

  const centerX =
    (abSlopeStartEndY + bSlopeStartMidX - aSlopeMidEndX) / twiceBASlopeDiff;
  const dCenterX =
    centerX *
    Math.sqrt(
      ((dCenterNumeratorX / centerNumeratorX) * dCenterNumeratorX) /
        centerNumeratorX +
        ((dtwiceBASlopeDiff / twiceBASlopeDiff) * dtwiceBASlopeDiff) /
          twiceBASlopeDiff,
    );

  const centerNumeratorY = (s.x + m.x) / 2 - centerX;
  const dCenterNumeratorY = Math.sqrt(1 / 8 + dCenterX * dCenterX);
  const centerFirstTerm = centerNumeratorY / aSlope;
  const dcenterFirstTermY =
    centerFirstTerm *
    Math.sqrt(
      ((dCenterNumeratorY / centerNumeratorY) * dCenterNumeratorY) /
        centerNumeratorY +
        ((daSlope / aSlope) * daSlope) / aSlope,
    );
  const centerY = centerFirstTerm + (s.y + m.y) / 2;
  const dCenterY = Math.sqrt(dcenterFirstTermY * dcenterFirstTermY + 1 / 8);

  const r100X = Math.floor((centerX + 50) / 100) * 100;
  const r100Y = Math.floor((centerY + 50) / 100) * 100;
  const r10X = Math.floor((centerX + 5) / 10) * 10;
  const r10Y = Math.floor((centerY + 5) / 10) * 10;

  if (Math.abs(r100X - centerX) < dCenterX && Math.abs(r100Y - centerY) < dCenterY) {
    return { x: r100X, y: r100Y };
  }
  if (Math.abs(r10X - centerX) < dCenterX && Math.abs(r10Y - centerY) < dCenterY) {
    return { x: r10X, y: r10Y };
  }
  return { x: centerX, y: centerY };
}

/** trigo.cpp CalcArcCenter(VECTOR2I, …) → KiROUND。 */
function calcArcCenterI(s: V, m: V, e: V): V {
  const c = calcArcCenterD(s, m, e);
  const lo = -2147483648 + 100;
  const hi = 2147483647 - 100;
  const clamp = (v: number) => Math.min(hi, Math.max(lo, v));
  return { x: kiRound(clamp(c.x)), y: kiRound(clamp(c.y)) };
}

export type KicadTrackArcPlot =
  | {
      kind: "arc";
      /** HQ mm */
      cx: number;
      cy: number;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      /** HQ Y-up 视角下顺时针；与 GERBER_plotter（start>end → G03）一致。 */
      clockwise: boolean;
    }
  | {
      kind: "poly";
      /** HQ mm 折线点（含起终点） */
      pts: Array<{ x: number; y: number }>;
    }
  | { kind: "segment"; x1: number; y1: number; x2: number; y2: number };

const toIu = (mm: number) => Math.round(mm * 1e6);
const fromIu = (iu: number) => iu / 1e6;

/**
 * @param hq* HQ mm（Y 向上）。KiCad IU Y 向下 → 取反。
 * @returns undefined 表示无法套用（退化三点），调用方沿用原路径。
 */
export function kicadTrackArcPlot(
  hqX1: number,
  hqY1: number,
  hqMx: number,
  hqMy: number,
  hqX2: number,
  hqY2: number,
): KicadTrackArcPlot | undefined {
  const S: V = { x: toIu(hqX1), y: -toIu(hqY1) };
  const M: V = { x: toIu(hqMx), y: -toIu(hqMy) };
  const E: V = { x: toIu(hqX2), y: -toIu(hqY2) };

  const center = calcArcCenterI(S, M, E);
  const radius = Math.hypot(S.x - center.x, S.y - center.y);
  if (!(radius < 2147483647 / 2) || !Number.isFinite(radius)) {
    return { kind: "segment", x1: hqX1, y1: hqY1, x2: hqX2, y2: hqY2 };
  }
  // PCB_ARC::IsDegenerated(10)
  if (
    Math.hypot(M.x - S.x, M.y - S.y) < 10 &&
    Math.hypot(M.x - E.x, M.y - E.y) < 10
  ) {
    return { kind: "segment", x1: hqX1, y1: hqY1, x2: hqX2, y2: hqY2 };
  }

  const a0 = normalize(angleOfDeg(S.x - center.x, S.y - center.y));
  const aMid = angleOfDeg(M.x - center.x, M.y - center.y);
  const aSt = angleOfDeg(S.x - center.x, S.y - center.y);
  const aEnd = angleOfDeg(E.x - center.x, E.y - center.y);
  const angle1 = normalize180(aMid - aSt);
  const angle2 = normalize180(aEnd - aMid);
  const sweep = angle1 + angle2;

  const arcLength = Math.abs(radius * sweep * DEG2RAD);
  const toHq = (x: number, y: number) => ({ x: fromIu(x), y: -fromIu(y) });

  if (arcLength < 100 || Math.abs(sweep) < 0.1) {
    // PLOTTER::polyArc
    let startAngle = a0;
    let endAngle = startAngle + sweep;
    if (sweep < 0) {
      const t = startAngle;
      startAngle = endAngle;
      endAngle = t;
    }
    const pts: Array<{ x: number; y: number }> = [];
    const at = (deg: number) =>
      toHq(
        kiRound(center.x + radius * angCos(deg)),
        kiRound(center.y + radius * angSin(deg)),
      );
    pts.push(at(startAngle));
    for (let ii = startAngle + 5; ii < endAngle; ii += 5) pts.push(at(ii));
    pts.push(at(endAngle));
    return { kind: "poly", pts };
  }

  const endAngle = a0 + sweep;
  const sx = kiRound(center.x + radius * angCos(a0));
  const sy = kiRound(center.y + radius * angSin(a0));
  const ex = kiRound(center.x + radius * angCos(endAngle));
  const ey = kiRound(center.y + radius * angSin(endAngle));
  const c = toHq(center.x, center.y);
  const s = toHq(sx, sy);
  const e = toHq(ex, ey);
  return {
    kind: "arc",
    cx: c.x,
    cy: c.y,
    x1: s.x,
    y1: s.y,
    x2: e.x,
    y2: e.y,
    // plotArc: aStartAngle > aEndAngle → G03(CCW)；sweep<0 ⇒ end<start
    clockwise: !(a0 > endAngle),
  };
}
