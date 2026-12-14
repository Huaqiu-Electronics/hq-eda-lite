import { createHash, randomUUID } from "node:crypto";
import { boardError, dbu, numberArg, BoardEdit, type Input, type Row } from "./boardEdit";
import { componentPadstacks, editComponentPadstacks } from "./componentPadstacks";
import { footprintViaId } from "./footprintVias";
import { attr, elements, parseFootprintXml, units } from "./footprintXml";
import { editComponent } from "./components";
import { copySymbolArtwork, hasSymbolArtwork } from "./instantiateSymbol";
import { componentView, isComponentLocked } from "./objectViews";

function target(board: BoardEdit, id: unknown) {
  if (typeof id !== "string" || !/^\d+$/.test(id)) throw boardError(400, "expected component id as a decimal string");
  const part = board.table("component_instance").lookup("id", id)[0];
  if (!part) throw boardError(404, "component not found: " + id);
  const symbol = board.table("symbol_def").lookup("id", part.symbol_def_id)[0];
  if (!symbol) throw boardError(409, "component footprint definition is missing");
  const definitions = board.children(symbol.id);
  const owned = board.children(id);
  const pins = board.rows("component_pin").filter(pin => owned.has(pin.id)).map(pin => {
    const def = board.table("symbol_pin_def").lookup("id", pin.symbol_pin_def_id)[0];
    if (!def || !definitions.has(def.id)) throw boardError(409, "component pin has no matching owned definition");
    return { pin, def };
  });
  if (new Set(pins.map(p => p.def.id)).size !== pins.length ||
      board.rows("symbol_pin_def").filter(r => definitions.has(r.id)).length !== pins.length) {
    throw boardError(409, "footprint definition and instance pins do not correspond one-to-one");
  }
  return { part, symbol, definitions, pins };
}

type Pin = ReturnType<typeof target>["pins"][number];

function pose(part: Row) {
  const radians = Number(part.angle_deg) * Math.PI / 180;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  const sign = Number(part.is_mirrored) ? -1 : 1;
  const ox = Number(part.x_mm), oy = Number(part.y_mm);
  return {
    local(pin: Row) {
      const dx = Number(pin.abs_x_mm) - ox, dy = Number(pin.abs_y_mm) - oy;
      return { x: Math.round(sign * (dx*cos + dy*sin)) / 1e6, y: Math.round(dy*cos - dx*sin) / 1e6 };
    },
    absolute(x: number, y: number) {
      return {
        abs_x_mm: String(dbu(ox / 1e6 + sign*x*cos - y*sin)),
        abs_y_mm: String(dbu(oy / 1e6 + sign*x*sin + y*cos)),
      };
    },
  };
}

type FootprintRevisionPayload = {
  component: ReturnType<typeof componentView>;
  symbol: {
    id: string;
    footprint_name: string;
    package_name: string;
    definition_key: string;
    raw_definition: string;
  };
  padstacks: ReturnType<typeof componentPadstacks>;
  pins: Array<{
    id: string;
    number: string;
    viaId: string | null;
    padstackId: string;
    netId: string;
    x: number;
    y: number;
    rotation: number;
  }>;
};

export function computeFootprintRevision(
  session: string,
  payload: FootprintRevisionPayload,
): string {
  const normalized = {
    component: payload.component,
    symbol: payload.symbol,
    padstacks: [...payload.padstacks]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((s) => ({
        ...s,
        geometries: [...s.geometries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      })),
    pins: [...payload.pins].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
  return createHash("sha256")
    .update(JSON.stringify([session, normalized]))
    .digest("hex");
}

function snapshotForFootprint(board: BoardEdit, id: unknown) {
  const state = target(board, id);
  const { part, symbol, pins } = state;
  const transform = pose(part);
  const payload: FootprintRevisionPayload = {
    component: componentView(part),
    symbol: {
      id: symbol.id,
      footprint_name: symbol.footprint_name || "",
      package_name: symbol.package_name || "",
      definition_key: symbol.definition_key || "",
      raw_definition: symbol.raw_definition || "",
    },
    padstacks: componentPadstacks(board, pins.map(p => p.def)),
    pins: pins.map(({ pin, def }) => ({
      id: pin.id,
      number: def.pin_number,
      viaId: footprintViaId(def) ?? null,
      padstackId: def.padstack_def_id,
      netId: pin.net_id,
      ...transform.local(pin),
      rotation: Number(def.rotation_deg),
    })),
  };
  return { state, payload };
}

export function readComponentFootprint(board: BoardEdit, id: unknown, session: string) {
  const { payload } = snapshotForFootprint(board, id);
  return {
    component: payload.component,
    revision: computeFootprintRevision(session, payload),
    padstacks: payload.padstacks,
    pins: payload.pins,
  };
}

// Update source XML when present, without regenerating unedited shapes, stack definitions or units.
function sourcePins(board: BoardEdit, symbol: Row, pins: Pin[]) {
  if (!symbol.raw_definition?.trim()) return;
  const root = parseFootprintXml(symbol.raw_definition);
  const scale = units(root, 1);
  const nodes = [...elements(root, "Pin"), ...elements(root, "Via")];
  const byKey = new Map<string, typeof nodes[number]>();
  const unnamedVias = nodes.filter(n => n.tagName === "Via" && !n.getAttribute("Id")?.trim());
  const unnamedMechPins: typeof nodes = [];
  for (const n of nodes) {
    const isVia = n.tagName === "Via";
    const label = n.getAttribute(isVia ? "Id" : "Number")?.trim() || "";
    if (isVia && !label) continue;
    const rawMech = (n.getAttribute("IsMechanical") ?? n.getAttribute("Mechanical") ?? "").trim().toLowerCase();
    if (!isVia && !label && (rawMech === "true" || rawMech === "1")) {
      unnamedMechPins.push(n);
      continue;
    }
    const key = (isVia ? "via:" : "pin:") + label;
    if (byKey.has(key)) throw boardError(409, "ambiguous source footprint pin: " + key);
    byKey.set(key, n);
  }
  if (nodes.length !== pins.length) throw boardError(409, "stored footprint XML and instance pin counts differ");
  let anonymousIndex = 0;
  const usedMech = new Set<typeof nodes[number]>();
  const byId = new Map<string, typeof nodes[number]>();
  const sortedPins = [...pins].sort((a, b) => BigInt(a.def.id) < BigInt(b.def.id) ? -1 : 1);
  for (const { pin, def } of sortedPins) {
    const via = footprintViaId(def);
    const unnamedMech = !via && Number(def.is_mechanical) !== 0 && !def.pin_number;
    if (unnamedMech) {
      const padstackName = (board.table("padstack_def").lookup("id", def.padstack_def_id)[0]?.padstack_name || "").trim();
      const defName = (def.pin_name || "").trim();
      const defX = Number(def.loc_x_mm);
      const defY = Number(def.loc_y_mm);
      const defRot = Number(def.rotation_deg);
      const matches = unnamedMechPins.filter((el) =>
        (el.getAttribute("Name") || "").trim() === defName &&
        (el.getAttribute("Padstack") || "").trim() === padstackName &&
        Math.abs(dbu(attr(el, "OriginX", 0) * scale) - defX) <= 1 &&
        Math.abs(dbu(attr(el, "OriginY", 0) * scale) - defY) <= 1 &&
        Math.abs(attr(el, "Rotation", 0) - defRot) <= 1e-6,
      );
      if (matches.length === 0) {
        throw boardError(409, "stored footprint XML does not match unnumbered mechanical pin");
      }
      if (matches.length > 1 || usedMech.has(matches[0])) {
        throw boardError(409, "ambiguous unnumbered mechanical pin in source footprint XML");
      }
      usedMech.add(matches[0]);
      byId.set(pin.id, matches[0]);
      continue;
    }
    const key = via ? "via:" + via : "pin:" + def.pin_number;
    const n = via ? (byKey.get(key) ?? unnamedVias[anonymousIndex++]) : byKey.get(key);
    if (!n) throw boardError(409, "stored footprint XML does not match pin: " + key);
    if (!via || byKey.has(key)) byKey.delete(key);
    if (via) n.setAttribute("Id", via);
    byId.set(pin.id, n);
  }
  return { root, byId, scale };
}

// Derive a new definition even for the last instance: the original remains available for later placement.
function writableSymbol(board: BoardEdit, { part, symbol, definitions, pins }: ReturnType<typeof target>) {
  const shared = board.rows("component_instance").some(r => r.id !== part.id && r.symbol_def_id === symbol.id);
  if (!shared && !hasSymbolArtwork(board, definitions) && hasSymbolArtwork(board, board.children(part.id))) {
    // Some native boards store all artwork on the last instance. Recover its local artwork
    // in a scratch copy before it stops being the prototype for the original definition.
    const local = new BoardEdit(board.serialize());
    const ownedInScratch = local.children(part.id);
    for (const tableName of ["line_figure", "area_figure", "graphic_object"]) {
      for (const row of local.rows(tableName)) {
        if (ownedInScratch.has(row.id)) row.is_locked = "0";
      }
    }
    editComponent(local, { action: "place", id: part.id, x: 0, y: 0, side: "top", angle: 0 });
    const root = board.table("object_node").lookup("object_id", symbol.id)[0];
    copySymbolArtwork(local, local.children(part.id), board, root.id, part.refdes, part.refdes);
  }
  const id = board.nextId("symbol_def", 1);
  const editedSymbol = board.table("symbol_def").add({ ...symbol, id, definition_key: "lite-" + randomUUID() });
  const owner = board.addNode(id);
  const artwork = copySymbolArtwork(board, definitions, board, owner);
  const clones = new Map<string, Row>();
  const ownedDefs = board
    .rows("symbol_pin_def")
    .filter((r) => definitions.has(r.id))
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  for (const def of ownedDefs) {
    const clone = board.table("symbol_pin_def").add({ ...def, id: board.nextId("symbol_pin_def", 3) });
    board.addNode(clone.id, owner);
    clones.set(def.id, clone);
  }
  if ([...definitions].some(id => !clones.has(id) && !artwork.has(id))) {
    throw boardError(409, "footprint has definition objects that cannot be copied");
  }
  for (const p of pins) {
    p.def = clones.get(p.def.id)!;
    p.pin.symbol_pin_def_id = p.def.id;
  }
  part.symbol_def_id = id;
  return editedSymbol;
}

export function editComponentFootprint(board: BoardEdit, args: Input, session: string) {
  if (board.rows("global").some(r => r.key === "DesignReadOnly" && r.value.trim() === "1")) {
    throw boardError(403, "board is DesignReadOnly");
  }
  const { state, payload } = snapshotForFootprint(board, args.id);
  const { part, symbol, pins } = state;
  if (isComponentLocked(part)) throw boardError(409, "component is locked: " + part.refdes);
  if (typeof args.revision !== "string" || !args.revision) throw boardError(400, "revision is required");
  if (args.revision !== computeFootprintRevision(session, payload)) {
    throw boardError(409, "stale footprint revision; read the target again");
  }
  const changes = args.changes === undefined ? [] : args.changes;
  const stackChanges = args.padstackChanges === undefined ? [] : args.padstackChanges;
  if (!Array.isArray(changes) || !Array.isArray(stackChanges) || !(changes.length + stackChanges.length)) {
    throw boardError(400, "expected pin changes or padstackChanges");
  }

  const nodes = board.table("object_node");
  const byId = new Map(pins.map(p => [p.pin.id, p]));
  const changed = new Set<string>();
  const numbers = new Set<string>();
  const viaIds = new Set<string>();
  for (const { def } of pins) {
    const via = footprintViaId(def);
    if (!via && Number(def.is_mechanical) !== 0 && !def.pin_number) continue;
    const keys = via ? viaIds : numbers;
    const key = via ?? def.pin_number;
    if (keys.has(key)) throw boardError(409, "ambiguous footprint pin: " + key);
    keys.add(key);
  }

  const xml = sourcePins(board, symbol, pins);
  const editedSymbol = writableSymbol(board, state);
  const transform = pose(part);
  const removed = new Set<string>();
  for (const change of changes) {
    if (!change || typeof change !== "object" || Array.isArray(change) ||
        Object.keys(change).some(k => !["id","x","y","rotation","number","remove"].includes(k))) {
      throw boardError(400, "invalid footprint pin change");
    }
    const entry = byId.get(change.id);
    if (!entry || changed.has(change.id)) throw boardError(400, "unknown or repeated target pin id");
    changed.add(change.id);
    const { pin, def } = entry;
    const number = change.number ?? def.pin_number;
    if (change.number !== undefined && (typeof change.number !== "string" || !number.trim() || number !== number.trim() || footprintViaId(def))) {
      throw boardError(400, "invalid electrical pin number");
    }
    const netNodes = def.pin_number ? board.rows("net_node").filter(n => n.refdes === part.refdes && n.pinNumber === def.pin_number) : [];
    if (change.remove || number !== def.pin_number) {
      const listed = def.pin_number && board.rows("netlist").some(r => r.comp_name === part.refdes && r.pin_num === def.pin_number);
      if (Number(pin.net_id) > 0 || netNodes.length || listed) throw boardError(409, "cannot remove or renumber a connected pin");
    }
    const element = xml?.byId.get(pin.id);
    if (change.remove !== undefined) {
      if (change.remove !== true || Object.keys(change).length !== 2) throw boardError(400, "remove must be true and stand alone");
      for (const [table, typeId, row] of [["component_pin", 11, pin], ["symbol_pin_def", 3, def]] as const) {
        if (board.children(row.id).size) throw boardError(409, "cannot delete a pin with owned children");
        board.recordMaxId(table, typeId, row.id);
        const node = nodes.lookup("object_id", row.id)[0];
        if (node) {
          board.recordMaxId("object_node", 18, node.id);
          nodes.remove(node);
        }
        board.table(table).remove(row);
      }
      element?.parentNode?.removeChild(element);
      removed.add(pin.id);
      continue;
    }
    if (Object.keys(change).length < 2) throw boardError(400, "empty pin change");
    const local = transform.local(pin);
    const x = change.x === undefined ? local.x : numberArg(change.x, "x");
    const y = change.y === undefined ? local.y : numberArg(change.y, "y");
    const rotation = change.rotation === undefined ? Number(def.rotation_deg) : numberArg(change.rotation, "rotation");
    if (Math.abs(rotation) > 1e6) throw boardError(400, "rotation out of range");
    if (change.x !== undefined || change.y !== undefined) {
      def.loc_x_mm = String(dbu(x));
      def.loc_y_mm = String(dbu(y));
      Object.assign(pin, transform.absolute(x, y));
      for (const node of netNodes) {
        node.xMm = String(Number(pin.abs_x_mm)/1e6);
        node.yMm = String(Number(pin.abs_y_mm)/1e6);
      }
    }
    if (def.pin_name === def.pin_number) def.pin_name = number;
    def.pin_number = number;
    def.rotation_deg = String(rotation);
    if (def.raw_pin_obj) {
      let raw;
      try { raw = JSON.parse(def.raw_pin_obj); } catch { throw boardError(409, "invalid stored pin metadata"); }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw boardError(409, "invalid stored pin metadata");
      Object.assign(raw, { number, offsetXMm: x, offsetYMm: y, rotationDeg: rotation });
      def.raw_pin_obj = JSON.stringify(raw);
    }
    if (xml && element) {
      element.setAttribute("OriginX", String(x/xml.scale));
      element.setAttribute("OriginY", String(y/xml.scale));
      element.setAttribute("Rotation", String(rotation));
      if (element.tagName === "Pin") {
        if (number && element.hasAttribute("Name") && element.getAttribute("Name") === element.getAttribute("Number")) {
          element.setAttribute("Name", number);
        }
        if (number) {
          element.setAttribute("Number", number);
        }
      }
    }
  }
  const kept = pins.filter(p => !removed.has(p.pin.id));
  const electrical = kept
    .filter(p => !footprintViaId(p.def) && !(Number(p.def.is_mechanical) !== 0 && !p.def.pin_number))
    .map(p => p.def.pin_number);
  if (new Set(electrical).size !== electrical.length) throw boardError(409, "duplicate footprint pin number");
  const padPin = kept.find(p => p.pin.id === args.pinId);
  if (args.pinId !== undefined && (!padPin || !stackChanges.length))
    throw boardError(400, "pinId must identify a retained pin for padstackChanges");
  if (stackChanges.length) {
    const split = padPin && kept.some(p => p !== padPin && p.def.padstack_def_id === padPin.def.padstack_def_id);
    editComponentPadstacks(board, padPin ? [padPin.def] : kept.map(p => p.def), stackChanges,
      xml?.root, split ? { element: xml?.byId.get(padPin.pin.id) } : undefined);
  }
  if (xml) editedSymbol.raw_definition = xml.root.toString();
  if (/^count=\d+$/.test(editedSymbol.pin_objs_raw)) editedSymbol.pin_objs_raw = "count=" + kept.length;
  return readComponentFootprint(board, part.id, session);
}
