import { atomAt, child, type KicadNode } from "./sexp";

/** 将 KiCad 铜区焊盘连接规则转换为既有铺铜热连接合同；源长度单位为毫米。 */
export function readZoneThermal(node: KicadNode): Record<string, unknown> {
  const connect = child(node, "connect_pads"), fill = child(node, "fill");
  // connect_pads 不含模式原子时，KiCad ZONE_SETTINGS 缺省为热连接。
  const modes = connect?.kids.slice(1).filter(item => !item.isList).map(item => item.atom) ?? [];
  if (modes.length > 1 || modes.some(mode => !["yes", "no", "thru_hole_only"].includes(mode)))
    throw new Error("KiCad zone connect_pads 无效");
  const mode = modes[0];
  const length = (key: string) => {
    const value = fill && child(fill, key);
    if (!value) return 0.5; // KiCad zones.h 的热间隙与热桥宽度缺省均为 0.5 mm。
    const text = atomAt(value, 1), number = Number(text);
    if (value.kids.length !== 2 || !text.trim() || !Number.isFinite(number) || number < 0 || number > 2147.483647)
      throw new Error(`KiCad zone ${key} 无效`);
    return number;
  };
  // KiCad 的 connect_pads 只约束焊盘，过孔仍直连；按种类显式保存，避免误套通孔热规则。
  const through = mode === "yes" ? "full" : mode === "no" ? "none" : "diag";
  const smd = mode === "yes" || mode === "thru_hole_only" ? "full" : mode === "no" ? "none" : "ortho";
  return { source_kicad: true, thermal: { enabled: true,
    gap_mm: length("thermal_gap"), width_mm: length("thermal_bridge_width"),
    through: { pattern: through }, smd: { pattern: smd }, via: { pattern: "full" } } };
}
