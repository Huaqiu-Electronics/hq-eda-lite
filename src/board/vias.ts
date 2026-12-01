import {
  BoardEdit,
  Input,
  Row,
  boardError,
  dbu,
  numberArg,
  targetPosition,
} from "./boardEdit";
import {
  buildTraceParentLookup,
  copperClearance,
  createDefinedNetHelper,
  DEFAULT_TRACK_CLEARANCE_MM,
} from "./copperClearance";
import { conductorLayers, copperSpan } from "./layerSpan";
import { viaDrillDiameters, viaPadDiametersByLayer, viaView } from "./objectViews";
import { pinGeometry } from "./pinGeometry";
import {
  AffectedTrackSummary,
  Point,
  distPointToPad,
  distPointToTraceSegment,
  ends,
  parseNetIdFromJson,
  replaceSegment,
  routeSegments,
} from "./trackGeometry";

type ProjectLike = { rows(name: string): Row[] };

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

function resolveQualifiedViaPadstacks(
  project: ProjectLike,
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

export function listBoardMetadata(project: ProjectLike) {
  const nets = project.rows("constraint_net").map((r) => ({
    id: r.id,
    name: r.netname,
  }));
  const viaPadstacks = resolveQualifiedViaPadstacks(project).map((q) => ({
    id: q.id,
    name: q.name,
    fromLayer: q.fromLayer,
    toLayer: q.toLayer,
    padDiameter: q.padDbu / 1e6,
    drillDiameter: q.drillDbu / 1e6,
    blindBuried: q.blindBuried,
  }));
  const symbolSet = new Set(project.rows("symbol_def").map((r) => r.id));
  const nodes = project.rows("object_node");
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const nodeByObj = new Map(nodes.map((n) => [n.object_id, n]));
  const pinCountBySymbol = new Map<string, number>();
  for (const pinDef of project.rows("symbol_pin_def")) {
    let cur = nodeByObj.get(pinDef.id);
    const visited = new Set<string>();
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      const parent = nodeById.get(cur.parent_node_id);
      if (!parent) break;
      if (symbolSet.has(parent.object_id)) {
        pinCountBySymbol.set(
          parent.object_id,
          (pinCountBySymbol.get(parent.object_id) ?? 0) + 1,
        );
        break;
      }
      cur = parent;
    }
  }
  const symbols = project.rows("symbol_def").map((r) => ({
    id: r.id,
    name: r.footprint_name || r.package_name || "",
    packageName: r.package_name || r.footprint_name || "",
    pinCount: pinCountBySymbol.get(r.id) ?? 0,
  }));
  return { nets, viaPadstacks, symbols };
}

export function viaPadRadiusDbu(via: Row, stackPadDbu?: number): number {
  if (stackPadDbu && stackPadDbu > 0) return stackPadDbu / 2;
  const bw = Math.abs(Number(via.bbox_max_x) - Number(via.bbox_min_x));
  const bh = Math.abs(Number(via.bbox_max_y) - Number(via.bbox_min_y));
  const d = Math.max(bw, bh);
  return d > 0 ? d / 2 : 0;
}

export function createViaLayerRadiusLookup(board: BoardEdit) {
  const stackMap = new Map(
    resolveQualifiedViaPadstacks(board).map((q) => [q.id, q.padDbu]),
  );
  const viaLayerPads = viaPadDiametersByLayer(board);
  return {
    stackMap,
    baseRadius(v: Row): number {
      return viaPadRadiusDbu(v, stackMap.get(v.padstackdef_id));
    },
    layerRadius(v: Row, lid: string): number {
      const d = viaLayerPads.get(v.padstackdef_id)?.get(lid);
      return d && d > 0
        ? d / 2
        : viaPadRadiusDbu(v, stackMap.get(v.padstackdef_id));
    },
  };
}

export type DetachedTrackSummary = {
  pathId: string;
  layer: number;
  segmentIds: string[];
  endpoint: [number, number];
};

function checkViaNonTraceConnections(
  board: BoardEdit,
  via: Row,
  copper: string[],
  spanLayers: Set<string>,
  vx: number,
  vy: number,
  netId: string,
  isKnownNet: (id: string) => boolean,
  radiusLookup: ReturnType<typeof createViaLayerRadiusLookup>,
): string | null {
  const pins = pinGeometry(board);
  for (const pin of board.rows("component_pin")) {
    const pinNet = String(pin.net_id || "").trim();
    if (isKnownNet(pinNet) && pinNet !== netId) continue;
    const { pads, hole } = pins.projectPin(pin);
    const pinLayers = copperSpan(copper, pin.layer_from_id, pin.layer_to_id);
    const sharedPinLayers = pinLayers.filter((lid) => spanLayers.has(lid));
    if (sharedPinLayers.length) {
      const maxR = Math.max(
        ...sharedPinLayers.map((lid) => radiusLookup.layerRadius(via, lid)),
      );
      if (
        Math.hypot(vx - Number(pin.abs_x_mm), vy - Number(pin.abs_y_mm)) <=
        maxR + Math.max(0, hole / 2)
      ) {
        return (
          "via is connected to " +
          (isKnownNet(pinNet) ? "same-net" : "unknown-net") +
          " component pin"
        );
      }
    }
    for (const p of pads) {
      const lid = String(p.layer);
      if (!spanLayers.has(lid)) continue;
      const dist = distPointToPad(vx, vy, p);
      if (dist <= radiusLookup.layerRadius(via, lid)) {
        return (
          "via overlaps " +
          (isKnownNet(pinNet) ? "same-net" : "unknown-net") +
          " component pad on layer " +
          p.layer
        );
      }
    }
  }

  for (const pour of board.rows("copper_pour")) {
    if (!spanLayers.has(pour.layer_id)) continue;
    const pourNet =
      (pour.net_id && pour.net_id !== "0" ? pour.net_id : "") ||
      parseNetIdFromJson(pour.raw_geom_json);
    if (isKnownNet(pourNet) && pourNet !== netId) continue;
    const minX = Number(pour.min_x);
    const minY = Number(pour.min_y);
    const maxX = Number(pour.max_x);
    const maxY = Number(pour.max_y);
    if (!(maxX > minX && maxY > minY)) {
      return "cannot verify copper pour clearance on layer " + pour.layer_id;
    }
    const pourVr = radiusLookup.layerRadius(via, pour.layer_id);
    if (
      vx + pourVr >= minX &&
      vx - pourVr <= maxX &&
      vy + pourVr >= minY &&
      vy - pourVr <= maxY
    ) {
      return "via overlaps copper pour on layer " + pour.layer_id;
    }
  }

  for (const other of board.rows("via")) {
    if (other.id === via.id) continue;
    const otherNet = String(other.net_id || "").trim();
    if (isKnownNet(otherNet) && otherNet !== netId) continue;
    const otherSpan = copperSpan(copper, other.layer_from_id, other.layer_to_id);
    const shared = otherSpan.filter((lid) => spanLayers.has(lid));
    if (!shared.length) continue;
    const maxSumR = Math.max(
      ...shared.map(
        (lid) =>
          radiusLookup.layerRadius(via, lid) +
          radiusLookup.layerRadius(other, lid),
      ),
    );
    if (Math.hypot(vx - Number(other.x_mm), vy - Number(other.y_mm)) <= maxSumR) {
      return (
        "via overlaps " +
        (isKnownNet(otherNet) ? "same-net" : "unknown-net") +
        " via " +
        other.id
      );
    }
  }

  return null;
}

export function findViaConnectionReason(
  board: BoardEdit,
  via: Row,
): string | null {
  const copper = conductorLayers(board);
  if (!copper.includes(via.layer_from_id) || !copper.includes(via.layer_to_id)) {
    return "cannot determine via copper layer span";
  }
  const span = copperSpan(copper, via.layer_from_id, via.layer_to_id);
  const spanLayers = new Set(span);
  const vx = Number(via.x_mm);
  const vy = Number(via.y_mm);
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) {
    return "cannot determine via coordinates";
  }

  const radiusLookup = createViaLayerRadiusLookup(board);
  const { isKnownNet } = createDefinedNetHelper(board);
  const netId = String(via.net_id || "").trim();
  if (!isKnownNet(netId)) {
    return "via net is unknown or undefined; cannot determine connectivity";
  }

  // 1. Check same-net (or unknown-net) trace segments inside the via's copper span
  const { parentObjOf, routesById } = buildTraceParentLookup(board);
  for (const seg of board.rows("trace_segment")) {
    const routeId = parentObjOf.get(seg.id);
    const route = routeId ? routesById.get(routeId) : undefined;
    const segNet =
      (route?.net_id && route.net_id !== "0" ? route.net_id : "") ||
      parseNetIdFromJson(seg.raw_geom_json);
    if (isKnownNet(segNet) && segNet !== netId) continue;
    const segLayer = seg.layer_id || route?.layer_id || "";
    if (!spanLayers.has(segLayer)) continue;

    const segW = Number(seg.width_mm) || Number(route?.width_mm) || 0;
    const tol = radiusLookup.layerRadius(via, segLayer) + Math.max(0, segW / 2);
    const st = Number(seg.segment_type || 1);
    const dist = distPointToTraceSegment(vx, vy, seg);
    if (dist === null) {
      if (st === 3) {
        return "cannot determine connection for elliptic trace segment on layer " + segLayer;
      }
      return "cannot determine connection for trace segment type " + st;
    }
    if (dist <= tol) {
      return (
        "via is connected to " +
        (isKnownNet(segNet) ? "same-net" : "unknown-net") +
        " trace on layer " +
        segLayer
      );
    }
  }

  // 2-4. Check same-net / unknown-net pins, copper pours, and overlapping vias
  return checkViaNonTraceConnections(
    board,
    via,
    copper,
    spanLayers,
    vx,
    vy,
    netId,
    isKnownNet,
    radiusLookup,
  );
}

export function moveConnectedVia(
  board: BoardEdit,
  via: Row,
  x: number,
  y: number,
  changed?: Map<Row, Row>,
): AffectedTrackSummary[] {
  if (Number(via.is_locked) || Number(via.is_fixed)) {
    throw boardError(409, "via is locked or fixed");
  }
  const copper = conductorLayers(board);
  if (!copper.includes(via.layer_from_id) || !copper.includes(via.layer_to_id)) {
    throw boardError(409, "cannot determine via copper layer span");
  }
  const spanLayers = new Set(
    copperSpan(copper, via.layer_from_id, via.layer_to_id),
  );
  const ox = Number(via.x_mm);
  const oy = Number(via.y_mm);
  if (!Number.isFinite(ox) || !Number.isFinite(oy)) {
    throw boardError(400, "existing via coordinates must be finite");
  }
  const { isKnownNet } = createDefinedNetHelper(board);
  const netId = String(via.net_id || "").trim();
  if (!isKnownNet(netId)) {
    throw boardError(
      409,
      "via net is unknown or undefined; cannot determine connectivity",
    );
  }

  const radiusLookup = createViaLayerRadiusLookup(board);
  const nonTraceReason = checkViaNonTraceConnections(
    board,
    via,
    copper,
    spanLayers,
    ox,
    oy,
    netId,
    isKnownNet,
    radiusLookup,
  );
  if (nonTraceReason) {
    throw boardError(409, nonTraceReason + "; cannot auto-reroute");
  }

  const { parentObjOf, routesById } = buildTraceParentLookup(board);
  const attached: Array<{
    route: Row;
    seg: Row;
    first: boolean;
    anchor: Point;
  }> = [];

  for (const seg of board.rows("trace_segment")) {
    const routeId = parentObjOf.get(seg.id);
    const route = routeId ? routesById.get(routeId) : undefined;
    const segNet =
      (route?.net_id && route.net_id !== "0" ? route.net_id : "") ||
      parseNetIdFromJson(seg.raw_geom_json);
    if (isKnownNet(segNet) && segNet !== netId) continue;
    const segLayer = seg.layer_id || route?.layer_id || "";
    if (!spanLayers.has(segLayer)) continue;

    const segW = Number(seg.width_mm) || Number(route?.width_mm) || 0;
    const tol = radiusLookup.layerRadius(via, segLayer) + Math.max(0, segW / 2);
    const dist = distPointToTraceSegment(ox, oy, seg);
    if (dist === null) {
      throw boardError(
        409,
        "cannot determine connection for curved trace segment on layer " +
          segLayer,
      );
    }
    if (dist > tol) continue;

    if (!isKnownNet(segNet)) {
      throw boardError(409, "connected unknown-net trace cannot be rerouted");
    }
    if (!route) {
      throw boardError(409, "connected orphaned trace cannot be rerouted");
    }
    if (
      Number(route.is_fixed) ||
      Number(route.is_locked) ||
      Number(route.is_read_only)
    ) {
      throw boardError(409, "connected track is locked");
    }
    if (Number(seg.segment_type || 1) !== 1) {
      throw boardError(409, "connected curved trace cannot be rerouted");
    }
    const [a, b] = ends(seg);
    const first = a.x === ox && a.y === oy;
    const last = b.x === ox && b.y === oy;
    if ((!first && !last) || (first && last)) {
      throw boardError(
        409,
        "connected trace does not terminate cleanly at via center; cannot auto-reroute",
      );
    }
    const anchor = first ? b : a;
    if (x === anchor.x && y === anchor.y) {
      throw boardError(
        409,
        "moving via onto connected segment endpoint would collapse trace",
      );
    }
    attached.push({ route, seg, first, anchor });
  }

  const affectedMap = new Map<
    string,
    { route: Row; addedSegmentIds: string[] }
  >();
  if (x !== ox || y !== oy) {
    for (const item of attached) {
      const { route, seg, first, anchor } = item;
      const dx = x - anchor.x;
      const dy = y - anchor.y;
      const diagonal = Math.min(Math.abs(dx), Math.abs(dy));
      const points: Point[] = [anchor];
      if (diagonal > 0 && Math.abs(dx) !== Math.abs(dy)) {
        points.push({
          x: anchor.x + Math.sign(dx) * diagonal,
          y: anchor.y + Math.sign(dy) * diagonal,
        });
      }
      points.push({ x, y });
      const legs = replaceSegment(
        board,
        route,
        seg,
        first ? points.reverse() : points,
      );
      for (const leg of legs) {
        changed?.set(leg, route);
      }
      let entry = affectedMap.get(route.id);
      if (!entry) {
        entry = { route, addedSegmentIds: [] };
        affectedMap.set(route.id, entry);
      }
      for (const leg of legs.slice(1)) {
        entry.addedSegmentIds.push(leg.id);
      }
    }

    const hasBbox =
      Number(via.bbox_max_x) > Number(via.bbox_min_x) &&
      Number(via.bbox_max_y) > Number(via.bbox_min_y);
    if (hasBbox) {
      for (const k of ["bbox_min_x", "bbox_max_x"]) {
        via[k] = String(Number(via[k]) + x - ox);
      }
      for (const k of ["bbox_min_y", "bbox_max_y"]) {
        via[k] = String(Number(via[k]) + y - oy);
      }
    } else {
      const half = Math.round(radiusLookup.baseRadius(via));
      via.bbox_min_x = String(x - half);
      via.bbox_max_x = String(x + half);
      via.bbox_min_y = String(y - half);
      via.bbox_max_y = String(y + half);
    }
    via.x_mm = String(x);
    via.y_mm = String(y);
  }

  return Array.from(affectedMap.values()).map(({ route, addedSegmentIds }) => ({
    pathId: route.id,
    layer: Number(route.layer_id || 0),
    segmentIds: routeSegments(board, route).map((s) => s.id),
    addedSegmentIds,
    start: [Number(route.x1_mm) / 1e6, Number(route.y1_mm) / 1e6],
    end: [Number(route.x2_mm) / 1e6, Number(route.y2_mm) / 1e6],
  }));
}

function collectConnectedDetachedTracks(
  board: BoardEdit,
  via: Row,
): DetachedTrackSummary[] {
  const copper = conductorLayers(board);
  if (!copper.includes(via.layer_from_id) || !copper.includes(via.layer_to_id)) {
    throw boardError(409, "cannot determine via copper layer span");
  }
  const spanLayers = new Set(
    copperSpan(copper, via.layer_from_id, via.layer_to_id),
  );
  const vx = Number(via.x_mm);
  const vy = Number(via.y_mm);
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) {
    throw boardError(400, "existing via coordinates must be finite");
  }
  const { isKnownNet } = createDefinedNetHelper(board);
  const netId = String(via.net_id || "").trim();
  if (!isKnownNet(netId)) {
    throw boardError(
      409,
      "via net is unknown or undefined; cannot determine connectivity",
    );
  }
  const radiusLookup = createViaLayerRadiusLookup(board);
  const { parentObjOf, routesById } = buildTraceParentLookup(board);
  const detached = new Map<string, Row>();
  for (const seg of board.rows("trace_segment")) {
    const routeId = parentObjOf.get(seg.id);
    const route = routeId ? routesById.get(routeId) : undefined;
    const segNet =
      (route?.net_id && route.net_id !== "0" ? route.net_id : "") ||
      parseNetIdFromJson(seg.raw_geom_json);
    if (isKnownNet(segNet) && segNet !== netId) continue;
    const segLayer = seg.layer_id || route?.layer_id || "";
    if (!spanLayers.has(segLayer)) continue;

    const segW = Number(seg.width_mm) || Number(route?.width_mm) || 0;
    const tol = radiusLookup.layerRadius(via, segLayer) + Math.max(0, segW / 2);
    const dist = distPointToTraceSegment(vx, vy, seg);
    if ((dist === null || dist <= tol) && route && isKnownNet(segNet)) {
      detached.set(route.id, route);
    }
  }
  const endpoint: [number, number] = [vx / 1e6, vy / 1e6];
  return Array.from(detached.values()).map((route) => ({
    pathId: route.id,
    layer: Number(route.layer_id || 0),
    segmentIds: routeSegments(board, route).map((s) => s.id),
    endpoint,
  }));
}

function resolvePadstackForAdd(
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

  const qualified = resolveQualifiedViaPadstacks(board);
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

export function addVia(board: BoardEdit, args: Input) {
  if (args.dx !== undefined || args.dy !== undefined) {
    throw boardError(400, "via add requires absolute x and y");
  }
  if (args.x === undefined || args.y === undefined) {
    throw boardError(400, "via add requires x and y");
  }
  const x = dbu(numberArg(args.x, "x"));
  const y = dbu(numberArg(args.y, "y"));

  if (
    args.netId !== undefined &&
    (typeof args.netId !== "string" || !args.netId.trim())
  ) {
    throw boardError(400, "netId must be a non-empty string");
  }
  if (
    args.net !== undefined &&
    (typeof args.net !== "string" || !args.net.trim())
  ) {
    throw boardError(400, "net must be a non-empty string");
  }
  if (args.netId === undefined && args.net === undefined) {
    throw boardError(400, "via net or netId is required");
  }
  const netId = typeof args.netId === "string" ? args.netId.trim() : undefined;
  const netName = typeof args.net === "string" ? args.net.trim() : undefined;
  const netMatches = board
    .rows("constraint_net")
    .filter(
      (r) =>
        (netId === undefined || r.id === netId) &&
        (netName === undefined || r.netname === netName),
    );
  if (netMatches.length !== 1) {
    throw boardError(400, "unknown or inconsistent via net");
  }
  const net = netMatches[0];

  const chosen = resolvePadstackForAdd(board, net, args);
  const half = Math.round(chosen.padDbu / 2);
  const via = board.table("via").add({
    id: board.nextId("via", 32),
    net_id: net.id,
    padstackdef_id: chosen.id,
    via_name: chosen.name,
    is_blind_buried: chosen.blindBuried ? "1" : "0",
    x_mm: String(x),
    y_mm: String(y),
    layer_from_id: chosen.fromLayerId,
    layer_to_id: chosen.toLayerId,
    bbox_min_x: String(x - half),
    bbox_max_x: String(x + half),
    bbox_min_y: String(y - half),
    bbox_max_y: String(y + half),
  });
  board.addNode(via.id);
  return viaView(via, chosen.drillDbu / 1e6);
}

export type EditViaResult = {
  via: ReturnType<typeof viaView> | { id: string; deleted: true };
  affectedTracks?: AffectedTrackSummary[];
  detachedTracks?: DetachedTrackSummary[];
};

export function editViaDetailed(board: BoardEdit, args: Input): EditViaResult {
  if (
    board
      .rows("global")
      .some((r) => r.key === "DesignReadOnly" && r.value.trim() === "1")
  ) {
    throw boardError(403, "board is DesignReadOnly");
  }
  if (
    args.rerouteConnected !== undefined &&
    typeof args.rerouteConnected !== "boolean"
  ) {
    throw boardError(400, "rerouteConnected must be a boolean");
  }
  if (
    args.detachConnected !== undefined &&
    typeof args.detachConnected !== "boolean"
  ) {
    throw boardError(400, "detachConnected must be a boolean");
  }
  if (args.rerouteConnected === true && args.action !== "move") {
    throw boardError(400, "rerouteConnected is only valid for move");
  }
  if (args.detachConnected === true && args.action !== "delete") {
    throw boardError(400, "detachConnected is only valid for delete");
  }
  if (args.action === "add") {
    return { via: addVia(board, args) };
  }
  if (args.action !== "move" && args.action !== "delete") {
    throw boardError(400, "use add, move or delete");
  }
  if (typeof args.id !== "string" || !args.id.trim()) {
    throw boardError(400, "via id must be a non-empty decimal string");
  }
  const id = args.id.trim();
  const via = board.rows("via").find((r) => r.id === id);
  if (!via) {
    throw boardError(404, "unknown via id");
  }

  if (args.action === "move") {
    if (!["x", "y", "dx", "dy"].some((k) => args[k] !== undefined)) {
      throw boardError(400, "via move requires x, y, dx or dy");
    }
    const ox = Number(via.x_mm);
    const oy = Number(via.y_mm);
    if (!Number.isFinite(ox) || !Number.isFinite(oy)) {
      throw boardError(400, "existing via coordinates must be finite");
    }
    const pos = targetPosition(via, args);
    if (Number(via.is_locked) || Number(via.is_fixed)) {
      throw boardError(409, "via is locked or fixed");
    }
    if (args.rerouteConnected === true) {
      const changed = new Map<Row, Row>();
      const affectedTracks = moveConnectedVia(board, via, pos.x, pos.y, changed);
      if (ox !== pos.x || oy !== pos.y) {
        const clearance = copperClearance(
          board,
          dbu(DEFAULT_TRACK_CLEARANCE_MM),
          createViaLayerRadiusLookup(board),
        );
        if (!clearance.canPlaceVia(via, pos)) {
          throw boardError(409, "insufficient copper clearance at via destination");
        }
        clearance.checkTracks(changed);
      }
      const drills = viaDrillDiameters(board);
      return {
        via: viaView(via, drills.get(via.padstackdef_id)),
        affectedTracks,
      };
    }
    const reason = findViaConnectionReason(board, via);
    if (reason) {
      throw boardError(409, reason);
    }
    for (const k of ["bbox_min_x", "bbox_max_x"]) {
      via[k] = String(Number(via[k]) + pos.x - ox);
    }
    for (const k of ["bbox_min_y", "bbox_max_y"]) {
      via[k] = String(Number(via[k]) + pos.y - oy);
    }
    via.x_mm = String(pos.x);
    via.y_mm = String(pos.y);

    const drills = viaDrillDiameters(board);
    return { via: viaView(via, drills.get(via.padstackdef_id)) };
  }

  if (Number(via.is_locked) || Number(via.is_fixed)) {
    throw boardError(409, "via is locked or fixed");
  }

  const nodes = board.table("object_node");
  const ownedNodes = nodes.rows.filter((r) => r.object_id === via.id);
  for (const node of ownedNodes) {
    if (nodes.rows.some((r) => r.parent_node_id === node.id)) {
      throw boardError(409, "via has dependent objects");
    }
  }
  let detachedTracks: DetachedTrackSummary[] | undefined;
  if (args.detachConnected === true) {
    detachedTracks = collectConnectedDetachedTracks(board, via);
  } else {
    const reason = findViaConnectionReason(board, via);
    if (reason) {
      throw boardError(409, reason);
    }
  }
  board.recordMaxId("via", 32, via.id);
  for (const node of ownedNodes) {
    board.recordMaxId("object_node", 18, node.id);
    nodes.remove(node);
  }
  board.table("via").remove(via);
  return {
    via: { id: via.id, deleted: true },
    ...(detachedTracks !== undefined ? { detachedTracks } : {}),
  };
}

export function editVia(board: BoardEdit, args: Input) {
  return editViaDetailed(board, args).via;
}
