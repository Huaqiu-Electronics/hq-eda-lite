import { CurveMath } from "../../geometry/curveMath";
import { BoxIndex } from "../../geometry/boxIndex";
import type { CurvePoint, CurveRing, CurveSet } from "../../geometry/curveTypes";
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

  windowIndex(pads: CopperThermal[], minWidth: number) {
    return new BoxIndex(pads.map(pad =>
      this.math.ringBox(this.window(pad, this.shape.expand(pad, 0), minWidth)[0].outer)));
  }

  // 热桥许可只在 generate 使用的闭窗口内查询。保留所有相交障碍的完整原环。
  nearWindows(pads: CopperThermal[], minWidth: number, obstacles: CurveSet, windows?: BoxIndex): CurveSet {
    if (!pads.length || obstacles.length < 128) return obstacles;
    const index = windows ?? this.windowIndex(pads, minWidth);
    return obstacles.filter(region => index.query(this.math.ringBox(region.outer)).length);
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
    if (!pads.length) return { curves: ordinary, additions: [] as CurveSet, roots: [] as CurveSet,
      report: [] as { source: string; count: number; min: number; max: number; ok: boolean }[] };
    const routes = new CopperRouteLimits(this.clip, limits);
    const sources = pads.map((pad, owner) => ({ pad, owner, grown: this.shape.expand(pad, 0) }));
    const isolation = sources.flatMap(source => source.grown.map(region => ({ owner: source.owner, region })));
    const isolationIndex = new BoxIndex(isolation.map(source => this.math.ringBox(source.region.outer)));
    const windows = sources.map(({ pad, grown }) => this.window(pad, grown, minWidth));
    stamp("window_ms");
    const planes = this.clipWindows(ordinary, windows, counts);
    stamp("ordinary_clip_ms");
    const permitted = this.clipWindows(safe, windows, counts);
    stamp("safe_clip_ms");
    const groups: ThermalGroup[] = sources.map(({ pad, owner, grown }) => {
      const window = windows[owner], plane = planes[owner];
      let allowed = permitted[owner];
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
    // 每条入选热桥均已用实际裁剪后的铜验证桥带和落脚连接。保留新增材料供调用方
    // 独立审核，避免将已经由障碍域裁出的整片普通铜再次送入物理障碍求交。
    const additions = groups.flatMap(group => group.spokes.flatMap(spoke => spoke.metal));
    counts.additions = additions.length;
    const curves = this.clip.run("union", ordinary, additions);
    stamp("join_ms");
    return { curves, additions, roots: groups.flatMap(group => group.spokes.flatMap(spoke => spoke.landing)),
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

  /** 仅合并共用大外环且闭界严格分离的矩形窗口。仍按焊盘原序处理落脚与隔离规则。 */
  private clipWindows(material: CurveSet, windows: CurveSet[], counts: Record<string, number>): CurveSet[] {
    const intersect = this.clip.localIntersection();
    const nearby = windows.map(window => this.local(material, window));
    const boxes = windows.map(window => this.math.ringBox(window[0].outer));
    const groups = new Map<CurveRing, number[][]>();
    const result: CurveSet[] = new Array(windows.length);
    const single = (i: number) => { result[i] = intersect(windows[i], nearby[i]); };
    for (const [i, local] of nearby.entries()) {
      let largest: CurveRing | undefined;
      for (const { outer } of local) if (outer.length > (largest?.length ?? 512)) largest = outer;
      if (!largest) { single(i); continue; }
      let batches = groups.get(largest);
      if (!batches) groups.set(largest, batches = []);
      const batch = batches.find(ids => ids.length < 128 &&
        ids.every(j => !this.math.overlap(boxes[i], boxes[j], 2)));
      if (batch) batch.push(i);
      else batches.push([i]);
    }
    for (const batches of groups.values()) for (const ids of batches) {
      if (ids.length === 1) { single(ids[0]); continue; }
      const query = ids.flatMap(i => windows[i]);
      const clipped = intersect(query, this.local(material, query));
      for (const i of ids) result[i] = [];
      let valid = true;
      for (const region of clipped) {
        const b = this.math.ringBox(region.outer);
        const owner = ids.find(i => boxes[i].minX <= b.minX && boxes[i].minY <= b.minY &&
          boxes[i].maxX >= b.maxX && boxes[i].maxY >= b.maxY);
        if (owner === undefined) { valid = false; break; }
        result[owner].push(region);
      }
      if (!valid) ids.forEach(single);
      else counts.window_clips_saved = (counts.window_clips_saved ?? 0) + ids.length - 1;
    }
    return result;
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
