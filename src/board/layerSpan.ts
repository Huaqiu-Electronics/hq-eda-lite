import type { Row } from "./boardEdit";

export function conductorLayers(project: { rows(name: string): Row[] }) {
  return project
    .rows("layer")
    .filter((r) => Number(r.is_conductor))
    .sort((a, b) => Number(a.conductor_index) - Number(b.conductor_index))
    .map((r) => r.layer_id);
}

export function copperSpan(order: string[], from: string, to: string) {
  const a = order.indexOf(from),
    b = order.indexOf(to);
  if (a < 0 || b < 0) return [...new Set([from, to])];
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
  return pairs;
}
