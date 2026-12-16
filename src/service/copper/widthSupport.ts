import type { DatabaseSync } from "node:sqlite";
import { CurveMath } from "../../geometry/curveMath";
import type { CurveSet } from "../../geometry/curveTypes";
import { CopperBatchReads } from "./batchReads";
import type { CopperRules } from "./options";
import type { WidthSupport } from "../../board/copper/planObjects";

/** 冻结相邻同网 BASE 及覆盖判定所需的异网 BASE；长度为 DBU，不借用数据库到 worker。 */
export class CopperWidth {
  read(db: DatabaseSync, target: { id: string; layer: number; net: number; rules: CopperRules; plan: { base: CurveSet } },
    reads = new CopperBatchReads(db)): WidthSupport[] {
    if (!target.rules.values.source_kicad || target.net <= 0 || !target.rules.minWidth) return [];
    const math = new CurveMath(), boxes = target.plan.base.map(r => math.ringBox(r.outer));
    const near = (curves: CurveSet) => curves.some(r => boxes.some(box => math.overlap(box, math.ringBox(r.outer), 1)));
    const rows = reads.layer(target.layer).filter(row => row.id !== target.id);
    const zones = rows.flatMap(row => {
      const rules = reads.options(row);
      if (rules.fixed || rules.mode === 0) return [];
      const base = reads.base(row.id).curves;
      return near(base) ? [{ id: row.id, net: Number(row.net_id), rules, base }] : [];
    });
    // KiCad BuildSmoothedPoly：相邻同网区若被更高异网边界完全隔断，不提供支撑。
    const before = (a: typeof zones[number], b: typeof zones[number]) =>
      a.rules.priority !== b.rules.priority ? a.rules.priority > b.rules.priority :
        a.rules.order !== b.rules.order ? a.rules.order < b.rules.order : BigInt(a.id) < BigInt(b.id);
    return zones.filter(zone => zone.net === target.net).map(zone => ({ base: zone.base,
      blockers: zones.filter(other => other.net !== target.net && before(other, zone)).flatMap(other => other.base) }));
  }
}
