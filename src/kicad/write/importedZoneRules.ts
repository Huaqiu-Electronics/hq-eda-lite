import type { KicadZone } from "../types";
import type { WriteCtx } from "./context";

/** 生成 Lite 已支持的铜区字段，不改写原始表达式或已有填充多边形。 */
export function importedZoneRules(_ctx: WriteCtx) {
  return (zone: KicadZone, _net: number, _layer: number) => {
    if (zone.isTeardrop) return {};
    const thermal = zone.rules.thermal as Record<string, unknown> | undefined;
    if (!thermal) return {};
    // 连接模式只继承铜区按对象类型给出的值，不按焊盘形状或局部角度改写。
    return { thermal: { ...thermal } };
  };
}
