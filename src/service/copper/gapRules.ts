import type { DatabaseSync } from "node:sqlite";
import { boardError, dbu } from "../../board/boardEdit";
import { DEFAULT_CLEARANCE_MM } from "../../board/boardRules";
import { ConstraintsService } from "../ConstraintsService";
import { DesignRuleObjectType, DesignRuleService } from "../DesignRuleService";
import { ObjectRuleService } from "../ObjectRuleService";
import { checkAllegroAreas, readAllegroGapExtras, readCopperRuleRoot } from "./allegroGapRules";

const ruleName = (name: unknown) => {
  const value = String(name ?? "").trim();
  return value === "-" || value.toLowerCase() === "default" ? "" : value;
};

/** 同网绑定按网络、网类、工程默认继承；铜区来源字段不参与选择。 */
function sameNetRule(db: DatabaseSync, net: number) {
  const constraints = new ConstraintsService(db);
  const row = constraints.getNetRecordPoOfNet(net) as { samenetspace?: string; netclass?: string };
  const group = row.netclass ? constraints.getNetClassRecordPoOfName(row.netclass) as { samenetspace?: string } : null;
  return ruleName(row.samenetspace) || ruleName(group?.samenetspace) || ruleName(new DesignRuleService(db).getSameSpacing());
}

/** 铺铜和 DRC 共用的热连接间隙。每次操作重新读取，长度输出为 DBU，显式零有效。 */
export function thermalSpacingResolver(db: DatabaseSync, net: number, layer: number, fallbackMm = 0.2) {
  const name = sameNetRule(db, net), copper = DesignRuleObjectType.eCopper;
  const matrix = new Map<number, number>();
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='designrule_space'").get()) {
    const rows = db.prepare(`SELECT object1,object2,space FROM designrule_space
      WHERE rulename=? AND layer=? AND (object1=? OR object2=?)`).all(name, layer, copper, copper);
    for (const row of rows) {
      const type = Number(Number(row.object1) === copper ? row.object2 : row.object1);
      const mm = Number(row.space);
      const gap = row.space != null && row.space !== "" && Number.isFinite(mm) && mm >= 0 && mm <= 2147.483647 ? dbu(mm) : NaN;
      // 正反向重复格必须一致；非法值不能以缺省值掩盖。
      matrix.set(type, matrix.has(type) && matrix.get(type) !== gap ? NaN : gap);
    }
  }
  return (objectType: number, label = "热连接") => {
    const gap = matrix.get(objectType) ?? dbu(fallbackMm);
    if (!Number.isSafeInteger(gap) || gap < 0 || gap > 0x7fffffff)
      throw boardError(409, `${label} 的同网间距无效，请检查规则 ${name} 第 ${layer + 1} 层的 Copper 间距`);
    // 未配置矩阵格时保持 DRC 的 0.2 mm 缺省；不借用异网间距或来源造型附加值。
    return { ruleName: matrix.has(objectType) ? name : "builtin_default", clearanceDbu: gap, baseClearanceDbu: gap };
  };
}

/** 按导体层解析板框到铜间距，毫米仅在计划入口转为 DBU。旧工程可能只有全板一条记录。 */
export function copperBoardGap(db: DatabaseSync, layer: number): number {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='designrule_space'").get()) return 0;
  const { eCopper, eBoardOutline } = DesignRuleObjectType;
  // 板级规则允许反向存储，独立于网络绑定的导体间距矩阵。
  const all = db.prepare(`SELECT DISTINCT layer, space, rulename FROM designrule_space
    WHERE (object1=? AND object2=?) OR (object2=? AND object1=?)`)
    .all(eBoardOutline, eCopper, eBoardOutline, eCopper);
  const global = all.filter(row => row.layer == null || row.layer === "");
  const specific = all.filter(row => row.layer != null && row.layer !== "" && Number(row.layer) === layer);
  // Lite 早期的全板记录写入空层号，SQLite 读回时可能变为 0。分层工程禁止借用其它层。
  const legacy = all.every(row => Number(row.layer) === 0 &&
    (!row.rulename || String(row.rulename).startsWith("RF-")));
  const rows = specific.length ? specific : global.length ? global : legacy ? all : [];
  if (!rows.length) return 0;
  const mm = Number(rows[0].space);
  if (!Number.isFinite(mm) || mm < 0 || mm > 2147.483647 ||
      rows.some(row => row.space == null || row.space === "" || Number(row.space) !== mm))
    throw boardError(409, `第 ${layer + 1} 层铜到板边间距无效或存在冲突`);
  return dbu(mm);
}

// 只在一次同步 prepare 内复用网络记录。层矩阵、附加间距和热连接仍按铜区解析。
class FrozenConstraints extends ConstraintsService {
  private readonly nets = new Map<number, ReturnType<InstanceType<typeof ConstraintsService>["getNetRecordPoOfNet"]>>();
  private readonly pairs = new Map<number, string>();
  override getNetRecordPoOfNet(id: number, sql?: DatabaseSync) {
    if (sql) return super.getNetRecordPoOfNet(id, sql);
    if (!this.nets.has(id)) this.nets.set(id, super.getNetRecordPoOfNet(id));
    return this.nets.get(id)!;
  }
  override getNetDiffPairName(id: number, sql?: DatabaseSync) {
    if (sql) return super.getNetDiffPairName(id, sql);
    if (!this.pairs.has(id)) this.pairs.set(id, super.getNetDiffPairName(id));
    return this.pairs.get(id)!;
  }
}

class FrozenDesign extends DesignRuleService {
  private spacing?: string;
  private readonly cells = new Map<string, number>();
  // 不同网络对常继承相同的间距格。只复用规则服务的查询结果，仍逐对选择规则。
  override getSpaceOfRuleLayerObjectTypes(name: string, layer: number, first: number, second: number, sql?: DatabaseSync | null) {
    if (sql) return super.getSpaceOfRuleLayerObjectTypes(name, layer, first, second, sql);
    const key = `${layer}|${first}|${second}|${name}`;
    if (!this.cells.has(key)) this.cells.set(key, super.getSpaceOfRuleLayerObjectTypes(name, layer, first, second));
    return this.cells.get(key)!;
  }
  override getSpacingDefault(sql?: DatabaseSync) {
    if (sql) return super.getSpacingDefault(sql);
    return this.spacing ??= super.getSpacingDefault();
  }
}

export function createSpacingReads(db: DatabaseSync) {
  const rules = new ObjectRuleService({ db, constraintsService: new FrozenConstraints(db),
    designRuleService: new FrozenDesign(db) });
  // 仅缓存本轮准备期间的基础间距，铜区自身的附加间距在命中后再加。
  const gaps = new Map<string, { ruleName: string; space: number }>();
  return { rules, gaps };
}

/** V5 原生禁铺区使用铜区总间距：显式值优先，否则取本区分层 Copper 矩阵的最大值。 */
export function nativeKeepoutGap(db: DatabaseSync, net: number, layer: number, override?: number,
  reads = createSpacingReads(db)): number {
  if (override !== undefined) return override;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='designrule_space'").get()) return dbu(0.1);
  const name = reads.rules.getSpaceRuleOfNet(net).ruleName, copper = DesignRuleObjectType.eCopper;
  const rows = name ? db.prepare(`SELECT space FROM designrule_space
    WHERE rulename=? AND layer=? AND (object1=? OR object2=?)`).all(name, layer, copper, copper) : [];
  if (!rows.length) return dbu(0.1);
  let gap = 0;
  for (const { space } of rows) {
    const mm = Number(space);
    if (space == null || space === "" || !Number.isFinite(mm) || mm < 0 || mm > 2147.483647)
      throw boardError(409, `原生禁铺区的铜区间距无效：${name}`);
    gap = Math.max(gap, dbu(mm));
  }
  return gap;
}

/** 显式铜区值优先；异网间距与 DRC 共用对象规则服务。 */
export function spacingResolver(db: DatabaseSync, net: number, layer: number, override?: number,
  values?: Record<string, unknown>, reads?: ReturnType<typeof createSpacingReads>) {
  if (override != null) {
    const explicit = { ruleName: "explicit", clearanceDbu: override, baseClearanceDbu: override };
    // KiCad 的显式值只覆盖本区一侧，另一网络仍可通过网类或工程默认要求更大间距。
    if (!values?.source_kicad || typeof values.source_kicad !== "object" || Array.isArray(values.source_kicad) ||
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='designrule_space'").get())
      return () => explicit;
    const { rules } = reads ?? createSpacingReads(db);
    const names = new Map<number, string>();
    const cells = new Map<string, number>();
    const query = db.prepare(`SELECT space FROM designrule_space WHERE layer=? AND rulename=?
      AND ((object1=? AND object2=?) OR (object1=? AND object2=?))`);
    return (objectType: number, other: number, label: string) => {
      if (other <= 0 || other === net) return explicit;
      if (!names.has(other)) names.set(other, rules.getInheritedCopperSpaceRule(other));
      const name = names.get(other), copper = DesignRuleObjectType.eCopper;
      if (!name) return explicit;
      const key = objectType + ":" + name;
      if (!cells.has(key)) {
        let gap = -1;
        for (const row of query.all(layer, name, objectType, copper, copper, objectType)) {
          const mm = Number(row.space);
          if (row.space == null || row.space === "" || !Number.isFinite(mm) || mm < 0 ||
              mm > 2147.483647 || (gap >= 0 && gap !== dbu(mm)))
            throw boardError(409, `${label} 的异网铜间距无效或冲突：${name}`);
          gap = dbu(mm);
        }
        cells.set(key, gap);
      }
      const gap = cells.get(key);
      return gap > override ? { ruleName: name, clearanceDbu: gap, baseClearanceDbu: gap } : explicit;
    };
  }
  checkAllegroAreas(readCopperRuleRoot(db)?.source_allegro, layer);
  const extras = readAllegroGapExtras(values?.source_allegro_rules as Record<string, unknown> | undefined);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  const snapshot = reads ?? createSpacingReads(db);
  const rules = snapshot.rules;
  const matrix = new Map<string, Map<number, number>>();
  const invalidTypes = new Set<number>();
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
      if (Number.isNaN(entries.get(type))) invalidTypes.add(type);
    }
  }
  // 矩阵仅用于同网间距和非法配置检查，避免无效负值被规则服务当成缺项。
  const same = sameNetRule(db, net);
  const zone = rules.getSpaceRuleOfNet(net).ruleName;
  const source = matrix.get(zone);
  const baseline = source?.size ? Math.max(...source.values()) : dbu(0.1);
  if (!Number.isFinite(baseline)) throw boardError(409, `铜区基准间距无效，请检查规则 ${zone} 第 ${layer + 1} 层的 Copper 间距`);
  return (objectType: number, obstacleNet: number, label: string) => {
    let name = "", baseClearanceDbu: number;
    if (net > 0 && net === obstacleNet) {
      const value = matrix.get(same)?.get(objectType);
      if (value !== undefined) name = same;
      baseClearanceDbu = value ?? baseline;
    } else {
      const key = `${net}|${layer}|${objectType}|${obstacleNet}`;
      let result = snapshot.gaps.get(key);
      if (!result) {
        if (invalidTypes.has(objectType)) for (const candidate of rules.getCopperSpaceRules(net, obstacleNet)) {
          if (Number.isNaN(matrix.get(candidate)?.get(objectType)))
            throw boardError(409, `${label} 的铜区间距无效，请检查规则 ${candidate} 第 ${layer + 1} 层的 Copper 间距`);
        }
        const resolved = rules.getRuleSpaceOfConductors(DesignRuleObjectType.eCopper, net, layer,
          objectType, obstacleNet, layer);
        result = resolved.space >= 0 ? resolved : { ruleName: "builtin_default", space: DEFAULT_CLEARANCE_MM };
        snapshot.gaps.set(key, result);
      }
      name = result.ruleName;
      baseClearanceDbu = dbu(result.space);
    }
    const clearanceDbu = baseClearanceDbu + (extras.get(objectType) ?? 0);
    if (!Number.isSafeInteger(clearanceDbu) || clearanceDbu > 0x7fffffff)
      throw boardError(409, `${label} 的铜区间距无效`);
    return { ruleName: name || "builtin_default", clearanceDbu, baseClearanceDbu };
  };
}

/** 非镀孔优先取独立钻孔规则，否则按通孔对象与铜区的间距取严。 */
export function mechanicalGap(db: DatabaseSync, net: number, layer: number, minimum?: number,
  values?: Record<string, unknown>) {
  const source = readCopperRuleRoot(db)?.source_allegro;
  const amount = source?.design_values?.Mechanical_Drill_Hole_to_Line_Spacing;
  const type = DesignRuleObjectType.eThroughPin;
  if (amount !== undefined) {
    const unit = source.unit_to_mm;
    if (!Number.isFinite(amount) || amount < 0 || !Number.isFinite(unit) || unit <= 0 || amount * unit > 2147.483647)
      throw boardError(409, "机械钻孔间距无效");
    const extra = readAllegroGapExtras(values?.source_allegro_rules as Record<string, unknown> | undefined);
    const gap = dbu(amount * unit) + (extra.get(type) ?? 0);
    if (gap > 0x7fffffff) throw boardError(409, "机械钻孔间距超出范围");
    return gap;
  }
  const rule = spacingResolver(db, net, layer, undefined, values)(type, 0, "非镀孔");
  return Math.max(minimum ?? 0, rule.baseClearanceDbu) + rule.clearanceDbu - rule.baseClearanceDbu;
}
