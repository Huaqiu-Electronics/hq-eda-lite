import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../board/boardEdit";
import { GlobalKeyType } from "./ConstraintsService";
import { ruleLayers } from "./trackWidthRules";
import { DesignRuleService } from "./DesignRuleService";

type SettingsSection = "component" | "smd";
export type AdditionalRuleSection = "board" | SettingsSection | "length";
type RuleValue = number | boolean;
type Setting = { id: string; title: string; value: RuleValue };
type BoardCell = { id: string; layerId: string; rule: string; a: number; b: number; space: number };

/** 只在插件显示时聚合各层。草稿保留有向对象对、规则名、层号和真实主键。 */
function boardCells(db: DatabaseSync): BoardCell[] {
  return db.prepare(`SELECT id,object1,object2,space,layer,rulename FROM designrule_space
    WHERE object1 BETWEEN 1 AND 14 AND object2 BETWEEN 1 AND 14
    AND (object1 >= 10 OR object2 >= 10) ORDER BY id`).all().map(row => ({
      id: String(row.id), layerId: String(row.layer), rule: String(row.rulename),
      a: Number(row.object1), b: Number(row.object2), space: Number(row.space),
    }));
}

/** 已有行只能改间距。缺失的对象对由页面用临时 ID 新增，整个矩阵在工程事务内回读。 */
function saveBoard(db: DatabaseSync, before: BoardCell[], rows?: BoardCell[]) {
  if (!Array.isArray(rows)) throw boardError(400, "板级间距矩阵不完整");
  const remaining = new Map(before.map(row => [row.id, row]));
  const key = (row: BoardCell) => JSON.stringify([row.rule, row.layerId, row.a, row.b]);
  const identities = new Set<string>(), expected = new Map<string, number>();
  const update = db.prepare("UPDATE designrule_space SET space=? WHERE id=?");
  const insert = db.prepare("INSERT INTO designrule_space(object1,object2,space,layer,rulename) VALUES(?,?,?,?,?)");
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || identities.has(row.id) ||
        ![row.a, row.b].every(n => Number.isInteger(n) && n >= 1 && n <= 14) || Math.max(row.a, row.b) < 10 ||
        typeof row.rule !== "string" || typeof row.layerId !== "string" || !/^-?\d+$/.test(row.layerId) ||
        !Number.isSafeInteger(Number(row.layerId)) || !validDistance(row.space) || expected.has(key(row)))
      throw boardError(400, "板级间距单元格无效或重复");
    identities.add(row.id);
    expected.set(key(row), row.space);
    const old = remaining.get(row.id);
    if (old && key(old) === key(row)) {
      remaining.delete(row.id);
      if (old.space !== row.space) update.run(row.space, row.id);
    } else if (!old && row.id.startsWith("new-")) {
      insert.run(row.a, row.b, row.space, Number(row.layerId), row.rule);
    } else throw boardError(400, "板级间距记录身份已变化");
  }
  if (remaining.size) throw boardError(400, "板级间距矩阵不完整");
  const saved = boardCells(db);
  if (saved.length !== rows.length || saved.some(row => expected.get(key(row)) !== row.space))
    throw boardError(409, "板级间距写入失败");
}

/** SMD 使用布尔值，元件间距使用毫米数。数组顺序与插件开关和矩阵一致。 */
function settingAccess(service: InstanceType<typeof DesignRuleService>, section: SettingsSection) {
  const keys = GlobalKeyType;
  if (section === "smd") return [
    { key: keys.eDesignruleViaOnSmdPinAllowed, title: "Allowed",
      read: () => service.isViaOnSmdPinAllowed(), write: (value: RuleValue) => service.setViaOnSmdPinAllowed(Boolean(value)) },
    { key: keys.eDesignruleViaOnSmdPinBlindViaRequired, title: "Blind via required",
      read: () => service.isViaOnSmdPinBlindViaRequired(), write: (value: RuleValue) => service.setViaOnSmdPinBlindViaRequired(Boolean(value)) },
    { key: keys.eDesignruleViaOnSmdPinFullyRequired, title: "Fully required",
      read: () => service.isViaOnSmdPinFullyRequired(), write: (value: RuleValue) => service.setViaOnSmdPinFullyRequired(Boolean(value)) },
    { key: keys.eDesignruleViaOnSmdPinCenteredRequired, title: "Centered required",
      read: () => service.isViaOnSmdPinCenteredRequired(), write: (value: RuleValue) => service.setViaOnSmdPinCenteredRequired(Boolean(value)) },
  ];
  return [
    { key: keys.eDesignruleComponentArea2ComponentArea, title: "Component area / Component area",
      read: () => service.getComponentArea2ComponentAreaSpace(), write: (value: RuleValue) => service.setComponentArea2ComponentAreaSpace(Number(value)) },
    { key: keys.eDesignruleComponentArea2AssemblyArea, title: "Component area / Assembly area",
      read: () => service.getComponentArea2AssemblyAreaSpace(), write: (value: RuleValue) => service.setComponentArea2AssemblyAreaSpace(Number(value)) },
    { key: keys.eDesignruleComponentArea2ComponentKeepout, title: "Component area / Component keepout",
      read: () => service.getComponentArea2ComponentKeepoutSpace(), write: (value: RuleValue) => service.setComponentArea2ComponentKeepoutSpace(Number(value)) },
    { key: keys.eDesignruleComponentArea2HeightArea, title: "Component area / Height area",
      read: () => service.getComponentArea2HeightAreaSpace(), write: (value: RuleValue) => service.setComponentArea2HeightAreaSpace(Number(value)) },
    { key: keys.eDesignruleComponentArea2Keepin, title: "Component area / Component keepin",
      read: () => service.getComponentArea2KeepinSpace(), write: (value: RuleValue) => service.setComponentArea2KeepinSpace(Number(value)) },
    { key: keys.eDesignruleAssemblyArea2AssemblyArea, title: "Assembly area / Assembly area",
      read: () => service.getAssemblyArea2AssemblyAreaSpace(), write: (value: RuleValue) => service.setAssemblyArea2AssemblyAreaSpace(Number(value)) },
  ];
}

/** 读取独立设计规则页。线长规则只提供工程级查询。 */
export function readAdditionalRules(db: DatabaseSync, section: AdditionalRuleSection, readOnly: boolean) {
  const service = new DesignRuleService(db);
  const rows = section === "board" ? boardCells(db) : [];
  const values: Setting[] = section === "smd" || section === "component" ?
    settingAccess(service, section).map(({ key, title, read }) => ({ id: String(key), title, value: read() })) : [];
  const length = section === "length" ? service.getTrackLengthRule() : undefined;
  const layers = ruleLayers(db);
  const revision = createHash("sha256").update(JSON.stringify([section, rows, values, length, layers])).digest("hex");
  return { section, revision, rows, values, length, layers, readOnly: readOnly || section === "length", savesToDraft: true };
}

/** 间距允许显式零，只有 -1 表示未设置。 */
function validDistance(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && (value >= 0 || value === -1);
}

/** 复用板级间距和工程设置的 Service 方法，调用方负责事务。 */
export function applyAdditionalRules(db: DatabaseSync, section: AdditionalRuleSection, payload: unknown) {
  if (section === "length") throw boardError(403, "线长规则只支持查询");
  const before = readAdditionalRules(db, section, false);
  const request = payload as { revision?: string; rows?: BoardCell[]; values?: Setting[] } | null;
  if (request?.revision !== before.revision) throw boardError(409, "设计规则已变化，请重新读取");
  const service = new DesignRuleService(db);
  if (section === "board") {
    saveBoard(db, before.rows, request.rows);
  } else {
    const values = request.values;
    const settings = settingAccess(service, section);
    if (!Array.isArray(values) || values.length !== settings.length) throw boardError(400, "工程设置不完整");
    // 空工程可能没有 Global 记录；只为变更项建行，保留其余隐含默认值。
    const seed = db.prepare("INSERT OR IGNORE INTO global (id, key, value) VALUES (?, ?, '')");
    // 以 Global 键识别字段，客户端重排后仍绑定相同的业务设置。
    const byId = new Map(values.map(item => [item?.id, item]));
    for (const [index, setting] of settings.entries()) {
      const item = byId.get(String(setting.key));
      if (item?.id !== String(setting.key) ||
          !(section === "smd" ? typeof item.value === "boolean" : validDistance(item.value)))
        throw boardError(400, "工程设置值无效");
      if (item.value === before.values[index].value) continue;
      seed.run(setting.key, item.id);
      setting.write(item.value);
      if (setting.read() !== item.value) throw boardError(409, "工程设置写入失败");
    }
  }
  return readAdditionalRules(db, section, false);
}
