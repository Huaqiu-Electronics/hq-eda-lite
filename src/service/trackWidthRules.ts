import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../board/boardEdit";
import { DesignRuleService } from "./DesignRuleService";
import { ConstraintsService, GlobalKeyType } from "./ConstraintsService";

type Width = {
  rule: string;
  layerId: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  neck: number;
};
type DiffFields = { defaultGap: number; minGap: number; charZ: number; neckGap: number };
type WidthRow = Width & Partial<DiffFields>;

const rowKey = (row: Pick<Width, "rule" | "layerId">) => JSON.stringify([row.rule, row.layerId]);

/** 规则和盲埋孔都引用 layer_id。显示顺序或导电层序号变化不能改变规则归属。 */
export function ruleLayers(db: DatabaseSync) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='layer'").get();
  if (!exists) return [];
  const rows = db.prepare("SELECT layer_id,logical_layer_name,cad_layer_name FROM layer WHERE is_conductor=1 ORDER BY layer_id").all();
  return rows.map(row => ({ id: String(row.layer_id),
    title: String(row.logical_layer_name || row.cad_layer_name || row.layer_id) }));
}

/** 旧调用者只需要层号。缺少层表的只读片段沿用现存记录顺序。 */
export function conductorLayers(db: DatabaseSync, rows: Pick<Width, "layerId">[]) {
  const layers = ruleLayers(db);
  return layers.length ? layers.map(layer => layer.id) : [...new Set(rows.map(row => row.layerId))];
}

/** 线宽单位为毫米。差分附加字段只从差分表取值，禁止用单线默认值覆盖。 */
function widthRows(db: DatabaseSync, diff: boolean): WidthRow[] {
  let rows: Record<string, unknown>[];
  const table = diff ? "designrule_diff_track_width" : "designrule_track_width";
  const extra = diff ? ", defaultgap, mingap, charz, neckgap" : "";
  try {
    rows = db.prepare(`SELECT widthrulename, layer, defaultwidth, minwidth, maxwidth, neckwidth${extra}
      FROM ${table} ORDER BY id`).all();
  } catch {
    throw boardError(409, "工程缺少可读取的线宽规则表");
  }
  return rows.map((row) => ({
    rule: String(row.widthrulename),
    layerId: String(row.layer),
    defaultWidth: Number(row.defaultwidth),
    minWidth: Number(row.minwidth),
    maxWidth: Number(row.maxwidth),
    neck: Number(row.neckwidth),
    ...(diff ? { defaultGap: Number(row.defaultgap), minGap: Number(row.mingap),
      charZ: Number(row.charz), neckGap: Number(row.neckgap) } : {}),
  }));
}

/** 从当前工程连接读取约束页所需的普通线宽快照。 */
export function readTrackWidthRules(db: DatabaseSync, readOnly: boolean, diff = false) {
  const service = new DesignRuleService(db);
  const rows = widthRows(db, diff);
  const savedDefault = diff ? service.getDefaultDiffTrackWidthRule() : service.getDefaultTrackWidthRule();
  const defaultRule = rows.some((row) => row.rule === savedDefault) ? savedDefault : rows[0]?.rule || "";
  const layers = ruleLayers(db);
  const revision = createHash("sha256").update(JSON.stringify([savedDefault, rows, layers])).digest("hex");
  return { revision, defaultRule, rows, layers, readOnly, canManageRules: true, savesToDraft: true };
}

function validateWidths(row: WidthRow, diff: boolean) {
  const { defaultWidth, minWidth, maxWidth, neck } = row;
  // 差分规则兼容旧工程使用 0 表示未设置上限或颈缩。普通线宽只允许 -1。
  if (![defaultWidth, minWidth, maxWidth, neck].every(Number.isFinite) ||
      defaultWidth <= 0 || minWidth <= 0 || minWidth > defaultWidth ||
      (maxWidth !== -1 && !(diff && maxWidth === 0) && maxWidth < defaultWidth) ||
      (neck !== -1 && !(diff && neck === 0) && (neck <= 0 || neck > defaultWidth))) {
    throw boardError(400, "线宽数值无效，最小值不得大于默认值，正数上限不得小于默认值");
  }
  if (diff) {
    const { defaultGap, minGap, charZ, neckGap } = row as Width & DiffFields;
    if (![defaultGap, minGap, charZ, neckGap].every(Number.isFinite) ||
        defaultGap < 0 || minGap < 0 || minGap > defaultGap || (charZ < 0 && charZ !== -1) || (neckGap < 0 && neckGap !== -1))
      throw boardError(400, "差分间距或阻抗无效，最小间距不得大于默认间距");
  }
}

/** 在工程事务内应用规则草稿，并核对默认规则和各层数据。 */
export function applyTrackWidthRules(db: DatabaseSync, payload: unknown, diff = false) {
  const requested = payload as { revision?: string; defaultRule?: string;
    rows?: (WidthRow & { originalRule?: string })[] } | null;
  const before = readTrackWidthRules(db, false, diff);
  if (requested?.revision !== before.revision) throw boardError(409, "线宽规则已变化，请重新读取");
  if (!Array.isArray(requested.rows) || !requested.rows.length || typeof requested.defaultRule !== "string" ||
      !requested.rows.some((row) => row?.rule === requested.defaultRule))
    throw boardError(400, "必须选择有效的默认线宽规则");
  const existing = new Map(before.rows.map((row) => [rowKey(row), row]));
  const priorNames = new Set(before.rows.map((row) => row.rule));
  // 同一个规则的各层必须使用相同来源，否则无法唯一确认更名对象。
  const origins = new Map<string, string>();
  const renames = new Map<string, string>();
  const kept = new Set<string>();
  const planned = new Map<string, WidthRow>();
  const changed = new Map<string, WidthRow>();
  for (const row of requested.rows) {
    if (!row || typeof row.rule !== "string" || !row.rule.trim() || row.rule !== row.rule.trim() ||
        row.rule.length > 128 || /[\r\n]/.test(row.rule) || typeof row.layerId !== "string")
      throw boardError(400, "无效的线宽规则行");
    const origin = row.originalRule ?? (priorNames.has(row.rule) ? row.rule : "");
    if ((origin !== "" && !priorNames.has(origin)) ||
        (origins.has(row.rule) && origins.get(row.rule) !== origin) ||
        (origin && renames.has(origin) && renames.get(origin) !== row.rule))
      throw boardError(400, "规则来源有冲突");
    origins.set(row.rule, origin);
    if (origin) renames.set(origin, row.rule);
    const key = rowKey(row);
    const oldKey = rowKey({ ...row, rule: origin });
    const old = origin ? existing.get(oldKey) : undefined;
    if (planned.has(key) || (origin && (!old || kept.has(oldKey))))
      throw boardError(400, "线宽规则行重复或已不存在");
    if (origin) kept.add(oldKey);
    const next = { rule: row.rule, layerId: row.layerId, defaultWidth: row.defaultWidth,
      minWidth: row.minWidth, maxWidth: row.maxWidth, neck: row.neck,
      ...(diff ? { defaultGap: row.defaultGap, minGap: row.minGap, charZ: row.charZ, neckGap: row.neckGap } : {}) };
    planned.set(key, next);
    // 校验在跳过未变更行之前执行，确保默认规则指向有效的完整层集。
    validateWidths(next, diff);
    if (old && JSON.stringify({ ...old, rule: next.rule }) === JSON.stringify(next)) continue;
    changed.set(key, next);
  }
  const layerIds = before.layers.map((layer) => layer.id);
  for (const row of before.rows) {
    if (renames.has(row.rule) && !kept.has(rowKey(row))) throw boardError(400, "已有规则必须保留全部层记录");
  }
  // 整页提交须覆盖每个导体层，包括非连续编号及已有规则。
  for (const name of origins.keys()) {
    if (!layerIds.length ||
        [...planned.values()].filter((row) => row.rule === name).length !== layerIds.length ||
        layerIds.some((id) => !planned.has(rowKey({ rule: name, layerId: id }))))
      throw boardError(400, "新增规则必须覆盖工程的每个导电层");
  }
  const constraints = new ConstraintsService(db);
  // 差分宽度由差分对引用，普通宽度由网络、网络类和网络组引用。
  const references = new Set(diff ? constraints.getDiffPairRecordPOs()
    .map((row) => (row as { difftrackwidthrule?: string }).difftrackwidthrule) : [
    ...constraints.getNetRecordPOs(), ...constraints.getNetGroupRecordPOs(), ...constraints.getNetClassRecordPOs(),
  ].map((row) => (row as { widthrule?: string }).widthrule));
  const service = new DesignRuleService(db, { _conductorIds: layerIds.map(Number) });
  const getDefault = () => diff ? service.getDefaultDiffTrackWidthRule() : service.getDefaultTrackWidthRule();
  for (const name of priorNames) {
    if (renames.get(name) !== name && references.has(name))
      throw boardError(409, `线宽规则 ${name} 正在被约束使用，请先解除引用`);
    if (!renames.has(name)) {
      if (diff) service.deleteDiffTrackWidth(name);
      else service.deleteTrackWidth(name);
    }
  }
  for (const [origin, name] of renames) {
    if (origin === name) continue;
    if (renames.has(name)) throw boardError(400, "目标规则名称已被其他已有规则占用");
    if (diff) service.modifyDiffTrackWidthRule(origin, name);
    else service.modifyTrackWidthRule(origin, name);
  }
  for (const [name, origin] of origins) {
    if (origin) continue;
    if (diff) service.addDiffTrackWidthRule(name);
    else service.addTrackWidthRule(name);
  }
  for (const row of changed.values()) {
    const values = { widthrulename: row.rule, layer: Number(row.layerId),
      defaultwidth: row.defaultWidth, minwidth: row.minWidth, maxwidth: row.maxWidth, neckwidth: row.neck };
    if (diff) service.modifyDiffTrackWidth({ ...values, defaultgap: row.defaultGap!, mingap: row.minGap!,
      charz: row.charZ!, neckgap: row.neckGap! });
    else service.modifyTrackWidth(values);
  }
  if (getDefault() !== requested.defaultRule) {
    const id = diff ? GlobalKeyType.eDesignruleDefaultDiffTrackWidth : GlobalKeyType.eDesignruleDefaultTrackWidth;
    db.prepare("INSERT OR IGNORE INTO global (id, key, value) VALUES (?, ?, '')").run(id, String(id));
    if (diff) service.setDefaultDiffTrackWidthRule(requested.defaultRule);
    else service.setDefaultTrackWidthRule(requested.defaultRule);
  }
  const after = readTrackWidthRules(db, false, diff);
  // 校验以规则名和真实层号为键，数据库返回顺序不影响结果。
  const written = new Map(after.rows.map((row) => [rowKey(row), row]));
  if (getDefault() !== requested.defaultRule || written.size !== planned.size)
    throw boardError(409, "线宽规则写入失败，已回滚");
  for (const [key, row] of planned) {
    if (JSON.stringify(written.get(key)) !== JSON.stringify(row))
      throw boardError(409, "线宽规则写入失败，已回滚");
  }
  return after;
}
