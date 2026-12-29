import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import { CurveMath } from "../../geometry/curveMath";
import { ClipRegionBool } from "../../geometry/clipRegionBool";
import type { CurveSet } from "../../geometry/curveTypes";
import { DesignRuleObjectType } from "../DesignRuleService";
import type { CopperBatchReads } from "./batchReads";
import type { CopperFillSvc, CopperPrepared } from "./fillService";
import { spacingResolver } from "./gapRules";
import { CopperOptions } from "./options";

/** 沿正式优先级从上往下走一次。仅正面积交集激活下游，保留孔、分岛和相切边界。 */
export function relatedCopper(db: DatabaseSync, roots: CopperPrepared[], reads: CopperBatchReads,
  service: CopperFillSvc, eligible: (layer: number) => Set<string>) {
  const selected = new Set(roots.map(r => r.id)), related: string[] = [];
  const clip = new ClipRegionBool(), math = new CurveMath();
  const expanded = new Map<string, CurveSet>();
  const options = new CopperOptions();
  for (const layer of new Set(roots.map(r => r.layer))) {
    const rows = reads.layer(layer);
    const locked = rows.find(row => selected.has(row.id) && Number(row.is_locked));
    if (locked) throw boardError(409, "copper.impact_locked: " + locked.id);
    if (rows.every(row => selected.has(row.id))) continue;
    let allowed: Set<string> | undefined;
    const zones = rows.map(row => ({ id: row.id, net: Math.max(0, Number(row.net_id)),
      locked: Boolean(Number(row.is_locked)), rules: reads.options(row) }))
      .filter(z => !z.rules.fixed && z.rules.mode !== 0)
      .sort((a, b) => service.before(a, b) ? -1 : 1);
    const active: typeof zones = [];
    for (const low of zones) {
      if (selected.has(low.id)) {
        active.push(low);
        continue;
      }
      if (!low.rules.avoid || !active.length) continue;
      allowed ??= eligible(layer);
      if (!allowed.has(low.id)) continue;
      let resolve: ReturnType<typeof spacingResolver> | undefined;
      for (const high of active) {
        const same = low.net > 0 && high.net === low.net;
        // AD 删除孤铜还会使用已完成的同网 ACTUAL 证明连接。
        if (same && !(high.rules.values.island_policy === "remove_unconnected"
          && options.islandRule(low.rules.values) === 0
          && reads.base(high.id).slot.origin === "altium" && reads.base(low.id).slot.origin === "altium")) continue;
        const gap = same ? 0 : (resolve ??= spacingResolver(db, low.net, layer, low.rules.clearance,
          low.rules.values))(DesignRuleObjectType.eCopper, high.net, "铜区 " + high.id).clearanceDbu;
        const source = reads.base(high.id).curves, target = reads.base(low.id).curves;
        if (!source.some(a => target.some(b => math.overlap(math.ringBox(a.outer), math.ringBox(b.outer), gap)))) continue;
        const key = high.id + ":" + gap;
        if (!expanded.has(key)) expanded.set(key, clip.offset(source, gap));
        if (!clip.run("intersection", target, expanded.get(key)!).length) continue;
        if (low.locked) throw boardError(409, "copper.impact_locked: " + low.id);
        related.push(low.id);
        active.push(low);
        break;
      }
    }
  }
  return related;
}
