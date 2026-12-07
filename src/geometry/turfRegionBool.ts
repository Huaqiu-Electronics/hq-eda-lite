import difference from "@turf/difference";
import { featureCollection, polygon } from "@turf/helpers";
import intersect from "@turf/intersect";
import union from "@turf/union";
import { CurveMath } from "./curveMath";
import { type CurveOp, type CurveRing, type CurveSet } from "./curveTypes";

export const TURF_CHORD_DBU = 250;
// 弦高之外计入既有圆弧端点偏差和整数坐标舍入。
export const TURF_CLEARANCE_DBU = TURF_CHORD_DBU + 3;

/** 在 PCB 平面 DBU 坐标中执行折线布尔，沿用 Lite 铜面预览的 250 DBU 弦高。 */
export class TurfRegionBool {
  private readonly math = new CurveMath();

  run(op: Exclude<CurveOp, "positive">, left: CurveSet, right: CurveSet = []): CurveSet {
    const a = this.features(left);
    const b = this.features(right);
    const merge = (features: typeof a) => features.length > 1
      ? union(featureCollection(features))
      : features[0];
    let result;
    if (op === "union") {
      result = merge([...a, ...b]);
    } else {
      const subject = merge(a);
      const clip = merge(b);
      if (!subject) return [];
      if (!clip) result = op === "difference" ? subject : null;
      else {
        const input = featureCollection([subject, clip]);
        result = op === "difference" ? difference(input) : intersect(input);
      }
    }
    if (!result) return [];
    const geometry = result.geometry;
    const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    return polygons.map(([outer, ...holes]) => ({
      outer: this.lines(outer, true),
      holes: holes.map(hole => this.lines(hole, false)),
    }));
  }

  private features(set: CurveSet) {
    return set.map(({ outer, holes }) => polygon([this.ring(outer), ...holes.map(hole => this.ring(hole))]));
  }

  private ring(ring: CurveRing): number[][] {
    const points = ring.flatMap(edge => this.math.sample([edge],
      edge.center ? Math.min(TURF_CHORD_DBU, edge.radius / 4) : TURF_CHORD_DBU));
    if (points.length < 3) throw new Error("geom.turf_ring_too_small");
    const coordinates = points.map(({ x, y }) => [x, y]);
    return [...coordinates, coordinates[0]];
  }

  private lines(ring: number[][], outer: boolean): CurveRing {
    const edges = this.math.lines(ring.slice(0, -1).map(([x, y]) => ({ x, y })));
    return (this.math.area(edges) > 0) === outer ? edges : this.math.reverseRing(edges);
  }
}
