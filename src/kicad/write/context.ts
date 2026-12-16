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
  /** `(layers)` 物理序铜名，供 mapKicadLayer 解析非 InN.Cu 别名。 */
  copperNames: string[];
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
  // KiCad 10 可无板级 `(net N "name")`：网名只出现在区/焊盘等对象上。
  for (const zone of kicad.zones) {
    const name = zone.netName.trim();
    if (name) unique.add(name);
  }
  for (const fp of kicad.footprints) {
    for (const pad of fp.pads) {
      const name = (pad.netName || "").trim();
      if (name) unique.add(name);
    }
  }
  // 无板级网络表时，走线或过孔可能是某个网络的唯一引用。
  for (const items of [kicad.segments, kicad.vias]) {
    for (const item of items) {
      const name = item.netName?.trim();
      if (name) unique.add(name);
    }
  }
  const sorted = [...unique].sort();
  const netIdByName = new Map<string, number>();
  sorted.forEach((name, i) => netIdByName.set(name, i + 1));
  const nameByKicadId = new Map<number, string>();
  for (const net of kicad.nets) {
    if (net.id !== 0) nameByKicadId.set(net.id, net.name);
  }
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

/** 优先采用对象自带的网名。旧式纯数字引用仍通过板级编号表解析。 */
export function conductorNet(nets: NetMaps, item: { netId: number; netName?: string }) {
  const name = item.netName?.trim();
  if (!name) return resolveNet(nets, item.netId);
  return { name, id: nets.idByName.get(name) ?? 0 };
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
