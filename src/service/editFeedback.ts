import type { DatabaseSync } from "node:sqlite";
import { UnionFind } from "../sch/unionFind";
import { loadConductors } from "./drc/DrcDiffCheck";
import { runDrcAll } from "./drc/DrcRunner";
import { shapeBox, shapeDistance } from "./drc/drcGeometry";

// For each net the minimum number of connections is pin-bearing islands minus
// one. Compute from the current draft: stored rat endpoints can predate a move.
export function remainingRatlines(db: DatabaseSync) {
  const { items, names } = loadConductors(db);
  type Item = typeof items[number];
  const nets = new Map<number, Item[]>();
  for (const item of items) {
    if (!item.netId || !names.nets.has(item.netId)) continue;
    if (!nets.has(item.netId)) nets.set(item.netId, []);
    const net = nets.get(item.netId)!;
    if (item.objectType !== "Copper") net.push(item);
    else item.shape.parts.forEach((part, index) => {
      // Unconnected islands of one pour must not short different pins.
      const shape = { parts: [part] };
      net.push({ ...item, shape, ...shapeBox(shape), connKey: item.connKey + ":" + index });
    });
  }
  const unroutedNets: { id: string; name: string; unroutedRatlines: number }[] = [];
  let total = 0;
  for (const [netId, net] of nets) {
    const pins = net.filter(item => item.connKey.startsWith("pin:"));
    if (pins.length < 2) continue;
    const uf = new UnionFind();
    net.sort((a, b) => a.minX - b.minX);
    for (let i = 0; i < net.length; i++) {
      const a = net[i];
      for (let j = i + 1; j < net.length && net[j].minX <= a.maxX; j++) {
        const b = net[j];
        if (a.maxY < b.minY || b.maxY < a.minY ||
            Math.min(a.layerFrom, a.layerTo) > Math.max(b.layerFrom, b.layerTo) ||
            Math.min(b.layerFrom, b.layerTo) > Math.max(a.layerFrom, a.layerTo) ||
            uf.find(a.connKey) === uf.find(b.connKey)) continue;
        if (shapeDistance(a.shape, b.shape).d <= 0) uf.union(a.connKey, b.connKey);
      }
    }
    const count = new Set(pins.map(pin => uf.find(pin.connKey))).size - 1;
    if (count > 0) {
      total += count;
      unroutedNets.push({ id: String(netId), name: names.nets.get(netId), unroutedRatlines: count });
    }
  }
  return { total, unroutedNets };
}

export function editDrc(db: DatabaseSync, drcSettings: object) {
  return runDrcAll(db, { drcSettings }).rows as Array<Record<string, unknown> & { type: string }>;
}

export function drcDelta(before: ReturnType<typeof editDrc>, after: ReturnType<typeof editDrc>) {
  const key = (r: Record<string, unknown>) => JSON.stringify([r.type, r.layerId, r.object, r.objectIdA, r.objectIdB]);
  const previous = new Set(before.map(key));
  const byKind: Record<string, number> = {};
  for (const row of after) byKind[row.type] = (byKind[row.type] ?? 0) + 1;
  return {
    beforeErrors: before.length, afterErrors: after.length, delta: after.length - before.length,
    byKind, newViolations: after.filter(r => !previous.has(key(r))).slice(0, 20),
  };
}
