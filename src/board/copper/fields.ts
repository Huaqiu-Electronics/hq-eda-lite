/** 五表字典的外层属性和内嵌填充配方。 */
export function copperProperties(options: Record<string, unknown>, sourceKind = 2,
  priority = 0, order = 0, fillMode = 1) {
  return JSON.stringify({ version: 1, schema: "pcb.copper.base.v1", source_kind: sourceKind,
    fill_mode: fillMode, update_mode: 0, priority, pour_order: order, rule_keys: "",
    fill_options_json: JSON.stringify(options) });
}

/** DBU 量化后计算有向夹角。整圆使用单独的段型，不得从零扫角猜测。 */
export function arcSweep(row: Record<string, string>, clockwise: boolean) {
  const x = BigInt(row.x1) - BigInt(row.cx), y = BigInt(row.y1) - BigInt(row.cy);
  const u = BigInt(row.x2) - BigInt(row.cx), v = BigInt(row.y2) - BigInt(row.cy);
  let angle = Math.atan2(Number(x * v - y * u), Number(x * u + y * v)) * 180 / Math.PI;
  if (clockwise && angle > 0) angle -= 360;
  if (!clockwise && angle < 0) angle += 360;
  if (!angle || Math.abs(angle) >= 360 || !(Number(row.radius) > 0)) throw new Error("Invalid copper arc sweep");
  return String(angle);
}
