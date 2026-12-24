import { CurveMath } from "../../geometry/curveMath";
import { BoxIndex } from "../../geometry/boxIndex";
import type { CurvePoint, CurveSet } from "../../geometry/curveTypes";
import { ClipRegionBool } from "../../geometry/clipRegionBool";
import { EngineeringCover } from "../../geometry/engineeringCover";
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
  fixedWidth?: boolean; bridgeAngleDeg?: number;
  pattern: "ortho" | "diag" | "eight"; min: number; max: number;
};

type Spoke = { landing: CurveSet; metal: CurveSet };
type ThermalGroup = { pad: CopperThermal; spokes: Spoke[] };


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
    limits?: { routeOut: CurveSet; routeIn?: CurveSet },
    timing: Record<string, number> = {}, counts: Record<string, number> = {}) {
    let last = performance.now();
    const stamp = (key: string) => {
      const now = performance.now();
      timing[key] = (timing[key] ?? 0) + now - last;
      last = now;
    };
    counts.pads = pads.length;
    counts.candidates = 0;
    if (!pads.length) return { curves: ordinary, roots: [] as CurveSet, report: [] as { source: string; count: number; min: number; max: number; ok: boolean }[] };
    const routes = new CopperRouteLimits(this.clip, limits);
    const sources = pads.map((pad, owner) => ({ pad, owner, grown: this.shape.expand(pad, 0) }));
    const isolation = sources.flatMap(source => source.grown.map(region => ({ owner: source.owner, region })));
    const isolationIndex = new BoxIndex(isolation.map(source => this.math.ringBox(source.region.outer)));
    const groups: ThermalGroup[] = sources.map(({ pad, owner, grown }) => {
      const window = this.window(pad, grown, minWidth);
      stamp("window_ms");
      const nearby = this.local(ordinary, window);
      stamp("ordinary_query_ms");
      const plane = this.clip.run("intersection", window, nearby);
      stamp("ordinary_clip_ms");
      const permitted = this.local(safe, window);
      stamp("safe_query_ms");
      let allowed = this.clip.run("intersection", window, permitted);
      // 自己的热桥必须穿过自己的隔离环，但不能借此进入相邻热焊盘的同网隔离区。
      // ThermalPad 不在普通障碍集合中，因此需要在逐焊盘许可域里补上其他热焊盘。
      const siblings = [...new Set(window.flatMap(region =>
        isolationIndex.query(this.math.ringBox(region.outer))))]
        .filter(index => isolation[index].owner !== owner)
        .map(index => isolation[index].region);
      if (siblings.length) allowed = this.clip.run("difference", allowed, siblings);
      stamp("safe_clip_ms");
      const spokes: Spoke[] = [];
      const directions = this.directions(pad);
      stamp("directions_ms");
      for (const angle of directions) {
        if (spokes.length >= pad.max) break;
        counts.candidates++;
        const spoke = this.candidate(pad, grown, angle, plane, allowed, routes);
        if (spoke) spokes.push(spoke);
      }
      stamp("candidates_ms");
      // 数量下限作用于整组；不足时不保留部分桥，也不保留其孤岛根。
      return { pad, spokes: spokes.length >= pad.min ? spokes : [] };
    });
    // 每条入选热桥均已用实际裁剪后的铜验证桥带和落脚连接。统一合并，岛归属由调用方计算。
    const curves = this.clip.run("union", ordinary, groups.flatMap(group => group.spokes.flatMap(spoke => spoke.metal)));
    stamp("join_ms");
    return { curves, roots: groups.flatMap(group => group.spokes.flatMap(spoke => spoke.landing)),
      report: groups.map(({ pad, spokes }) => ({ source: pad.id, count: spokes.length,
        min: pad.min, max: pad.max, ok: spokes.length >= pad.min })) };
  }

  private candidate(pad: CopperThermal, grown: CurveSet, angle: number,
    ordinary: CurveSet, safe: CurveSet, routes: CopperRouteLimits): Spoke | undefined {
    const proof = new ThermalProof(this.clip);
    for (const { end, landing } of proof.windows(pad, angle, grown, ordinary)) {
      const band = this.shape.rectangle(pad, angle, 0, end, pad.width);
      if (!routes.allows(band)) continue;
      // 在裁切前证明整个规定宽度位于允许域，避免斜边求交取整形成亚 DBU 伪缺口。
      // 本体只提供既有搭接，实际发布仍严格裁到安全域并排除钻孔。
      if (!this.cover.covers(band, safe) &&
          !this.cover.covers(band, this.clip.run("union", safe, pad.body))) continue;
      const raw = pad.kicadDrill ? band : this.clip.run("difference", band, pad.body);
      let metal = this.clip.run("intersection", raw, safe);
      if (pad.kicadDrill) {
        const drill = new CopperPadShape(this.clip).build(pad.kicadDrill, pad.id);
        if (this.clip.run("intersection", band, this.clip.run("difference", drill, pad.body)).length) continue;
        metal = this.clip.run("difference", metal, drill);
      }
      if (metal.length) return { landing, metal };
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
    // 显式局部角度优先于长圆/矩形的外扩角点方向。实例旋转只叠加一次。
    if (pad.bridgeAngleDeg != null && pad.pattern !== "eight") {
      const sign = pad.shape?.mirrored ? -1 : 1;
      const phase = pad.bridgeAngleDeg * Math.PI / 180;
      return [0, 1, 2, 3].map(i => pad.angle + sign * (phase + i * quarter));
    }
    const corner = pad.rectangular ? Math.atan2(pad.h / 2 + pad.gap, pad.w / 2 + pad.gap) : Math.PI / 4;
    const angles = pad.pattern === "diag" ? [] : [0, quarter, Math.PI, 3 * quarter];
    if (pad.pattern !== "ortho") angles.push(corner, Math.PI - corner, Math.PI + corner, 2 * Math.PI - corner);
    return angles.map(angle => angle + pad.angle);
  }
}
