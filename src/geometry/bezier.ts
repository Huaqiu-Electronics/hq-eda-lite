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
