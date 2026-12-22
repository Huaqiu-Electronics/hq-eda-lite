import type { KicadZone } from "../types";
import type { WriteCtx } from "./context";

type Pattern = "ortho" | "diag";
type Kind = "through" | "smd";
type Thermal = Record<Kind, { pattern: Pattern | "none" | "full" }>;

/** KiCad 缺省圆焊盘为对角热桥，椭圆和矩形沿局部坐标轴。 */
function direction(shape: string, angle?: number): Pattern | undefined {
  if (angle == null) return shape === "circle" ? "diag" : "ortho";
  const degrees = Math.abs(angle % 90);
  return degrees === 0 ? "ortho" : degrees === 45 ? "diag" : undefined;
}

/** 只索引当前板的导电焊盘，避免每个铜区重复解析所有封装。 */
function indexDirections(ctx: WriteCtx) {
  const defs = new Map(ctx.board.rows("symbol_pin_def").map(row => [row.id, row]));
  const byLayer = new Map<string, Set<Pattern | undefined>>();
  for (const pin of ctx.board.rows("component_pin")) {
    if (+pin.is_mechanical || !+pin.net_id) continue;
    const def = defs.get(pin.symbol_pin_def_id);
    if (!def?.raw_pin_obj) continue;
    const pad = JSON.parse(def.raw_pin_obj);
    // 单独指定连接模式的焊盘由宿主解析，不能改变其余继承铜区的焊盘。
    if (pad.zoneConnection >= 0 || !pad.kicadPadShape) continue;
    const from = Number(pin.layer_from_id), to = Number(pin.layer_to_id);
    const kind: Kind = from === to ? "smd" : "through";
    const pattern = direction(pad.kicadPadShape, pad.thermalBridgeAngle);
    for (let layer = from; layer <= to; layer++) {
      const key = [pin.net_id, layer, kind].join("/");
      if (!byLayer.has(key)) byLayer.set(key, new Set());
      byLayer.get(key)!.add(pattern);
    }
  }
  return byLayer;
}

/** 生成 Lite 已支持的铜区字段，不改写原始表达式或已有填充多边形。 */
export function importedZoneRules(ctx: WriteCtx) {
  const directions = indexDirections(ctx);
  const { setup, netClasses } = ctx.src;
  // 显式 clearance_mm 会跳过矩阵。工程有独立网类时，不能放宽较严的异网约束。
  const assigned = netClasses.filter(n => n.hasClearance && n.netNames.some(name => ctx.nets.idByName.has(name)));
  const defaultGap = netClasses.find(n => n.name === "Default" && n.hasClearance)?.clearanceMm
    ?? (setup.hasClearance ? setup.clearanceMm : undefined);
  const gaps = assigned.map(n => n.clearanceMm);
  if (defaultGap != null) gaps.push(defaultGap);
  const upper = Math.max(0, ...gaps);
  const lower = Math.min(defaultGap ?? 0.2, ...gaps);
  const warnings = new Set<string>();

  return (zone: KicadZone, net: number, layer: number) => {
    if (zone.isTeardrop) return {};
    const raw = zone.rules.clearance_mm as number | undefined;
    let clearance = raw;
    if (raw != null && raw < upper) {
      // 全部约束都更严时保留逐对象查询。交错时单个标量无法表达不同的下限。
      clearance = raw <= lower ? undefined : upper;
      if (clearance != null && !warnings.has("clearance")) {
        ctx.stats.notes.push("KiCad 铜区间距介于多个网类间距之间，按最严值写出，请复核异网间距");
        warnings.add("clearance");
      }
    }
    const thermal = zone.rules.thermal as Thermal | undefined;
    if (!thermal) return { clearance_mm: clearance };
    const result = { ...thermal };
    for (const kind of ["through", "smd"] as const) {
      if (!["diag", "ortho"].includes(thermal[kind].pattern)) continue;
      const key = [net, layer, kind].join("/");
      const patterns = directions.get(key);
      if (!patterns) continue;
      const [pattern] = patterns;
      // 铜区字段只提供兼容缺省值，重铺时按每个焊盘的局部角度和源形状解析。
      if (patterns.size === 1 && pattern) result[kind] = { ...thermal[kind], pattern };
      else if (!warnings.has(key)) {
        ctx.stats.notes.push(`KiCad 网络/层/焊盘 ${key} 热桥方向按焊盘分别解析，铜区回退值为  ${thermal[kind].pattern}`);
        warnings.add(key);
      }
    }
    return { clearance_mm: clearance, thermal: result };
  };
}
