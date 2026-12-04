import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../board/boardEdit";
import { GlobalKeyType } from "./ConstraintsService";
import { DesignRuleObjectType as ObjectType, DesignRuleService } from "./DesignRuleService";

type SettingsSection = "component" | "smd";
export type AdditionalRuleSection = "board" | SettingsSection | "length";
type RuleValue = number | boolean;
type Setting = { id: string; title: string; value: RuleValue };
type BoardCell = { a: number; b: number; space: number };

const edgeTypes = [ObjectType.eBoardOutline, ObjectType.eKeepin, ObjectType.eCutout, ObjectType.eHole, ObjectType.eCavity];
const targetTypes = [ObjectType.eTrack, ObjectType.eCopper, ObjectType.eSmdPin, ObjectType.eThroughPin,
  ObjectType.eThroughVia, ObjectType.eBBVia, ObjectType.eMicroVia, ObjectType.eHole];
const boardPairs = edgeTypes.flatMap((a) => targetTypes.map((b) => ({ a, b })));
const pairKey = ({ a, b }: Pick<BoardCell, "a" | "b">) => `${a}:${b}`;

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
  const rows: BoardCell[] = section === "board" ?
    boardPairs.map(({ a, b }) => ({ a, b, space: service.getBoardSpace(a, b) })) : [];
  const values: Setting[] = section === "smd" || section === "component" ?
    settingAccess(service, section).map(({ key, title, read }) => ({ id: String(key), title, value: read() })) : [];
  const length = section === "length" ? service.getTrackLengthRule() : undefined;
  const boardRecords = section === "board" ? db.prepare(`SELECT CAST(id AS TEXT) AS id, object1, object2, space, layer, rulename
    FROM designrule_space WHERE object1 >= 10 OR object2 >= 10 ORDER BY id`).all() : [];
  const revision = createHash("sha256").update(JSON.stringify([section, rows, values, length, boardRecords])).digest("hex");
  return { revision, rows, values, length, layers: [], readOnly: readOnly || section === "length", savesToDraft: true };
}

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
    const rows = request.rows;
    if (!Array.isArray(rows) || rows.length !== before.rows.length) throw boardError(400, "板级间距矩阵不完整");
    const remaining = new Map(before.rows.map((row) => [pairKey(row), row]));
    const pairWhere = "(object1 = ? AND object2 = ?) OR (object1 = ? AND object2 = ?)";
    const find = db.prepare(`SELECT COUNT(*) AS count FROM designrule_space WHERE ${pairWhere}`);
    const updateAll = db.prepare(`UPDATE designrule_space SET space = ? WHERE ${pairWhere}`);
    const insert = db.prepare("INSERT INTO designrule_space (object1, object2, space, layer, rulename) VALUES (?, ?, -1, 0, '')");
    for (const row of rows) {
      const previous = row && remaining.get(pairKey(row));
      if (!previous || row.a !== previous.a || row.b !== previous.b || !validDistance(row.space))
        throw boardError(400, "板级间距单元格无效或重复");
      remaining.delete(pairKey(row));
      if (row.space === previous.space) continue;
      const count = Number(find.get(row.a, row.b, row.b, row.a)?.count);
      if (count > 1) {
        // Board 页展示跨层最大值。修改汇总单元格时同步该对象对的所有层记录。
        updateAll.run(row.space, row.a, row.b, row.b, row.a);
      } else {
        if (count === 0) insert.run(row.a, row.b);
        service.setBoardSpace(row.a, row.b, row.space);
      }
      if (service.getBoardSpace(row.a, row.b) !== row.space)
        throw boardError(409, "板级间距写入失败，请检查是否有重复记录");
    }
  } else {
    const values = request.values;
    const settings = settingAccess(service, section);
    if (!Array.isArray(values) || values.length !== settings.length) throw boardError(400, "工程设置不完整");
    const seed = db.prepare("INSERT OR IGNORE INTO global (id, key, value) VALUES (?, ?, '')");
    for (const [index, setting] of settings.entries()) {
      const item = values[index];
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
