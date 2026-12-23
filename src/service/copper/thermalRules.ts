import { boardError, dbu } from "../../board/boardEdit";
import type { DatabaseSync } from "node:sqlite";
import { readCopperRuleRoot } from "./allegroGapRules";

export type ThermalKind = "through" | "smd" | "via";
export type ThermalPattern = "full" | "none" | "ortho" | "diag" | "eight";
export type ThermalRule = { pattern: ThermalPattern; min: number; max: number; width: number; oversize: number; fixedWidth?: boolean; bridgeAngleDeg?: number };

const patterns: Record<string, ThermalPattern> = {
  full: "full", "full contact": "full", full_contact: "full", none: "none",
  ortho: "ortho", orthogonal: "ortho", diag: "diag", diagonal: "diag",
  eight: "eight", "8way": "eight", "8_way": "eight", "8 way contact": "eight",
};

const connectionModes = ["none", "thermal", "solid", "tht_thermal"];

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value || "{}"); }
    catch { throw boardError(409, `${label} JSON 无效`); }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw boardError(409, `${label}必须为对象`);
  return value as Record<string, unknown>;
}

/** 加载 V5 按最终过孔 ID 存储的实例覆盖。 */
export function readViaThermalOverrides(db: DatabaseSync) {
  const root = readCopperRuleRoot(db);
  if (!root) return new Map<string, Record<string, unknown>>();
  if (root.version !== 1) throw boardError(409, "铺铜实例连接规则版本无效");
  return new Map(Object.entries(object(root.via_connections, "过孔实例规则")).map(([id, value]) => {
    const rule = object(value, `过孔 ${id} 的连接规则`);
    if (!/^[1-9]\d*$/.test(id) || BigInt(id) > 0x7fffffffffffffffn ||
        typeof rule.zoneConnection !== "string" || !connectionModes.includes(rule.zoneConnection))
      throw boardError(409, `过孔 ${id} 的实例连接覆盖非法`);
    return [id, rule];
  }));
}

/** 从 Pad 定义或 Via 实例覆盖解析最终规则。旧 Lite KiCad 文件保留源格式数字和 -1 缺省值。 */
export function resolveThermalOverride(raw: unknown, fallback: ThermalRule, kind: ThermalKind, legacyPin = false, kicadPin = false): ThermalRule {
  if (raw == null || raw === "") return fallback;
  const rule = object(raw, "焊盘局部连接规则");
  let mode = rule.zoneConnection;
  if (legacyPin && typeof mode === "number") {
    if (mode === -1) mode = undefined;
    else mode = connectionModes[mode] ?? mode;
  }
  const length = (key: string, previous?: number) => {
    const value = rule[key];
    if (value === undefined || (legacyPin && value === -1)) return previous;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 2147.483647)
      throw boardError(409, `${key} 必须是有效的非负毫米值`);
    return dbu(value);
  };
  const thermal = kind === "smd" ? "ortho" : "diag";
  let pattern = fallback.pattern;
  if (mode !== undefined) {
    if (typeof mode !== "string" || !connectionModes.includes(mode.trim().toLowerCase()))
      throw boardError(409, "zoneConnection 无效");
    switch (mode.trim().toLowerCase()) {
      case "solid": pattern = "full"; break;
      case "none": pattern = "none"; break;
      case "thermal": pattern = thermal; break;
      case "tht_thermal": pattern = kind === "smd" ? "full" : "diag"; break;
    }
  }
  // 老工程也保留了焊盘源形状。铜区的通孔/贴片汇总方向只作缺失信息时的回退。
  let bridgeAngleDeg: number | undefined;
  if (kicadPin && kind !== "via" && (pattern === "ortho" || pattern === "diag")) {
    const angle = rule.thermalBridgeAngle;
    if (angle != null) {
      if (typeof angle !== "number" || !Number.isFinite(angle)) throw boardError(409, "thermalBridgeAngle 无效");
      bridgeAngleDeg = angle % 360;
      pattern = angle % 90 === 0 ? "ortho" : "diag";
    } else if (rule.kicadPadShape) {
      pattern = rule.kicadPadShape === "circle" ? "diag" : "ortho";
    }
  }
  const width = length("thermalWidthMm");
  // thermalGapMm 仅保留在源对象中追溯；有效间隙统一由同网约束器提供。
  return { ...fallback, pattern, ...(bridgeAngleDeg == null ? {} : { bridgeAngleDeg }),
    width: width === undefined ? fallback.width : width || 100000,
    oversize: width === undefined ? fallback.oversize : 0 };
}

/** 读取 V5 的对象级热焊盘规则和旧版辐条字段，长度统一为 DBU。 */
export function readThermalRules(values: Record<string, any>, connection: string) {
  const legacy = values.pad_connection == null && values.thermal_relief == null;
  if (connection !== "thermal" && !(legacy && values.thermal != null)) return undefined;
  const config = values.thermal ?? {};
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw boardError(409, "热焊盘设置必须为对象");
  const length = (value: unknown, mm = false) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      throw boardError(409, "热焊盘长度无效");
    const result = mm ? dbu(value) : value;
    if (!Number.isSafeInteger(result) || result > 0x7fffffff) throw boardError(409, "热焊盘长度超出 DBU 范围");
    return result;
  };
  const count = values.thermal_spoke_count ?? values.spoke_count ?? 4;
  if (connection === "thermal" && ![2, 4, 6, 8].includes(count))
    throw boardError(409, "热焊盘辐条数必须为 2、4、6 或 8");
  const width = legacy && config.width_mm != null ? length(config.width_mm, true) || 100000
    : length(values.thermal_spoke_width ?? values.spoke_width ?? 100000);
  if (!width) throw boardError(409, "热焊盘辐条宽度必须大于 0");
  // gap_mm 仍保留在 values 中，重铺不把来源间隙作为有效规则覆盖。
  const oversize = legacy && config.width_mode === "oversize" ? length(config.oversize_mm ?? 0, true) : 0;
  const row = (kind: ThermalKind): ThermalRule => {
    const item = (legacy || kind === "via" ? config[kind] : undefined) ?? {};
    if (typeof item !== "object" || Array.isArray(item)) throw boardError(409, "热焊盘对象设置无效");
    const fallback = (legacy && config.enabled === false) || (kind === "via" && values.source_kicad)
      ? "full" : count === 8 ? "eight" : kind === "smd" ? "ortho" : "diag";
    const key = String(item.pattern).trim().toLowerCase();
    if (item.pattern != null && !Object.hasOwn(patterns, key)) throw boardError(409, "热焊盘连接样式无效");
    const pattern = item.pattern == null ? fallback : patterns[key];
    const min = values.source_kicad && legacy ? 0 : item.min ?? Math.max(2, count / 2);
    const max = item.max ?? count;
    if (![min, max].every(n => Number.isInteger(n) && n >= 0 && n <= 8))
      throw boardError(409, "热焊盘连接数必须为 0 至 8");
    return { pattern, min, max: Math.max(min, max), width, oversize, fixedWidth: !(legacy && config.width_mode === "oversize") };
  };
  return { through: row("through"), smd: row("smd"), via: row("via") };
}
