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
  ["matchGroup", ["relativedelay", "baseline"]],
]);

const recordOwnership = new Map([
  ["netClass", "netclass"],
  ["diffPair", "diffpair"],
  ["netGroup", "netgroup"],
]);

function readMemberIds(value: unknown, section: string): number[] {
  if (!Array.isArray(value) ||
      value.some((id) => typeof id !== "string" || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) ||
      new Set(value).size !== value.length || (section === "diffPair" && value.length !== 2))
    throw boardError(400, "网络成员无效；差分对必须有两个不同的网络");
  return value.map(Number);
}

/** 在工程事务内执行 Service 自带的事务边界。 */
class ConstraintRecordService extends ConstraintsService {
  _begin(db: DatabaseSync) {
    db.exec("SAVEPOINT lite_constraint_record");
    return true;
  }

  _commit(db: DatabaseSync) {
    db.exec("RELEASE lite_constraint_record");
    return true;
  }

  _rollback(db: DatabaseSync) {
    db.exec("ROLLBACK TO lite_constraint_record; RELEASE lite_constraint_record");
  }
}

function changeConstraintRecords(db: DatabaseSync, section: string, before: Record<string, unknown>[],
  added: unknown[], removed: unknown[]) {
  const owner = recordOwnership.get(section);
  if (!owner) throw boardError(400, "这个约束页面不支持新增或删除");
  const service = new ConstraintRecordService(db);
  const methods = {
    netClass: [service.addNetClassRecordPo, service.deleteClassRecordPo],
    diffPair: [service.addDiffPairRecordPo, service.deleteDiffPairRecordPo],
    netGroup: [service.addNetGroupRecordPo, service.deleteNetGroupRecordPo],
  } as const;
  const [add, remove] = methods[section as keyof typeof methods];
  const records = new Map(before.map((row) => [row.id, row]));
  const names = new Set(before.map((row) => String(row.name)));
  const deleted = new Set<string>();
  for (const id of removed) {
    const row = records.get(id);
    if (!row || deleted.has(String(row.name))) throw boardError(400, "删除记录无效或重复");
    const name = String(row.name);
    const members: number[] = NetMemberText.decode(String(row.member ?? ""));
    if (members.some((id) => (service.getNetRecordPoOfNet(id) as Record<string, unknown>)[owner] !== name))
      throw boardError(409, "约束成员归属不一致，无法删除");
    remove.call(service, name);
    const current = readConstraintSnapshot(db, section, false).edit.rows;
    if (current.some((record) => record.id === id) ||
        members.some((id) => (service.getNetRecordPoOfNet(id) as Record<string, unknown>)[owner] !== ""))
      throw boardError(409, "删除约束失败，已回滚");
    deleted.add(name);
  }
  for (const item of added) {
    const row = item as { name?: unknown; members?: unknown } | null;
    const name = typeof row?.name === "string" ? row.name.trim() : "";
    if (!name || name.length > 128 || names.has(name)) throw boardError(400, "约束名称无效");
    const members = readMemberIds(row?.members, section);
    for (const id of members) {
      const net = service.getNetRecordPoOfNet(id) as Record<string, unknown>;
      if (net.id !== id || net[owner]) throw boardError(409, "网络不存在或已属于其他约束");
    }
    add.call(service, name, members);
    const current = readConstraintSnapshot(db, section, false).edit.rows as Record<string, unknown>[];
    if (!current.some((record) => record.name === name && record.member === NetMemberText.encode(members)) ||
        members.some((id) => (service.getNetRecordPoOfNet(id) as Record<string, unknown>)[owner] !== name))
      throw boardError(409, "新增约束失败，已回滚");
    names.add(name);
  }
}

/** 新增匹配组或加入已有匹配组的引脚对，并读回核对 Service 写入。 */
function addMatchRecords(db: DatabaseSync, section: string, added: unknown[]) {
  const service = new ConstraintRecordService(db);
  const readGroup = (name: string) => service.getMatchGroupRecordPoOfName(name) as
    { name: string; member: string; baseline: number };
  const readNet = (id: number) => service.getNetRecordPoOfNet(id) as { id: number; matchgroup: string };
  for (const item of added) {
    const input = item as { name?: unknown; members?: unknown; netId?: unknown; matchGroup?: unknown } | null;
    const name = typeof input?.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 128) throw boardError(400, "名称无效");
    if (section === "matchGroup") {
      const members = readMemberIds(input?.members, section);
      if (!members.length) throw boardError(400, "匹配组至少需要一个网络");
      if (readGroup(name).name ||
          members.some((id) => {
            const net = readNet(id);
            return net.id !== id || net.matchgroup;
          })) throw boardError(409, "匹配组已存在，或网络不存在、已有匹配组");
      const member = NetMemberText.encode(members);
      const baseline = members[0];
      service.addMatchGroupRecordPo({ name, member, baseline, relativedelay: 0 });
      const saved = readGroup(name);
      if (saved.name !== name || saved.member !== member || saved.baseline !== baseline ||
          members.some((id) => readNet(id).matchgroup !== name))
        throw boardError(409, "新增匹配组失败，已回滚");
    } else {
      const [netid] = readMemberIds([input?.netId], section);
      const matchGroup = typeof input?.matchGroup === "string" ? input.matchGroup.trim() : "";
      const group = readGroup(matchGroup);
      const net = readNet(netid);
      if (!matchGroup || group.name !== matchGroup || net.matchgroup !== matchGroup ||
          !NetMemberText.decode(group.member).includes(netid))
        throw boardError(400, "请选择包含该网络的已有匹配组");
      const matchingPairs = () => (service.getPinPairRecordPOs() as Record<string, unknown>[])
        .filter((row) => row.pinpair === name && row.netid === netid);
      if (matchingPairs().length) throw boardError(409, "该网络中已存在同名引脚对");
      service.addPinPairRecordPo({ pinpair: name, netid, matchGroup, minpropdelay: 0, maxpropdelay: 0 });
      if (matchingPairs()[0]?.matchGroup !== matchGroup) throw boardError(409, "新增引脚对失败，已回滚");
    }
  }
}

/** 在同一事务中更新成员列表与网络归属，支持两个已有组之间迁移成员。 */
function changeConstraintMembers(service: InstanceType<typeof ConstraintsService>, section: string,
  rows: Map<string, Record<string, unknown>>, changes: unknown[], write: (row: object) => void) {
  const owner = section === "matchGroup" ? "matchgroup" : recordOwnership.get(section);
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
    for (const net of NetMemberText.decode(String(row.member ?? ""))) {
      if (prior.has(net)) throw boardError(409, "网络在已有成员列表中重复");
      prior.set(net, name);
    }
    const members = readMemberIds(change?.members, section);
    if (section === "matchGroup" && !members.length) throw boardError(400, "匹配组至少需要一个网络");
    for (const net of members) {
      if (next.has(net)) throw boardError(409, "网络不能同时属于两个组");
      next.set(net, name);
    }
    pending.set(id, { row, member: NetMemberText.encode(members) });
  }
  if (section === "matchGroup") {
    for (const pair of service.getPinPairRecordPOs() as { netid: number; matchGroup: string }[]) {
      if (prior.has(pair.netid) && pair.matchGroup === prior.get(pair.netid) && pair.matchGroup !== next.get(pair.netid))
        throw boardError(409, "该网络有引脚对关联此匹配组，无法移除或迁移");
    }
  }
  for (const id of new Set([...prior.keys(), ...next.keys()])) {
    const net = service.getNetRecordPoOfNet(id) as Record<string, unknown>;
    if (net.id !== id || String(net[owner] ?? "") !== (prior.get(id) ?? ""))
      throw boardError(409, "网络不存在、归属不一致或仍属于其他组");
    const name = next.get(id) ?? "";
    if (net[owner] !== name) service.modifyNetRecordPo({ ...net, [owner]: name });
    if ((service.getNetRecordPoOfNet(id) as Record<string, unknown>)[owner] !== name)
      throw boardError(409, "网络归属更新失败，已回滚");
  }
  for (const { row, member } of pending.values()) write({ ...row, member });
  return pending;
}

function ruleNames(db: DatabaseSync, table: string, column: string): string[] {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!exists) return [];
  return db.prepare(`SELECT DISTINCT ${column} AS name FROM ${table} WHERE ${column} <> '' ORDER BY ${column}`)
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
  const netNames = new Map<number, string>(constraints.getAllNets());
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
  const stored = records.map((record) => ({ ...record, id: String(record.id), netid: String(record.netid ?? ""),
    colorvalid: String(record.colorvalid ?? "") }));
  const fields = editableFields.get(section) || [];
  const canAddRecords = recordOwnership.has(section) || section === "matchGroup" || section === "pinPair";
  const edit = {
    section, readOnly, canWrite: fields.length > 0 || canAddRecords, writeFields: fields, canAddRecords,
    manageRecords: recordOwnership.has(section),
    manageMembers: recordOwnership.has(section) || section === "matchGroup",
    writeNote: "当前支持查看工程约束和实际适用规则",
    revision: createHash("sha256").update(JSON.stringify(stored)).digest("hex"),
    rows: stored,
    nets: [...netNames].map(([id, name]) => ({ id: String(id), name })),
    rules: {
      space: ruleNames(db, "designrule_space", "rulename"),
      widthrule: ruleNames(db, "designrule_track_width", "widthrulename"),
      difftrackwidthrule: ruleNames(db, "designrule_diff_track_width", "widthrulename"),
      defaultvia: ruleNames(db, "designrule_via", "padstackname"),
    },
  };
  return { rows, edit };
}

/** 只写入用户编辑的现有字段。由调用方管理事务，未写入的字段保持原值。 */
export function applyConstraintChanges(db: DatabaseSync, section: string, payload: unknown) {
  const before = readConstraintSnapshot(db, section, false).edit;
  const request = payload as { revision?: string; changes?: unknown; added?: unknown; removed?: unknown; members?: unknown } | null;
  if (!before.canWrite) throw boardError(403, "这个约束页面当前只支持查看");
  if (request?.revision !== before.revision) throw boardError(409, "约束已变化，请重新读取");
  const added = request.added ?? [];
  const removed = request.removed ?? [];
  const members = request.members ?? [];
  if (!Array.isArray(request.changes) || !Array.isArray(added) || !Array.isArray(removed) ||
      !Array.isArray(members) || !(request.changes.length || added.length || removed.length || members.length))
    throw boardError(400, "缺少约束改动");
  if (section === "matchGroup" || section === "pinPair") {
    if (removed.length) throw boardError(400, "这个页面不支持删除记录");
    if (added.length) addMatchRecords(db, section, added);
  } else if (added.length || removed.length) {
    changeConstraintRecords(db, section, before.rows, added, removed);
  }
  const constraints = new ConstraintsService(db);
  const writers = new Map<string, (row: object) => void>([
    ["nets", (row) => constraints.modifyNetRecordPo(row)],
    ["netClass", (row) => constraints.modifyNetClassRecordPo(row)],
    ["netClassClass", (row) => constraints.modifyNetClassClassRecordPo(row)],
    ["diffPair", (row) => constraints.modifyDiffPairRecordPo(row)],
    ["netGroup", (row) => constraints.modifyNetGroupRecordPo(row)],
    ["matchGroup", (row) => constraints.modifyMatchGroupRecordPo(row)],
  ]);
  const existing = new Map<string, Record<string, unknown>>(before.rows.map((row) => [row.id, row]));
  for (const id of removed) existing.delete(id);
  const pending = members.length ? changeConstraintMembers(constraints, section, existing, members, writers.get(section)!) : new Map();
  const expected = new Map<string, Record<string, string | number>>();
  for (const change of request.changes) {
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
    writers.get(section)!({ ...row, ...fields, ...(pending.has(change.id) ? { member: pending.get(change.id)!.member } : {}) });
    expected.set(change.id, fields);
  }
  const after = readConstraintSnapshot(db, section, false).edit;
  for (const row of after.rows as (Record<string, unknown> & { id: string })[]) {
    const fields = expected.get(row.id);
    if (section === "matchGroup" && (pending.has(row.id) || fields?.baseline !== undefined) &&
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
