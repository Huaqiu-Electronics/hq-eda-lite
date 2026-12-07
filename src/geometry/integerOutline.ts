type Point = { X: number; Y: number };

function turn(a: Point, b: Point, c: Point) {
  return BigInt(b.X - a.X) * BigInt(c.Y - a.Y) - BigInt(b.Y - a.Y) * BigInt(c.X - a.X);
}

function edgesMeet(a: Point, b: Point, c: Point, d: Point) {
  if (Math.max(a.X, b.X) < Math.min(c.X, d.X) || Math.max(c.X, d.X) < Math.min(a.X, b.X) ||
      Math.max(a.Y, b.Y) < Math.min(c.Y, d.Y) || Math.max(c.Y, d.Y) < Math.min(a.Y, b.Y)) return false;
  return turn(a, b, c) * turn(a, b, d) <= 0n && turn(c, d, a) * turn(c, d, b) <= 0n;
}

/** 校验已量化为整数 DBU、至少有三个顶点的单环。 */
export function outlineIssue(points: readonly Point[]) {
  if (new Set(points.map(p => `${p.X},${p.Y}`)).size !== points.length) return "duplicate";
  let area = 0n;
  for (const [i, a] of points.entries()) {
    const b = points[(i + 1) % points.length];
    area += BigInt(a.X) * BigInt(b.Y) - BigInt(a.Y) * BigInt(b.X);
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue;
      if (edgesMeet(a, b, points[j], points[(j + 1) % points.length])) return "self_intersection";
    }
  }
  return area ? undefined : "zero_area";
}

/** 计算非空整数点列的包围盒，坐标使用 DBU。 */
export function outlineBounds(points: readonly Point[]) {
  const xs = points.map(point => point.X), ys = points.map(point => point.Y);
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}
