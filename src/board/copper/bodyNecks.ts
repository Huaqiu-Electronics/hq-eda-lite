import { BoxIndex } from "../../geometry/boxIndex";
import type { ClipRegionBool } from "../../geometry/clipRegionBool";
import { CurveMath } from "../../geometry/curveMath";
import type { CurveEdge, CurveSet } from "../../geometry/curveTypes";

const math = new CurveMath();
const width = 20, radius = width / 2;

// Lite 的普通铜已是整数直线环，外环逆时针、孔顺时针，两者材料均在左侧。
function throat(a: CurveEdge, b: CurveEdge) {
  const u = math.sub(a.b, a.a), v = math.sub(b.b, b.a);
  if (math.cross(u, v) !== 0 || u.x * v.x + u.y * v.y >= 0) return;
  const cross = math.cross(u, math.sub(b.a, a.a));
  if (cross <= 0 || cross >= width * Math.hypot(u.x, u.y)) return;
  // 反向平行边在各自有限区间内必须有重叠投影，尖角和延长线不参与。
  const lo = Math.max(0, math.parameter(a, b.b)), hi = Math.min(1, math.parameter(a, b.a));
  if (lo >= hi) return;
  const p = math.at(a, (lo + hi) / 2), q = math.at(b, math.parameter(b, p));
  return { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
}

/** 对应 V5 NativeNeckCut。只扣除窄颈中点的局部圆盘，禁止整体移动普通铜边界。 */
export function cutBodyNecks(body: CurveSet, clip: ClipRegionBool): CurveSet {
  const edges = body.flatMap(r => [r.outer, ...r.holes].flat());
  const boxes = edges.map(edge => math.box(edge)), index = new BoxIndex(boxes);
  const cuts: CurveSet = [];
  for (const [i, box] of boxes.entries()) {
    const nearby = index.query({ minX: box.minX - width, maxX: box.maxX + width,
      minY: box.minY - width, maxY: box.maxY + width });
    for (const j of nearby) {
      if (j <= i) continue;
      const center = throat(edges[i], edges[j]);
      if (!center || nearby.some(k => k !== i && k !== j && math.edgeDistance(edges[k], center) < radius)) continue;
      // 10 DBU 的半径小于常规工程弦差，在整数网格上显式构造局部圆盘。
      const points = Array.from({ length: 16 }, (_, n) => ({
        x: Math.round(center.x + radius * Math.cos(n * Math.PI / 8)),
        y: Math.round(center.y + radius * Math.sin(n * Math.PI / 8)),
      }));
      cuts.push({ outer: math.lines(points), holes: [] });
    }
  }
  return cuts.length ? clip.run("difference", body, cuts) : body;
}
