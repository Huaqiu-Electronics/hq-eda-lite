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

/**
 * 三次贝塞尔 → 折线顶点（含起终点），弦高误差对齐 KiCad `BEZIER_POLY` 默认 10nm。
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
  const err = maxErrorMm > 0 ? maxErrorMm : KICAD_BEZIER_MAX_ERROR_MM;
  const xs: number[] = [x1];
  const ys: number[] = [y1];
  type Cubic = {
    x1: number;
    y1: number;
    c1x: number;
    c1y: number;
    c2x: number;
    c2y: number;
    x2: number;
    y2: number;
    depth: number;
  };
  const stack: Cubic[] = [
    { x1, y1, c1x, c1y, c2x, c2y, x2, y2, depth: 0 },
  ];
  const mid = (a: number, b: number) => (a + b) * 0.5;
  while (stack.length) {
    const c = stack.pop()!;
    if (
      c.depth >= 24 ||
      cubicBezierFlatEnough(
        c.x1,
        c.y1,
        c.c1x,
        c.c1y,
        c.c2x,
        c.c2y,
        c.x2,
        c.y2,
        err,
      )
    ) {
      xs.push(c.x2);
      ys.push(c.y2);
      continue;
    }
    const p01x = mid(c.x1, c.c1x);
    const p01y = mid(c.y1, c.c1y);
    const p12x = mid(c.c1x, c.c2x);
    const p12y = mid(c.c1y, c.c2y);
    const p23x = mid(c.c2x, c.x2);
    const p23y = mid(c.c2y, c.y2);
    const p012x = mid(p01x, p12x);
    const p012y = mid(p01y, p12y);
    const p123x = mid(p12x, p23x);
    const p123y = mid(p12y, p23y);
    const p0123x = mid(p012x, p123x);
    const p0123y = mid(p012y, p123y);
    const d = c.depth + 1;
    // 先压右半再压左半，使弹出顺序从左到右。
    stack.push({
      x1: p0123x,
      y1: p0123y,
      c1x: p123x,
      c1y: p123y,
      c2x: p23x,
      c2y: p23y,
      x2: c.x2,
      y2: c.y2,
      depth: d,
    });
    stack.push({
      x1: c.x1,
      y1: c.y1,
      c1x: p01x,
      c1y: p01y,
      c2x: p012x,
      c2y: p012y,
      x2: p0123x,
      y2: p0123y,
      depth: d,
    });
  }
  return { xs, ys };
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
