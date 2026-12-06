/** Shared write context for Allegro → BoardEdit. */

import type { BoardEdit } from "../../board/boardEdit.js";
import { emptyStats, type ImportStats } from "../../kicad/types.js";
import { TableId } from "../../kicad/write/ids.js";
import type { AllegroBoard } from "../types.js";

export type NetMaps = {
  netIdByName: Map<string, number>;
};

export type WriteCtx = {
  edit: BoardEdit;
  board: BoardEdit;
  src: AllegroBoard;
  copper: number;
  nets: NetMaps;
  stats: ImportStats;
};

export function buildNetMaps(board: AllegroBoard): NetMaps {
  const unique = new Set<string>();
  const add = (raw: string) => {
    const name = raw.trim();
    if (name) unique.add(name);
  };
  for (const net of board.nets) add(net.name);
  for (const pad of board.pads) add(pad.netName);
  for (const seg of board.segs) add(seg.netName);
  for (const via of board.vias) add(via.netName);
  for (const pour of board.pours) add(pour.netName);
  const netIdByName = new Map<string, number>();
  [...unique].sort().forEach((name, i) => netIdByName.set(name, i + 1));
  return { netIdByName };
}

export function resolveNetName(
  nets: NetMaps,
  netName: string,
): { name: string; id: number } {
  const name = netName.trim();
  const id = name ? (nets.netIdByName.get(name) ?? 0) : 0;
  return { name, id };
}

export function netJson(netName: string, netId: number): string {
  if (!netName || !netId) return "";
  return JSON.stringify({ net: netName, netId });
}

export { TableId, emptyStats };
