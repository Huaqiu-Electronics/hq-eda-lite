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

function endpointBBox(segs: PackageSeg[]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of segs) {
    minX = Math.min(minX, s.x1, s.x2);
    minY = Math.min(minY, s.y1, s.y2);
    maxX = Math.max(maxX, s.x1, s.x2);
    maxY = Math.max(maxY, s.y1, s.y2);
  }
  return { minX, minY, maxX, maxY };
}

/**
 * 局部坐标判定：端点包围盒落在原点附近，且 origin 不在该包围盒起点上。
 * 大图形的局部中心可能比 0 更靠近 origin（AD0593），圆弧鼓出时也不能卡存储宽高（AD0857）。
 */
export function packageSegsAreLocal(fig: PackageFig, segs: PackageSeg[]): boolean {
  if (fig.figure_type !== 5 || !segs.length) return false;
  const b = endpointBBox(segs);
  // V5 将器件体端点逐一减去左下角，整环的最小端点为零，最大端点就是存储宽高。
  // 这种完整匹配比下方的近似容差可靠，尤其是距板原点不足 2 mm 的器件体。
  // Lite 的世界坐标已包含原点，原点本身为零时维持旧逻辑，避免重复旋转。
  if ((fig.ox !== 0 || fig.oy !== 0) && fig.width > 0 && fig.height > 0 &&
      b.minX === 0 && b.minY === 0 && b.maxX === fig.width && b.maxY === fig.height) {
    return true;
  }
  const span = Math.max(b.maxX - b.minX, b.maxY - b.minY, Math.abs(fig.width), Math.abs(fig.height), 1);
  const slack = span + 2_000_000;
  const nearZero =
    b.minX >= -slack &&
    b.minY >= -slack &&
    b.maxX <= slack &&
    b.maxY <= slack;
  if (!nearZero) return false;
  const originNearMin = Math.hypot(b.minX - fig.ox, b.minY - fig.oy) <= 2_000_000;
  return !originNearMin;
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
