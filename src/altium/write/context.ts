/** Shared write context for Altium → BoardEdit push. */

import type { BoardEdit } from "../../board/boardEdit.js";
import type { AltiumBoard } from "../types.js";
import { emptyStats, type ImportStats } from "../../kicad/types.js";
import { TableId } from "../../kicad/write/ids.js";

export type NetMaps = {
  netIdByName: Map<string, number>;
  idByName: Map<string, number>;
};

export type WriteCtx = {
  edit: BoardEdit;
  board: BoardEdit;
  src: AltiumBoard;
  copper: number;
  nets: NetMaps;
  stats: ImportStats;
  compNodeByIndex: Map<number, string>;
  compIdByIndex: Map<number, string>;
  parentByRef: Map<string, string>;
  /** family+bold+italic → project_font.id（EmbeddedFonts 写入后填充） */
  fontIdByKey: Map<string, number>;
};

export function buildNetMaps(board: AltiumBoard): NetMaps {
  const unique = new Set<string>();
  const add = (raw: string) => {
    const n = raw.trim();
    if (n) unique.add(n);
  };
  for (const net of board.nets) add(net.name);
  for (const pad of board.pads) add(pad.netName);
  for (const seg of board.segs) add(seg.netName);
  for (const via of board.vias) add(via.netName);
  for (const poly of board.polys) add(poly.netName);
  for (const arc of board.arcs) add(arc.netName);
  for (const fill of board.fills) add(fill.netName);
  const sorted = [...unique].sort();
  const netIdByName = new Map<string, number>();
  sorted.forEach((name, i) => netIdByName.set(name, i + 1));
  return { netIdByName, idByName: netIdByName };
}

export function resolveNetName(
  nets: NetMaps,
  netName: string,
): { name: string; id: number } {
  const name = netName.trim();
  const id = name ? nets.netIdByName.get(name) ?? 0 : 0;
  return { name, id };
}

export function netJson(netName: string, netId: number): string {
  if (!netName || !netId) return "";
  return JSON.stringify({ net: netName, netId });
}

export { TableId, emptyStats };