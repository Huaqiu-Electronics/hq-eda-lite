import type { CurveRing, CurveSet } from "../../geometry/curveTypes";

// Clipper 输出为闭合直线环。只存每条边起点，保留双精度坐标、起点、方向、孔和岛顺序。
export function packOffset(curves: CurveSet, available: number) {
  let length = 0;
  for (const { outer, holes } of curves) {
    length += 2 + outer.length * 2;
    for (const hole of holes) length += 1 + hole.length * 2;
  }
  if (length * 8 > available) return;
  const data = new Float64Array(length);
  let i = 0;
  function write(ring: CurveRing) {
    data[i++] = ring.length;
    for (const edge of ring) {
      if (edge.center) return false;
      data[i++] = edge.a.x;
      data[i++] = edge.a.y;
    }
    return true;
  }
  for (const { outer, holes } of curves) {
    data[i++] = holes.length;
    if (!write(outer)) return;
    for (const hole of holes) if (!write(hole)) return;
  }
  return data;
}

export function unpackOffset(data: Float64Array): CurveSet {
  let i = 0;
  function read(): CurveRing {
    const count = data[i++], ring: CurveRing = [];
    if (!count) return ring;
    const first = { x: data[i++], y: data[i++] };
    let a = first;
    for (let n = 1; n < count; n++) {
      const b = { x: data[i++], y: data[i++] };
      ring.push({ a, b });
      a = b;
    }
    ring.push({ a, b: first });
    return ring;
  }
  const curves: CurveSet = [];
  while (i < data.length) {
    const count = data[i++], outer = read(), holes: CurveRing[] = [];
    for (let n = 0; n < count; n++) holes.push(read());
    curves.push({ outer, holes });
  }
  return curves;
}
