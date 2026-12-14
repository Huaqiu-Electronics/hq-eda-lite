import { TableId } from "../kicad/write/ids";
import {
  BoardEdit,
  Input,
  Row,
  boardError,
  dbu,
  numberArg,
  targetPosition,
} from "./boardEdit";
import { addFootprintArea } from "./footprintGraphics";
import { importFootprint } from "./footprint";
import { componentView, isComponentLocked } from "./objectViews";
import { conductorLayers, copperSpan, mirroredLayers } from "./layerSpan";
import { buildTraceParentLookup, createDefinedNetHelper, spatialCandidates } from "./copperClearance";
import { pinGeometry } from "./pinGeometry";
import { distPointToPad, distPointToTraceSegment, distTraceSegmentToPad, parseNetIdFromJson } from "./trackGeometry";
import { createViaLayerRadiusLookup } from "./vias";

function normalizeDeg(deg: number): number {
  const r = deg % 360;
  return r < 0 ? r + 360 : r;
}

function setComponentLocked(part: Row, locked: boolean): void {
  const raw = String(part.custom_attr_raw || "").trim();
  let obj: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = { raw };
    }
  }
  if (locked) obj.locked = true;
  else delete obj.locked;
  part.custom_attr_raw = Object.keys(obj).length ? JSON.stringify(obj) : "";
}

function assertUnlockedComponent(part: Row, args: Input): void {
  if (isComponentLocked(part) && args.locked !== false) {
    throw boardError(409, "component is locked: " + part.refdes, {
      gate: "component_locked",
      id: part.id,
      refdes: part.refdes,
    });
  }
}

function findTargetComponent(board: BoardEdit, args: Input): Row {
  if (args.id !== undefined && (typeof args.id !== "string" || !args.id.trim())) {
    throw boardError(400, "id must be a non-empty string");
  }
  if (args.ref !== undefined && (typeof args.ref !== "string" || !args.ref.trim())) {
    throw boardError(400, "ref must be a non-empty string");
  }
  if (args.id === undefined && args.ref === undefined) {
    throw boardError(400, "component id or ref is required");
  }
  const idFilter = typeof args.id === "string" ? args.id.trim() : undefined;
  const refFilter = typeof args.ref === "string" ? args.ref.trim().toLowerCase() : undefined;
  const matches = board
    .rows("component_instance")
    .filter(
      (r) =>
        (idFilter === undefined || r.id === idFilter) &&
        (refFilter === undefined || r.refdes.toLowerCase() === refFilter),
    );
  if (matches.length === 0) throw boardError(404, "unknown component id or ref");
  if (matches.length > 1) throw boardError(409, "ambiguous component id or ref");
  return matches[0];
}

function assertUnlockedOwnedGraphics(board: BoardEdit, owned: Set<string>) {
  for (const name of ["line_figure", "area_figure", "graphic_object"]) {
    for (const r of board.rows(name)) {
      if (owned.has(r.id) && Number(r.is_locked) !== 0) {
        throw boardError(409, "owned graphic is locked: " + r.id);
      }
    }
  }
}

function assertNoConnectedComponentCopper(board: BoardEdit, owned: Set<string>, refdes: string) {
  const pins = board.rows("component_pin").filter((r) => owned.has(r.id));
  if (!pins.length) return;
  const copper = conductorLayers(board);
  const pg = pinGeometry(board);
  const { isKnownNet } = createDefinedNetHelper(board);
  const { parentObjOf, routesById } = buildTraceParentLookup(board);
  const radiusLookup = createViaLayerRadiusLookup(board);

  for (const pin of pins) {
    const { pads, hole } = pg.projectPin(pin);
    const pinNet = String(pin.net_id || "").trim();
    const pinLayers = copperSpan(copper, pin.layer_from_id, pin.layer_to_id);
    const pinLayerSet = new Set(pinLayers);
    const px = Number(pin.abs_x_mm);
    const py = Number(pin.abs_y_mm);
    let minX = px - hole / 2;
    let maxX = px + hole / 2;
    let minY = py - hole / 2;
    let maxY = py + hole / 2;
    for (const pad of pads) {
      if (pad.outline?.length) {
        for (const pt of pad.outline) {
          if (pt.x < minX) minX = pt.x;
          if (pt.x > maxX) maxX = pt.x;
          if (pt.y < minY) minY = pt.y;
          if (pt.y > maxY) maxY = pt.y;
        }
      } else {
        const halfDiag = Math.hypot((pad.w || 0) / 2, (pad.h || 0) / 2);
        minX = Math.min(minX, pad.x - halfDiag);
        maxX = Math.max(maxX, pad.x + halfDiag);
        minY = Math.min(minY, pad.y - halfDiag);
        maxY = Math.max(maxY, pad.y + halfDiag);
      }
    }
    const copperHits = board.spatial
      ? board.spatial.queryBox(minX, minY, maxX, maxY, [TableId.Via, TableId.TraceSegment])
      : undefined;

    for (const via of spatialCandidates(board, "via", copperHits)) {
      const viaNet = String(via.net_id || "").trim();
      if (isKnownNet(pinNet) && isKnownNet(viaNet) && viaNet !== pinNet) continue;
      const viaSpan = copperSpan(copper, via.layer_from_id, via.layer_to_id);
      const shared = viaSpan.filter((lid) => pinLayerSet.has(lid));
      const vx = Number(via.x_mm);
      const vy = Number(via.y_mm);
      if (hole > 0 && shared.length) {
        const maxR = Math.max(...shared.map((lid) => radiusLookup.layerRadius(via, lid)));
        if (Math.hypot(px - vx, py - vy) <= hole / 2 + maxR) {
          throw boardError(409, `component ${refdes} pin ${pin.id} is connected to via ${via.id}; pass detachConnected: true to proceed`);
        }
      }
      for (const pad of pads) {
        const lid = String(pad.layer);
        if (!viaSpan.includes(lid)) continue;
        if (distPointToPad(vx, vy, pad) <= radiusLookup.layerRadius(via, lid)) {
          throw boardError(409, `component ${refdes} pin ${pin.id} is connected to via ${via.id}; pass detachConnected: true to proceed`);
        }
      }
    }

    for (const seg of spatialCandidates(board, "trace_segment", copperHits)) {
      const routeId = parentObjOf.get(seg.id);
      const route = routeId ? routesById.get(routeId) : undefined;
      const segNet = (route?.net_id && route.net_id !== "0" ? route.net_id : "") || parseNetIdFromJson(seg.raw_geom_json);
      if (isKnownNet(pinNet) && isKnownNet(segNet) && segNet !== pinNet) continue;
      const segLayer = seg.layer_id || route?.layer_id || "";
      const segW = Number(seg.width_mm) || Number(route?.width_mm) || 0;
      if (hole > 0 && pinLayerSet.has(segLayer)) {
        const dHole = distPointToTraceSegment(px, py, seg);
        if (dHole === null || dHole <= hole / 2 + segW / 2) {
          throw boardError(409, `component ${refdes} pin ${pin.id} is connected to trace ${route?.id ?? seg.id}; pass detachConnected: true to proceed`);
        }
      }
      for (const pad of pads) {
        if (String(pad.layer) !== segLayer) continue;
        const dPad = distTraceSegmentToPad(seg, pad);
        if (dPad === null || dPad <= segW / 2) {
          throw boardError(409, `component ${refdes} pin ${pin.id} is connected to trace ${route?.id ?? seg.id}; pass detachConnected: true to proceed`);
        }
      }
    }
  }
}

function removeTypedRows(board: BoardEdit, tableName: string, rowsToRemove: Row[]) {
  if (!rowsToRemove.length) return;
  const table = board.table(tableName);
  for (const row of rowsToRemove) {
    if (/^\d+$/.test(row.id)) {
      const typeId = Number(BigInt(row.id) >> 48n);
      if (typeId > 0) board.recordMaxId(tableName, typeId, row.id);
    }
    table.remove(row);
  }
}

function deleteComponentSubtree(board: BoardEdit, part: Row, owned: Set<string>) {
  const graphicPathIds = new Set(
    board.rows("graphic_path").filter((r) => owned.has(r.id)).map((r) => r.id),
  );
  const lineFigureIds = new Set(
    board.rows("line_figure").filter((r) => owned.has(r.id)).map((r) => r.id),
  );
  const areaFigureIds = new Set(
    board.rows("area_figure").filter((r) => owned.has(r.id)).map((r) => r.id),
  );
  const contourIds = new Set(
    board
      .rows("area_figure_contour")
      .filter((r) => owned.has(r.id) || areaFigureIds.has(r.area_figure_id))
      .map((r) => r.id),
  );

  removeTypedRows(board, "component_pin", board.rows("component_pin").filter((r) => owned.has(r.id)));
  removeTypedRows(board, "graphic_path_segment", board.rows("graphic_path_segment").filter((r) => owned.has(r.id) || graphicPathIds.has(r.graphic_path_id)));
  removeTypedRows(board, "graphic_path", board.rows("graphic_path").filter((r) => owned.has(r.id)));
  removeTypedRows(board, "line_figure_segment", board.rows("line_figure_segment").filter((r) => owned.has(r.id) || lineFigureIds.has(r.line_figure_id)));
  removeTypedRows(board, "line_figure", board.rows("line_figure").filter((r) => owned.has(r.id)));
  removeTypedRows(board, "area_figure_segment", board.rows("area_figure_segment").filter((r) => owned.has(r.id) || contourIds.has(r.contour_id)));
  removeTypedRows(board, "area_figure_contour", board.rows("area_figure_contour").filter((r) => contourIds.has(r.id)));
  removeTypedRows(board, "area_figure", board.rows("area_figure").filter((r) => owned.has(r.id)));
  removeTypedRows(board, "graphic_object", board.rows("graphic_object").filter((r) => owned.has(r.id)));
  removeTypedRows(board, "graphic_label", board.rows("graphic_label").filter((r) => owned.has(r.id)));
  removeTypedRows(board, "component_attribute", board.rows("component_attribute").filter((r) => owned.has(r.id)));
  removeTypedRows(board, "net_node", board.rows("net_node").filter((r) => r.refdes === part.refdes));
  removeTypedRows(
    board,
    "object_node",
    board.rows("object_node").filter((n) => n.object_id === part.id || owned.has(n.object_id)),
  );
  removeTypedRows(board, "component_instance", [part]);
}

export function editComponent(board: BoardEdit, args: Input) {
  if (
    board
      .rows("global")
      .some((r) => r.key === "DesignReadOnly" && r.value.trim() === "1")
  ) {
    throw boardError(403, "board is DesignReadOnly");
  }

  if (
    args.detachConnected !== undefined &&
    typeof args.detachConnected !== "boolean"
  ) {
    throw boardError(400, "detachConnected must be a boolean");
  }
  if (
    args.detachConnected === true &&
    args.action !== "unplace" &&
    args.action !== "delete"
  ) {
    throw boardError(400, "detachConnected is only valid for unplace or delete");
  }

  const creating =
    args.fpt !== undefined ||
    args.fptXml !== undefined ||
    args.symbolDefId !== undefined;
  let part: Row;
  let placing: boolean;
  let effectiveArgs: Input = args;

  if (creating) {
    const provided = (["fpt", "fptXml", "symbolDefId"] as const).filter(
      (k) => args[k] !== undefined,
    );
    if (provided.length > 1) {
      throw boardError(400, "provide at most one of fpt, fptXml, symbolDefId");
    }
    const sourceKey = provided[0];
    const sourceVal = args[sourceKey];
    if (typeof sourceVal !== "string" || !sourceVal.trim()) {
      throw boardError(400, sourceKey + " must be a non-empty string");
    }
    if (args.action !== "place") {
      throw boardError(400, "fpt or symbol placement requires action place");
    }
    if (args.id !== undefined) {
      throw boardError(400, "cannot specify id when creating a component");
    }
    if (typeof args.ref !== "string" || !args.ref.trim()) {
      throw boardError(400, "ref is required when creating a component");
    }
    if (args.dx !== undefined || args.dy !== undefined) {
      throw boardError(400, "place requires absolute x and y");
    }
    if (args.x === undefined || args.y === undefined) {
      throw boardError(400, "place requires x and y");
    }
    dbu(numberArg(args.x, "x"));
    dbu(numberArg(args.y, "y"));
    if (
      args.side !== undefined &&
      args.side !== "top" &&
      args.side !== "bottom"
    ) {
      throw boardError(400, "invalid side");
    }
    if (args.angle !== undefined) {
      const a = numberArg(args.angle, "angle");
      if (Math.abs(a) > 1e6) {
        throw boardError(400, "angle out of range");
      }
    }
    part = importFootprint(
      board,
      {
        ...(sourceKey === "fpt" ? { fpt: sourceVal } : {}),
        ...(sourceKey === "fptXml" ? { fptXml: sourceVal } : {}),
        ...(sourceKey === "symbolDefId"
          ? { symbolDefId: sourceVal.trim() }
          : {}),
      },
      args.ref,
    );
    placing = true;
    effectiveArgs = {
      ...args,
      id: part.id,
      ref: part.refdes,
      angle: args.angle === undefined ? 0 : args.angle,
      side: args.side === undefined ? "top" : args.side,
    };
  } else if (args.action === "unplace" || args.action === "delete") {
    part = findTargetComponent(board, args);
    assertUnlockedComponent(part, args);
    const owned = board.children(part.id);
    assertUnlockedOwnedGraphics(board, owned);
    if (args.action === "unplace" && !Number(part.placed_flag)) {
      throw boardError(409, "component is already unplaced");
    }
    if (Number(part.placed_flag) !== 0 && args.detachConnected !== true) {
      assertNoConnectedComponentCopper(board, owned, part.refdes);
    }
    if (args.action === "unplace") {
      part.placed_flag = "0";
      return componentView(part);
    }
    deleteComponentSubtree(board, part, owned);
    return { id: part.id, refdes: part.refdes, deleted: true as const };
  } else {
    placing = args.action === "place";
    if (!placing && args.action !== "move") {
      throw boardError(400, "use place, move, unplace or delete");
    }
    part = findTargetComponent(board, args);
    assertUnlockedComponent(part, args);

    if (!placing && args.locked !== undefined &&
        !["x", "y", "dx", "dy", "side", "angle"].some(k => args[k] !== undefined)) {
      if (typeof args.locked !== "boolean") throw boardError(400, "locked must be a boolean");
      setComponentLocked(part, args.locked);
      return componentView(part);
    }
    if (placing) {
      if (args.dx !== undefined || args.dy !== undefined) {
        throw boardError(400, "place requires absolute x and y");
      }
      if (args.x === undefined || args.y === undefined) {
        throw boardError(400, "place requires x and y");
      }
    } else {
      if (!Number(part.placed_flag)) {
        throw boardError(409, "place the component first");
      }
      if (
        !["x", "y", "dx", "dy", "angle", "side", "locked"].some(
          (key) => args[key] !== undefined,
        )
      ) {
        throw boardError(
          400,
          "component move requires coordinates, angle, side, or locked",
        );
      }
    }
    if (
      args.side !== undefined &&
      args.side !== "top" &&
      args.side !== "bottom"
    ) {
      throw boardError(400, "invalid side");
    }
  }

  const pos = targetPosition(part, effectiveArgs);
  const angle =
    effectiveArgs.angle !== undefined
      ? numberArg(effectiveArgs.angle, "angle")
      : Number(part.angle_deg);
  if (Math.abs(angle) > 1e6) {
    throw boardError(400, "angle out of range");
  }
  const owned = board.children(part.id);
  assertUnlockedOwnedGraphics(board, owned);

  const oldMirror = Number(part.is_mirrored) !== 0;
  const mirror =
    effectiveArgs.side === undefined
      ? oldMirror
      : effectiveArgs.side === "bottom";
  const flip = oldMirror !== mirror;
  const layers = mirroredLayers(board);
  const flipLayer = (id: string) => layers.get(id) ?? id;
  const copper = conductorLayers(board);
  const oldX = Number(part.x_mm);
  const oldY = Number(part.y_mm);
  const oldAngle = Number(part.angle_deg);
  if (!Number.isFinite(oldAngle) || Math.abs(oldAngle) > 1e6) {
    throw boardError(400, "existing component angle out of range");
  }
  // Angles are CCW positive; flip mirrors across the component's local Y axis (x -> -x) before rotating.
  const deltaDeg = normalizeDeg(
    flip
      ? normalizeDeg(angle) + normalizeDeg(oldAngle)
      : normalizeDeg(angle) - normalizeDeg(oldAngle),
  );
  const radians = (deltaDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  function transformPoint(rawX: number, rawY: number): [number, number] {
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      throw boardError(400, "coordinate must be a finite number");
    }
    const x = (rawX - oldX) * (flip ? -1 : 1);
    const y = rawY - oldY;
    const nx = Math.round(pos.x + x * cos - y * sin);
    const ny = Math.round(pos.y + x * sin + y * cos);
    if (!Number.isSafeInteger(nx) || !Number.isSafeInteger(ny)) {
      throw boardError(400, "transformed coordinate out of range");
    }
    return [nx, ny];
  }
  function transform(row: Row, xKey: string, yKey: string) {
    const [nx, ny] = transformPoint(Number(row[xKey]), Number(row[yKey]));
    row[xKey] = String(nx);
    row[yKey] = String(ny);
  }
  function writeCoord(
    target: Record<string, unknown>,
    xKey: string,
    yKey: string,
  ) {
    const rawX = target[xKey];
    const rawY = target[yKey];
    if (rawX == null || rawY == null) return false;
    const [nx, ny] = transformPoint(Number(rawX), Number(rawY));
    target[xKey] = typeof rawX === "string" ? String(nx) : nx;
    target[yKey] = typeof rawY === "string" ? String(ny) : ny;
    return true;
  }
  function transformPointObj(pt: unknown) {
    if (!pt || typeof pt !== "object" || Array.isArray(pt)) return false;
    const rec = pt as Record<string, unknown>;
    if (rec.x != null && rec.y != null) return writeCoord(rec, "x", "y");
    if (rec.X != null && rec.Y != null) return writeCoord(rec, "X", "Y");
    return false;
  }
  function transformRing(ring: unknown): boolean {
    if (!ring || typeof ring !== "object" || Array.isArray(ring)) return false;
    const r = ring as Record<string, unknown>;
    let matched = false;
    if (Array.isArray(r.points) && r.points.length) {
      for (const pt of r.points) {
        if (transformPointObj(pt)) matched = true;
      }
    }
    if (Array.isArray(r.segments) && r.segments.length) {
      for (const rawSeg of r.segments) {
        if (!rawSeg || typeof rawSeg !== "object") continue;
        const seg = rawSeg as Record<string, unknown>;
        let segMatched = false;
        if (transformPointObj(seg.start)) segMatched = true;
        if (transformPointObj(seg.end)) segMatched = true;
        if (writeCoord(seg, "x1", "y1")) segMatched = true;
        if (writeCoord(seg, "x2", "y2")) segMatched = true;
        const kind =
          Number(seg.kind ?? seg.segment_kind ?? seg.segment_type ?? 1) || 1;
        if (kind === 3 && (flip || deltaDeg !== 0)) {
          throw boardError(
            409,
            "unsupported elliptic arc transform for rotated or flipped component",
          );
        }
        if (kind === 2 || kind === 3) {
          transformPointObj(seg.center);
          writeCoord(seg, "cx", "cy");
          if (flip && kind === 2) {
            if ("cw" in seg && !("clockwise" in seg)) {
              seg.cw = !seg.cw;
            } else {
              seg.clockwise = !seg.clockwise;
            }
          }
        } else if (kind === 4 || kind === 5) {
          transformPointObj(seg.control);
          transformPointObj(seg.control1);
          transformPointObj(seg.control2);
          writeCoord(seg, "cx", "cy");
          writeCoord(seg, "c2x", "c2y");
        }
        if (segMatched) matched = true;
      }
    }
    return matched;
  }
  function transformGeomPack(pack: unknown): boolean {
    if (!pack || typeof pack !== "object" || Array.isArray(pack)) return false;
    const obj = pack as Record<string, unknown>;
    let matched = false;
    if (transformRing(obj.outline)) matched = true;
    if (transformRing(obj.contour)) matched = true;
    if (Array.isArray(obj.holes)) {
      for (const hole of obj.holes) {
        if (transformRing(hole)) matched = true;
      }
    }
    if (transformRing(obj)) matched = true;
    return matched;
  }

  const pinsByNum = new Map<string, Row[]>();
  const pinDefs = new Map(board.rows("symbol_pin_def").map((r) => [r.id, r]));
  for (const pin of board
    .rows("component_pin")
    .filter((r) => owned.has(r.id))) {
    const pinNumber = pinDefs.get(pin.symbol_pin_def_id)?.pin_number;
    if (pinNumber) {
      const list = pinsByNum.get(pinNumber) ?? [];
      list.push(pin);
      pinsByNum.set(pinNumber, list);
    }
    transform(pin, "abs_x_mm", "abs_y_mm");
    if (flip) {
      const a = flipLayer(pin.layer_from_id);
      const b = flipLayer(pin.layer_to_id);
      const ia = copper.indexOf(a);
      const ib = copper.indexOf(b);
      if (ia >= 0 && ib >= 0 && ia > ib) {
        pin.layer_from_id = b;
        pin.layer_to_id = a;
      } else {
        pin.layer_from_id = a;
        pin.layer_to_id = b;
      }
    }
  }

  for (const node of board.rows("net_node")) {
    if (node.refdes !== part.refdes) continue;
    const pinMatches = pinsByNum.get(node.pinNumber);
    if (!pinMatches || pinMatches.length !== 1) continue;
    const pin = pinMatches[0];
    node.xMm = String(+pin.abs_x_mm / 1e6);
    node.yMm = String(+pin.abs_y_mm / 1e6);
    if (pin.layer_from_id === pin.layer_to_id) {
      node.layerId = pin.layer_from_id;
    } else if (flip && layers.has(node.layerId)) {
      node.layerId = flipLayer(node.layerId);
    }
  }

  const shapes = new Set<string>();
  for (const name of [
    "graphic_path",
    "graphic_label",
    "line_figure",
    "area_figure",
  ]) {
    for (const r of board.rows(name).filter((row) => owned.has(row.id))) {
      shapes.add(r.id);
      transform(r, "origin_x_mm", "origin_y_mm");
      if ("rotation_deg" in r) {
        const prevRot = Number(r.rotation_deg);
        if (!Number.isFinite(prevRot)) {
          throw boardError(400, "graphic rotation_deg must be a finite number");
        }
        const nextRot = angle + (flip ? -1 : 1) * (prevRot - oldAngle);
        if (!Number.isFinite(nextRot)) {
          throw boardError(400, "transformed rotation_deg out of range");
        }
        r.rotation_deg = String(nextRot);
      }
      if (flip) {
        r.layer_id = flipLayer(r.layer_id);
        if ("is_mirrored" in r) {
          r.is_mirrored = Number(r.is_mirrored) ? "0" : "1";
        }
      }
    }
  }

  for (const r of board
    .rows("graphic_object")
    .filter((row) => owned.has(row.id))) {
    const raw = String(r.geom_json || "").trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw boardError(400, "invalid graphic_object geom_json: " + r.id);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw boardError(409, "unsupported graphic_object geometry: " + r.id);
      }
      const rec = parsed as Record<string, unknown>;
      let matched = false;
      if (transformGeomPack(rec)) matched = true;
      if (transformGeomPack(rec.base)) matched = true;
      if (transformGeomPack(rec.actual)) matched = true;
      if (!matched) {
        throw boardError(409, "unsupported graphic_object geometry: " + r.id);
      }
      r.geom_json = JSON.stringify(rec);
      // Legacy component silk polygons have no segment rows. Materialize a
      // single child area on edit so the viewer and exporter use the same data.
      if ((r.layer_id === "1004" || r.layer_id === "1005") &&
          Object.keys(rec).length === 1 && rec.outline && typeof rec.outline === "object") {
        const outline = rec.outline as Record<string, unknown>;
        const points = outline.points;
        const node = board.table("object_node").lookup("object_id", r.id)[0];
        if (node && Object.keys(outline).length === 1 && Array.isArray(points) && points.length >= 3 &&
            points.every(p => Number.isSafeInteger(p?.x) && Number.isSafeInteger(p?.y)) &&
            !board.children(r.id).size) {
          addFootprintArea(board, node.id, flip ? flipLayer(r.layer_id) : r.layer_id,
            points[0].x, points[0].y, points.map(p => [String(p.x), String(p.y)]));
        }
      }
    }
    if (flip) {
      r.layer_id = flipLayer(r.layer_id);
    }
  }

  const contours = new Set(
    board
      .rows("area_figure_contour")
      .filter((r) => shapes.has(r.area_figure_id))
      .map((r) => r.id),
  );
  for (const table of [
    "graphic_path_segment",
    "line_figure_segment",
    "area_figure_segment",
  ]) {
    for (const r of board.rows(table)) {
      if (
        !shapes.has(r.graphic_path_id ?? r.line_figure_id) &&
        !contours.has(r.contour_id)
      ) {
        continue;
      }
      const segType = Number(r.segment_type);
      if (segType === 3 && (flip || deltaDeg !== 0)) {
        throw boardError(
          409,
          "unsupported elliptic arc transform for rotated or flipped component",
        );
      }
      const suffix = "x1_mm" in r ? "_mm" : "";
      transform(r, "x1" + suffix, "y1" + suffix);
      transform(r, "x2" + suffix, "y2" + suffix);
      if ([2, 3, 4, 5].includes(segType)) {
        transform(r, "cx" + suffix, "cy" + suffix);
        if (flip && segType === 2) {
          r.clockwise = Number(r.clockwise) ? "0" : "1";
        }
      }
    }
  }

  if (effectiveArgs.locked !== undefined) {
    if (typeof effectiveArgs.locked !== "boolean") {
      throw boardError(400, "locked must be a boolean");
    }
    setComponentLocked(part, effectiveArgs.locked);
  }
  Object.assign(part, {
    x_mm: String(pos.x),
    y_mm: String(pos.y),
    angle_deg: String(angle),
    is_mirrored: mirror ? "1" : "0",
    layer_id: flip ? flipLayer(part.layer_id) : part.layer_id,
    placed_flag: "1",
  });
  return componentView(part);
}
