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
  const edit = {
    section, readOnly, canWrite: fields.length > 0, writeFields: fields, manageRecords: false,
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
  const request = payload as { revision?: string; changes?: unknown } | null;
  if (!before.canWrite) throw boardError(403, "这个约束页面当前只支持查看");
  if (request?.revision !== before.revision) throw boardError(409, "约束已变化，请重新读取");
  if (!Array.isArray(request.changes) || !request.changes.length)
    throw boardError(400, "缺少约束改动");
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
    writers.get(section)!({ ...row, ...fields });
    expected.set(change.id, fields);
  }
  const after = readConstraintSnapshot(db, section, false).edit;
  for (const row of after.rows as (Record<string, unknown> & { id: string })[]) {
    const fields = expected.get(row.id);
    if (!fields) continue;
    for (const [key, value] of Object.entries(fields)) {
      if (String(row[key]) !== String(value)) throw boardError(409, `约束字段 ${key} 写入失败，已回滚`);
    }
    expected.delete(row.id);
  }
  if (expected.size) throw boardError(409, "约束记录写入失败，已回滚");
  return after;
}
