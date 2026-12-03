import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../board/boardEdit";
import { DesignRuleService } from "./DesignRuleService";

type Width = {
  rule: string;
  layerId: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  neck: number;
};

const rowKey = (row: Width) => JSON.stringify([row.rule, row.layerId]);

function widthRows(db: DatabaseSync): Width[] {
  let rows: Record<string, unknown>[];
  try {
    rows = db.prepare(`SELECT widthrulename, layer, defaultwidth, minwidth, maxwidth, neckwidth
      FROM designrule_track_width ORDER BY id`).all();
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
  }));
}

/** 从当前工程连接读取约束页所需的普通线宽快照。 */
export function readTrackWidthRules(db: DatabaseSync, readOnly: boolean) {
  const service = new DesignRuleService(db);
  const rows = widthRows(db);
  const defaultRule = service.getDefaultTrackWidthRule() || rows[0]?.rule || "";
  const revision = createHash("sha256").update(JSON.stringify([defaultRule, rows])).digest("hex");
  const layerIds = [...new Set(rows.map((row) => row.layerId))].sort((a, b) => Number(a) - Number(b));
  const layers = layerIds.map((id) => ({ id, title: `Conductor${Number(id) + 1}` }));
  return { revision, defaultRule, rows, layers, readOnly, canManageRules: false };
}

function validateWidths(row: Width) {
  const { defaultWidth, minWidth, maxWidth, neck } = row;
  if (![defaultWidth, minWidth, maxWidth, neck].every(Number.isFinite) ||
      defaultWidth <= 0 || minWidth < 0 || minWidth > defaultWidth ||
      maxWidth < -1 || (maxWidth > 0 && maxWidth < defaultWidth) || neck < -1) {
    throw boardError(400, "线宽数值无效，最小值不得大于默认值，正数上限不得小于默认值");
  }
}

/** 在调用方的工程事务内更新已有记录，并读回验证 Service 的实际落库结果。 */
export function applyTrackWidthRules(db: DatabaseSync, payload: unknown) {
  const requested = payload as { revision?: string; defaultRule?: string; rows?: Width[] } | null;
  const before = readTrackWidthRules(db, false);
  if (requested?.revision !== before.revision) throw boardError(409, "线宽规则已变化，请重新读取");
  if (!Array.isArray(requested.rows) || requested.rows.length !== before.rows.length ||
      requested.defaultRule !== before.defaultRule) {
    throw boardError(400, "试接仅支持修改现有层线宽");
  }
  const existing = new Map(before.rows.map((row) => [rowKey(row), row]));
  const changed = new Map<string, Width>();
  for (const row of requested.rows) {
    if (!row || typeof row.rule !== "string" || typeof row.layerId !== "string")
      throw boardError(400, "无效的线宽规则行");
    const key = rowKey(row);
    const old = existing.get(key);
    if (!old) throw boardError(400, "线宽规则行重复或已不存在");
    existing.delete(key);
    const next = { rule: row.rule, layerId: row.layerId, defaultWidth: row.defaultWidth,
      minWidth: row.minWidth, maxWidth: row.maxWidth, neck: row.neck };
    if (JSON.stringify(old) === JSON.stringify(next)) continue;
    validateWidths(next);
    changed.set(key, next);
  }
  const service = new DesignRuleService(db);
  for (const row of changed.values()) {
    service.modifyTrackWidth({ widthrulename: row.rule, layer: Number(row.layerId),
      defaultwidth: row.defaultWidth, minwidth: row.minWidth, maxwidth: row.maxWidth, neckwidth: row.neck });
  }
  const after = readTrackWidthRules(db, false);
  const written = new Map(after.rows.map((row) => [rowKey(row), row]));
  for (const [key, row] of changed) {
    if (JSON.stringify(written.get(key)) !== JSON.stringify(row))
      throw boardError(409, "线宽规则写入失败，已回滚");
  }
  return after;
}
