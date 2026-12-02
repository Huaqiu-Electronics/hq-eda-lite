/** Shared write context for KiCad → BoardEdit push. */

import type { BoardEdit } from "../../board/boardEdit";
import type { ImportStats, KicadBoard } from "../types";
import { emptyStats } from "../types";
import { TableId } from "./ids";

export type NetMaps = {
  netIdByName: Map<string, number>;
  idByName: Map<string, number>;
  nameByKicadId: Map<number, string>;
};

export type WriteCtx = {
  /** Target hqpcbx editor */
  edit: BoardEdit;
  /** Alias of edit for writers that used board as BoardEdit */
  board: BoardEdit;
  /** Scanned KiCad board (Y-flipped) */
  src: KicadBoard;
  copper: number;
  nets: NetMaps;
  stats: ImportStats;
  parentByRef: Map<string, string>;
  compByRef: Map<
    string,
    { id: string; packageName: string; symbolDefId: string }
  >;
};

export function buildNetMaps(kicad: KicadBoard): NetMaps {
  const unique = new Set<string>();
  for (const net of kicad.nets) {
    const name = net.name.trim();
    if (name) unique.add(name);
  }
  const sorted = [...unique].sort();
  const netIdByName = new Map<string, number>();
  sorted.forEach((name, i) => netIdByName.set(name, i + 1));
  const nameByKicadId = new Map<number, string>();
  for (const net of kicad.nets) nameByKicadId.set(net.id, net.name);
  return {
    netIdByName,
    idByName: netIdByName,
    nameByKicadId,
  };
}

export function resolveNet(
  netsOrId: NetMaps | number,
  maybeNets?: NetMaps | number,
): { name: string; id: number; netName: string; netId: number } {
  let nets: NetMaps;
  let kicadNetId: number;
  if (typeof netsOrId === "number") {
    kicadNetId = netsOrId;
    nets = maybeNets as NetMaps;
  } else {
    nets = netsOrId;
    kicadNetId = maybeNets as number;
  }
  const name = (nets.nameByKicadId.get(kicadNetId) ?? "").trim();
  const id = name ? nets.netIdByName.get(name) ?? 0 : 0;
  return { name, id, netName: name, netId: id };
}

export function netJson(netName: string, netId: number): string {
  if (!netName || !netId) return "";
  return JSON.stringify({ net: netName, netId });
}

export function addRootNode(edit: BoardEdit, objectId: string): string {
  return edit.addNode(objectId, "0");
}

export function addChildNode(
  edit: BoardEdit,
  objectId: string,
  parentNodeId: string,
): string {
  return edit.addNode(objectId, parentNodeId || "0");
}

export { TableId, emptyStats };
