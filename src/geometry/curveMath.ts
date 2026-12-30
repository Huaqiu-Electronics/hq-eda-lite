import { COPPER_TOL, TAU, type CurveBox, type CurveEdge, type CurvePoint, type CurveRing, type CurveSet } from "./curveTypes";

/** Line/Arc 的解析查询。内部交点保留 double；仅发布整数 DTO 时量化。 */
export class CurveMath {
  cross(a: CurvePoint, b: CurvePoint) { return a.x * b.y - a.y * b.x; }
  sub(a: CurvePoint, b: CurvePoint): CurvePoint { return { x: a.x - b.x, y: a.y - b.y }; }
  distance(a: CurvePoint, b: CurvePoint) { return Math.hypot(a.x - b.x, a.y - b.y); }
  near(a: CurvePoint, b: CurvePoint, tolerance: number = COPPER_TOL.coordinate) { return this.distance(a, b) <= tolerance; }
  angle(value: number) { return ((value % TAU) + TAU) % TAU; }
  sweep(edge: CurveEdge) {
    if (!edge.center) return 0;
    const a = Math.atan2(edge.a.y - edge.center.y, edge.a.x - edge.center.x);
    const b = Math.atan2(edge.b.y - edge.center.y, edge.b.x - edge.center.x);
    const size = this.angle(edge.clockwise ? a - b : b - a);
    return (size < 1e-12 ? TAU : size) * (edge.clockwise ? -1 : 1);
  }
  at(edge: CurveEdge, t: number): CurvePoint {
    if (t === 0) return edge.a;
    if (t === 1) return edge.b;
    if (!edge.center) return { x: edge.a.x + (edge.b.x - edge.a.x) * t, y: edge.a.y + (edge.b.y - edge.a.y) * t };
    const angle = Math.atan2(edge.a.y - edge.center.y, edge.a.x - edge.center.x) + t * this.sweep(edge);
    return { x: edge.center.x + edge.radius * Math.cos(angle), y: edge.center.y + edge.radius * Math.sin(angle) };
  }
  tangent(edge: CurveEdge, t: number): CurvePoint {
    const p = this.at(edge, t);
    const v = edge.center ? { x: -(p.y - edge.center.y), y: p.x - edge.center.x } : this.sub(edge.b, edge.a);
    const scale = (edge.center && edge.clockwise ? -1 : 1) / Math.hypot(v.x, v.y);
    return { x: v.x * scale, y: v.y * scale };
  }
  parameter(edge: CurveEdge, p: CurvePoint): number {
    if (!edge.center) {
      const v = this.sub(edge.b, edge.a), q = this.sub(p, edge.a);
      return (v.x * q.x + v.y * q.y) / (v.x * v.x + v.y * v.y);
    }
    const angle = Math.atan2(p.y - edge.center.y, p.x - edge.center.x) - Math.atan2(edge.a.y - edge.center.y, edge.a.x - edge.center.x);
    return this.angle(edge.clockwise ? -angle : angle) / Math.abs(this.sweep(edge));
  }
  reverse(edge: CurveEdge): CurveEdge { return { ...edge, a: edge.b, b: edge.a, clockwise: edge.center ? !edge.clockwise : undefined }; }
  reverseRing(ring: CurveRing): CurveRing { return [...ring].reverse().map(edge => this.reverse(edge)); }
  area(ring: CurveRing) {
    return ring.reduce((sum, edge) => {
      const chord = this.cross(edge.a, edge.b) / 2;
      const sweep = this.sweep(edge);
      return sum + chord + (edge.center ? edge.radius ** 2 * (sweep - Math.sin(sweep)) / 2 : 0);
    }, 0);
  }
  box(edge: CurveEdge): CurveBox {
    if (!edge.center) return { minX: Math.min(edge.a.x, edge.b.x), minY: Math.min(edge.a.y, edge.b.y),
      maxX: Math.max(edge.a.x, edge.b.x), maxY: Math.max(edge.a.y, edge.b.y) };
    const points = [edge.a, edge.b];
    if (edge.center) for (let i = 0; i < 4; i++) {
      const p = { x: edge.center.x + edge.radius * Math.cos(i * Math.PI / 2), y: edge.center.y + edge.radius * Math.sin(i * Math.PI / 2) };
      if (this.parameter(edge, p) <= 1 + 1e-10) points.push(p);
    }
    return { minX: Math.min(...points.map(p => p.x)), minY: Math.min(...points.map(p => p.y)),
      maxX: Math.max(...points.map(p => p.x)), maxY: Math.max(...points.map(p => p.y)) };
  }
  overlap(a: CurveBox, b: CurveBox, pad = 0) {
    return a.minX <= b.maxX + pad && b.minX <= a.maxX + pad && a.minY <= b.maxY + pad && b.minY <= a.maxY + pad;
  }
  ringBox(ring: CurveRing, first = 0, end = ring.length): CurveBox {
    const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (let i = first; i < end; i++) {
      const edge = ring[i];
      if (!edge.center) {
        box.minX = Math.min(box.minX, edge.a.x, edge.b.x); box.minY = Math.min(box.minY, edge.a.y, edge.b.y);
        box.maxX = Math.max(box.maxX, edge.a.x, edge.b.x); box.maxY = Math.max(box.maxY, edge.a.y, edge.b.y);
        continue;
      }
      const next = this.box(edge);
      box.minX = Math.min(box.minX, next.minX); box.minY = Math.min(box.minY, next.minY);
      box.maxX = Math.max(box.maxX, next.maxX); box.maxY = Math.max(box.maxY, next.maxY);
    }
    return box;
  }
  winding(ring: CurveRing, point: CurvePoint): number {
    let count = 0;
    for (const edge of ring) {
      if (!edge.center) {
        if ((edge.a.y > point.y) === (edge.b.y > point.y)) continue;
        const x = edge.a.x + (point.y - edge.a.y) * (edge.b.x - edge.a.x) / (edge.b.y - edge.a.y);
        if (x > point.x) count += edge.b.y > edge.a.y ? 1 : -1;
        continue;
      }
      // 将弧按 Y 极值分为单调段，半开区间规则消除端点及相切的重复计数。
      const cuts = [0, 1];
      for (const sign of [-1, 1]) {
        const t = this.parameter(edge, { x: edge.center.x, y: edge.center.y + sign * edge.radius });
        if (t > 1e-12 && t < 1 - 1e-12) cuts.push(t);
      }
      cuts.sort((a, b) => a - b);
      for (let i = 1; i < cuts.length; i++) {
        const lo = cuts[i - 1], hi = cuts[i], a = this.at(edge, lo), b = this.at(edge, hi);
        if ((a.y > point.y) === (b.y > point.y)) continue;
        const dy = point.y - edge.center.y;
        const dx = Math.sqrt(Math.max(0, edge.radius ** 2 - dy ** 2));
        const middle = this.at(edge, (lo + hi) / 2);
        const x = edge.center.x + (middle.x >= edge.center.x ? dx : -dx);
        if (x > point.x) count += b.y > a.y ? 1 : -1;
      }
    }
    return count;
  }
  contains(set: CurveSet, point: CurvePoint) {
    return set.some(region => this.winding(region.outer, point) !== 0 && !region.holes.some(hole => this.winding(hole, point) !== 0));
  }
  edgeDistance(edge: CurveEdge, p: CurvePoint) {
    if (edge.center) {
      const d = this.distance(p, edge.center);
      if (d > 0) {
        const q = { x: edge.center.x + (p.x - edge.center.x) * edge.radius / d, y: edge.center.y + (p.y - edge.center.y) * edge.radius / d };
        if (this.parameter(edge, q) <= 1) return Math.abs(d - edge.radius);
      }
    } else {
      const t = Math.max(0, Math.min(1, this.parameter(edge, p)));
      return this.distance(p, this.at(edge, t));
    }
    return Math.min(this.distance(p, edge.a), this.distance(p, edge.b));
  }
  lines(points: CurvePoint[]): CurveRing { return points.map((a, i) => ({ a, b: points[(i + 1) % points.length] })); }
  circle(center: CurvePoint, radius: number): CurveRing {
    // 两个半圆同时支持场景投影和沿支撑圆的解析求交。
    const a = { x: center.x + radius, y: center.y }, b = { x: center.x - radius, y: center.y };
    return [{ a, b, center, radius, clockwise: false }, { a: b, b: a, center, radius, clockwise: false }];
  }
  sample(ring: CurveRing, tolerance: number = COPPER_TOL.curve): CurvePoint[] {
    return ring.flatMap(edge => {
      const count = edge.center ? Math.max(1, Math.ceil(Math.abs(this.sweep(edge)) /
        (2 * Math.acos(Math.max(-1, 1 - tolerance / edge.radius))))) : 1;
      if (count > 1_000_000) throw new Error("geom.sample_budget");
      return Array.from({ length: count }, (_, index) => this.at(edge, index / count));
    });
  }
}
