import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../board/boardEdit";
import { ConstraintsService, GlobalKeyType } from "./ConstraintsService";
import { DesignRuleService } from "./DesignRuleService";
import { conductorLayers } from "./trackWidthRules";

type SpacingRow = { id: string; rule: string; layerId: string; a: number; b: number; space: number };
type SpacingSetting = { id: string; value: string };

const slots = [
  GlobalKeyType.eDesignruleDifferentNetSpaing, GlobalKeyType.eDesignruleSameNetSpaing,
  GlobalKeyType.eDesignruleDiif2Diff, GlobalKeyType.eDesignruleDiff2Single, GlobalKeyType.eDesignruleDiff2PowerGnd,
];
const cellKey = (row: SpacingRow) => JSON.stringify([row.rule, row.layerId, Math.min(row.a, row.b), Math.max(row.a, row.b)]);
const validName = (name: unknown): name is string => typeof name === "string" && !!name.trim() &&
  name === name.trim() && name.length <= 128 && !/[\r\n]/.test(name);

function checkSpacingReferences(db: DatabaseSync, renamed: Map<string, string>, deleted: Set<string>) {
  if (!renamed.size && !deleted.size) return;
  const constraints = new ConstraintsService(db);
  const records = [...constraints.getNetRecordPOs(), ...constraints.getNetClassRecordPOs(),
    ...constraints.getDiffPairRecordPOs(), ...constraints.getNetGroupRecordPOs(),
    ...constraints.getNetClassClassRecordPOs()] as { diffnetspace?: string; samenetspace?: string; value?: string }[];
  const references = new Set(records.flatMap((row) => [row.diffnetspace, row.samenetspace, row.value]));
  const boardRule = db.prepare(`SELECT 1 FROM designrule_space WHERE rulename = ?
    AND NOT (object1 BETWEEN 1 AND 9 AND object2 BETWEEN 1 AND 9) LIMIT 1`);
  for (const name of [...renamed.keys(), ...deleted]) {
    if (references.has(name) || boardRule.get(name))
      throw boardError(409, `间距规则 ${name} 正在被网络约束或板边间距使用，请先解除引用`);
  }
}

/** 读取导体矩阵和五个默认规则引用。板边间距记录由独立页面处理。 */
export function readSpacingRules(db: DatabaseSync, readOnly: boolean) {
  const rows: SpacingRow[] = db.prepare(`SELECT CAST(id AS TEXT) AS id, rulename, layer, object1, object2, space
    FROM designrule_space WHERE object1 BETWEEN 1 AND 9 AND object2 BETWEEN 1 AND 9 ORDER BY id`).all()
    .map((row) => ({ id: String(row.id), rule: String(row.rulename), layerId: String(row.layer),
      a: Number(row.object1), b: Number(row.object2), space: Number(row.space) }));
  const get = db.prepare("SELECT value FROM global WHERE id = ?");
  const values = slots.map((id) => ({ id: String(id), value: String(get.get(id)?.value ?? "") }));
  const layers = conductorLayers(db, rows).map((id) => ({ id, title: `Conductor${Number(id) + 1}` }));
  const revision = createHash("sha256").update(JSON.stringify([rows, values, layers])).digest("hex");
  return { rows, values, layers, revision, readOnly, savesToDraft: true, canManageRules: true };
}

/** 应用间距页的草稿，复用 Service 新建规则、修改单元格和设置默认值。 */
export function applySpacingRules(db: DatabaseSync, payload: unknown) {
  const request = payload as { revision?: string; rows?: SpacingRow[]; values?: SpacingSetting[] } | null;
  const before = readSpacingRules(db, false);
  if (request?.revision !== before.revision) throw boardError(409, "间距规则已变化，请重新读取");
  if (!Array.isArray(request.rows) || !Array.isArray(request.values) || request.values.length !== slots.length)
    throw boardError(400, "间距规则草稿不完整");
  const layerIds = before.layers.map((layer) => layer.id);
  const oldRows = new Map(before.rows.map((row) => [row.id, row]));
  const knownNames = new Set(before.rows.map((row) => row.rule));
  const renamed = new Map<string, string>();
  const deleted = new Set<string>();
  const targets = new Set<string>();
  for (const row of request.rows) {
    const old = row && oldRows.get(row.id);
    if (!old || old.rule === row.rule) continue;
    if (!validName(row.rule) || knownNames.has(row.rule) ||
        (renamed.has(old.rule) ? renamed.get(old.rule) !== row.rule : targets.has(row.rule)))
      throw boardError(400, "间距规则重命名有冲突");
    renamed.set(old.rule, row.rule);
    targets.add(row.rule);
  }
  const oldCells = new Set(before.rows.map((row) => cellKey({ ...row, rule: renamed.get(row.rule) ?? row.rule })));
  const newNames = new Set<string>();
  const supplied = new Set<string>();
  const changes = new Map<string, SpacingRow>();
  for (const row of request.rows) {
    const old = row && oldRows.get(row.id);
    if (!row || typeof row.id !== "string" || supplied.has(row.id) ||
        typeof row.rule !== "string" || (old && (row.a !== old.a || row.b !== old.b ||
          row.layerId !== old.layerId || row.rule !== (renamed.get(old.rule) ?? old.rule))))
      throw boardError(400, "间距记录无效或重复");
    supplied.add(row.id);
    if (old && old.space === row.space) continue;
    if ((!old && !validName(row.rule)) ||
        !layerIds.includes(row.layerId) || ![row.a, row.b].every((n) => Number.isInteger(n) && n >= 1 && n <= 9) ||
        !Number.isFinite(row.space) || (row.space < 0 && row.space !== -1))
      throw boardError(400, "间距必须为非负数，或用 -1 表示未设置");
    const key = cellKey(row);
    if ((!old && oldCells.has(key)) || changes.has(key))
      throw boardError(400, "同一间距单元格包含冲突值");
    changes.set(key, row);
    if (!knownNames.has(row.rule) && !targets.has(row.rule)) newNames.add(row.rule);
  }
  for (const name of knownNames) {
    const rules = before.rows.filter((row) => row.rule === name);
    const count = rules.filter((row) => supplied.has(row.id)).length;
    if (!count) deleted.add(name);
    else if (count !== rules.length) throw boardError(400, "请保留规则的全部间距单元格");
  }
  const finalNames = new Set([...knownNames].filter((name) => !deleted.has(name) && !renamed.has(name)).concat([...targets], [...newNames]));
  if ([...changes.values()].some((row) => !finalNames.has(row.rule)))
    throw boardError(400, "请先应用规则重命名或删除，再复用原名称");
  const nameExists = db.prepare("SELECT 1 FROM designrule_space WHERE rulename = ? LIMIT 1");
  if ([...newNames, ...targets].some((name) => nameExists.get(name)))
    throw boardError(409, "目标名称已被其他间距规则使用");
  for (const [i, setting] of request.values.entries()) {
    if (setting?.id !== String(slots[i]) || typeof setting.value !== "string" ||
        (setting.value !== "" && !finalNames.has(setting.value) &&
          (setting.value !== before.values[i].value || deleted.has(setting.value) || renamed.has(setting.value))))
      throw boardError(400, "默认间距必须引用当前工程中的间距规则");
  }
  if (newNames.size && (!layerIds.length || layerIds.some((id, index) => id !== String(index))))
    throw boardError(409, "工程导电层编号无法用于新建间距规则");
  checkSpacingReferences(db, renamed, deleted);
  const service = new DesignRuleService(db, { _conductorCount: layerIds.length });
  for (const [from, to] of renamed) service.modifySpaceRule(from, to);
  for (const name of deleted) service.deleteSpaceRule(name);
  for (const name of newNames) service.addSpaceRule(name);
  const existing = new Set(readSpacingRules(db, false).rows.map(cellKey));
  for (const [key, row] of changes) {
    if (!existing.has(key)) {
      // 旧工程可能只存了部分矩阵。Service 只能更新已有单元格，先补缺失记录。
      db.prepare("INSERT INTO designrule_space (rulename, layer, object1, object2, space) VALUES (?, ?, ?, ?, ?)")
        .run(row.rule, Number(row.layerId), Math.min(row.a, row.b), Math.max(row.a, row.b), row.space);
    } else {
      service.modifySpace(row.rule, Number(row.layerId), row.a, row.b, row.space);
    }
  }
  const setters = [service.setSpacingDefault, service.setSameSpacing, service.setSpacingDiff2Diff,
    service.setSpacingDiff2Single, service.setSpacingDiff2PowerGnd];
  for (const [i, setting] of request.values.entries()) {
    if (setting.value === before.values[i].value) continue;
    db.prepare("INSERT OR IGNORE INTO global (id, key, value) VALUES (?, ?, '')").run(slots[i], setting.id);
    setters[i].call(service, setting.value);
  }
  const after = readSpacingRules(db, false);
  const written = new Map(after.rows.map((row) => [cellKey(row), row]));
  const savedIds = new Map(after.rows.map((row) => [row.id, row]));
  if ([...changes].some(([key, row]) => written.get(key)?.space !== row.space) ||
      before.rows.some((row) => deleted.has(row.rule) ? savedIds.get(row.id)?.rule === row.rule :
        savedIds.get(row.id)?.rule !== (renamed.get(row.rule) ?? row.rule)) ||
      after.values.some((setting, index) => setting.value !== request.values![index].value))
    throw boardError(409, "间距规则写入失败，已回滚");
  return after;
}
