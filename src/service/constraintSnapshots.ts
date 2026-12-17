import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../board/boardEdit";
import { ConstraintsService, NetMemberText } from "./ConstraintsService";
import { DesignRuleService } from "./DesignRuleService";
import { ObjectRuleService } from "./ObjectRuleService";

const physical = "diffnetspace samenetspace widthrule defaultvia";
const electrical = "type voltage requiredtestpoint backdrillmaxpthstub topology maxstublength viacount targetimpedence pinpairsmode pin1delay pin2delay minpropdelay maxpropdelay mintotaletchlength maxtotaletchlength";
const editableFields = new Map<string, string[]>([
  ["nets", (physical + " " + electrical + " rats color colorvalid").split(" ")],
  ["netClass", physical.split(" ")],
  ["netClassClass", ["value"]],
  ["diffPair", "diffnetspace samenetspace difftrackwidthrule defaultvia maxuncoupledlength statictolerance dynamicmaxlength dynamictolerance".split(" ")],
  ["netGroup", (physical + " " + electrical).split(" ")],
  ["pinPair", ["pinpair", "netid", "minpropdelay", "maxpropdelay"]],
  ["matchGroup", ["relativedelay", "baseline"]],
]);

const groupSpecs = new Map([
  ["matchGroup", { table: "constraint_match_group", owner: "matchgroup" }],
  ["netClass", { table: "constraint_net_class", owner: "netclass" }],
  ["diffPair", { table: "constraint_diff_pair", owner: "diffpair" }],
  ["netGroup", { table: "constraint_net_group", owner: "netgroup" }],
]);

/** 网络 ID 通过文本传输。转入现有数字型服务前检查是否能够精确表示。 */
function readMemberIds(value: unknown, section: string): number[] {
  if (!Array.isArray(value) ||
      value.some((id) => typeof id !== "string" || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) ||
      new Set(value).size !== value.length || (section === "diffPair" && value.length !== 2))
    throw boardError(400, "网络成员无效；差分对必须有两个不同的网络");
  return value.map(Number);
}

type GroupRow = Record<string, unknown> & { id: string };
type FieldEdit = { id: string; fields: unknown };
type MemberEdit = { id: string; members: unknown };

/** 矩阵用名称引用类。按原始名称一次映射，允许交换名称并保留原有的矩阵主键和值。 */
function updateClassLinks(db: DatabaseSync, mapping: Map<string, string>, names: Set<string>) {
  const seen = new Set<string>();
  const drop = db.prepare("DELETE FROM constraint_net_class_class WHERE id = ?");
  const rename = db.prepare("UPDATE constraint_net_class_class SET netclass1 = ?, netclass2 = ? WHERE id = ?");
  for (const pair of db.prepare("SELECT id, netclass1, netclass2 FROM constraint_net_class_class").all()) {
    const a = String(pair.netclass1), b = String(pair.netclass2);
    const [left, right] = [mapping.get(a) ?? a, mapping.get(b) ?? b].sort();
    if (!left || !right) {
      drop.run(pair.id);
      continue;
    }
    const key = JSON.stringify([left, right]);
    if (seen.has(key)) throw boardError(409, "网络类间矩阵存在重复类对");
    seen.add(key);
    if (a !== left || b !== right) rename.run(left, right, pair.id);
  }
  const insert = db.prepare("INSERT INTO constraint_net_class_class (netclass1, netclass2, value) VALUES (?, ?, '')");
  const sorted = [...names].sort();
  for (const [i, left] of sorted.entries()) {
    for (let j = i; j < sorted.length; j++) {
      if (!seen.has(JSON.stringify([left, sorted[j]]))) insert.run(left, sorted[j]);
    }
  }
}

/** 先按稳定 ID 建立本次提交的最终名称集合。新行的成员和字段复用普通编辑的校验与回读。 */
function changeConstraintRecords(db: DatabaseSync, section: string, original: Map<string, GroupRow>,
  added: unknown[], removed: unknown[], renamed: unknown[], changes: FieldEdit[], members: MemberEdit[]) {
  const table = groupSpecs.get(section)?.table;
  if (!table) throw boardError(400, "这个约束页面不支持新增、改名或删除");
  // 删除先记空名称，允许同批新建其他组复用已释放的名称。
  const labels = new Map<string, string>();
  const names = new Set<string>();
  const claimName = (name: unknown) => {
    if (typeof name !== "string" || !name || name.length > 128 || name.trim() !== name || /[\r\n\0]/.test(name))
      throw boardError(400, "约束名称须为 1–128 个字符，首尾不能有空格且不能换行");
    if (names.has(name)) throw boardError(400, "约束名称重复：" + name);
    names.add(name);
    return name;
  };
  for (const id of removed) {
    if (typeof id !== "string" || !original.has(id) || labels.has(id)) throw boardError(400, "删除记录无效或重复");
    labels.set(id, "");
  }
  for (const item of renamed) {
    const row = item as { id: string; name: string };
    if (!original.has(row?.id) || labels.has(row.id)) throw boardError(400, "更名记录无效或重复");
    labels.set(row.id, claimName(row.name));
  }
  const memberIds = new Set(members.map(item => item?.id));
  for (const item of [...members, ...changes]) {
    if (!original.has(item?.id) || labels.get(item.id) === "") throw boardError(400, "不能编辑已删除或不存在的分组");
  }
  const mapping = new Map<string, string>();
  for (const [id, row] of original) {
    const name = String(row.name);
    if (mapping.has(name)) throw boardError(409, "原工程存在同名分组，无法区分网络归属");
    if (!labels.has(id)) claimName(name);
    else if (labels.get(id) && !memberIds.has(id)) {
      // 仅改名也要同步该组全部网络的反向归属。
      members.push({ id, members: NetMemberText.decode(String(row.member)).map(String) });
    }
    mapping.set(name, labels.get(id) ?? name);
  }
  // 先分配新 ID，避免删除最大主键后 SQLite 在同一批次内复用该 ID。
  const insert = db.prepare("INSERT INTO " + table + " (name, member) VALUES (?, '')");
  for (const item of added) {
    const row = item as { name: string; members: unknown; fields?: unknown };
    const name = claimName(row?.name);
    const id = String(insert.run(name).lastInsertRowid);
    members.push({ id, members: row.members });
    // 旧增量客户端不带字段时以首个成员为基准，插件传入的显式 0 则保留未设置语义。
    if (row.fields !== undefined) changes.push({ id, fields: row.fields });
    else if (section === "matchGroup") changes.push({ id, fields: { baseline: readMemberIds(row.members, section)[0] ?? 0 } });
  }
  const rename = db.prepare("UPDATE " + table + " SET name = ? WHERE id = ?");
  const drop = db.prepare("DELETE FROM " + table + " WHERE id = ?");
  for (const [id, name] of labels) {
    const result = name ? rename.run(name, id) : drop.run(id);
    if (Number(result.changes) !== 1) throw boardError(409, "分组记录已变化，请重新读取");
  }
  if (section === "netClass") updateClassLinks(db, mapping, names);
  const current = readConstraintSnapshot(db, section, false).edit.rows;
  if (current.length !== names.size || current.some(row => !names.has(String(row["name"]))))
    throw boardError(409, "分组写入失败，已回滚");
  return current;
}

/** 仅兼容旧工程显式保存的引脚对关联。V5 独立引脚对不会自动加入匹配组。 */
function hasPairGroup(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM pragma_table_info('constraint_pin_pair') WHERE lower(name)='matchgroup'").get();
}

/** 为引脚对或稀疏类间矩阵分配真实主键。名称、归属和延迟复用普通字段编辑和回读。 */
function changeDetailRows(db: DatabaseSync, section: string, original: Map<string, GroupRow>,
  added: unknown[], removed: unknown[], changes: FieldEdit[]) {
  const pair = section === "pinPair";
  const table = pair ? "constraint_pin_pair" : "constraint_net_class_class";
  const drop = db.prepare("DELETE FROM " + table + " WHERE id = ?");
  const deleting = new Set(removed);
  if (deleting.size !== removed.length || removed.some(id => typeof id !== "string" || !original.has(id)) ||
      changes.some(change => !original.has(change?.id) || deleting.has(change.id)))
    throw boardError(400, "记录无效、重复或已删除");
  // 先插后删，防止主键复用让过期记录指向新行。
  for (const item of added) {
    const row = item as { name?: string; netId?: string; matchGroup?: string; fields?: Record<string, unknown>;
      netclass1?: string; netclass2?: string };
    if (!row || (row.fields !== undefined && (!row.fields || typeof row.fields !== "object" || Array.isArray(row.fields))))
      throw boardError(400, "新增约束记录格式无效");
    if (pair) {
      const [netId] = readMemberIds([row.netId], section);
      const group = row.matchGroup || "";
      if (group && (!hasPairGroup(db) || !db.prepare("SELECT 1 FROM constraint_net WHERE id=? AND matchgroup=?")
          .get(netId, group) || !NetMemberText.decode(String(db.prepare(
            "SELECT member FROM constraint_match_group WHERE name=?").get(group)?.member ?? "")).includes(netId)))
        throw boardError(400, "请选择包含该网络的已有匹配组");
      const result = group ? db.prepare("INSERT INTO constraint_pin_pair(netid,matchGroup) VALUES(?,?)").run(netId, group)
        : db.prepare("INSERT INTO constraint_pin_pair(netid) VALUES(?)").run(netId);
      changes.push({ id: String(result.lastInsertRowid), fields: { ...row.fields, pinpair: row.name, netid: row.netId } });
    } else {
      if (typeof row.netclass1 !== "string" || typeof row.netclass2 !== "string") throw boardError(400, "类对无效");
      const result = db.prepare("INSERT INTO constraint_net_class_class(netclass1,netclass2) VALUES(?,?)")
        .run(row.netclass1, row.netclass2);
      changes.push({ id: String(result.lastInsertRowid), fields: row.fields ?? {} });
    }
  }
  for (const id of removed) if (Number(drop.run(String(id)).changes) !== 1) throw boardError(409, "删除约束记录失败");
}

/** 迁移网络时解除旧组关联，保留引脚对身份和原有延迟。 */
function writePinPair(db: DatabaseSync, row: GroupRow) {
  // 只在网络发生变化时清除旧版的显式匹配组，单改延迟不破坏已有归属。
  const [net] = readMemberIds([row.netid], "pinPair");
  const unlink = hasPairGroup(db) ? ", matchGroup=CASE WHEN netid=? THEN matchGroup ELSE '' END" : "";
  const result = db.prepare("UPDATE constraint_pin_pair SET pinpair=?,netid=?,minpropdelay=?,maxpropdelay=?" +
    unlink + " WHERE id=?").run(String(row.pinpair), net, Number(row.minpropdelay), Number(row.maxpropdelay),
      ...(unlink ? [net] : []), row.id);
  if (Number(result.changes) !== 1) throw boardError(409, "引脚对更新失败");
}

/** 在同一事务中更新成员列表与网络归属，支持两个已有组之间迁移成员。 */
function changeConstraintMembers(db: DatabaseSync, section: string,
  original: Map<string, GroupRow>, rows: Map<string, GroupRow>, changes: unknown[], write: (row: object) => void) {
  const owner = groupSpecs.get(section)?.owner;
  if (!owner) throw boardError(400, "这个页面不支持修改成员");
  const prior = new Map<number, string>();
  const next = new Map<number, string>();
  const pending = new Map<string, { row: Record<string, unknown>; member: string }>();
  for (const item of changes) {
    const change = item as { id?: string; members?: unknown } | null;
    const id = change?.id ?? "";
    const row = rows.get(id);
    if (!row || pending.has(id)) throw boardError(400, "成员记录无效或重复");
    const name = String(row.name);
    const members = readMemberIds(change?.members, section);
    for (const net of members) {
      if (next.has(net)) throw boardError(409, "网络不能同时属于两个组");
      next.set(net, name);
    }
    pending.set(id, { row, member: NetMemberText.encode(members) });
  }
  for (const [id, row] of original) {
    if (rows.has(id) && !pending.has(id)) continue;
    for (const net of NetMemberText.decode(String(row.member ?? ""))) {
      if (prior.has(net)) throw boardError(409, "网络在已有成员列表中重复");
      prior.set(net, String(row.name));
    }
  }
  // 原生旧版有独立关联列。改名和迁移只同步原来明确关联的记录。
  if (section === "matchGroup" && hasPairGroup(db)) {
    const link = db.prepare("UPDATE constraint_pin_pair SET matchGroup=? WHERE netid=? AND matchGroup=?");
    for (const [id, name] of prior) if (next.get(id) !== name) link.run(next.get(id) ?? "", id, name);
  }
  // 仅写当前类型的反向归属，保留网络的电气属性、颜色和其他类型的分组。
  const affected = new Set([...pending.values()].map(item => String(item.row.name)));
  for (const [id, row] of original) if (!rows.has(id) || pending.has(id)) affected.add(String(row.name));
  const owners = new Map<number, string>();
  for (const net of db.prepare("SELECT id, " + owner + " AS owner FROM constraint_net").all()) {
    const id = Number(net.id), name = String(net.owner ?? "");
    if (affected.has(name) && prior.get(id) !== name) throw boardError(409, "网络归属与原成员列表不一致");
    owners.set(id, name);
  }
  const update = db.prepare("UPDATE constraint_net SET " + owner + " = ? WHERE id = ?");
  for (const id of new Set([...prior.keys(), ...next.keys()])) {
    if (owners.get(id) !== (prior.get(id) ?? ""))
      throw boardError(409, "网络不存在、归属不一致或仍属于其他组");
    const name = next.get(id) ?? "";
    if (owners.get(id) !== name && Number(update.run(name, id).changes) !== 1)
      throw boardError(409, "网络归属更新失败，已回滚");
  }
  for (const { row, member } of pending.values()) write({ ...row, member });
  return pending;
}

function ruleNames(db: DatabaseSync, table: string, column: string): string[] {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!exists) return [];
  // 登记为 Qualified Padstack 并不自动取得默认过孔资格。
  const filter = table === "designrule_via" ? " AND isvia <> 0" : "";
  return db.prepare(`SELECT DISTINCT ${column} AS name FROM ${table} WHERE ${column} <> ''${filter} ORDER BY ${column}`)
    .all().map((row) => String(row.name));
}

/** 读取已有约束页需要的字段，所有规则解析复用当前工程连接上的服务。 */
export function readConstraintSnapshot(db: DatabaseSync, section: string, readOnly: boolean) {
  const constraints = new ConstraintsService(db);
  const readers = new Map<string, () => object[]>([
    ["nets", () => constraints.getNetRecordPOs()],
    ["netClass", () => constraints.getNetClassRecordPOs()],
    ["netClassClass", () => constraints.getNetClassClassRecordPOs()],
    ["diffPair", () => constraints.getDiffPairRecordPOs()],
    ["netGroup", () => constraints.getNetGroupRecordPOs()],
    ["pinPair", () => constraints.getPinPairRecordPOs()],
    ["matchGroup", () => constraints.getMatchGroupRecordPOs()],
  ]);
  const read = readers.get(section);
  if (!read) throw boardError(400, "不支持的约束页面");

  const records = read() as Record<string, unknown>[];
  const nets = (section === "nets" ? records : constraints.getNetRecordPOs()) as Record<string, unknown>[];
  const netNames = new Map(nets.map(net => [Number(net.id), String(net.netname)]));
  const objectRules = new ObjectRuleService({
    db, constraintsService: constraints, designRuleService: new DesignRuleService(db),
  });
  const rows = records.map((record) => {
    const members = NetMemberText.decode(String(record.member ?? ""));
    const netId = Number(section === "nets" ? record.id : record.netid);
    return {
      ...record,
      net_id: Number.isFinite(netId) ? netId : undefined,
      net_name: netNames.get(netId),
      member_ids: members.join(","),
      member_names: members.map((id) => netNames.get(id) ?? String(id)).join(","),
      widthrule: section === "nets" ? objectRules.getWidthRuleOfNet(netId).ruleName : record.widthrule,
      diffnetspace: section === "nets" ? objectRules.getSpaceRuleOfNet(netId).ruleName : record.diffnetspace,
      requiredTestpoint: record.requiredtestpoint,
      backdrillMaxPthStub: record.backdrillmaxpthstub,
      viaCount: record.viacount,
      targetImpedence: record.targetimpedence,
      pinPairsMode: record.pinpairsmode,
      pin1Delay: record.pin1delay,
      pin2Delay: record.pin2delay,
      minPropDelay: record.minpropdelay,
      maxPropDelay: record.maxpropdelay,
      minTotalEtchLength: record.mintotaletchlength,
      maxTotalEtchLength: record.maxtotaletchlength,
      stub: record.maxstublength,
      required_testpoint: record.requiredtestpoint,
      backdrill_max_pth_stub: record.backdrillmaxpthstub,
      via_count: record.viacount,
      target_impedance: record.targetimpedence,
      pin_pairs_mode: record.pinpairsmode,
      pin1_delay: record.pin1delay,
      pin2_delay: record.pin2delay,
      min_prop_delay: record.minpropdelay,
      max_prop_delay: record.maxpropdelay,
      min_total_etch_length: record.mintotaletchlength,
      max_total_etch_length: record.maxtotaletchlength,
      max_uncoupled_length: record.maxuncoupledlength,
      static_tolerance: record.statictolerance,
      dynamic_max_length: record.dynamicmaxlength,
      dynamic_tolerance: record.dynamictolerance,
      relative_delay: record.relativedelay,
      baseline_id: record.baseline,
      baseline_name: netNames.get(Number(record.baseline)),
    };
  });
  // 展示行可包含继承后的值，Apply 基线始终使用存储原值。
  const stored = records.map((record) => ({ ...record, id: String(record.id), netid: String(record.netid ?? ""),
    colorvalid: String(record.colorvalid ?? "") }));
  const fields = editableFields.get(section) || [];
  const group = groupSpecs.get(section);
  const canAddRecords = !!group || section === "pinPair" || section === "netClassClass";
  const rules = {
    space: ruleNames(db, "designrule_space", "rulename"),
    widthrule: ruleNames(db, "designrule_track_width", "widthrulename"),
    difftrackwidthrule: ruleNames(db, "designrule_diff_track_width", "widthrulename"),
    defaultvia: ruleNames(db, "designrule_via", "padstackname"),
  };
  // 分组编辑依赖成员身份、归属和可选规则。类间矩阵变化也会影响删除及改名。
  // 所有页面的版本都绑定候选列表和关联表，防止旧草稿使用已改名或删除的规则。
  const version = [section, stored, rules, nets, constraints.getNetClassRecordPOs(),
    constraints.getNetClassClassRecordPOs(), constraints.getNetGroupRecordPOs(), constraints.getDiffPairRecordPOs(),
    constraints.getMatchGroupRecordPOs(), constraints.getPinPairRecordPOs(), readOnly];
  const edit = {
    section, readOnly, canWrite: !readOnly && (fields.length > 0 || canAddRecords), writeFields: fields, canAddRecords,
    manageRecords: canAddRecords,
    manageMembers: !!group,
    writeNote: readOnly ? "工程为只读" : "应用后写入工程草稿",
    revision: createHash("sha256").update(JSON.stringify(version)).digest("hex"),
    rows: stored,
    nets: [...netNames].map(([id, name]) => ({ id: String(id), name })),
    rules,
  };
  return { rows, edit };
}

/** 与 V5 一致，只校验本次编辑的引用，历史工程中原有的缺失规则可以原样保留。 */
function validateConstraintFields(row: GroupRow, fields: Record<string, string | number>,
  rules: ReturnType<typeof readConstraintSnapshot>["edit"]["rules"]) {
  const refs = new Map<string, string[]>([
    ["value", rules.space], ["diffnetspace", rules.space], ["samenetspace", rules.space], ["widthrule", rules.widthrule],
    ["difftrackwidthrule", rules.difftrackwidthrule], ["defaultvia", rules.defaultvia],
  ]);
  for (const [key, value] of Object.entries(fields)) {
    if (value === row[key]) continue;
    const names = refs.get(key);
    if (names && !["", "-", "Default"].includes(String(value)) && !names.includes(String(value)))
      throw boardError(400, "约束引用了不存在的规则：" + value);
    if (typeof value === "number" && value < 0 && value !== -1 && !["voltage", "pin1delay", "pin2delay", "relativedelay"].includes(key))
      throw boardError(400, "约束值不得小于零（-1 表示不限制）：" + key);
  }
  for (const [min, max] of [["minpropdelay", "maxpropdelay"], ["mintotaletchlength", "maxtotaletchlength"]]) {
    if ((fields[min] ?? row[min]) === row[min] && (fields[max] ?? row[max]) === row[max]) continue;
    const limit = Number(fields[max] ?? row[max]);
    if (limit > 0 && Number(fields[min] ?? row[min]) > limit) throw boardError(400, "最小约束不能大于最大约束：" + min);
  }
}

/** 由调用方管理事务，记录、字段、成员和矩阵一起提交或回滚。 */
export function applyConstraintChanges(db: DatabaseSync, section: string, payload: unknown) {
  const before = readConstraintSnapshot(db, section, false).edit;
  const request = payload as { revision?: string; changes?: unknown; added?: unknown; removed?: unknown; renamed?: unknown; members?: unknown } | null;
  if (!before.canWrite) throw boardError(403, "这个约束页面当前只支持查看");
  if (request?.revision !== before.revision) throw boardError(409, "约束已变化，请重新读取");
  const added = request.added ?? [];
  const removed = request.removed ?? [];
  const renamed = request.renamed ?? [];
  const memberEdits = request.members ?? [];
  if (!Array.isArray(request.changes) || !Array.isArray(added) || !Array.isArray(removed) ||
      !Array.isArray(renamed) || !Array.isArray(memberEdits) ||
      !(request.changes.length || added.length || removed.length || renamed.length || memberEdits.length))
    throw boardError(400, "缺少约束改动");
  const members = [...memberEdits], changes = [...request.changes];
  const original = new Map(before.rows.map(row => [row.id, row]));
  let rows = before.rows;
  if (section === "pinPair" || section === "netClassClass") {
    if (members.length || renamed.length) throw boardError(400, "请通过约束字段修改记录");
    if (added.length || removed.length) {
      changeDetailRows(db, section, original, added, removed, changes);
      rows = readConstraintSnapshot(db, section, false).edit.rows;
    }
  } else if (added.length || removed.length || renamed.length) {
    rows = changeConstraintRecords(db, section, original, added, removed, renamed, changes, members);
  }
  const constraints = new ConstraintsService(db);
  const writers = new Map<string, (row: object) => void>([
    ["pinPair", row => writePinPair(db, row as GroupRow)],
    ["nets", (row) => constraints.modifyNetRecordPo(row)],
    ["netClass", (row) => constraints.modifyNetClassRecordPo(row)],
    ["netClassClass", (row) => constraints.modifyNetClassClassRecordPo(row)],
    ["diffPair", (row) => constraints.modifyDiffPairRecordPo(row)],
    ["netGroup", (row) => constraints.modifyNetGroupRecordPo(row)],
    ["matchGroup", (row) => constraints.modifyMatchGroupRecordPo(row)],
  ]);
  const existing = new Map<string, GroupRow>(rows.map(row => [row.id, row]));
  const pending = members.length || (removed.length && before.manageMembers)
    ? changeConstraintMembers(db, section, original, existing, members, writers.get(section)!) : new Map();
  // 逐项记录写入意图，避免旧 Service 静默返回时将未持久化的更改报告为成功。
  const expected = new Map<string, Record<string, string | number>>();
  for (const change of changes) {
    const row = existing.get(change?.id);
    if (!row || expected.has(change.id) || !change.fields || typeof change.fields !== "object" ||
        Array.isArray(change.fields)) throw boardError(400, "约束记录无效或重复");
    const fields: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(change.fields)) {
      if (!before.writeFields.includes(key) || (typeof value !== "number" && typeof value !== "string"))
        throw boardError(400, `不支持修改字段 ${key}`);
      const numeric = typeof row[key] === "number" || key === "colorvalid";
      if (numeric && !Number.isFinite(Number(value))) throw boardError(400, `字段 ${key} 需要有效数值`);
      fields[key] = numeric ? Number(value) : String(value);
    }
    validateConstraintFields(row, fields, before.rules);
    writers.get(section)!({ ...row, ...fields, ...(pending.has(change.id) ? { member: pending.get(change.id)!.member } : {}) });
    expected.set(change.id, fields);
  }
  const after = readConstraintSnapshot(db, section, false).edit;
  // 整页保存允许交换名称，唯一性应按最终结果判断。
  const names = new Set<string>();
  // 类间矩阵以有序名称对为业务身份，不能接受已被删除的类。
  const classes = new Set((constraints.getNetClassRecordPOs() as { name: string }[]).map(row => row.name));
  const nets = new Set(after.nets.map(net => net.id));
  for (const row of after.rows as (Record<string, unknown> & { id: string })[]) {
    if (section === "pinPair") {
      const name = String(row.pinpair);
      if (!nets.has(String(row.netid))) throw boardError(400, "引脚对必须属于存在的工程网络");
      if (!name || name.length > 128 || name.trim() !== name || /[\r\n\0]/.test(name) || names.has(name))
        throw boardError(400, "引脚对名称无效或重复");
      names.add(name);
    }
    if (section === "netClassClass") {
      const a = String(row.netclass1), b = String(row.netclass2), key = JSON.stringify([a, b]);
      if (!classes.has(a) || !classes.has(b) || b < a || names.has(key)) throw boardError(400, "网络类对无效或重复");
      names.add(key);
    }
    const fields = expected.get(row.id);
    if (section === "matchGroup" && Number(row.baseline) !== 0 &&
        !NetMemberText.decode(String(row.member ?? "")).includes(Number(row.baseline)))
      throw boardError(400, "匹配组的基准网络必须属于当前成员列表");
    if (pending.has(row.id)) {
      if (row.member !== pending.get(row.id)!.member) throw boardError(409, "成员列表更新失败，已回滚");
      pending.delete(row.id);
    }
    if (!fields) continue;
    for (const [key, value] of Object.entries(fields)) {
      if (String(row[key]) !== String(value)) throw boardError(409, `约束字段 ${key} 写入失败，已回滚`);
    }
    expected.delete(row.id);
  }
  if (expected.size || pending.size) throw boardError(409, "约束记录写入失败，已回滚");
  return after;
}
