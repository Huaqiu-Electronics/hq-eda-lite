import { CurveMath } from "../../geometry/curveMath";
import { BoxIndex } from "../../geometry/boxIndex";
import type { CurvePoint, CurveSet } from "../../geometry/curveTypes";
import { ClipRegionBool } from "../../geometry/clipRegionBool";
import { EngineeringCover } from "../../geometry/engineeringCover";
import { engineeringRound } from "../../geometry/engineeringPrecision";
import type { PadShapeInput } from "./padShape";
import { CopperPadShape } from "./padShape";
import { ThermalProof } from "./thermalProof";
import { CopperRouteLimits } from "./routeLimits";
import { ThermalShape } from "./thermalShape";

export type CopperThermal = {
  id: string; body: CurveSet; center: CurvePoint; gap: number; width: number;
  w: number; h: number; angle: number; rectangular?: boolean;
  shape?: PadShapeInput;
  /** KiCad 通孔的实际钻孔轮廓，单位 DBU。原生计划不提供，保持盘边搭接。 */
  kicadDrill?: PadShapeInput;
  fixedWidth?: boolean;
  pattern: "ortho" | "diag" | "eight"; min: number; max: number;
};

type Spoke = { band: CurveSet; joint: CurveSet; landing: CurveSet; metal: CurveSet };
type ThermalGroup = { pad: CopperThermal; grown: CurveSet; spokes: Spoke[] };


/** 普通铜与热桥分阶段；热桥只读取稳定普通铜，全部合格贡献最后一次合并。 */
export class ThermalGeometry {
  private readonly math = new CurveMath();
  private readonly cover = new EngineeringCover();
  private readonly shape: ThermalShape;
  private readonly indexes = new WeakMap<CurveSet, { regions: BoxIndex; holes: BoxIndex[] }>();
  private get landingDepth() { return 2 * this.clip.curveError + 8; }
  constructor(private readonly clip: ClipRegionBool) { this.shape = new ThermalShape(clip); }

  /** 正面积本体/BASE 交集固定来源身份，外部隔离环掠过不纳入热目标。 */
  prepare(pads: CopperThermal[], base: CurveSet): CopperThermal[] {
    return pads.map(pad => pad.shape ? { ...pad, body: new CopperPadShape(this.clip).build(pad.shape, pad.id) } : pad).filter(pad => {
      if (![pad.gap, pad.width, pad.min, pad.max].every(Number.isSafeInteger) || pad.gap < 0 ||
          pad.width <= 0 || pad.min < 0 || pad.max < pad.min || pad.max > 8)
        throw new Error("copper.thermal_rule");
      return this.clip.run("intersection", pad.body, this.local(base, pad.body)).length > 0;
    });
  }

  /** 含整个本体的完整隔离外形；各档预算从原来源参数独立重建。 */
  isolation(pads: CopperThermal[], extra = 0): CurveSet {
    return pads.length ? this.clip.run("union", pads.flatMap(pad => this.shape.expand(pad, extra))) : [];
  }

  generate(pads: CopperThermal[], ordinary: CurveSet, safe: CurveSet, minWidth: number,
    limits?: { routeOut: CurveSet; routeIn?: CurveSet }, mechanical: CurveSet = []) {
    if (!pads.length) return { curves: ordinary, roots: [] as CurveSet, report: [] as { source: string; count: number; min: number; max: number; ok: boolean }[] };
    const routes = new CopperRouteLimits(this.clip, limits);
    const groups: ThermalGroup[] = pads.map(pad => {
      const grown = this.shape.expand(pad, 0), window = this.window(pad, grown, minWidth);
      const plane = this.clip.run("intersection", window, this.local(ordinary, window));
      const allowed = this.clip.run("intersection", window, this.local(safe, window));
      const spokes: Spoke[] = [];
      const holes = mechanical.length && pad.kicadDrill ? this.local(mechanical, window) : [];
      for (const angle of this.directions(pad)) {
        if (spokes.length >= pad.max) break;
        const spoke = this.candidate(pad, grown, angle, minWidth, plane, allowed, routes, holes);
        if (spoke) spokes.push(spoke);
      }
      // 数量下限作用于整组；不足时不保留部分桥，也不保留其孤岛根。
      return { pad, grown, spokes: spokes.length >= pad.min ? spokes : [] };
    });
    let curves = this.join(ordinary, groups);
    const limit = groups.reduce((n, group) => n + group.spokes.length, 0);
    // 合并后重证，只撤回真实贡献；邻桥及原普通铜始终从原独立贡献保护。
    for (let pass = 0; pass <= limit; pass++) {
      let changed = false;
      for (const group of groups) {
        const material = this.clip.run("union", this.local(curves, this.window(group.pad, group.grown, minWidth)), group.pad.body);
        const proved = group.spokes.filter(spoke => this.cover.covers(spoke.band, material) &&
          this.cover.covers(spoke.joint, material));
        if (proved.length === group.spokes.length) continue;
        group.spokes = proved.length >= group.pad.min ? proved : [];
        changed = true;
      }
      if (!changed) return { curves, roots: groups.flatMap(group => group.spokes.flatMap(spoke => spoke.landing)),
        report: groups.map(({ pad, spokes }) => ({ source: pad.id, count: spokes.length,
          min: pad.min, max: pad.max, ok: spokes.length >= pad.min })) };
      curves = this.join(ordinary, groups);
    }
    throw new Error("copper.thermal_convergence");
  }

  private join(ordinary: CurveSet, groups: ThermalGroup[]) {
    return this.clip.run("union", ordinary, groups.flatMap(group => group.spokes.flatMap(spoke => spoke.metal)));
  }

  private candidate(pad: CopperThermal, grown: CurveSet, angle: number, minWidth: number,
    ordinary: CurveSet, safe: CurveSet, routes: CopperRouteLimits, holes: CurveSet): Spoke | undefined {
    const c = Math.cos(angle), s = Math.sin(angle);
    // 沿原中心射线求名义外形出口；投影仅构造候选，资格由完整整数带覆盖证明。
    let reach = 0;
    for (const region of grown) for (const edge of region.outer) {
      const ax = edge.a.x - pad.center.x, ay = edge.a.y - pad.center.y;
      const dx = edge.b.x - edge.a.x, dy = edge.b.y - edge.a.y, denominator = c * dy - s * dx;
      if (Math.abs(denominator) < 1e-12) continue;
      const along = (ax * dy - ay * dx) / denominator, t = (ax * s - ay * c) / denominator;
      if (t >= 0 && t <= 1) reach = Math.max(reach, along);
    }
    if (!(reach > 0)) return;
    const first = pad.body[0]?.outer[0];
    const circular = pad.shape?.shape === "circle" || (!pad.shape && first?.center &&
      pad.body.length === 1 && pad.body[0].outer.every(edge => edge.center?.x === first.center!.x &&
        edge.center?.y === first.center!.y && edge.radius === first.radius));
    const diagonal = Math.abs(Math.abs(c) - Math.abs(s)) < 1e-12;
    // 固定宽圆盘45度路径沿轴增加最小铜宽半孔径对角线，不能以增大gap替代。
    const advance = circular && diagonal && pad.fixedWidth !== false && minWidth > 0 ? Math.ceil(minWidth / Math.sqrt(2)) : 0;
    const end = advance + Math.ceil(reach) + Math.max(Math.floor(minWidth / 2), 2 * this.clip.curveError, 4) + 1;
    const nominal = this.shape.rectangle(pad, angle, 0, end, pad.width);
    const far = nominal[0].outer.map(edge => edge.a).sort((a, b) => b.x * c + b.y * s - a.x * c - a.y * s);
    const tip = { x: engineeringRound((far[0].x + far[1].x) / 2), y: engineeringRound((far[0].y + far[1].y) / 2) };
    const proof = new ThermalProof(this.clip);
    if (!proof.tipAllows(pad.center, tip, pad.width, ordinary)) return;
    const capsule = this.clip.stroke({ a: pad.center, b: tip }, Math.ceil(pad.width / 2));
    const footprint = this.shape.convex(this.clip.run("union", capsule, nominal));
    if (!routes.allows(footprint)) return;
    const raw = this.clip.run("difference", footprint, pad.body);
    const proposal = this.clip.offset(raw, this.landingDepth);
    let bridge = this.clip.run("intersection", proposal, safe);
    if (pad.kicadDrill) {
      // 盘内仅补名义矩形与本体的交集，不能把起点圆帽铺到盘外或跨过禁布边界。
      const inner = this.clip.run("intersection", nominal, pad.body);
      const extended = this.clip.run("union", bridge, this.clip.run("intersection", inner, safe));
      bridge = this.clip.run("difference", extended, new CopperPadShape(this.clip).build(pad.kicadDrill, pad.id));
    }
    const material = this.clip.run("union", [...ordinary, ...pad.body], bridge);
    const checks = [pad.width, Math.max(1, pad.width - 4)].map(width => ({ width, side: 0 }));
    // 只有非镀孔切到名义桥带时，才在原桥宽内寻找连续的最小铜宽通道。
    // 检查带偏移不移动实际铜桥，落点和合并后复核均使用同一条带。
    if (holes.length && minWidth > 0 && minWidth < pad.width && this.clip.run("intersection", nominal, holes).length &&
        this.cover.covers(nominal, this.clip.run("union", material, holes))) {
      const margin = Math.floor((pad.width - minWidth) / 2);
      for (const side of [0, margin, -margin]) checks.push({ width: minWidth, side });
    }
    for (const { width, side } of checks) {
      const axis = side ? { ...pad, center: { x: pad.center.x - s * side, y: pad.center.y + c * side } } : pad;
      const band = this.shape.rectangle(axis, angle, 0, end, width);
      if (!this.cover.covers(band, material)) continue;
      const joint = proof.joint(axis, angle, end, band, footprint, ordinary, material, minWidth, width);
      if (joint) return { band, joint, landing: this.clip.run("difference", band, grown),
        metal: this.clip.run("intersection", footprint, bridge) };
    }
    return undefined;
  }

  /** 局部索引只筛选完整原环和孔，不裁出任意边界片段作为材料。 */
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

  private window(pad: CopperThermal, area: CurveSet, minWidth: number): CurveSet {
    const boxes = area.map(region => this.math.ringBox(region.outer));
    const margin = pad.width + minWidth + 4 * this.landingDepth;
    const x1 = Math.min(...boxes.map(box => box.minX)) - margin, y1 = Math.min(...boxes.map(box => box.minY)) - margin;
    const x2 = Math.max(...boxes.map(box => box.maxX)) + margin, y2 = Math.max(...boxes.map(box => box.maxY)) + margin;
    return [{ outer: this.math.lines([{ x: x1, y: y1 }, { x: x2, y: y1 }, { x: x2, y: y2 }, { x: x1, y: y2 }]), holes: [] }];
  }

  private directions(pad: CopperThermal) {
    const quarter = Math.PI / 2;
    const corner = pad.rectangular ? Math.atan2(pad.h / 2 + pad.gap, pad.w / 2 + pad.gap) : Math.PI / 4;
    const angles = pad.pattern === "diag" ? [] : [0, quarter, Math.PI, 3 * quarter];
    if (pad.pattern !== "ortho") angles.push(corner, Math.PI - corner, Math.PI + corner, 2 * Math.PI - corner);
    return angles.map(angle => angle + pad.angle);
  }
}
