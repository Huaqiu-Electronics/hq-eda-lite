import type { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { boardError } from "../../board/boardEdit";
import { CopperCurveCodec } from "../../board/copper/curveCodec";
import { CopperGeometry } from "../../board/copper/copperGeometry";
import type { CopperPlan } from "../../board/copper/nativeRun";
import type { PadShapeInput } from "../../board/copper/padShape";
import type { CopperThermal } from "../../board/copper/thermalGeometry";
import type { CurveSet } from "../../geometry/curveTypes";
import { CurveMath } from "../../geometry/curveMath";
import { createCopperInputCache, prepareCopperInput } from "./input";
import { copperBoardGap, mechanicalGap, nativeKeepoutGap, spacingResolver } from "./gapRules";
import { CopperOptions, type CopperRules, type CornerOptions } from "./options";
import { CopperSource } from "./source";
import type { ThermalRule } from "./thermalRules";
import { DesignRuleObjectType } from "../DesignRuleService";
import { CopperBatchReads } from "./batchReads";
import { obstacleTrack, packCopperTrackPaths } from "./trackPaths";

export type CopperPrepared = {
  id: string; revision: number; layer: number; net: number; rules: CopperRules; plan: CopperPlan;
  /** 仅用于末轮连接检查。与异网高区分开，不扩边、不扣铜。 */
  sameNet?: string[];
  higher: { id: string; base: CurveSet; clearance: number; baseClearance?: number;
    priorityGeometry: "base" | "actual" }[];
  /** 准备阶段不重叠分段计时，单位毫秒；只传纯值到工作线程。 */
  prepareTiming?: Record<string, number>;
};

/** 业务入口：读取完整 BASE、有效规则、板域和障碍，再交付纯值计算计划。 */
export class CopperFillSvc {
  private codec = new CopperCurveCodec();
  private readonly geometry = new CopperGeometry();
  constructor(private readonly reads?: CopperBatchReads) {}
  prepare(db: DatabaseSync, id: string, minWidthMm?: unknown,
    inputCache?: ReturnType<typeof createCopperInputCache>, corners?: CornerOptions): CopperPrepared {
    // 同步读取数据库并冻结输入；返回值中的几何和规则不再借用数据库句柄。
    const started = performance.now(), timing: Record<string, number> = {};
    let phase = started;
    const stamp = (name: string) => { const now = performance.now(); timing[name] = now - phase; phase = now; };
    if (!/^[1-9]\d*$/.test(id) || BigInt(id) > 0x7fffffffffffffffn) throw boardError(400, "请输入有效的铜区 ID");
    const row = db.prepare("SELECT layer_id,CAST(net_id AS TEXT) AS net_id,raw_geom_json FROM copper_pour WHERE id=?").get(id);
    if (!row) throw boardError(404, "铜区不存在");
    const rules = new CopperOptions().read(row.raw_geom_json, true, minWidthMm, corners);
    stamp("zone_rules_ms");
    const source = this.reads ? this.reads.base(id) : new CopperSource().read(db, id);
    stamp("base_read_ms");
    if (rules.fixed) throw boardError(409, "固定铜形不支持重新铺铜");
    const layer = Number(row.layer_id), net = Math.max(0, Number(row.net_id));
    let reference: ReturnType<CopperSource["read"]> | undefined;
    if (rules.values.source_kicad) try {
      reference = this.reads ? this.reads.reference(id) : new CopperSource().read(db, id, "ACTUAL", true);
    } catch {
      // 旧 KiCad 缓存可能含自交或退化环；它只提供可选许可，不能阻止从合法 BASE 重铺。
      reference = undefined;
    }
    const permit = reference && Number(reference.slot.fill_state) === 2 && Number(reference.slot.source_rev) === Number(source.slot.source_rev)
      ? reference.curves : [];
    const plan: CopperPlan = { base: source.curves, board: [], obstacles: [], tracks: [], minWidth: rules.minWidth,
      smoothMode: rules.smoothMode, smoothRadius: rules.smoothRadius, sharpRadius: rules.sharpRadius,
      preserveNarrowSource: permit.length > 0, priorityPermit: permit };
    // 来源占位规则属于配方，必须与有效间距一起可追溯并能跨线程传递。
    plan.ruleSnapshot = { values: structuredClone(rules.values), mode: rules.mode,
      minWidth: rules.minWidth, clearance: rules.clearance, avoid: rules.avoid,
      connection: rules.connection, thermal: structuredClone(rules.thermal),
      islandMinArea: rules.islandMinArea, minPolygonArea: rules.minPolygonArea, minCopperArea: rules.minCopperArea,
      fixed: rules.fixed, priority: rules.priority, order: rules.order,
      priorityGeometry: rules.priorityGeometry };
    if (net > 0) plan.islandMinArea = rules.islandMinArea;
    plan.minPolygonArea = rules.minPolygonArea;
    plan.minCopperArea = rules.minCopperArea;
    plan.altium = source.slot.origin === "altium";
    plan.altiumRemoveNecks = rules.values.altium_remove_necks === true;
    const result: CopperPrepared = { id, revision: Number(source.slot.source_rev), layer, net, rules, plan, higher: [], prepareTiming: timing };
    if (!Number.isSafeInteger(result.revision) || result.revision < 0) throw boardError(409, "BASE 修订无效");
    stamp("snapshot_ms");
    if (rules.mode === 0) { timing.total_ms = performance.now() - started; return result; }
    const input = prepareCopperInput(db, id, rules, inputCache);
    stamp("object_input_ms");
    plan.board = input.boardOutlines.flatMap(area => this.codec.sourceRegions([area.rings], () => new CopperSource().baseOrigin(db, id)));
    // 读取实时规则，单区预览和分层 worker 使用同一份板边距离快照。
    if (plan.board.length) {
      plan.boardClearance = copperBoardGap(db, layer);
      plan.ruleSnapshot.boardClearance = plan.boardClearance;
    }
    // 同层禁铺、禁布和布线许可只依赖本批区域快照。板框自交修复依赖 BASE 来源，仍逐区读取。
    let limits = inputCache?.limitsByLayer.get(layer);
    if (!limits) {
      limits = { copperOut: input.keepouts.flatMap(area => this.codec.regions([area.rings])),
        routeOut: input.routeOut.flatMap(area => this.codec.regions([area.rings])),
        routeIn: input.routeIn.flatMap(area => this.codec.regions([area.rings])) };
      inputCache?.limitsByLayer.set(layer, limits);
    }
    plan.limits = limits;
    stamp("area_geometry_ms");
    if (!rules.avoid) { timing.total_ms = performance.now() - started; return result; }
    if (input.nativeKeepouts.length) {
      const gap = nativeKeepoutGap(db, net, layer, rules.clearance, inputCache?.spacingReads);
      for (const area of input.nativeKeepouts)
        plan.obstacles.push({ curves: this.codec.regions([area.rings]), clearance: gap });
    }
    // 非镀钻孔按机械孔间距避让，无电气网络，不可作为同网连接点或孤岛根。
    if (input.mechanicalHoles.length) {
      const gap = mechanicalGap(db, net, layer, rules.clearance, rules.values);
      for (const hole of input.mechanicalHoles)
        plan.obstacles.push({ ...this.geometry.pad(hole, `NPTH ${hole.source} ${hole.id}`, gap), mechanical: true });
    }
    // 铜盘实体取决于已冻结的实例外形，和本区的避让距/连接模式无关。
    const padBody = (pad: PadShapeInput, padId: string) => {
      const cached = inputCache?.padBodies.get(pad);
      if (cached) return cached;
      const { curves, sampledPad } = this.geometry.pad(pad, padId, 0);
      const result = { curves, sampledPad };
      inputCache?.padBodies.set(pad, result);
      return result;
    };
    plan.contacts = [
      ...input.padAnchors.map(item => ({
        id: item.id, net, layer, kind: item.kind, center: { x: item.pad.x, y: item.pad.y },
        body: padBody(item.pad, item.id).curves, clearance: item.clearanceDbu, baseClearance: item.baseClearanceDbu,
        connection: { ...item.thermal }, source: { ...item.pad },
      })),
      ...input.viaAnchors.map(item => ({
        id: item.id, net, layer, kind: item.kind, center: { x: item.x, y: item.y },
        body: padBody(item.pad, item.id).curves,
        clearance: item.clearanceDbu, baseClearance: item.baseClearanceDbu, connection: { ...item.thermal }, source: { ...item },
      })),
    ];
    const trackPaths = packCopperTrackPaths(layer, [
      ...input.trackAnchors.map(row => ({ row, net, sameNet: true })),
      ...input.trackObstacles.map(row => ({ row, net: row.netId, sameNet: false })),
    ], [...input.viaAnchors, ...input.viaObstacles], net, inputCache?.trackEdges);
    for (const track of trackPaths) {
      const { row, path, segmentIds, sameNet } = track;
      // 同一个起始段不保证同一条路径，也不保证不同铜区选出的端帽一致。
      const key = JSON.stringify([segmentIds, path.edges[0].a, path.startCap, path.endCap]);
      const body = inputCache?.trackBodies.get(key) ?? this.geometry.trackBody(path);
      inputCache?.trackBodies.set(key, body);
      plan.contacts.push({
        id: row.id, net: track.net, layer, kind: "track", body, trackPath: path, segmentIds,
        clearance: row.clearanceDbu, baseClearance: row.baseClearanceDbu,
        connection: { pattern: sameNet ? "full" : "none", min: 0, max: 0, width: 0, oversize: 0 }, source: { ...row },
      });
      if (!sameNet) plan.tracks.push(obstacleTrack(track));
    }
    stamp("track_geometry_ms");
    // 兼容现有孤岛计算；正式对象快照保留身份，不再独立重建第二套几何。
    if (net > 0) plan.anchors = plan.contacts.filter(item => item.connection.pattern === "full")
      .flatMap(item => item.body);
    for (const dot of input.trackDisks) {
      const disk = this.geometry.circularObstacle(dot.x, dot.y, dot.diameter, dot.clearanceDbu);
      if (net > 0 && dot.netId === net) plan.anchors!.push(...disk.curves);
      else plan.obstacles.push({ ...disk, baseClearance: dot.baseClearanceDbu });
    }
    // 固定铜块使用本层铜对铜规则。只有明确同网才可连接，无网铜区仍须避让。
    if (input.fixedFills.length) {
      const spacing = spacingResolver(db, net, layer, rules.clearance, rules.values, inputCache?.spacingReads);
      for (const fill of input.fixedFills) {
        const curves = inputCache?.fillBodies.get(fill.id) ?? this.codec.regions([fill.rings]);
        inputCache?.fillBodies.set(fill.id, curves);
        if (net > 0 && net === fill.netId) {
          plan.anchors!.push(...curves);
          continue;
        }
        const gap = spacing(DesignRuleObjectType.eCopper, fill.netId, `固定铜块 ${fill.id}`);
        plan.obstacles.push({ curves, clearance: gap.clearanceDbu, baseClearance: gap.baseClearanceDbu });
      }
    }
    stamp("anchor_geometry_ms");
    for (const { id: pinId, netId, kind, pad, drill, clearanceDbu, baseClearanceDbu, holeDbu, holeX, holeY, thermal } of input.padObstacles) {
      const obstacle = { ...padBody(pad, pinId), clearance: clearanceDbu, baseClearance: baseClearanceDbu };
      plan.contacts.push({ id: pinId, net: netId, layer,
        kind,
        center: { x: pad.x, y: pad.y }, body: obstacle.curves, clearance: clearanceDbu, baseClearance: baseClearanceDbu,
        connection: thermal ? { ...thermal } : { pattern: "none", min: 0, max: 0, width: 0, oversize: 0 },
        source: { ...pad, holeDbu, holeX, holeY },
      });
      this.addConductor(plan, obstacle, thermal, {
        id: pinId, center: { x: pad.x, y: pad.y }, w: pad.w, h: pad.h, ...(drill ? { kicadDrill: drill } : {}),
        angle: -pad.angle * Math.PI / 180, shape: { ...pad }, rectangular: ["rect", "square", "oval", "rounded_rectangle"].includes(pad.shape),
      });
    }
    stamp("pad_geometry_ms");
    for (const hole of input.drillObstacles)
      plan.obstacles.push({ ...this.geometry.pad(hole.drill, hole.id, hole.clearanceDbu), baseClearance: hole.baseClearanceDbu });
    for (const via of input.viaObstacles) {
      const { pad, drill } = via;
      const obstacle = { ...padBody(pad, via.id), clearance: via.clearanceDbu, baseClearance: via.baseClearanceDbu };
      plan.contacts.push({ id: via.id, net: via.netId, layer, kind: via.kind,
        center: { x: via.x, y: via.y }, body: obstacle.curves, clearance: via.clearanceDbu, baseClearance: via.baseClearanceDbu,
        connection: via.thermal ? { ...via.thermal } : { pattern: "none", min: 0, max: 0, width: 0, oversize: 0 },
        source: { ...via },
      });
      this.addConductor(plan, obstacle, via.thermal, {
        id: via.id, center: { x: via.x, y: via.y }, w: pad.w, h: pad.h, angle: -pad.angle * Math.PI / 180,
        shape: pad, rectangular: ["rect", "square", "oval", "rounded_rectangle"].includes(pad.shape),
        ...(rules.values.source_kicad && drill && drill.shape !== "circle" ? { kicadDrill: drill } : {}),
      });
    }
    stamp("via_geometry_ms");
    this.higher(db, result);
    stamp("higher_copper_ms");
    timing.total_ms = performance.now() - started;
    return result;
  }
  private addConductor(plan: CopperPlan, obstacle: CopperPlan["obstacles"][number], rule: ThermalRule | undefined,
    source: Pick<CopperThermal, "id" | "center" | "w" | "h" | "angle" | "rectangular" | "shape" | "kicadDrill">) {
    if (!rule || rule.pattern === "none") {
      plan.obstacles.push(obstacle);
    } else if (rule.pattern !== "full") {
      (plan.thermals ??= []).push({
        ...source, body: obstacle.curves, gap: obstacle.clearance, width: rule.oversize || rule.width,
        bridgeAngleDeg: rule.bridgeAngleDeg, pattern: rule.pattern, min: rule.min, max: rule.max, fixedWidth: rule.fixedWidth !== false,
      });
    }
  }
  before(a: Pick<CopperPrepared, "id" | "net" | "rules">, b: Pick<CopperPrepared, "id" | "net" | "rules">) {
    // 显式次序供导入器映射源决胜键，最终主键只为没有源次序的对象稳定排序。
    if ((a.net > 0) !== (b.net > 0)) return a.net > 0;
    if (a.rules.priority !== b.rules.priority) return a.rules.priority > b.rules.priority;
    if (a.rules.order !== b.rules.order) return a.rules.order < b.rules.order;
    return BigInt(a.id) < BigInt(b.id);
  }
  private higher(db: DatabaseSync, target: CopperPrepared) {
    const math = new CurveMath();
    const boxes = target.plan.altium && target.plan.islandMinArea === 0
      ? target.plan.base.map(r => math.ringBox(r.outer)) : [];
    const spacing = spacingResolver(db, target.net, target.layer, target.rules.clearance, target.rules.values);
    const rows = this.reads?.layer(target.layer) ?? db.prepare("SELECT CAST(id AS TEXT) AS id,CAST(net_id AS TEXT) AS net_id,raw_geom_json FROM copper_pour WHERE layer_id=? ORDER BY id").all(target.layer);
    for (const row of rows) {
      const id = String(row.id), net = Math.max(0, Number(row.net_id));
      if (id === target.id) continue;
      const rules = this.reads ? this.reads.options({ id, net_id: String(row.net_id), raw_geom_json: row.raw_geom_json })
        : new CopperOptions().read(row.raw_geom_json, false);
      if (rules.mode === 0) continue;
      if (net > 0 && net === target.net) {
        // 固定实铜直接使用其形状，动态铜区仅登记依赖，不能用 BASE 证明连接。
        if (target.plan.islandMinArea === 0 && rules.fixed && rules.values.source_copper?.format === "altium") {
          const material = (this.reads ? this.reads.base(id) : new CopperSource().read(db, id)).curves;
          target.plan.anchors!.push(...material);
        } else if (boxes.length && !rules.fixed && rules.values.island_policy === "remove_unconnected" &&
            this.before({ id, net, rules } as CopperPrepared, target)) {
          // 仅依赖已先行过滤失连岛的铜区，避免两个孤立区相互证明接网。
          const peer = this.reads ? this.reads.base(id) : new CopperSource().read(db, id);
          if (peer.slot.origin === "altium" && peer.curves.some(r => boxes.some(box => math.overlap(box, math.ringBox(r.outer)))))
            (target.sameNet ??= []).push(id);
        }
        continue;
      }
      const candidate = { id, net, rules } as CopperPrepared;
      if (!rules.fixed && !this.before(candidate, target)) continue;
      const base = (this.reads ? this.reads.base(id) : new CopperSource().read(db, id)).curves;
      const { clearanceDbu: clearance, baseClearanceDbu: baseClearance } = spacing(DesignRuleObjectType.eCopper, net, `铜区 ${id}`);
      // 远处高区不参与本区避让，也不要求它在局部重铺前已有 ACTUAL。
      if (!base.some(a => target.plan.base.some(b =>
        math.overlap(math.ringBox(a.outer), math.ringBox(b.outer), clearance)))) continue;
      // 固定铜的 BASE 本身就是实际铜形，不依赖动态批次的完成结果。
      if (rules.fixed) target.plan.obstacles.push({ curves: base, clearance, baseClearance });
      else target.higher.push({ id, base, clearance, baseClearance, priorityGeometry: rules.priorityGeometry });
    }
  }
  loadPeers(db: DatabaseSync, source: CopperPrepared, completed: Map<string, CurveSet>, targets?: Set<string>) {
    if (!source.sameNet) return;
    source.sameNet = source.sameNet.filter(id => {
      if (targets?.has(id)) return true;
      const base = this.reads ? this.reads.base(id) : new CopperSource().read(db, id);
      const slot = db.prepare("SELECT source_rev,fill_state,origin FROM copper_pour_geometry WHERE pour_id=? AND geom_role='ACTUAL'").get(id);
      // 单区预览和局部重铺不从旧版或导入时的缓存岛推断已通过失连检查。
      const valid = slot?.origin === "lite_native_ts" && Number(slot.fill_state) === 2 &&
        Number(slot.source_rev) === Number(base.slot.source_rev);
      // 同一对象可能已作为另一个异网铜区的障碍载入，不能因此跳过资格检查，也不能清空该障碍。
      if (valid && !completed.has(id)) completed.set(id, new CopperSource().read(db, id, "ACTUAL").curves);
      return valid;
    });
  }
  fill(prepared: CopperPrepared, completed: Map<string, CurveSet> = new Map()) {
    if (prepared.rules.mode === 0) return { curves: [] as CurveSet, state: 4, report: { ok: true, suppressed: true } };
    const obstacles = [...prepared.plan.obstacles];
    const higherCopper = prepared.higher.map(high => ({ ...high, actual: completed.get(high.id)! }));
    for (const high of prepared.higher) {
      // has 区分合法空数组和未完成依赖，禁止用空值回退绕开批次一致性。
      if (!completed.has(high.id)) throw boardError(409, `copper.layer_missing_higher_actual: ${high.id}`);
      // BASE 是默认占位；actual 配方仍可供非 KiCad 原生调用方显式选择。
      obstacles.push({ curves: high.priorityGeometry === "actual" ? completed.get(high.id)! : high.base,
        clearance: high.clearance, priorityId: high.id });
    }
    const connectedCopper = prepared.sameNet?.flatMap(id => {
      const material = completed.get(id);
      if (!material) throw boardError(409, `copper.layer_missing_same_net_actual: ${id}`);
      return material;
    });
    const result = this.geometry.run({ ...prepared.plan, obstacles, higherCopper, connectedCopper });
    return { ...result, report: { ...result.report, prepare_timing_ms: prepared.prepareTiming }, state: 2 };
  }
  preview(db: DatabaseSync, id: string, minWidth?: number) {
    const prepared = this.prepare(db, id), completed = new Map<string, CurveSet>();
    if (minWidth != null) prepared.plan.minWidth = minWidth;
    for (const high of prepared.higher) {
      const base = new CopperSource().read(db, high.id), actual = new CopperSource().read(db, high.id, "ACTUAL");
      // 单区预览与正式批次使用相同的外部依赖资格，旧缓存不能参与几何计算。
      if (![2, 4].includes(Number(actual.slot.fill_state)) || Number(actual.slot.source_rev) !== Number(base.slot.source_rev))
        throw boardError(409, `copper.higher_actual_stale: ${high.id}`);
      completed.set(high.id, actual.curves);
    }
    this.loadPeers(db, prepared, completed);
    return { prepared, ...this.fill(prepared, completed) };
  }
}
