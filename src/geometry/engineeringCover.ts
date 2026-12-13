import type { CurvePoint, CurveSet } from "./curveTypes";

/** 对齐 EngCover：凸三/四边带的整边及内部精确覆盖，不以取整布尔空差集证明。 */
export class EngineeringCover {
  private cross(a: CurvePoint, b: CurvePoint, c: CurvePoint) {
    return (BigInt(b.x) - BigInt(a.x)) * (BigInt(c.y) - BigInt(a.y)) -
      (BigInt(b.y) - BigInt(a.y)) * (BigInt(c.x) - BigInt(a.x));
  }

  covers(band: CurveSet, material: CurveSet): boolean {
    if (band.length !== 1 || band[0].holes.length) return false;
    const ring = band[0].outer.map(edge => edge.a);
    if (ring.length < 3 || ring.length > 4 || band[0].outer.some(edge => edge.center)) return false;
    let sign = 0n;
    for (let i = 0; i < ring.length; i++) {
      const turn = this.cross(ring[i], ring[(i + 1) % ring.length], ring[(i + 2) % ring.length]);
      if (!turn) continue;
      const next = turn > 0n ? 1n : -1n;
      if (sign && sign !== next) return false;
      sign = next;
    }
    if (!sign) return false;
    const minX = Math.min(...ring.map(p => p.x)), maxX = Math.max(...ring.map(p => p.x));
    const minY = Math.min(...ring.map(p => p.y)), maxY = Math.max(...ring.map(p => p.y));
    for (const region of material) for (const contour of [region.outer, ...region.holes]) for (const edge of contour) {
      if (edge.center) throw new Error("geom.cover_material_line");
      const { a, b } = edge;
      if (Math.max(a.x, b.x) <= minX || Math.min(a.x, b.x) >= maxX ||
          Math.max(a.y, b.y) <= minY || Math.min(a.y, b.y) >= maxY) continue;
      if (this.enters(ring, a, b, sign)) return false;
    }
    return this.inside(ring, material);
  }

  private enters(ring: CurvePoint[], a: CurvePoint, b: CurvePoint, sign: bigint): boolean {
    let low = 0n, lowDen = 1n, high = 1n, highDen = 1n;
    for (let i = 0; i < ring.length; i++) {
      const c = ring[i], d = ring[(i + 1) % ring.length];
      const first = this.cross(c, d, a) * sign, last = this.cross(c, d, b) * sign;
      if (first <= 0n && last <= 0n) return false;
      if (first > 0n && last > 0n) continue;
      const num = first <= 0n ? -first : first, den = first <= 0n ? last - first : first - last;
      if (first <= 0n) { if (num * lowDen > low * den) { low = num; lowDen = den; } }
      else if (num * highDen < high * den) { high = num; highDen = den; }
      if (low * highDen >= high * lowDen) return false;
    }
    return low * highDen < high * lowDen;
  }

  private inside(ring: CurvePoint[], material: CurveSet): boolean {
    const count = BigInt(ring.length);
    const x = ring.reduce((sum, p) => sum + BigInt(p.x), 0n), y = ring.reduce((sum, p) => sum + BigInt(p.y), 0n);
    let winding = 0;
    for (const region of material) for (const contour of [region.outer, ...region.holes]) for (const { a, b } of contour) {
      const ax = BigInt(a.x) * count, ay = BigInt(a.y) * count, bx = BigInt(b.x) * count, by = BigInt(b.y) * count;
      const cross = (BigInt(b.x) - BigInt(a.x)) * (y - ay) - (BigInt(b.y) - BigInt(a.y)) * (x - ax);
      if (!cross && x >= (ax < bx ? ax : bx) && x <= (ax > bx ? ax : bx) &&
          y >= (ay < by ? ay : by) && y <= (ay > by ? ay : by)) return false;
      if (ay <= y && by > y && cross > 0n) winding++;
      else if (ay > y && by <= y && cross < 0n) winding--;
    }
    return winding !== 0;
  }
}
