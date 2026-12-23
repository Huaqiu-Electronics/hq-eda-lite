import { atomAt, child, type KicadNode } from "./sexp";

/** 与 V5 KicadZoneRules::encode 一致，列表保留标签和嵌套顺序，原子保留原文。 */
function encodeRule(node: KicadNode): string | unknown[] {
  return node.isList ? node.kids.map(encodeRule) : node.atom;
}

/** 只在来源快照保存 KiCad 的孤岛设置，不能从缺省模式推导宿主的删除策略。 */
export function readZoneIslands(node: KicadNode) {
  const fill = child(node, "fill");
  const mode = fill && child(fill, "island_removal_mode");
  const area = fill && child(fill, "island_area_min");
  if (mode && (mode.kids.length !== 2 || !["0", "1", "2"].includes(atomAt(mode, 1))))
    throw new Error("KiCad zone island_removal_mode 无效");
  if (area && mode && atomAt(mode, 1) === "2") {
    const text = atomAt(area, 1), mm2 = Number(text);
    if (area.kids.length !== 2 || !text.trim() || mm2 < 0 || !Number.isFinite(mm2) || mm2 * 1e12 >= 2 ** 63)
      throw new Error("KiCad zone island_area_min 无效");
  }
  // 仅收集规则子树，避免把 polygon 和已有的 filled_polygon 重复写入元数据。
  const source_kicad: Record<string, unknown> = {};
  for (const key of ["connect_pads", "fill", "priority", "min_thickness", "hatch"]) {
    const field = child(node, key);
    if (field) source_kicad[key] = encodeRule(field);
  }
  return { source_kicad };
}

/** 将 KiCad 铜区焊盘连接规则转换为既有铺铜热连接合同；源长度单位为毫米。 */
export function readZoneThermal(node: KicadNode): Record<string, unknown> {
  const connect = child(node, "connect_pads"), fill = child(node, "fill");
  // connect_pads 不含模式原子时，KiCad ZONE_SETTINGS 缺省为热连接。
  const modes = connect?.kids.slice(1).filter(item => !item.isList).map(item => item.atom) ?? [];
  if (modes.length > 1 || modes.some(mode => !["yes", "no", "thru_hole_only"].includes(mode)))
    throw new Error("KiCad zone connect_pads 无效");
  const mode = modes[0];
  // connect_pads clearance 仅是 KiCad 来源参数：校验后由 source_kicad 保留，
  // 不能写成普通铺铜的有效间距。热间隙与铜桥宽度仍作为造型来源保存。
  const length = (parent: KicadNode | undefined, key: string) => {
    const value = parent && child(parent, key);
    if (!value) return undefined;
    const text = atomAt(value, 1), number = Number(text);
    if (value.kids.length !== 2 || !text.trim() || !Number.isFinite(number) || number < 0 || number > 2147.483647)
      throw new Error(`KiCad zone ${key} 无效`);
    return number;
  };
  // KiCad 的 connect_pads 只约束焊盘，过孔仍直连；按种类显式保存，避免误套通孔热规则。
  const through = mode === "yes" ? "full" : mode === "no" ? "none" : "diag";
  const smd = mode === "yes" || mode === "thru_hole_only" ? "full" : mode === "no" ? "none" : "ortho";
  length(connect, "clearance");
  return { thermal: { enabled: true,
    gap_mm: length(fill, "thermal_gap") ?? 0.5, width_mm: length(fill, "thermal_bridge_width") ?? 0.5,
    through: { pattern: through }, smd: { pattern: smd }, via: { pattern: "full" } } };
}
