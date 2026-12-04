/**
 * KiCad custom pad: MergePrimitivesAsPolygon(anchor ∪ gr_polys)，可选 ROUND 外扩阻焊。
 * 对齐 V5 KicadScanUtil / inflateCustomMaskUnion。
 */
import polygonClipping from "polygon-clipping";

export type Pt2 = { x: number; y: number };

function closeRing(ring: [number, number][]): [number, number][] {
  if (ring.length < 3) return ring;
  const a = ring[0];
  const b = ring[ring.length - 1];
  if (a[0] !== b[0] || a[1] !== b[1]) return [...ring, [a[0], a[1]]];
  return ring;
}

function ringArea(ring: [number, number][]): number {
  let a = 0;
  for (let i = 0; i + 1 < ring.length; i++) {
    a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(a) * 0.5;
}

/** 取并集结果中面积最大的外环（去掉闭合重复点）。 */
function largestOuter(multi: polygonClipping.MultiPolygon): Pt2[] {
  let best: [number, number][] | null = null;
  let bestA = 0;
  for (const poly of multi) {
    if (!poly?.length) continue;
    const outer = poly[0];
    if (!outer || outer.length < 3) continue;
    const a = ringArea(outer as [number, number][]);
    if (a > bestA) {
      bestA = a;
      best = outer as [number, number][];
    }
  }
  if (!best) return [];
  const out = best.map(([x, y]) => ({ x, y }));
  if (
    out.length >= 2 &&
    out[0].x === out[out.length - 1].x &&
    out[0].y === out[out.length - 1].y
  ) {
    out.pop();
  }
  return out;
}

function toMulti(ringPts: Pt2[]): polygonClipping.MultiPolygon {
  if (ringPts.length < 3) return [];
  const ring = closeRing(ringPts.map((p) => [p.x, p.y] as [number, number]));
  return [[ring]];
}

/** 多个点环布尔并集 → 最大外环。 */
export function unionRings(rings: Pt2[][]): Pt2[] {
  const valid = rings.filter((r) => r.length >= 3);
  if (!valid.length) return [];
  let acc = toMulti(valid[0]);
  for (let i = 1; i < valid.length; i++) {
    try {
      acc = polygonClipping.union(acc, toMulti(valid[i]));
    } catch {
      /* skip bad ring */
    }
  }
  return largestOuter(acc);
}

function circleRing(cx: number, cy: number, r: number, n = 64): Pt2[] {
  const out: Pt2[] = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * Math.PI * 2;
    out.push({ x: cx + r * Math.cos(t), y: cy + r * Math.sin(t) });
  }
  return out;
}

function rectRing(w: number, h: number): Pt2[] {
  const hx = w * 0.5;
  const hy = h * 0.5;
  return [
    { x: -hx, y: -hy },
    { x: hx, y: -hy },
    { x: hx, y: hy },
    { x: -hx, y: hy },
  ];
}

/**
 * anchor(size) ∪ primitives。
 * marginMm>0 时用圆盘 Minkowski（离散）近似 KiCad ROUND_ALL_CORNERS 外扩。
 */
export function mergeCustomPadOutline(
  anchor: string,
  sizeXMm: number,
  sizeYMm: number,
  primRings: Pt2[][],
  marginMm = 0,
): Pt2[] {
  const ax = sizeXMm > 0 ? sizeXMm : 0;
  const ay = sizeYMm > 0 ? sizeYMm : ax;
  const anchorLower = (anchor || "rect").toLowerCase();
  const parts: Pt2[][] = [];
  if (ax > 1e-12 && ay > 1e-12) {
    if (anchorLower === "circle" && Math.abs(ax - ay) < 1e-9) {
      parts.push(circleRing(0, 0, ax * 0.5, 64));
    } else if (anchorLower === "circle") {
      const n = 64;
      const rx = ax * 0.5;
      const ry = ay * 0.5;
      const ell: Pt2[] = [];
      for (let i = 0; i < n; i++) {
        const t = (i / n) * Math.PI * 2;
        ell.push({ x: rx * Math.cos(t), y: ry * Math.sin(t) });
      }
      parts.push(ell);
    } else {
      parts.push(rectRing(ax, ay));
    }
  }
  for (const r of primRings) {
    if (r.length >= 3) parts.push(r);
  }
  let outline = unionRings(parts);
  if (!outline.length) return [];
  if (!(marginMm > 1e-12)) return outline;
  const m = marginMm;
  const grow: Pt2[][] = [outline];
  for (const p of outline) {
    grow.push(circleRing(p.x, p.y, m, 48));
  }
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i];
    const b = outline[(i + 1) % outline.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-12) continue;
    const nx = (-dy / len) * m;
    const ny = (dx / len) * m;
    grow.push([
      { x: a.x + nx, y: a.y + ny },
      { x: b.x + nx, y: b.y + ny },
      { x: b.x - nx, y: b.y - ny },
      { x: a.x - nx, y: a.y - ny },
    ]);
  }
  outline = unionRings(grow);
  return outline;
}
