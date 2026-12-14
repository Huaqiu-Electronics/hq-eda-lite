import type { Row } from "./boardEdit";
import { V5_LAYER_META } from "./v5Layers";

/** KiCad/HQPCB F.Cu 常写空 layer_id；与数字 0 视为同一铜层键。 */
export function normalizeCopperLayerId(id: string | number | null | undefined): string {
  const s = String(id ?? "").trim();
  return s === "" ? "0" : s;
}

export function conductorLayers(project: { rows(name: string): Row[] }) {
  return project
    .rows("layer")
    .filter((r) => Number(r.is_conductor))
    .sort((a, b) => Number(a.conductor_index) - Number(b.conductor_index))
    .map((r) => normalizeCopperLayerId(r.layer_id));
}

export function copperSpan(order: string[], from: string, to: string) {
  const fromN = normalizeCopperLayerId(from);
  const toN = normalizeCopperLayerId(to);
  const a = order.indexOf(fromN),
    b = order.indexOf(toN);
  if (a < 0 || b < 0) return [...new Set([fromN, toN])];
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

export function mirroredLayers(board: { rows(name: string): Row[] }) {
  const layers = board.rows("layer");
  const conductor = conductorLayers(board);
  const pairs = new Map(
    conductor.map((id, i) => [id, conductor[conductor.length - 1 - i]]),
  );
  for (const row of layers) {
    const name = row.cad_layer_name;
    if (!/\b(top|bottom)\b/i.test(name)) continue;
    const other = name
      .toLowerCase()
      .replace(/\b(top|bottom)\b/, (s) => (s === "top" ? "bottom" : "top"));
    const mate = layers.find((r) => r.cad_layer_name.toLowerCase() === other);
    if (mate) pairs.set(row.layer_id, mate.layer_id);
  }
  for (const [id, spec] of V5_LAYER_META) {
    const idStr = String(id);
    if (pairs.has(idStr) || !/\b(top|bottom)\b/i.test(spec.name)) continue;
    const other = spec.name
      .toLowerCase()
      .replace(/\b(top|bottom)\b/, (s) => (s === "top" ? "bottom" : "top"));
    for (const [mateId, mateSpec] of V5_LAYER_META) {
      if (mateSpec.name.toLowerCase() === other) {
        pairs.set(idStr, String(mateId));
        break;
      }
    }
  }
  return pairs;
}
