import type { DatabaseSync } from "node:sqlite";
import { boardError, dbu } from "../../board/boardEdit";
import { GlobalKeyType } from "../ConstraintsService";
import { DesignRuleObjectType as Type } from "../DesignRuleService";

/** 读取 V5 的版本化铺铜补充规则。 */
export function readCopperRuleRoot(db: DatabaseSync): Record<string, any> | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='global'").get()) return;
  const row = db.prepare('SELECT value FROM "global" WHERE id=?').get(GlobalKeyType.eCopperRuleData);
  if (!row) return;
  let root: any;
  try { root = JSON.parse(String(row.value)); }
  catch { throw boardError(409, "copper.source_json"); }
  if (!root || typeof root !== "object" || Array.isArray(root)) throw boardError(409, "copper.source_json");
  return root;
}

const extraKeys = new Map<number, string>([
  [Type.eTrack, "line_oversize_mm"], [Type.eCopper, "shape_oversize_mm"],
  [Type.eSmdPin, "smd_oversize_mm"], [Type.eThroughPin, "through_oversize_mm"],
  [Type.eThroughVia, "via_oversize_mm"], [Type.eBBVia, "via_oversize_mm"], [Type.eMicroVia, "via_oversize_mm"],
]);

/** 与 V5 的区域门禁一致，适用的区域绑定需要完整源对象范围才能求解。 */
export function checkAllegroAreas(source: Record<string, any> | undefined, layer: number) {
  const areas = Array.isArray(source?.areas) ? source.areas : [];
  const layers = Array.isArray(source?.layers) ? source.layers : [];
  for (const area of areas) {
    const bound = Array.isArray(area?.groups) && area.groups.some((group: any) =>
      group?.type === "REGION" && ["SPACING_CONSTRAINT_SET", "SAME_NET_SPACING_CONSTRAINT_SET"].some(key =>
        typeof group.properties?.[key] === "string" && group.properties[key] !== ""));
    if (!bound) continue;
    if (layer < 0 || layer >= layers.length) throw boardError(409, "geom.rule_area_layer：实际导体层映射缺失");
    const scope = area.layer;
    if (scope === "CONSTRAINT REGION/OUTER_LAYERS" && layer !== 0 && layer !== layers.length - 1) continue;
    if (scope !== "CONSTRAINT REGION/ALL" && scope !== "CONSTRAINT REGION/OUTER_LAYERS")
      throw boardError(409, "geom.rule_area_layer：未覆盖的区域层作用域");
    throw boardError(409, "geom.rule_area_path_scope：必须按完整源对象执行区域规则");
  }
}

/** 分类附加量作用于所选矩阵，毫米在此量化为 DBU。 */
export function readAllegroGapExtras(values: Record<string, any> | undefined) {
  const result = new Map<number, number>();
  for (const [type, key] of extraKeys) {
    const value = values?.[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 2147.483647)
      throw boardError(409, `原厂分类 oversize 非法：${key}`);
    result.set(type, dbu(value));
  }
  return result;
}
