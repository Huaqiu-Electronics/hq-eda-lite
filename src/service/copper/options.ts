import { boardError, dbu } from "../../board/boardEdit";
import { readThermalRules } from "./thermalRules";

export type CornerOptions = { minCopperSideMm?: unknown; smooth_mode?: unknown; smooth_radius_mm?: unknown;
  sharp_radius?: unknown; sharp_radius_mm?: unknown };

export type CopperRules = {
  raw: Record<string, any>;
  values: Record<string, any>;
  mode: number;
  minWidth: number;
  smoothMode?: "fillet" | "chamfer";
  smoothRadius?: number;
  sharpRadius?: number;
  clearance?: number;
  avoid: boolean;
  connection: "solid" | "none" | "thermal";
  thermal?: ReturnType<typeof readThermalRules>;
  islandMinArea?: number;
  minPolygonArea?: number;
  minCopperArea?: number;
  fixed: boolean;
  priority: number;
  order: number;
  /** 普通铜的异网优先级占位形状；缺省 BASE，显式原生配方可选择 ACTUAL。 */
  priorityGeometry: "base" | "actual";
};

/** 对齐 CopperPattern / CopperSourceTag 的当前原生后端支持边界。 */
export class CopperOptions {
  /** 返回 DBU² 阈值，0 表示全删未连接岛，undefined 表示保留全部。 */
  islandRule(values: Record<string, any>) {
    const policy = String(values.island_policy ?? "").trim().toLowerCase();
    if (!["", "keep_all", "remove_small", "remove_unconnected", "remove_detached"].includes(policy))
      throw boardError(409, "island_policy 必须是 keep_all、remove_small 或 remove_unconnected");
    const side = values.remove_small_mm;
    const area = side === undefined ? Number(values.island_removal ?? values.min_island_area ?? 0)
      : Math.round((Number(side) * 1000000) ** 2);
    if (!Number.isInteger(area) || area < 0 || area >= 2 ** 63 || (side !== undefined && Number(side) < 0))
      throw boardError(409, "孤岛面积阈值无效");
    if (policy === "remove_unconnected" || policy === "remove_detached" || (!policy && values.remove_island === true))
      return 0;
    if (policy === "remove_small" || (!policy && values.remove_islands === true && Number(values.min_island_area) > 0))
      return area;
    return undefined;
  }

  private object(value: unknown, name: string): Record<string, any> {
    if (typeof value === "string") {
      try { value = JSON.parse(value || "{}"); } catch { throw boardError(409, `${name} JSON 无效`); }
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw boardError(409, `${name} 必须为对象`);
    return value as Record<string, any>;
  }
  private length(value: unknown, mm = false): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw boardError(409, "铺铜长度规则必须为非负数");
    const result = mm ? dbu(value) : value;
    if (!Number.isSafeInteger(result) || result > 0x7fffffff) throw boardError(409, "铺铜长度规则超出 DBU 范围");
    return result;
  }
  /** 新版属性必须先验证外层版本，再读取内嵌选项。保留工程的扩展及来源字段。 */
  fromRow(row: Record<string, unknown>, validate = true, minWidthMm?: unknown, overrides?: CornerOptions) {
    const result = this.read(row.properties_json, validate, minWidthMm, overrides);
    if (Number(row.is_teardrop)) result.fixed = true;
    return result;
  }

  read(json: unknown, validate = true, minWidthMm?: unknown, overrides?: CornerOptions): CopperRules {
    let raw = this.object(json, "properties_json");
    if (raw.version !== 1) throw boardError(409, "copper.properties_version_unsupported");
    if (raw.fill_options_json != null && typeof raw.fill_options_json !== "string")
      throw boardError(409, "copper.invalid_fill_options_json");
    let parsed = this.object(raw.fill_options_json ?? "{}", "铜区填充规则");
    const fields = ["smooth_mode", "smooth_radius_mm", "sharp_radius", "sharp_radius_mm"] as const;
    const edits = fields.filter(key => overrides?.[key] !== undefined);
    if (edits.length) {
      parsed = { ...parsed };
      if (edits.includes("sharp_radius") || edits.includes("sharp_radius_mm")) {
        delete parsed.sharp_radius;
        delete parsed.sharp_radius_mm;
      }
      for (const key of edits) {
        if (overrides[key] === null) throw boardError(400, key + " 不能为 null");
        parsed[key] = overrides[key];
      }
    }
    if (minWidthMm !== undefined) {
      const minWidth = this.length(minWidthMm, true);
      parsed = { ...parsed, min_width: minWidth, min_width_mm: minWidth / 1000000 };
    }
    if (overrides?.minCopperSideMm !== undefined) {
      const side = this.length(overrides.minCopperSideMm, true);
      if (!Number.isSafeInteger(side * side)) throw boardError(400, "删除过小铜皮的边长平方超出安全整数范围");
      parsed = { ...parsed, min_copper_area: side * side };
    }
    if (minWidthMm !== undefined || edits.length || overrides?.minCopperSideMm !== undefined) {
      raw = { ...raw, fill_options_json: JSON.stringify(parsed) };
    }
    const values = { ...parsed };
    const mode = raw.fill_mode ?? 1;
    if (![0, 1, 2].includes(mode)) throw boardError(409, "铺铜填充模式无效");
    // CopperSourceKind::Region 是已成面的独立实铜，和固定铜一样不参加重铺。
    const fixed = raw.source_kind === 1 || raw.source_kind === 3 || raw.source_kind === 6;
    // 优先级与同级铺铜次序分列，零是有效的源序号。
    const priority = raw.priority ?? 0, order = raw.pour_order ?? 0;
    if (![priority, order].every(Number.isSafeInteger)) throw boardError(409, "铺铜优先级或次序无效");
    const priorityGeometry = values.priority_geometry ?? "base";
    if (!["base", "actual"].includes(values.priority_geometry ?? "base")) throw boardError(409, "铜区优先级占位形状无效");
    values.priority_geometry = priorityGeometry;
    let minWidth = 200000;
    // KiCad 参数数组中的宽度以 mm 表示；统一计划只接收整数 DBU。
    if (values.min_width_mm != null) minWidth = this.length(values.min_width_mm, true);
    else if (values.min_width != null) minWidth = this.length(values.min_width);
    else if (values.min_thickness != null) {
      if (!Array.isArray(values.min_thickness) || values.min_thickness.length !== 1 || String(values.min_thickness[0]).trim() === "")
        throw boardError(409, "KiCad 最小铜宽无效");
      minWidth = this.length(Number(values.min_thickness[0]), true);
    }
    const clearance = values.clearance != null ? this.length(values.clearance)
      : values.avoid_mm != null ? this.length(values.avoid_mm, true)
      : values.clearance_mm != null ? this.length(values.clearance_mm, true) : undefined;
    if (values.avoid_enabled != null && typeof values.avoid_enabled !== "boolean") throw boardError(409, "avoid_enabled 必须为布尔值");
    if (values.thermal_relief != null && typeof values.thermal_relief !== "boolean") throw boardError(409, "thermal_relief 必须为布尔值");
    // 连接模式只在编辑器重铺时求值。已导入的热桥由 ACTUAL 表保存。
    const connection = values.pad_connection ?? (values.thermal_relief ? "thermal" : "solid");
    if (!["solid", "none", "thermal"].includes(connection)) throw boardError(409, "焊盘连接模式无效");
    let corners: Pick<CopperRules, "smoothMode" | "smoothRadius" | "sharpRadius"> = {};
    if (validate && !fixed && mode !== 0) {
      if (mode === 2 || values.hatch != null || values.hatch_square != null) throw boardError(409, "copper.native_pattern_unsupported");
      // 旧 KiCad 工程只保留嵌套的 fill 表达式，显式宿主选项优先。
      const fill = values.source_kicad?.fill;
      const field = (key: string) => Array.isArray(fill)
        ? fill.find(item => Array.isArray(item) && item[0] === key)?.[1] : undefined;
      const modeName = values.smooth_mode ?? field("smoothing") ?? "none";
      if (typeof modeName !== "string") throw boardError(409, "smooth_mode 无效");
      const smooth = modeName.trim().toLowerCase();
      if (!["", "none", "fillet", "chamfer"].includes(smooth))
        throw boardError(409, "smooth_mode 必须是 none、fillet 或 chamfer");
      if (values.smooth_radius_mm !== undefined) this.length(values.smooth_radius_mm, true);
      if (smooth === "fillet" || smooth === "chamfer") {
        const radius = this.length(values.smooth_radius_mm ?? Number(field("radius")), true);
        if (!radius) throw boardError(409, "smooth_radius_mm 必须为正");
        corners = { smoothMode: smooth, smoothRadius: radius };
      }
      const sharp = this.length(values.sharp_radius ?? 0);
      const sharpMm = this.length(values.sharp_radius_mm ?? 0, true);
      if (values.sharp_radius != null && values.sharp_radius_mm != null && sharp !== sharpMm)
        throw boardError(409, "sharp_radius 与 sharp_radius_mm 不一致");
      if (sharp || sharpMm) corners.sharpRadius = sharp || sharpMm;
      if (values.unsupported_source_rules != null && (!Array.isArray(values.unsupported_source_rules) || values.unsupported_source_rules.length))
        throw boardError(409, "copper.source_rules_unsupported");
    }
    const avoid = values.avoid_enabled !== false;
    const thermal = validate && avoid && !fixed && mode !== 0 ? readThermalRules(values, connection) : undefined;
    const islandMinArea = validate && !fixed && mode !== 0 ? this.islandRule(values) : undefined;
    const minPolygonArea = validate && !fixed && mode !== 0 ? values.min_polygon_area_dbu2 : undefined;
    // V5 主体面积在生成热桥前判断，AD 外环面积仍沿用自己的过滤阶段。
    const minCopperArea = validate && !fixed && mode !== 0 ? values.min_copper_area : undefined;
    if (minCopperArea !== undefined && (!Number.isSafeInteger(minCopperArea) || minCopperArea < 0))
      throw boardError(409, "min_copper_area 必须是非负整数，单位平方 DBU");
    if (minPolygonArea !== undefined && (!Number.isSafeInteger(minPolygonArea) || minPolygonArea <= 0))
      throw boardError(409, "铜区外环面积下限无效");
    return { raw, values, mode, minWidth, clearance, avoid, connection, thermal, islandMinArea, minPolygonArea, fixed, priority, order,
      priorityGeometry, minCopperArea, ...corners };
  }
}
