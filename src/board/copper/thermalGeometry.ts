import { CurveMath } from "../../geometry/curveMath";
import { BoxIndex } from "../../geometry/boxIndex";
import { COPPER_TOL, type CurvePoint, type CurveSet } from "../../geometry/curveTypes";
import { TURF_CHORD_DBU, TURF_CLEARANCE_DBU, TurfRegionBool } from "../../geometry/turfRegionBool";

export type CopperThermal = {
  id: string; body: CurveSet; center: CurvePoint; gap: number; width: number;
  w: number; h: number; angle: number; rectangular?: boolean;
  pattern: "ortho" | "diag" | "eight"; min: number; max: number;
};

type Spoke = { angle: number; entry: number; exit: number; landingWidth: number; shape: CurveSet };
type ThermalCut = { pad: CopperThermal; grown: CurveSet; outside: CurveSet; spokes: Spoke[]; obstacle: CurveSet };
type ThermalEnvelope = { pad: CopperThermal; grown: CurveSet };

// 和 V5 的构造预算一致，接入窗必须覆盖一段正长度的既有普通铜。
const landingDepth = 2 * TURF_CHORD_DBU + 8;

/** 用平面 DBU 轮廓计算热隔离区，并检查实际铜面中的辐条连接。 */
export class ThermalGeometry {
  private readonly math = new CurveMath();
  private readonly indexes = new WeakMap<CurveSet, { regions: BoxIndex; holes: BoxIndex[] }>();

  constructor(private readonly turf: TurfRegionBool) {}

  cuts(pads: CopperThermal[], free: CurveSet, minWidth: number) {
    if (!pads.length) return [];
    this.turf.prepare(free);
    const envelopes = pads.flatMap(pad => {
      if (!pad.gap) return [];
      const grown = this.turf.offset(pad.body, pad.gap + TURF_CLEARANCE_DBU);
      return this.turf.run("intersection", grown, this.local(free, grown)).length ? [{ pad, grown }] : [];
    });
    if (!envelopes.length) return [];
    // 其他热焊盘隔离区内的材料不能作为本桥的既有普通铜接入窗。
    const outside = this.turf.run("difference", free, envelopes.flatMap(({ grown }) => grown));
    this.turf.prepare(outside);
    return envelopes.map(envelope => this.cut(envelope, outside, free, minWidth));
  }

  private cut({ pad, grown }: ThermalEnvelope, outside: CurveSet, free: CurveSet, minWidth: number): ThermalCut {
    const window = this.window(pad, grown);
    outside = this.turf.run("intersection", window, this.local(outside, window));
    free = this.turf.run("intersection", window, this.local(free, window));
    const spokes: Spoke[] = [];
    for (const angle of this.directions(pad)) {
      if (spokes.length >= pad.max) break;
      const spoke = this.candidate(pad, grown, angle, minWidth);
      if (spoke && this.connected(pad, spoke, outside, free, 0)) spokes.push(spoke);
    }
    const ring = this.turf.run("difference", grown, pad.body);
    return { pad, grown, outside, spokes, obstacle: this.turf.run("difference", ring, spokes.flatMap(spoke => spoke.shape)) };
  }

  assess(cut: ThermalCut, copper: CurveSet) {
    const { pad, outside, spokes } = cut;
    const window = this.window(pad, cut.grown);
    copper = this.turf.run("intersection", window, this.local(copper, window));
    // 仅在落库前重查时吸收整数舍入的坐标误差，初选仍检查规定足宽。
    const good = spokes.filter(spoke => this.connected(pad, spoke, outside, copper, COPPER_TOL.coordinate));
    const count = good.length;
    const roots = good.flatMap(({ angle, exit, landingWidth }) =>
      this.rectangle(pad, angle, exit, exit + landingDepth, landingWidth));
    return { roots, report: { source: pad.id, count, min: pad.min, max: pad.max, ok: count >= pad.min } };
  }

  private candidate(pad: CopperThermal, grown: CurveSet, angle: number, minWidth: number): Spoke | undefined {
    const direction = { x: Math.cos(angle), y: Math.sin(angle) };
    const project = (point: CurvePoint) => {
      const delta = this.math.sub(point, pad.center);
      return delta.x * direction.x + delta.y * direction.y;
    };
    const furthest = (set: CurveSet) => set.reduce((end, region) =>
      region.outer.reduce((max, edge) => Math.max(max, project(edge.a)), end), 0);
    const envelope = this.rectangle(pad, angle, 0, furthest(grown) + landingDepth, pad.width);
    const body = this.turf.run("intersection", envelope, pad.body);
    const crossing = this.turf.run("intersection", envelope, grown);
    if (!body.length || !crossing.length) return;
    const entry = Math.max(0, furthest(body) - landingDepth);
    const exit = furthest(crossing);
    if (exit <= entry) return;
    const landingWidth = Math.min(pad.width, minWidth || pad.width);
    return { angle, entry, exit, landingWidth,
      shape: this.rectangle(pad, angle, 0, exit + landingDepth, pad.width) };
  }

  private connected(pad: CopperThermal, spoke: Spoke, outside: CurveSet, copper: CurveSet, rounding: number) {
    const { angle, entry, exit, landingWidth } = spoke;
    const band = this.rectangle(pad, angle, entry, exit, Math.max(pad.width / 2, pad.width - 2 * rounding));
    const width = Math.max(landingWidth / 2, landingWidth - 2 * rounding);
    const landing = this.rectangle(pad, angle, exit, exit + landingDepth, width);
    const joint = this.rectangle(pad, angle, Math.max(entry, exit - landingDepth), exit + landingDepth, width);
    return this.covers(outside, landing) && this.covers(copper, band) && this.covers(copper, joint) &&
      this.turf.run("intersection", band, pad.body).length > 0;
  }

  private covers(material: CurveSet, required: CurveSet) {
    const missing = this.turf.run("difference", required, this.local(material, required));
    return missing.reduce((total, region) => {
      const area = (ring: typeof region.outer) => {
        const origin = ring[0].a;
        return Math.abs(ring.reduce((sum, edge) => sum +
          this.math.cross(this.math.sub(edge.a, origin), this.math.sub(edge.b, origin)), 0)) / 2;
      };
      return total + area(region.outer) - region.holes.reduce((sum, hole) => sum + area(hole), 0);
    }, 0) <= COPPER_TOL.area;
  }

  /** 局部查询仅保留可能与查询窗口相交的区域及孔，外环保持完整。 */
  private local(material: CurveSet, window: CurveSet): CurveSet {
    const boxes = window.map(region => this.math.ringBox(region.outer));
    let index = this.indexes.get(material);
    if (!index) {
      index = { regions: new BoxIndex(material.map(region => this.math.ringBox(region.outer))),
        holes: material.map(region => new BoxIndex(region.holes.map(hole => this.math.ringBox(hole)))) };
      this.indexes.set(material, index);
    }
    const select = (tree: BoxIndex) => [...new Set(boxes.flatMap(box => tree.query(box)))].sort((a, b) => a - b);
    return select(index.regions).map(i => ({ outer: material[i].outer,
      holes: select(index!.holes[i]).map(j => material[i].holes[j]) }));
  }

  private window(pad: CopperThermal, area: CurveSet): CurveSet {
    const boxes = area.map(region => this.math.ringBox(region.outer));
    const margin = pad.width + landingDepth * 2 + COPPER_TOL.coordinate * 2;
    const x1 = Math.min(...boxes.map(box => box.minX)) - margin;
    const y1 = Math.min(...boxes.map(box => box.minY)) - margin;
    const x2 = Math.max(...boxes.map(box => box.maxX)) + margin;
    const y2 = Math.max(...boxes.map(box => box.maxY)) + margin;
    return [{ outer: this.math.lines([{ x: x1, y: y1 }, { x: x2, y: y1 },
      { x: x2, y: y2 }, { x: x1, y: y2 }]), holes: [] }];
  }

  private directions(pad: CopperThermal) {
    const quarter = Math.PI / 2;
    const corner = pad.rectangular
      ? Math.atan2(pad.h / 2 + pad.gap, pad.w / 2 + pad.gap) : Math.PI / 4;
    const angles = pad.pattern === "diag" ? [] : [0, quarter, Math.PI, 3 * quarter];
    if (pad.pattern !== "ortho") angles.push(corner, Math.PI - corner, Math.PI + corner, 2 * Math.PI - corner);
    return angles.map(angle => angle + pad.angle);
  }

  private rectangle({ center }: CopperThermal, angle: number, start: number, end: number, width: number): CurveSet {
    const half = width / 2, c = Math.cos(angle), s = Math.sin(angle);
    const points = [[start, -half], [end, -half], [end, half], [start, half]]
      .map(([x, y]) => ({ x: center.x + x * c - y * s, y: center.y + x * s + y * c }));
    return [{ outer: this.math.lines(points), holes: [] }];
  }
}
