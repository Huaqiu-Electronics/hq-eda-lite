import { randomUUID } from "node:crypto";
import type { Element } from "@xmldom/xmldom";
import { BoardEdit, boardError, dbu, numberArg, type Row } from "./boardEdit";
import {
  directChildren,
  elements,
  parseFootprintXml,
  units,
} from "./footprintXml";
import {
  checkedOutline,
  replaceStoredOutline,
  storedOutline,
  writePadOutline,
} from "./padOutline";
import { conductorLayers } from "./layerSpan";
import { normalizePadShape } from "./pinGeometry";

function stackRows(board: BoardEdit, id: string) {
  const stack = board.table("padstack_def").lookup("id", id)[0];
  if (!stack) throw boardError(409, "missing component padstack: " + id);
  const owned = board.children(id);
  const padTable = board.table("pad_geometry"),
    drillTable = board.table("drill_geometry");
  const pads: Row[] = [],
    drills: Row[] = [];
  for (const child of owned) {
    const pad = padTable.lookup("id", child)[0],
      drill = drillTable.lookup("id", child)[0];
    if (pad) pads.push(pad);
    if (drill) drills.push(drill);
  }
  return { stack, owned, pads, drills };
}

function shapeOf(g: Row) {
  return normalizePadShape(g.shape_class, Number(g.geometry_type), "unknown");
}

export function componentPadstacks(board: BoardEdit, defs: Row[]) {
  return [...new Set(defs.map((d) => d.padstack_def_id))].map((id) => {
    const { stack, pads } = stackRows(board, id);
    return {
      id,
      name: stack.padstack_name,
      geometries: pads.map((g) => ({
        id: g.id,
        layerId: g.layer_id,
        use: g.pad_use_type,
        shape: shapeOf(g),
        widthMm: (Number(g.width_mm) || Number(g.diameter_mm)) / 1e6,
        heightMm: (Number(g.height_mm) || Number(g.diameter_mm)) / 1e6,
        outline: storedOutline(g)?.map((p) => ({ x: p.x / 1e6, y: p.y / 1e6 })),
      })),
    };
  });
}

// An Internal element can represent several physical layers. Expand it before an edit to just one layer.
function expandInternalLayers(
  board: BoardEdit,
  stack: Element,
): Map<string, string> {
  const internal = elements(stack, "DesignLayer").filter(
    (el) =>
      (el.getAttribute("Name") || el.getAttribute("Usage"))
        ?.trim()
        .toLowerCase() === "internal",
  );
  if (internal.length !== 1)
    throw boardError(409, "ambiguous internal layer in source padstack");
  const names = new Map<string, string>();
  for (const lid of conductorLayers(board).slice(1, -1)) {
    const layer = board.rows("layer").find((r) => r.layer_id === lid);
    const name = layer?.cad_layer_name || layer?.logical_layer_name;
    if (!name)
      throw boardError(409, "internal copper layer has no source name");
    const copy = internal[0].cloneNode(true) as Element;
    copy.setAttribute("Name", name);
    internal[0].parentNode!.insertBefore(copy, internal[0]);
    names.set(lid, name);
  }
  internal[0].parentNode!.removeChild(internal[0]);
  return names;
}

function sourcePad(stack: Element, g: Row) {
  const matches = [
    ...elements(stack, "DesignLayer"),
    ...elements(stack, "MaskLayer"),
  ].filter(
    (el) =>
      (el.getAttribute("Name") || el.getAttribute("Usage"))?.trim() ===
      g.layer_scope,
  );
  if (matches.length !== 1) throw boardError(409, "ambiguous source pad layer");
  const pads = directChildren(matches[0]).filter((p) =>
    ["RegularPad", "Pad"].includes(p.tagName),
  );
  if (pads.length !== 1) throw boardError(409, "ambiguous source regular pad");
  return pads[0];
}

type Change = {
  geometryId: string;
  widthMm?: number;
  heightMm?: number;
  outline?: unknown;
};

function editGeometry(
  g: Row,
  change: Change,
  pad: Element | undefined,
  scale: number,
) {
  const shape = shapeOf(g);
  if (g.pad_use_type !== "1" || g.layer_id === "-1")
    throw boardError(400, "expected a regular pad on a physical layer");
  if (change.outline !== undefined) {
    if (
      !["polygon", "shapesymbol", "shape_symbol"].includes(shape) ||
      change.widthMm !== undefined ||
      change.heightMm !== undefined
    ) {
      throw boardError(
        400,
        "outline applies only to an existing polygon, without dimensions",
      );
    }
    const pts = checkedOutline(change.outline);
    replaceStoredOutline(g, pts);
    if (pad) writePadOutline(pad, scale, pts);
  } else {
    if (change.widthMm === undefined && change.heightMm === undefined)
      throw boardError(400, "expected pad dimensions or outline");
    if (
      ![
        "circle",
        "rect",
        "rectangle",
        "square",
        "oval",
        "oblong",
        "rounded_rectangle",
      ].includes(shape) ||
      g.raw_geom_json?.trim()
    ) {
      throw boardError(400, "unsupported pad geometry for resizing: " + shape);
    }
    const width =
      change.widthMm === undefined
        ? Number(g.width_mm) || Number(g.diameter_mm)
        : dbu(numberArg(change.widthMm, "widthMm"));
    const height =
      change.heightMm === undefined
        ? Number(g.height_mm) || Number(g.diameter_mm)
        : dbu(numberArg(change.heightMm, "heightMm"));
    const square =
      shape === "square" ||
      pad?.getAttribute("Geometry")?.toLowerCase() === "square";
    if (
      Math.min(width, height) <= 0 ||
      ((shape === "circle" || square) && width !== height) ||
      Number(g.corner_radius_mm) * 2 > Math.min(width, height)
    )
      throw boardError(400, "invalid pad dimensions");
    g.width_mm = String(width);
    g.height_mm = String(height);
    if (shape === "circle") g.diameter_mm = String(width);
    if (pad) {
      if (shape === "circle")
        pad.setAttribute("Diameter", String(width / 1e6 / scale));
      if (shape !== "circle" || pad.hasAttribute("Width"))
        pad.setAttribute("Width", String(width / 1e6 / scale));
      if (shape !== "circle" || pad.hasAttribute("Height"))
        pad.setAttribute("Height", String(height / 1e6 / scale));
    }
  }
  if (pad) g.raw_vx_item = pad.toString();
}

export function editComponentPadstacks(
  board: BoardEdit,
  defs: Row[],
  changes: unknown[],
  root?: Element,
  split?: { element?: Element },
) {
  const used = new Set(defs.map((def) => def.padstack_def_id));
  const groups = new Map<string, Map<string, Change>>();
  for (const c of changes) {
    if (
      !c ||
      typeof c !== "object" ||
      !("padstackId" in c) ||
      typeof c.padstackId !== "string" ||
      !used.has(c.padstackId) ||
      !("geometryId" in c) ||
      typeof c.geometryId !== "string" ||
      Object.keys(c).some(
        (k) =>
          ![
            "padstackId",
            "geometryId",
            "widthMm",
            "heightMm",
            "outline",
          ].includes(k),
      )
    ) {
      throw boardError(400, "expected an owned padstack and geometry ID");
    }
    if (!groups.has(c.padstackId)) groups.set(c.padstackId, new Map());
    const edits = groups.get(c.padstackId)!;
    if (edits.has(c.geometryId))
      throw boardError(400, "duplicate pad geometry change");
    edits.set(c.geometryId, c as Change);
  }
  for (const [id, edits] of groups) {
    const { stack, owned, pads, drills } = stackRows(board, id);
    if (
      owned.size !== pads.length + drills.length ||
      [...edits.keys()].some((key) => !pads.some((p) => p.id === key))
    ) {
      throw boardError(409, "padstack contains unknown geometry or ownership");
    }
    const source =
      root ||
      (stack.raw_definition?.trim()
        ? parseFootprintXml(
            "<Footprint>" + stack.raw_definition + "</Footprint>",
          )
        : undefined);
    const matches =
      source &&
      elements(source, "Padstack").filter(
        (el) => el.getAttribute("Name")?.trim() === stack.padstack_name,
      );
    if (matches && matches.length !== 1)
      throw boardError(409, "cannot identify source padstack");
    let xml = matches?.[0];
    const scale = xml ? units(xml, root ? units(root) : 1) : 1;
    const newId = board.nextId("padstack_def", 2);
    const clone = board
      .table("padstack_def")
      .add({ ...stack, id: newId, definition_key: "lite-" + randomUUID() });
    if (split) {
      const name = stack.padstack_name + "_" + newId;
      if (source && elements(source, "Padstack").some(el => el.getAttribute("Name") === name))
        throw boardError(409, "derived padstack name already exists");
      clone.padstack_name = name;
      if (xml) {
        const copy = xml.cloneNode(true) as Element;
        xml.parentNode!.appendChild(copy);
        copy.setAttribute("Name", name);
        split.element?.setAttribute("Padstack", name);
        xml = copy;
      }
    }
    const owner = board.addNode(newId);
    const editsInternal = pads.some(
      (g) => edits.has(g.id) && g.layer_scope.toLowerCase() === "internal",
    );
    const expanded =
      xml && editsInternal && conductorLayers(board).length > 3
        ? expandInternalLayers(board, xml)
        : undefined;
    let primary: Row | undefined;
    for (const original of pads) {
      const geometryId = board.nextId("pad_geometry", 5);
      const g = board
        .table("pad_geometry")
        .add({ ...original, id: geometryId });
      board.addNode(geometryId, owner);
      const change = edits.get(original.id);
      if (expanded && g.layer_scope.toLowerCase() === "internal") {
        const mapped = expanded.get(g.layer_id);
        if (mapped) g.layer_scope = mapped;
      }
      if (!change) continue;
      if (g.raw_vx_item && !xml)
        throw boardError(409, "source padstack is missing for stored geometry");
      editGeometry(g, change, xml && sourcePad(xml, g), scale);
      if (g.layer_id === stack.layer_from_id && g.pad_use_type === "1")
        primary = g;
    }
    for (const drill of drills) {
      const drillId = board.nextId("drill_geometry", 4);
      board.table("drill_geometry").add({ ...drill, id: drillId });
      board.addNode(drillId, owner);
    }
    if (xml) clone.raw_definition = xml.toString();
    for (const def of defs.filter((d) => d.padstack_def_id === id)) {
      def.padstack_def_id = newId;
      if (primary && def.raw_pin_obj) {
        let raw;
        try {
          raw = JSON.parse(def.raw_pin_obj);
        } catch {
          throw boardError(409, "invalid stored pin metadata");
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
          throw boardError(409, "invalid stored pin metadata");
        raw.widthMm = Number(primary.width_mm) / 1e6;
        raw.heightMm = Number(primary.height_mm) / 1e6;
        def.raw_pin_obj = JSON.stringify(raw);
      }
    }
  }
}
