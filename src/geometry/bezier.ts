export interface Polyline {
  xs: number[];
  ys: number[];
}

export function bezier2Points(
  x1: number,
  y1: number,
  c1x: number,
  c1y: number,
  x2: number,
  y2: number,
  steps = 16
): Polyline {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    xs.push(u * u * x1 + 2 * u * t * c1x + t * t * x2);
    ys.push(u * u * y1 + 2 * u * t * c1y + t * t * y2);
  }
  return { xs, ys };
}

export function bezier3Points(
  x1: number,
  y1: number,
  c1x: number,
  c1y: number,
  c2x: number,
  c2y: number,
  x2: number,
  y2: number,
  steps = 20
): Polyline {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    xs.push(
      u * u * u * x1 + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x2
    );
    ys.push(
      u * u * u * y1 + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * y2
    );
  }
  return { xs, ys };
}

/**
 * KiCad Gerber `BezierCurve(..., aTolerance=0)` → `BEZIER_POLY::GetPoly` 默认
 * `aMaxError=10` IU（PCB IU=nm）→ 10nm。与固定 12 段不同，按弦高误差递归细分。
 */
export const KICAD_BEZIER_MAX_ERROR_MM = 10e-6;

function distPointToSegMm(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-30) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function cubicBezierFlatEnough(
  x1: number,
  y1: number,
  c1x: number,
  c1y: number,
  c2x: number,
  c2y: number,
  x2: number,
  y2: number,
  maxErrorMm: number,
): boolean {
  return (
    distPointToSegMm(c1x, c1y, x1, y1, x2, y2) <= maxErrorMm &&
    distPointToSegMm(c2x, c2y, x1, y1, x2, y2) <= maxErrorMm
  );
}

type BezPt = { x: number; y: number };

const kiRound = (v: number) => (v < 0 ? Math.trunc(v - 0.5) : Math.trunc(v + 0.5));
const bezSub = (a: BezPt, b: BezPt): BezPt => ({ x: a.x - b.x, y: a.y - b.y });
const bezAdd = (a: BezPt, b: BezPt): BezPt => ({ x: a.x + b.x, y: a.y + b.y });
const bezMul = (a: BezPt, t: number): BezPt => ({ x: a.x * t, y: a.y * t });
const bezDot = (a: BezPt, b: BezPt) => a.x * b.x + a.y * b.y;
const bezCross = (a: BezPt, b: BezPt) => a.x * b.y - a.y * b.x;
const bezLen2 = (a: BezPt) => a.x * a.x + a.y * a.y;

/** KiCad BEZIER_POLY::isFlat，三次曲线。坐标为 IU。 */
function cubicFlat(p: BezPt[], maxError: number): boolean {
  const delta = bezSub(p[3]!, p[0]!);
  const d21 = bezSub(p[1]!, p[0]!);
  const d31 = bezSub(p[2]!, p[0]!);
  const cross1 = bezCross(delta, d21);
  const cross2 = bezCross(delta, d31);
  const inv = 1 / bezLen2(delta);
  const d1 = cross1 * cross1 * inv;
  const d2 = cross2 * cross2 * inv;
  const factor = cross1 * cross2 > 0 ? 3 / 4 : 4 / 9;
  const tol = maxError * maxError;
  return d1 * factor * factor <= tol && d2 * factor * factor <= tol;
}

function thirdDeviation(p: BezPt[]): number {
  const delta = bezSub(p[1]!, p[0]!);
  const len2 = bezLen2(delta);
  if (len2 < 1e-6) return 0;
  const len = Math.sqrt(len2);
  const r = (p[1]!.y - p[0]!.y) / len;
  const s = (p[0]!.x - p[1]!.x) / len;
  const u = (p[1]!.x * p[0]!.y - p[0]!.x * p[1]!.y) / len;
  return Math.abs(r * p[2]!.x + s * p[2]!.y + u);
}

function subdivideCubic(p: BezPt[], t: number): [BezPt[], BezPt[]] {
  const left1 = bezAdd(p[0]!, bezMul(bezSub(p[1]!, p[0]!), t));
  const tmp = bezAdd(p[1]!, bezMul(bezSub(p[2]!, p[1]!), t));
  const left2 = bezAdd(left1, bezMul(bezSub(tmp, left1), t));
  const right2 = bezAdd(p[2]!, bezMul(bezSub(p[3]!, p[2]!), t));
  const right1 = bezAdd(tmp, bezMul(bezSub(right2, tmp), t));
  const shared = bezAdd(left2, bezMul(bezSub(right1, left2), t));
  return [
    [p[0]!, left1, left2, shared],
    [shared, right1, right2, p[3]!],
  ];
}

function recursiveSegmentation(p: BezPt[], maxError: number, out: BezPt[]): void {
  const stack: BezPt[][] = [p];
  while (stack.length) {
    const c = stack[stack.length - 1]!;
    if (c[3]!.x === c[0]!.x && c[3]!.y === c[0]!.y) {
      stack.pop();
    } else if (cubicFlat(c, maxError)) {
      out.push(c[3]!);
      stack.pop();
    } else {
      const [left, right] = subdivideCubic(c, 0.5);
      stack[stack.length - 1] = right;
      stack.push(left);
    }
  }
}

function cubicParabolicApprox(start: BezPt[], maxError: number, out: BezPt[]): void {
  let c = start;
  for (;;) {
    if (c.some((pt) => !Number.isFinite(pt.x) || !Number.isFinite(pt.y))) break;
    if (cubicFlat(c, maxError)) {
      out.push(c[3]!);
      break;
    }
    const d = thirdDeviation(c);
    const t = 2 * Math.sqrt(maxError / (3 * d));
    if (!(t <= 1)) {
      recursiveSegmentation(c, maxError, out);
      break;
    }
    const [left, right] = subdivideCubic(c, t);
    if (cubicFlat(left, maxError)) out.push(left[3]!);
    else recursiveSegmentation(left, maxError, out);
    c = right;
  }
}

function inflectionCount(p: BezPt[]): number {
  const d21 = bezSub(p[1]!, p[0]!);
  const d32 = bezSub(p[2]!, p[1]!);
  const d43 = bezSub(p[3]!, p[2]!);
  const cross1 = bezCross(d21, d32) * bezCross(d32, d43);
  const cross2 = bezCross(d21, d32) * bezCross(d21, d43);
  if (cross1 < 0) return 1;
  if (cross2 > 0) return 0;
  const b1 = bezDot(d21, d32) > 0;
  const b2 = bezDot(d32, d43) > 0;
  if (b1 !== b2) return 0;
  return -1;
}

function findInflections(p: BezPt[]): { n: number; t1: number; t2: number } {
  const aV = {
    x: -p[0]!.x + 3 * p[1]!.x - 3 * p[2]!.x + p[3]!.x,
    y: -p[0]!.y + 3 * p[1]!.y - 3 * p[2]!.y + p[3]!.y,
  };
  const bV = {
    x: 3 * p[0]!.x - 6 * p[1]!.x + 3 * p[2]!.x,
    y: 3 * p[0]!.y - 6 * p[1]!.y + 3 * p[2]!.y,
  };
  const cV = { x: -3 * p[0]!.x + 3 * p[1]!.x, y: -3 * p[0]!.y + 3 * p[1]!.y };
  const a = 3 * bezCross(aV, bV);
  const b = 3 * bezCross(aV, cV);
  const c = bezCross(bV, cV);
  const r2 = b * b - 4 * a * c;
  if (!(r2 >= 0) || a === 0) return { n: 0, t1: 0, t2: 0 };
  const r = Math.sqrt(r2);
  let t1 = (-b + r) / (2 * a);
  let t2 = (-b - r) / (2 * a);
  const in1 = t1 > 0 && t1 < 1;
  const in2 = t2 > 0 && t2 < 1;
  if (in1 && in2) {
    if (t1 > t2) [t1, t2] = [t2, t1];
    if (t2 - t1 > 0.00001) return { n: 2, t1, t2 };
    return { n: 1, t1, t2: 0 };
  }
  if (in1) return { n: 1, t1, t2: 0 };
  if (in2) return { n: 1, t1: t2, t2: 0 };
  return { n: 0, t1: 0, t2: 0 };
}

/**
 * 三次贝塞尔 → 折线。控制点先按 KiCad plotter 收成整数 IU，
 * 再走 BEZIER_POLY::GetPoly，Gerber 默认 maxError=10 IU。
 */
export function cubicBezierPolylineMaxError(
  x1: number,
  y1: number,
  c1x: number,
  c1y: number,
  c2x: number,
  c2y: number,
  x2: number,
  y2: number,
  maxErrorMm = KICAD_BEZIER_MAX_ERROR_MM,
): Polyline {
  const maxError = (maxErrorMm > 0 ? maxErrorMm : KICAD_BEZIER_MAX_ERROR_MM) * 1e6;
  const ctrl: BezPt[] = [
    { x: kiRound(x1 * 1e6), y: kiRound(y1 * 1e6) },
    { x: kiRound(c1x * 1e6), y: kiRound(c1y * 1e6) },
    { x: kiRound(c2x * 1e6), y: kiRound(c2y * 1e6) },
    { x: kiRound(x2 * 1e6), y: kiRound(y2 * 1e6) },
  ];
  const out: BezPt[] = [ctrl[0]!];
  const nInf = inflectionCount(ctrl);
  if (nInf === 0) {
    cubicParabolicApprox(ctrl, maxError, out);
  } else {
    const found = findInflections(ctrl);
    if (found.n === 2) {
      const [sub1, tmp] = subdivideCubic(ctrl, found.t1);
      const again = findInflections(tmp);
      if (again.n === 1 || again.n === 2) {
        const [sub2, sub3] = subdivideCubic(tmp, again.t1);
        cubicParabolicApprox(sub1, maxError, out);
        recursiveSegmentation(sub2, maxError, out);
        cubicParabolicApprox(sub3, maxError, out);
      }
    } else if (found.n === 1) {
      const [sub1, sub2] = subdivideCubic(ctrl, found.t1);
      cubicParabolicApprox(sub1, maxError, out);
      cubicParabolicApprox(sub2, maxError, out);
    } else {
      cubicParabolicApprox(ctrl, maxError, out);
    }
  }
  // GetPoly 把每个近似点 KiROUND 回 IU。
  return {
    xs: out.map((p) => kiRound(p.x) / 1e6),
    ys: out.map((p) => kiRound(p.y) / 1e6),
  };
}

/**
 * 从 extra_json / geom JSON 解析 Bezier3 第二控制点。
 */
export function parseControl2(extra: string | null | undefined): { c2x: number; c2y: number } | null {
  if (!extra) return null;
  try {
    const obj = JSON.parse(extra);
    const c2 = obj?.control2 || obj?.c2;
    if (c2 && (c2.x != null || c2.X != null)) {
      return { c2x: Number(c2.x ?? c2.X), c2y: Number(c2.y ?? c2.Y) };
    }
    if (obj?.c2x != null) return { c2x: Number(obj.c2x), c2y: Number(obj.c2y) };
  } catch (_) {}
  return null;
}
