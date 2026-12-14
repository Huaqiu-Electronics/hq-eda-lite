import { DOMParser, Element } from "@xmldom/xmldom";
import { BoardEdit, boardError } from "./boardEdit";
import { conductorLayers, normalizeCopperLayerId } from "./layerSpan";
import {
  ensureBoardLayer,
  normalizeLayerNameKey,
  V5_LAYER_ALIASES,
} from "./v5Layers";

export function elements(e: Element, tag: string): Element[] {
  return Array.from(e.getElementsByTagName(tag));
}

export function directChildren(e: Element, tag?: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < e.childNodes.length; i++) {
    const child = e.childNodes[i];
    if (child && child.nodeType === 1) {
      const el = child as Element;
      if (!tag || el.tagName === tag) out.push(el);
    }
  }
  return out;
}

export function directChild(e: Element, tag: string): Element | undefined {
  return directChildren(e, tag)[0];
}

export function optionalAttr(e: Element, key: string): number | undefined {
  const v = e.getAttribute(key);
  if (v == null || !v.trim()) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw boardError(400, "invalid FPT " + key);
  return n;
}

export function attr(e: Element, key: string, fallback = 0): number {
  const v = optionalAttr(e, key);
  return v === undefined ? fallback : v;
}

export function units(e: Element, fallbackScale = 1): number {
  const unitEl = directChild(e, "Units");
  if (!unitEl) return fallbackScale;
  const name = (unitEl.getAttribute("Type") || "").trim();
  if (!name) throw boardError(400, "FPT Units missing Type");
  if (/^(millimeter|millimeters|mm)$/i.test(name)) return 1;
  if (/^mils?$/i.test(name)) return 0.0254;
  if (/^(inch|inches|in)$/i.test(name)) return 25.4;
  if (/^(micrometer|micrometers|micron|microns|um)$/i.test(name)) return 0.001;
  throw boardError(400, "unsupported FPT units: " + name);
}

export function layerId(board: BoardEdit, input: string | null): string {
  const name = normalizeLayerNameKey(input || "");
  if (!name) throw boardError(400, "missing FPT layer name");

  const order = conductorLayers(board);
  if (order.length) {
    if (name === "top" || name === "begin" || name === "fcu") return order[0];
    if (name === "bottom" || name === "end" || name === "bcu") {
      return order[order.length - 1];
    }
    if (name === "inner" || name === "internal") {
      if (order.length >= 3) return order[1];
      throw boardError(400, "unknown FPT layer: " + input);
    }
    const innerMatch = /^(?:inner|in)(\d+)(?:cu)?$/.exec(name);
    if (innerMatch) {
      const idx = Number(innerMatch[1]);
      if (idx >= 1 && idx < order.length - 1) return order[idx];
      throw boardError(400, "unknown FPT layer: " + input);
    }
    const condMatch = /^conductor(\d+)$/.exec(name);
    if (condMatch) {
      const idx = Number(condMatch[1]);
      if (idx >= 1 && idx <= order.length) return order[idx - 1];
      throw boardError(400, "unknown FPT layer: " + input);
    }
  }

  const source = board
    .rows("layer")
    .find(
      (r) =>
        normalizeLayerNameKey(r.cad_layer_name) === name ||
        normalizeLayerNameKey(r.logical_layer_name) === name,
    );
  if (source) {
    return normalizeCopperLayerId(source.layer_id);
  }

  const aliasId = V5_LAYER_ALIASES[name];
  if (aliasId) {
    const ensured = ensureBoardLayer(board, aliasId);
    if (ensured) return ensured;
  }

  throw boardError(400, "unknown FPT layer: " + input);
}

export function parseFootprintXml(xml: string): Element {
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw boardError(400, "DOCTYPE and ENTITY declarations are not allowed in FPT XML");
  }

  const parseErrors: string[] = [];
  let doc;
  try {
    doc = new DOMParser({
      onError(level, msg) {
        if (level === "error" || level === "fatalError") {
          parseErrors.push(String(msg));
        }
      },
    }).parseFromString(xml, "application/xml");
  } catch (error) {
    throw boardError(
      400,
      "invalid FPT XML: " + (error instanceof Error ? error.message : String(error)),
    );
  }
  if (parseErrors.length || !doc?.documentElement) {
    throw boardError(
      400,
      "invalid FPT XML: " + (parseErrors[0] || "missing root element"),
    );
  }
  const root = doc.documentElement;
  if (root.tagName !== "Footprint") {
    throw boardError(400, "expected FPT Footprint root element");
  }
  return root;
}
