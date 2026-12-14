import type { ProjectTables } from "../../orm";
import { boardError, type BoardEdit, type Input, type Row } from "./boardEdit";
import { conductorLayers, copperSpan } from "./layerSpan";

type QualifiedViaPadstack = {
  stack: Row;
  id: string;
  name: string;
  fromLayerId: string;
  toLayerId: string;
  fromLayer: number;
  toLayer: number;
  padDbu: number;
  drillDbu: number;
  blindBuried: boolean;
};

export function resolveQualifiedViaPadstacks(
  project: Pick<ProjectTables, "rows">,
): QualifiedViaPadstack[] {
  const copper = conductorLayers(project);
  const copperSet = new Set(copper);
  const nodes = project.rows("object_node");
  const objByNode = new Map(nodes.map((n) => [n.id, n.object_id]));
  const parentOf = new Map(
    nodes.map((n) => [n.object_id, objByNode.get(n.parent_node_id)]),
  );

  const copperPadsByStack = new Map<string, Row[]>();
  for (const g of project.rows("pad_geometry")) {
    if (Number(g.pad_use_type) !== 1 || !copperSet.has(g.layer_id)) continue;
    const stackId = parentOf.get(g.id);
    if (!stackId) continue;
    if (!copperPadsByStack.has(stackId)) copperPadsByStack.set(stackId, []);
    copperPadsByStack.get(stackId)!.push(g);
  }

  const drillsByStack = new Map<string, Row[]>();
  for (const d of project.rows("drill_geometry")) {
    const stackId = parentOf.get(d.id);
    if (!stackId) continue;
    if (!drillsByStack.has(stackId)) drillsByStack.set(stackId, []);
    drillsByStack.get(stackId)!.push(d);
  }

  const pinStacks = new Set(
    project
      .rows("symbol_pin_def")
      .map((r) => r.padstack_def_id)
      .filter(Boolean),
  );
  const usedViaIds = new Set(
    project
      .rows("via")
      .map((v) => v.padstackdef_id)
      .filter(Boolean),
  );
  const declaredViaNames = new Set<string>();
  for (const r of project.rows("designrule_via")) {
    if (Number(r.isvia) !== 0 && r.padstackname) {
      declaredViaNames.add(r.padstackname);
    }
  }
  for (const r of project.rows("designrule_bb_via")) {
    if (r.padstack_name) declaredViaNames.add(r.padstack_name);
  }
  for (const r of project.rows("constraint_net")) {
    if (r.defaultvia) declaredViaNames.add(r.defaultvia);
  }

  const out: QualifiedViaPadstack[] = [];
  for (const stack of project.rows("padstack_def")) {
    if (![1, 3].includes(Number(stack.drill_type))) continue;
    if (
      !copperSet.has(stack.layer_from_id) ||
      !copperSet.has(stack.layer_to_id) ||
      stack.layer_from_id === stack.layer_to_id
    ) {
      continue;
    }
    if (
      pinStacks.has(stack.id) &&
      !usedViaIds.has(stack.id) &&
      !declaredViaNames.has(stack.padstack_name)
    ) {
      continue;
    }

    const copperPads = copperPadsByStack.get(stack.id) || [];
    if (!copperPads.length) continue;
    let padDbu = 0;
    let validPads = true;
    for (const p of copperPads) {
      if (
        Number(p.geometry_type) !== 2 ||
        Number(p.offset_x_mm) !== 0 ||
        Number(p.offset_y_mm) !== 0
      ) {
        validPads = false;
        break;
      }
      const w = Number(p.width_mm);
      const h = Number(p.height_mm);
      if (w > 0 && h > 0 && w !== h) {
        validPads = false;
        break;
      }
      const d = Math.max(Number(p.diameter_mm), w, h);
      if (!(d > 0)) {
        validPads = false;
        break;
      }
      if (d > padDbu) padDbu = d;
    }
    if (!validPads || !(padDbu > 0)) continue;

    const drills = drillsByStack.get(stack.id) || [];
    const roundDrill = drills.find(
      (d) =>
        Number(d.diameter_mm) > 0 &&
        !/slot|oval/i.test(d.shape_name || "") &&
        !(Number(d.slot_width_mm) > 0 || Number(d.slot_height_mm) > 0),
    );
    if (!roundDrill) continue;

    const idxA = copper.indexOf(stack.layer_from_id);
    const idxB = copper.indexOf(stack.layer_to_id);
    const fromLayerId = idxA <= idxB ? stack.layer_from_id : stack.layer_to_id;
    const toLayerId = idxA <= idxB ? stack.layer_to_id : stack.layer_from_id;
    const span = copperSpan(copper, fromLayerId, toLayerId);

    out.push({
      stack,
      id: stack.id,
      name: stack.padstack_name,
      fromLayerId,
      toLayerId,
      fromLayer: Number(fromLayerId),
      toLayer: Number(toLayerId),
      padDbu,
      drillDbu: Number(roundDrill.diameter_mm),
      blindBuried: span.length < copper.length,
    });
  }
  return out;
}

export function resolvePadstackForAdd(
  board: BoardEdit,
  net: Row,
  args: Input,
): QualifiedViaPadstack {
  if (
    args.padstackId !== undefined &&
    (typeof args.padstackId !== "string" || !args.padstackId.trim())
  ) {
    throw boardError(400, "padstackId must be a non-empty string");
  }
  if (
    args.padstack !== undefined &&
    (typeof args.padstack !== "string" || !args.padstack.trim())
  ) {
    throw boardError(400, "padstack must be a non-empty string");
  }

  let qualified = resolveQualifiedViaPadstacks(board);
  const padstackId =
    typeof args.padstackId === "string" ? args.padstackId.trim() : undefined;
  const padstackName =
    typeof args.padstack === "string" ? args.padstack.trim() : undefined;

  if (padstackId !== undefined || padstackName !== undefined) {
    const matches = qualified.filter(
      (q) =>
        (padstackId === undefined || q.id === padstackId) &&
        (padstackName === undefined || q.name === padstackName),
    );
    if (matches.length !== 1) {
      throw boardError(
        400,
        "unknown, invalid, or ambiguous via padstack; check /api/pcb/metadata",
      );
    }
    return matches[0];
  }

  // Priority 1: configured net default via
  const netDefault = String(net.defaultvia || "").trim();
  if (netDefault) {
    const matches = qualified.filter(
      (q) => q.name === netDefault || q.id === netDefault,
    );
    if (matches.length !== 1) {
      throw boardError(
        400,
        "net default via padstack is invalid or ambiguous; specify padstackId from /api/pcb/metadata",
      );
    }
    return matches[0];
  }

  // A local via resize should not change the default for future placements.
  const shared = qualified.filter(q => !/^lite_via_\d+$/.test(q.stack.definition_key));
  if (shared.length) qualified = shared;

  // Priority 2: unique qualified padstack already used on this net
  const byId = new Map(qualified.map((q) => [q.id, q]));
  const usedOnNet = new Set<string>();
  for (const v of board.rows("via")) {
    if (v.net_id === net.id && byId.has(v.padstackdef_id)) {
      usedOnNet.add(v.padstackdef_id);
    }
  }
  if (usedOnNet.size === 1) {
    return byId.get([...usedOnNet][0])!;
  }
  if (usedOnNet.size > 1) {
    throw boardError(
      400,
      "multiple via padstacks used on net; specify padstackId from /api/pcb/metadata",
    );
  }

  // Priority 3: unique qualified padstack on the board
  if (qualified.length === 1) {
    return qualified[0];
  }
  throw boardError(
    400,
    qualified.length > 1
      ? "multiple via padstacks available; specify padstackId from /api/pcb/metadata"
      : "no qualified via padstack found on board",
  );
}
