import { CurveHits } from "../geometry/curveHits";
import { CurveMath } from "../geometry/curveMath";
import type { CurveEdge, CurveSet } from "../geometry/curveTypes";
import type { BoardEdit, Row } from "./boardEdit";
import { CopperCurveCodec } from "./copper/curveCodec";
import { selectActualCopper } from "./copper/storedGeometry";
import { segmentDistance, type Point } from "./trackGeometry";

const math = new CurveMath();
const hits = new CurveHits();

/** 直线与圆弧的最近点只可能出现在交点、端点或圆心在直线上的法向投影处。 */
function distance(line: CurveEdge, edge: CurveEdge) {
  if (!edge.center) return segmentDistance(line.a, line.b, edge.a, edge.b);
  if (hits.run(line, edge).length) return 0;
  const t = math.parameter(line, edge.center);
  return Math.min(math.edgeDistance(edge, line.a), math.edgeDistance(edge, line.b),
    math.edgeDistance(line, edge.a), math.edgeDistance(line, edge.b),
    t > 0 && t < 1 ? math.edgeDistance(edge, math.at(line, t)) : Infinity);
}

/** 按正式 ACTUAL 判断走线到铜面的距离。每个候选铜区在一次编辑中最多解码一次。 */
export function trackPourClearance(board: BoardEdit) {
  const codec = new CopperCurveCodec();
  const cache = new Map<string, CurveSet>();
  let selected: ReturnType<typeof selectActualCopper>;
  // BoardEdit 内置索引只支持对象树，铜几何外键在首次命中时按表建立局部索引。
  const groups = new Map<string, Map<string, Row[]>>();
  function ordered(table: string, key: string, id: string) {
    let byParent = groups.get(table);
    if (!byParent) {
      byParent = new Map<string, Row[]>();
      for (const row of board.rows(table)) {
        const list = byParent.get(row[key]) ?? [];
        list.push(row);
        byParent.set(row[key], list);
      }
      groups.set(table, byParent);
    }
    return (byParent.get(id) ?? []).sort((a, b) => Number(a.seq_no) - Number(b.seq_no));
  }

  function material(id: string) {
    if (cache.has(id)) return cache.get(id);
    selected ??= selectActualCopper(board.rows("copper_pour_geometry"));
    const actual = selected.actual.get(id);
    // 旧版铜形或非 Ready 的包围盒命中不能直接按空铜放行。
    if (!actual || !board.hasTable("copper_pour_region")) return;
    const regions = ordered("copper_pour_region", "geometry_id", actual.id);
    const contours = regions.map(region => ordered("copper_pour_contour", "region_id", region.id).map(c => ({
      role: Number(c.contour_type), ringData: c.ring_data,
      segments: ordered("copper_pour_segment", "contour_id", c.id),
    })));
    // Ready 零岛合法。解码失败则保留旧有的保守拒绝行为。
    try {
      const set = contours.length ? codec.regions(contours, true) : [];
      cache.set(id, set);
      return set;
    } catch { return; }
  }

  return (pour: Row, a: Point, b: Point, margin: number) => {
    const set = material(pour.id);
    if (!set || math.contains(set, a) || math.contains(set, b)) return false;
    // 中心线两端都在铜外时仍可能穿过铜岛，逐条检查外环和孔边。
    for (const region of set) {
      for (const ring of [region.outer, ...region.holes]) {
        if (ring.some(edge => distance({ a, b }, edge) < margin)) return false;
      }
    }
    return true;
  };
}
