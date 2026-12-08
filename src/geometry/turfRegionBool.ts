import difference from "@turf/difference";
import { featureCollection, polygon } from "@turf/helpers";
import intersect from "@turf/intersect";
import jsts from "@turf/jsts";
import union from "@turf/union";
import { CurveMath } from "./curveMath";
import { type CurveEdge, type CurveOp, type CurveRing, type CurveSet } from "./curveTypes";

export const TURF_CHORD_DBU = 250;
// 弦高之外计入既有圆弧端点偏差和整数坐标舍入。
export const TURF_CLEARANCE_DBU = TURF_CHORD_DBU + 3;

/** 在 PCB 平面 DBU 坐标中执行折线布尔，沿用 Lite 铜面预览的 250 DBU 弦高。 */
export class TurfRegionBool {
  private readonly math = new CurveMath();
  private readonly prepared = new WeakMap<CurveSet, ReturnType<TurfRegionBool['merge']>>();

  /** 缓存调用方保证在本次计算期间不变的材料，避免热焊盘反复合并整板。 */
  prepare(set: CurveSet) {
    if (!this.prepared.has(set)) this.prepared.set(set, this.merge(this.features(set)));
  }

  private merge(features: ReturnType<TurfRegionBool['features']>) {
    return features.length > 1 ? union(featureCollection(features)) : features[0];
  }

  /** 平面描边，中心线和半径均使用 DBU。 */
  stroke(edge: CurveEdge, radius: number): CurveSet {
    const points = this.sample(edge, TURF_CHORD_DBU / 2);
    return this.buffer({ type: "LineString", coordinates: [...points, edge.b].map(({ x, y }) => [x, y]) }, radius);
  }

  /** 平面偏移，正值外扩，负值内缩。 */
  offset(set: CurveSet, delta: number): CurveSet {
    if (!delta) return this.run("union", set);
    return this.run("union", set.flatMap(({ outer, holes }) => this.buffer({
      type: "Polygon",
      coordinates: [outer, ...holes].map(ring => this.ring(ring, TURF_CHORD_DBU / 2)),
    }, delta)));
  }

  private buffer(geometry: { type: string; coordinates: number[][] | number[][][] }, delta: number): CurveSet {
    // JSTS 直接接收平面坐标。将半个弦高误差预算留给缓冲圆角。
    const ratio = Math.min(1, TURF_CHORD_DBU / (2 * Math.abs(delta)));
    const steps = Math.max(8, Math.ceil(Math.PI / (8 * Math.asin(Math.sqrt(ratio / 2)))));
    const input = new jsts.GeoJSONReader().read(geometry);
    const output = new jsts.GeoJSONWriter().write(jsts.BufferOp.bufferOp(input, delta, steps));
    return this.regions(output);
  }

  run(op: Exclude<CurveOp, "positive">, left: CurveSet, right: CurveSet = []): CurveSet {
    let result;
    if (op === "union") {
      result = this.merge([...this.features(left), ...this.features(right)]);
    } else {
      const subject = this.prepared.get(left) ?? this.merge(this.features(left));
      const clip = this.prepared.get(right) ?? this.merge(this.features(right));
      if (!subject) return [];
      if (!clip) result = op === "difference" ? subject : null;
      else {
        const input = featureCollection([subject, clip]);
        result = op === "difference" ? difference(input) : intersect(input);
      }
    }
    return result ? this.regions(result.geometry) : [];
  }

  private regions(geometry: { type: "Polygon"; coordinates: number[][][] } |
    { type: "MultiPolygon"; coordinates: number[][][][] }): CurveSet {
    const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    return polygons.filter(([outer]) => outer?.length).map(([outer, ...holes]) => ({
      outer: this.lines(outer, true),
      holes: holes.map(hole => this.lines(hole, false)),
    }));
  }

  private features(set: CurveSet) {
    return set.map(({ outer, holes }) => polygon([this.ring(outer), ...holes.map(hole => this.ring(hole))]));
  }

  private sample(edge: CurveEdge, tolerance: number) {
    return this.math.sample([edge], edge.center ? Math.min(tolerance, edge.radius / 4) : tolerance);
  }

  private ring(ring: CurveRing, tolerance = TURF_CHORD_DBU): number[][] {
    const points = ring.flatMap(edge => this.sample(edge, tolerance));
    if (points.length < 3) throw new Error("geom.turf_ring_too_small");
    const coordinates = points.map(({ x, y }) => [x, y]);
    return [...coordinates, coordinates[0]];
  }

  private lines(ring: number[][], outer: boolean): CurveRing {
    const edges = this.math.lines(ring.slice(0, -1).map(([x, y]) => ({ x, y })));
    return (this.math.area(edges) > 0) === outer ? edges : this.math.reverseRing(edges);
  }
}
