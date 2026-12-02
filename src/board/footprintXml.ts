import { DOMParser, Element } from "@xmldom/xmldom";
import { BoardEdit, boardError } from "./boardEdit";
import { conductorLayers } from "./layerSpan";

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
  const name = (input || "")
    .replace(/^.*\//, "")
    .replace(/[_ ]/g, "")
    .toLowerCase();
  if (!name) throw boardError(400, "missing FPT layer name");
  const aliases: Record<string, string> = {
    top: "0",
    begin: "0",
    bottom: "1",
    end: "1",
    silktop: "1004",
    silkscreentop: "1004",
    silkbottom: "1005",
    silkscreenbottom: "1005",
    soldertop: "1000",
    soldermasktop: "1000",
    solderbottom: "1001",
    soldermaskbottom: "1001",
    pastetop: "1002",
    solderpastetop: "1002",
    pastebottom: "1003",
    solderpastebottom: "1003",
    courtyardtop: "2000",
    componentareatop: "2000",
    courtyardbottom: "2001",
    componentareabottom: "2001",
    assemblytop: "2002",
    assemblybottom: "2003",
  };
  const order = conductorLayers(board);
  if (order.length && (name === "top" || name === "begin")) return order[0];
  if (order.length && (name === "bottom" || name === "end")) {
    return order[order.length - 1];
  }
  const norm = (s: string | undefined) =>
    String(s || "")
      .replace(/[_ ]/g, "")
      .toLowerCase();
  const source = board
    .rows("layer")
    .find(
      (r) =>
        norm(r.cad_layer_name) === name || norm(r.logical_layer_name) === name,
    );
  const id = source?.layer_id ?? aliases[name];
  if (!id || !board.rows("layer").some((r) => r.layer_id === id)) {
    throw boardError(400, "unknown FPT layer: " + input);
  }
  return id;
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
