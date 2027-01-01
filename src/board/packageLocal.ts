/**
 * V5 封装几何（figure_type=5）把轮廓存在相对 origin 的局部坐标。
 * Lite 导入仍写世界坐标。显示和出图必须识别这两种写法，避免局部轮廓落在原点。
 */

export type PackageSeg = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  cx?: number;
  cy?: number;
};

export type PackageFig = {
  figure_type: number;
  ox: number;
  oy: number;
  width: number;
  height: number;
  rotation: number;
};

function maxAbs(segs: PackageSeg[]): number {
  let m = 0;
  for (const s of segs) {
    m = Math.max(m, Math.abs(s.x1), Math.abs(s.y1), Math.abs(s.x2), Math.abs(s.y2));
    if (s.cx != null) m = Math.max(m, Math.abs(s.cx));
    if (s.cy != null) m = Math.max(m, Math.abs(s.cy));
  }
  return m;
}

/** 局部轮廓的跨度接近面宽高，且整体靠近 0；世界坐标轮廓则贴近 origin。 */
export function packageSegsAreLocal(fig: PackageFig, segs: PackageSeg[]): boolean {
  if (fig.figure_type !== 5 || !segs.length) return false;
  const span = Math.max(Math.abs(fig.width), Math.abs(fig.height), 1);
  const origin = Math.hypot(fig.ox, fig.oy);
  const extent = maxAbs(segs);
  return extent <= span * 1.5 + 2_000_000 && origin > extent + 1_000_000;
}

function mapPoint(x: number, y: number, fig: PackageFig): { x: number; y: number } {
  const rad = ((fig.rotation || 0) * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return {
    x: fig.ox + x * c - y * s,
    y: fig.oy + x * s + y * c,
  };
}

export function packageSegsToWorld<T extends PackageSeg>(fig: PackageFig, segs: T[]): T[] {
  if (!packageSegsAreLocal(fig, segs)) return segs;
  return segs.map((s) => {
    const a = mapPoint(s.x1, s.y1, fig);
    const b = mapPoint(s.x2, s.y2, fig);
    const out = { ...s, x1: a.x, y1: a.y, x2: b.x, y2: b.y };
    if (s.cx != null && s.cy != null) {
      const c = mapPoint(s.cx, s.cy, fig);
      out.cx = c.x;
      out.cy = c.y;
    }
    return out;
  });
}
