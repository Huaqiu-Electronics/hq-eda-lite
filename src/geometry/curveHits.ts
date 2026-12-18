import { CurveMath } from "./curveMath";
import { type CurveEdge, type CurvePoint } from "./curveTypes";

/** 解析 Line/Line、Line/Arc、Arc/Arc 求交；重合支撑使用双方端点切分。 */
export class CurveHits {
  private math = new CurveMath();
  support(a: CurveEdge, b: CurveEdge): CurvePoint[] {
    const m = this.math;
    if (!a.center && !b.center) {
      const u = m.sub(a.b, a.a), v = m.sub(b.b, b.a), q = m.sub(b.a, a.a), cross = m.cross(u, v);
      if (Math.abs(cross) < 1e-12 * Math.hypot(u.x, u.y) * Math.hypot(v.x, v.y)) {
        return Math.abs(m.cross(q, u)) <= 1e-7 * Math.hypot(u.x, u.y) ? [a.a, a.b, b.a, b.b] : [];
      }
      const t = m.cross(q, v) / cross;
      return [{ x: a.a.x + t * u.x, y: a.a.y + t * u.y }];
    }
    if (!a.center || !b.center) {
      const line = a.center ? b : a, arc = a.center ? a : b;
      const v = m.sub(line.b, line.a), q = m.sub(line.a, arc.center);
      const vv = v.x * v.x + v.y * v.y, t = -(v.x * q.x + v.y * q.y) / vv;
      // 轴向圆角与近切直线共端点时，垂足的舍入误差会被开方放大，产生伪自交。
      // 仅在端点精确落在圆上时使用已知根。另一根关于垂足对称，仍需保留真实穿越。
      for (const p of [line.a, line.b]) {
        if (!(p.x === arc.a.x && p.y === arc.a.y || p.x === arc.b.x && p.y === arc.b.y)) continue;
        const u = m.sub(p, arc.center);
        if (!vv || (u.x !== 0 && u.y !== 0) || Math.abs(u.x || u.y) !== arc.radius) continue;
        // 从共端点计算位移，避免在长线末端对接近 1 的参数做减法。
        const k = -2 * (v.x * u.x + v.y * u.y) / vv;
        const other = { x: p.x + k * v.x, y: p.y + k * v.y };
        return k < 0 ? [other, { ...p }] : [{ ...p }, other];
      }
      const foot = { x: line.a.x + t * v.x, y: line.a.y + t * v.y };
      const distance = m.distance(foot, arc.center), gap = arc.radius - distance;
      if (gap < -1e-6) return [];
      // 切点处先比较长度差，避免平方相减把 ULP 误差放大成两个伪交点。
      const d = Math.abs(gap) <= 1e-6 ? 0 : gap * (arc.radius + distance);
      const dt = Math.sqrt(Math.max(0, d) / vv);
      return [t - dt, t + dt].map(k => ({ x: line.a.x + k * v.x, y: line.a.y + k * v.y }));
    }
    const d = m.distance(a.center, b.center);
    if (d < 1e-7) return Math.abs(a.radius - b.radius) < 1e-7 ? [a.a, a.b, b.a, b.b] : [];
    if (d > a.radius + b.radius + 1e-7 || d < Math.abs(a.radius - b.radius) - 1e-7) return [];
    const x = (a.radius ** 2 - b.radius ** 2 + d ** 2) / (2 * d);
    const tangent = Math.min(Math.abs(d - a.radius - b.radius), Math.abs(d - Math.abs(a.radius - b.radius))) <= 1e-6;
    const h = tangent ? 0 : Math.sqrt(Math.max(0, (a.radius - x) * (a.radius + x)));
    const u = { x: (b.center.x - a.center.x) / d, y: (b.center.y - a.center.y) / d };
    return [-1, 1].map(sign => ({ x: a.center.x + x * u.x - sign * h * u.y, y: a.center.y + x * u.y + sign * h * u.x }));
  }
  run(a: CurveEdge, b: CurveEdge): CurvePoint[] {
    return this.support(a, b).filter(p => [a, b].every(edge => {
      const t = this.math.parameter(edge, p);
      return this.math.near(p, edge.a, 1e-5) || this.math.near(p, edge.b, 1e-5) || (t >= -1e-10 && t <= 1 + 1e-10);
    }));
  }
}
