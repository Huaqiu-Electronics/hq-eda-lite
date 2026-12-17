import type { DatabaseSync } from "node:sqlite";
import { boardError, dbu } from "../../board/boardEdit";
import { ConstraintsService } from "../ConstraintsService";
import { DesignRuleObjectType, DesignRuleService } from "../DesignRuleService";
import { ObjectRuleService } from "../ObjectRuleService";
import { checkAllegroAreas, readAllegroGapExtras, readCopperRuleRoot } from "./allegroGapRules";

const ruleName = (name: unknown) => {
  const value = String(name ?? "").trim();
  return value === "-" || value.toLowerCase() === "default" ? "" : value;
};

/** KiCad 导入器单独写入全板铜到板框的规则，单位为 mm，空层号落库后也可能为 0。 */
export function kicadBoardGap(db: DatabaseSync): number {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='designrule_space'").get()) return 0;
  const { eCopper, eBoardOutline } = DesignRuleObjectType;
  // 该项与异网铜间距独立，不能使用网络矩阵或直接套用导入器的缺省值。
  const rows = db.prepare(`SELECT DISTINCT space FROM designrule_space
    WHERE (layer IS NULL OR layer = '' OR layer = 0)
      AND ((object1=? AND object2=?) OR (object2=? AND object1=?))`)
    .all(eBoardOutline, eCopper, eBoardOutline, eCopper);
  if (!rows.length) return 0;
  const mm = Number(rows[0].space);
  if (rows.length !== 1 || rows[0].space == null || !Number.isFinite(mm) || mm < 0 || mm > 2147.483647)
    throw boardError(409, "KiCad 铜到板边间距无效或存在多条不同的全板规则");
  return dbu(mm);
}

/** 解析铜区所在层的 Copper 矩阵；显式铜区值优先，缺项继承基准值。 */
export function spacingResolver(db: DatabaseSync, net: number, layer: number, override?: number,
  values?: Record<string, unknown>) {
  if (override != null) return () => ({ ruleName: "explicit", clearanceDbu: override, baseClearanceDbu: override });
  checkAllegroAreas(readCopperRuleRoot(db)?.source_allegro, layer);
  const extras = readAllegroGapExtras(values?.source_allegro_rules as Record<string, unknown> | undefined);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  const constraints = new ConstraintsService(db);
  const design = new DesignRuleService(db);
  const rules = new ObjectRuleService({ db, constraintsService: constraints, designRuleService: design });
  const bindings = new Map<number, string[]>();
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
  // 保留同网热焊盘的网络、类和全局设置。异网规则与 DRC 用同一个优先级入口。
  const row = constraints.getNetRecordPoOfNet(net) as { samenetspace?: string; netclass?: string };
  const group = row.netclass ? constraints.getNetClassRecordPoOfName(row.netclass) as { samenetspace?: string } : null;
  const same = ruleName(row.samenetspace) || ruleName(group?.samenetspace) || ruleName(design.getSameSpacing());
  const zone = rules.getSpaceRuleOfNet(net).ruleName;
  const source = matrix.get(zone);
  const baseline = source?.size ? Math.max(...source.values()) : 100000;
  if (!Number.isFinite(baseline)) throw boardError(409, `铜区基准间距无效，请检查规则 ${zone} 第 ${layer + 1} 层的 Copper 间距`);
  return (objectType: number, obstacleNet: number, label: string) => {
    let candidates = bindings.get(obstacleNet);
    if (!candidates) {
      candidates = net > 0 && net === obstacleNet ? [same] : rules.getSpaceRuleOfNets(net, obstacleNet);
      bindings.set(obstacleNet, candidates);
    }
    // 仅在同优先级的候选间取较大值，同时返回实际生效的矩阵名。
    let name = "", best: number | undefined;
    for (const candidate of candidates) {
      const value = matrix.get(candidate)?.get(objectType);
      if (value === undefined) continue;
      if (!Number.isFinite(value)) throw boardError(409, `${label} 的铜区间距无效，请检查规则 ${candidate} 第 ${layer + 1} 层的 Copper 间距`);
      if (best === undefined || value > best) {
        name = candidate;
        best = value;
      }
    }
    const baseClearanceDbu = best ?? baseline;
    const clearanceDbu = baseClearanceDbu + (extras.get(objectType) ?? 0);
    if (!Number.isSafeInteger(clearanceDbu) || clearanceDbu > 0x7fffffff)
      throw boardError(409, `${label} 的铜区间距无效`);
    return { ruleName: name || "builtin_default", clearanceDbu, baseClearanceDbu };
  };
}
