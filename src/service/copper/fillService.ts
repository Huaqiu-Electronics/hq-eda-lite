import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import { CopperCurveCodec } from "../../board/copper/curveCodec";
import { CopperGeometry } from "../../board/copper/copperGeometry";
import type { CopperPlan } from "../../board/copper/nativeRun";
import type { CopperThermal } from "../../board/copper/thermalGeometry";
import type { CurveSet } from "../../geometry/curveTypes";
import { createCopperInputCache, prepareCopperInput } from "./input";
import { spacingResolver } from "./gapRules";
import { CopperOptions, type CopperRules } from "./options";
import { CopperSource } from "./source";
import type { ThermalRule } from "./thermalRules";
import { DesignRuleObjectType } from "../DesignRuleService";

export type CopperPrepared = {
  id: string; revision: number; layer: number; net: number; rules: CopperRules; plan: CopperPlan;
  higher: { id: string; base: CurveSet; clearance: number }[];
};

/** 业务入口：读取完整 BASE、有效规则、板域和障碍，再交付纯值计算计划。 */
export class CopperFillSvc {
  private codec = new CopperCurveCodec();
  private readonly geometry = new CopperGeometry();
  prepare(db: DatabaseSync, id: string, minWidthMm?: unknown,
    inputCache?: ReturnType<typeof createCopperInputCache>): CopperPrepared {
    if (!/^[1-9]\d*$/.test(id) || BigInt(id) > 0x7fffffffffffffffn) throw boardError(400, "请输入有效的铜区 ID");
    const row = db.prepare("SELECT layer_id,CAST(net_id AS TEXT) AS net_id,raw_geom_json FROM copper_pour WHERE id=?").get(id);
    if (!row) throw boardError(404, "铜区不存在");
    const rules = new CopperOptions().read(row.raw_geom_json, true, minWidthMm), source = new CopperSource().read(db, id);
    if (rules.fixed) throw boardError(409, "固定铜形不支持重新铺铜");
    const layer = Number(row.layer_id), net = Math.max(0, Number(row.net_id));
    const plan: CopperPlan = { base: source.curves, board: [], obstacles: [], tracks: [], minWidth: rules.minWidth };
    if (net > 0) plan.islandMinArea = rules.islandMinArea;
    const result: CopperPrepared = { id, revision: Number(source.slot.source_rev), layer, net, rules, plan, higher: [] };
    if (!Number.isSafeInteger(result.revision) || result.revision < 0) throw boardError(409, "BASE 修订无效");
    if (rules.mode === 0) return result;
    const input = prepareCopperInput(db, id, rules, inputCache);
    plan.board = input.boardOutlines.flatMap(area => this.codec.regions([area.rings]));
    if (!rules.avoid) return result;
    if (net > 0) plan.anchors = [
      ...input.padAnchors.flatMap(({ id, pad }) => this.geometry.pad(pad, id, 0).curves),
      ...input.viaAnchors.flatMap(via => this.geometry.circularObstacle(via.x, via.y, via.diameterDbu, 0).curves),
      ...input.trackAnchors.flatMap(track => this.geometry.trackAnchor(track)),
    ];
    plan.obstacles.push(...input.keepouts.map(area => ({ curves: this.codec.regions([area.rings]), clearance: 0 })));
    plan.tracks = input.trackObstacles.map(track => this.geometry.track(track));
    for (const { id: pinId, pad, clearanceDbu, holeDbu, holeX, holeY, thermal } of input.padObstacles) {
      const obstacle = this.geometry.pad(pad, pinId, clearanceDbu);
      this.addConductor(plan, obstacle, thermal, {
        id: pinId, center: { x: pad.x, y: pad.y }, w: pad.w, h: pad.h,
        angle: -pad.angle * Math.PI / 180, rectangular: ["rect", "square", "oval", "rounded_rectangle"].includes(pad.shape),
      });
      if (holeDbu > 0 && (!thermal || thermal.pattern === "none"))
        plan.obstacles.push(this.geometry.circularObstacle(holeX, holeY, holeDbu, clearanceDbu));
    }
    for (const via of input.viaObstacles) {
      const diameter = Math.max(via.diameterDbu, via.holeDbu);
      const obstacle = this.geometry.circularObstacle(via.x, via.y, diameter, via.clearanceDbu);
      this.addConductor(plan, obstacle, via.thermal, {
        id: via.id, center: { x: via.x, y: via.y }, w: diameter, h: diameter, angle: 0,
      });
    }
    this.higher(db, result);
    return result;
  }
  private addConductor(plan: CopperPlan, obstacle: CopperPlan["obstacles"][number], rule: ThermalRule | undefined,
    source: Pick<CopperThermal, "id" | "center" | "w" | "h" | "angle" | "rectangular">) {
    if (!rule || rule.pattern === "none") {
      plan.obstacles.push(obstacle);
    } else if (rule.pattern !== "full") {
      (plan.thermals ??= []).push({
        ...source, body: obstacle.curves, gap: obstacle.clearance, width: rule.oversize || rule.width,
        pattern: rule.pattern, min: rule.min, max: rule.max,
      });
    }
  }
  before(a: CopperPrepared, b: CopperPrepared) {
    if ((a.net > 0) !== (b.net > 0)) return a.net > 0;
    if (a.rules.priority !== b.rules.priority) return a.rules.priority > b.rules.priority;
    if (a.rules.order !== b.rules.order) return a.rules.order < b.rules.order;
    return BigInt(a.id) < BigInt(b.id);
  }
  private higher(db: DatabaseSync, target: CopperPrepared) {
    const spacing = spacingResolver(db, target.net, target.layer, target.rules.clearance, target.rules.values);
    const rows = db.prepare("SELECT CAST(id AS TEXT) AS id,CAST(net_id AS TEXT) AS net_id,raw_geom_json FROM copper_pour WHERE layer_id=? ORDER BY id").all(target.layer);
    for (const row of rows) {
      const id = String(row.id), net = Math.max(0, Number(row.net_id));
      if (id === target.id || (net > 0 && net === target.net)) continue;
      const rules = new CopperOptions().read(row.raw_geom_json, false);
      if (rules.mode === 0) continue;
      const candidate = { id, net, rules } as CopperPrepared;
      if (!rules.fixed && !this.before(candidate, target)) continue;
      const base = new CopperSource().read(db, id).curves;
      const clearance = spacing(DesignRuleObjectType.eCopper, net, `铜区 ${id}`).clearanceDbu;
      if (rules.fixed) target.plan.obstacles.push({ curves: base, clearance });
      else target.higher.push({ id, base, clearance });
    }
  }
  fill(prepared: CopperPrepared, completed: Map<string, CurveSet> = new Map()) {
    if (prepared.rules.mode === 0) return { curves: [] as CurveSet, state: 4, report: { ok: true, suppressed: true } };
    const obstacles = [...prepared.plan.obstacles];
    for (const high of prepared.higher) {
      if (!completed.has(high.id)) throw boardError(409, `copper.layer_missing_higher_actual: ${high.id}`);
      // 对齐当前 V5 原生链：高区 BASE 保留占位，ACTUAL 完成资格独立验证。
      obstacles.push({ curves: high.base, clearance: high.clearance });
    }
    const result = this.geometry.run({ ...prepared.plan, obstacles });
    return { ...result, state: 2 };
  }
  preview(db: DatabaseSync, id: string, minWidth?: number) {
    const prepared = this.prepare(db, id), completed = new Map<string, CurveSet>();
    if (minWidth != null) prepared.plan.minWidth = minWidth;
    for (const high of prepared.higher) {
      const base = new CopperSource().read(db, high.id), actual = new CopperSource().read(db, high.id, "ACTUAL");
      if (![2, 4].includes(Number(actual.slot.fill_state)) || Number(actual.slot.source_rev) !== Number(base.slot.source_rev))
        throw boardError(409, `copper.higher_actual_stale: ${high.id}`);
      completed.set(high.id, actual.curves);
    }
    return { prepared, ...this.fill(prepared, completed) };
  }
}
