import { BoardEdit, Row, boardError } from "./boardEdit";
import { conductorLayers, copperSpan } from "./layerSpan";

const ARTWORK_TABLES = [
  "graphic_path",
  "line_figure",
  "graphic_object",
  "area_figure",
  "graphic_label",
] as const;

const CHILD_SEGMENT_TABLES = [
  ["graphic_path_segment", "graphic_path_id"],
  ["line_figure_segment", "line_figure_id"],
  ["area_figure_contour", "area_figure_id"],
  ["area_figure_segment", "contour_id"],
  ["pad_geometry_contour", "pad_geometry_id"],
  ["pad_geometry_contour_segment", "contour_id"],
] as const;

export function hasSymbolArtwork(board: BoardEdit, owned: Set<string>) {
  return ARTWORK_TABLES.some(table => board.rows(table).some(row => owned.has(row.id)));
}

export function instantiateSymbol(
  board: BoardEdit,
  symbolId: string,
  ref: string,
): Row {
  const symbol = board.rows("symbol_def").find((r) => r.id === symbolId);
  if (!symbol) {
    throw boardError(404, "unknown symbol_def id: " + symbolId);
  }
  const definitions = board.children(symbol.id);
  const hasArtwork = hasSymbolArtwork(board, definitions);
  const prototype =
    !hasArtwork
      ? board
          .rows("component_instance")
          .find((r) => r.symbol_def_id === symbolId)
      : undefined;
  const source = prototype ? board.children(prototype.id) : definitions;
  const copper = conductorLayers(board);

  const instanceId = board.nextId("component_instance", 10);
  const baseRow: Row = prototype
    ? { ...prototype }
    : {
        x_mm: "0",
        y_mm: "0",
        angle_deg: "0",
        is_mirrored: "0",
        layer_id: copper[0] ?? "0",
      };
  const part = board.table("component_instance").add({
    ...baseRow,
    id: instanceId,
    refdes: ref,
    symbol_def_id: symbolId,
    package_name: symbol.package_name || symbol.footprint_name || "",
    placed_flag: "0",
    instance_name: "",
    highlight_flag: "0",
    custom_attr_raw: "",
  });
  const owner = board.addNode(instanceId);

  if (prototype) {
    for (const r of board
      .rows("component_pin")
      .filter((row) => source.has(row.id))) {
      const id = board.nextId("component_pin", 11);
      board.table("component_pin").add({ ...r, id, net_id: "0" });
      board.addNode(id, owner);
    }
  } else {
    const stacks = new Map(board.rows("padstack_def").map((r) => [r.id, r]));
    for (const pin of board
      .rows("symbol_pin_def")
      .filter((r) => definitions.has(r.id))) {
      const stack = stacks.get(pin.padstack_def_id);
      if (!stack) {
        throw boardError(400, "symbol pin references an unknown padstack");
      }
      const span = copperSpan(copper, stack.layer_from_id, stack.layer_to_id);
      const fromLayer =
        copper.includes(stack.layer_from_id) && copper.includes(stack.layer_to_id)
          ? span[0]
          : stack.layer_from_id;
      const toLayer =
        copper.includes(stack.layer_from_id) && copper.includes(stack.layer_to_id)
          ? span[span.length - 1]
          : stack.layer_to_id;
      const id = board.nextId("component_pin", 11);
      board.table("component_pin").add({
        id,
        symbol_pin_def_id: pin.id,
        net_id: "0",
        abs_x_mm: pin.loc_x_mm,
        abs_y_mm: pin.loc_y_mm,
        is_mechanical: pin.is_mechanical,
        layer_from_id: fromLayer,
        layer_to_id: toLayer,
      });
      board.addNode(id, owner);
    }
  }

  copySymbolArtwork(board, source, board, owner, ref, prototype?.refdes);
  return part;
}

export function copySymbolArtwork(
  sourceBoard: BoardEdit, source: Set<string>, board: BoardEdit, owner: string,
  ref?: string, prototypeRef?: string,
) {
  const ids = new Map<string, string>();
  const nodes = new Map<string, string>();
  function copy(table: string, r: Row, parent: string, fields: Row) {
    const id = board.nextId(table, Number(BigInt(r.id) >> 48n));
    board.table(table).add({ ...r, ...fields, id });
    ids.set(r.id, id);
    nodes.set(r.id, board.addNode(id, parent));
  }

  for (const table of ARTWORK_TABLES) {
    for (const r of sourceBoard.rows(table).filter((row) => source.has(row.id))) {
      const fields: Row = {};
      if (ref !== undefined && "is_locked" in r) fields.is_locked = "0";
      if (ref !== undefined && "is_highlighted" in r) fields.is_highlighted = "0";
      if (
        ref !== undefined && table === "graphic_label" &&
        (Number(r.is_designator) !== 0 ||
          (prototypeRef && r.text === prototypeRef))
      ) {
        fields.text = ref;
        if (prototypeRef && r.text === prototypeRef) fields.is_designator = "1";
      }
      const node = sourceBoard.table("object_node").lookup("object_id", r.id)[0];
      const parent = node && sourceBoard.table("object_node").lookup("id", node.parent_node_id)[0];
      copy(table, r, nodes.get(parent?.object_id) ?? owner, fields);
    }
  }

  for (const [table, key] of CHILD_SEGMENT_TABLES) {
    for (const r of sourceBoard.rows(table).filter((row) => ids.has(row[key]))) {
      const parentNode = nodes.get(r[key]);
      if (!parentNode) continue;
      copy(table, r, parentNode, { [key]: ids.get(r[key])! });
    }
  }
  return ids;
}
