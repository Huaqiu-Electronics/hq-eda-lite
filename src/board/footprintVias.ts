import { randomUUID } from "node:crypto";
import type { Element } from "@xmldom/xmldom";
import { boardError, type BoardEdit, type Row } from "./boardEdit";
import { elements } from "./footprintXml";

export function footprintViaId(def: Row): string | undefined {
  if (def.pin_number || !def.raw_pin_obj) return;
  try {
    const pin = JSON.parse(def.raw_pin_obj);
    if (pin?.isVia === true && typeof pin.viaId === "string") return pin.viaId;
  } catch {
    // Older boards may have plain text instead of pin metadata.
  }
}

export function footprintViaIds(root: Element) {
  const ids = new Map<Element, string>();
  const used = new Set<string>();
  for (const via of elements(root, "Via")) {
    const parent = via.parentNode as Element;
    if (parent !== root && !(parent.tagName === "Pins" && parent.parentNode === root)) {
      throw boardError(400, "invalid FPT Via outside footprint pins");
    }
    const id = via.getAttribute("Id")?.trim() || randomUUID();
    if (used.has(id)) throw boardError(400, "duplicate FPT Via Id: " + id);
    used.add(id);
    ids.set(via, id);
  }
  return ids;
}

// Older Lite imports kept the original XML while silently omitting Via rows.
export function hasStoredFootprintVias(board: BoardEdit, symbolId: string, vias: Map<Element, string>) {
  if (!vias.size) return true;
  const children = board.children(symbolId);
  const stored = new Set<string>();
  for (const def of board.rows("symbol_pin_def")) {
    if (!children.has(def.id)) continue;
    const id = footprintViaId(def);
    if (!id) continue;
    if (stored.has(id)) return false;
    stored.add(id);
  }
  if (stored.size !== vias.size) return false;
  for (const via of vias.keys()) {
    const explicitId = via.getAttribute("Id")?.trim();
    if (explicitId && !stored.has(explicitId)) return false;
  }
  return true;
}
