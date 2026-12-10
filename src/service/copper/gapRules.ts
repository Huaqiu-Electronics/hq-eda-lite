import type { DatabaseSync } from "node:sqlite";
import { boardError, dbu } from "../../board/boardEdit";
import { GlobalKeyType } from "../ConstraintsService";
import { DesignRuleObjectType } from "../DesignRuleService";
import { checkAllegroAreas, readAllegroGapExtras, readCopperRuleRoot } from "./allegroGapRules";

type Binding = { diffnetspace?: string; samenetspace?: string; netclass?: string };
const ruleName = (name: unknown) => {
  const value = String(name ?? "").trim();
  return value.toLowerCase() === "default" ? "" : value;
};

/** 解析铜区所在层的 Copper 矩阵；显式铜区值优先，缺项继承基准值。 */
export function spacingResolver(db: DatabaseSync, net: number, layer: number, override?: number,
  values?: Record<string, unknown>) {
  if (override != null) return () => ({ ruleName: "explicit", clearanceDbu: override, baseClearanceDbu: override });
  checkAllegroAreas(readCopperRuleRoot(db)?.source_allegro, layer);
  const extras = readAllegroGapExtras(values?.source_allegro_rules as Record<string, unknown> | undefined);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  const global = tables.has("global") ? db.prepare('SELECT value FROM "global" WHERE id=?') : undefined;
  const programs = [GlobalKeyType.eDesignruleDifferentNetSpaing, GlobalKeyType.eDesignruleSameNetSpaing]
    .map(id => ruleName(global?.get(id)?.value));
  const bindings = new Map<number, [string, string]>();
  const matrix = new Map<string, Map<number, number>>();
  if (tables.has("designrule_space")) {
    const copper = DesignRuleObjectType.eCopper;
    for (const row of db.prepare(`SELECT rulename,object1,object2,space FROM designrule_space
        WHERE layer=? AND (object1=? OR object2=?)`).all(layer, copper, copper)) {
      const name = String(row.rulename ?? "");
      const type = Number(Number(row.object1) === copper ? row.object2 : row.object1);
      const mm = Number(row.space);
      const value = Number.isFinite(mm) && mm >= 0 && mm <= 2147.483647 ? dbu(mm) : NaN;
      let entries = matrix.get(name);
      if (!entries) matrix.set(name, entries = new Map());
      entries.set(type, entries.has(type) && entries.get(type) !== value ? NaN : value);
    }
  }
  const binding = (id: number) => {
    const cached = bindings.get(id);
    if (cached) return cached;
    const row = id > 0 && tables.has("constraint_net")
      ? db.prepare("SELECT * FROM constraint_net WHERE id=?").get(id) as Binding | undefined : undefined;
    const group = row?.netclass && tables.has("constraint_net_class")
      ? db.prepare("SELECT * FROM constraint_net_class WHERE name=? ORDER BY id LIMIT 1").get(row.netclass) as Binding | undefined
      : undefined;
    const result: [string, string] = [
      ruleName(row?.diffnetspace) || ruleName(group?.diffnetspace) || programs[0],
      ruleName(row?.samenetspace) || ruleName(group?.samenetspace) || programs[1],
    ];
    bindings.set(id, result);
    return result;
  };
  const zone = binding(net);
  const source = matrix.get(zone[0]);
  const baseline = source?.size ? Math.max(...source.values()) : 100000;
  if (!Number.isFinite(baseline)) throw boardError(409, "铜区基准间距无效");
  return (objectType: number, obstacleNet: number, label: string) => {
    const domain = net > 0 && net === obstacleNet ? 1 : 0;
    const name = zone[domain];
    const own = matrix.get(name)?.get(objectType) ?? baseline;
    const other = obstacleNet > 0 ? matrix.get(binding(obstacleNet)[domain])?.get(objectType) : undefined;
    const baseClearanceDbu = Math.max(own, other ?? own);
    const clearanceDbu = baseClearanceDbu + (extras.get(objectType) ?? 0);
    if (!Number.isSafeInteger(clearanceDbu) || clearanceDbu > 0x7fffffff)
      throw boardError(409, `${label} 的铜区间距无效`);
    return { ruleName: name || "builtin_default", clearanceDbu, baseClearanceDbu };
  };
}
