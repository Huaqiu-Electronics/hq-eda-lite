/** 只对铜区的可空字段解释空单元格，圆心坐标 0 是有效值。 */
export function isCopperNull(table: string, column: string, value: string) {
  if (table === "copper_pour_geometry" && column === "precision_data")
    return !value || value === "NULL" || value.trim() === "\\b";
  return table === "copper_pour_segment" && (!value || value === "NULL") &&
    ["cx", "cy", "radius", "sweep_angle_deg", "extra_json"].includes(column);
}
