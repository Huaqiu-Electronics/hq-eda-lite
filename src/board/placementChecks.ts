import { BoardEdit, boardError, dbu, type Row } from "./boardEdit";
import { conductorLayers, copperSpan, normalizeCopperLayerId } from "./layerSpan";
import { isUnplacedOwned, viaView } from "./objectViews";
import { mapKicadLayer } from "../kicad/layers";
import { pinGeometry } from "./pinGeometry";
import { distPointToPad } from "./trackGeometry";
import { parseKeepoutPolicy, segmentsToRing } from "../service/drc/drcAreaLoad";
import { shapeBoundaryDistance, shapeInsidePoly, shapeDistance } from "../service/drc/drcGeometry";

// Stored policy values are mm. All projected geometry below is in DBU.
const defaults = {
  componentClearanceMm: 0.2, boardEdgeComponentMm: 0.3, boardEdgeViaMm: 0.5,
  minAnnularRingMm: 0.15, minDrillMm: 0.2, allowViaInPad: false,
};

function readPolicy(board: BoardEdit) {
  const policy = { ...defaults, explicitRing: false };
  const json = board.rows("global").find(row => row.key === "pcb_lite.policy")?.value;
  if (!json) return policy;
  try {
    const input = JSON.parse(json);
    for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
      const v = input?.[key];
      if (key === "allowViaInPad") {
        if (typeof v === "boolean") policy[key] = v;
      } else if (Number.isFinite(v) && v >= 0 && Number.isSafeInteger(Math.round(v * 1e6))) {
        policy[key] = v;
        if (key === "minAnnularRingMm") policy.explicitRing = true;
      }
    }
  } catch { /* Older boards may not have a valid policy. */ }
  return policy;
}

type Point = { x: number; y: number };
type Box = { minX: number; minY: number; maxX: number; maxY: number };
function corners(b: Box) {
  return [{ x: b.minX, y: b.minY }, { x: b.maxX, y: b.minY },
    { x: b.maxX, y: b.maxY }, { x: b.minX, y: b.maxY }];
}

function areas(board: BoardEdit) {
  const copper = conductorLayers(board);
  const segments = new Map<string, Row[]>();
  for (const s of board.rows("area_figure_segment")) {
    if (!segments.has(s.contour_id)) segments.set(s.contour_id, []);
    segments.get(s.contour_id)!.push(s);
  }
  const contours = new Map<string, Row[]>();
  for (const c of board.rows("area_figure_contour")) {
    if (!contours.has(c.area_figure_id)) contours.set(c.area_figure_id, []);
    contours.get(c.area_figure_id)!.push(c);
  }
  return board.rows("area_figure").flatMap(fig => {
    const rings: Point[][] = [], holes: Point[][] = [];
    for (const c of contours.get(fig.id) ?? []) {
      const rows = segments.get(c.id) ?? [];
      const ring = segmentsToRing(rows.sort((a, b) => +a.seq_no - +b.seq_no));
      if (ring) (+c.contour_type === 2 ? holes : rings).push(ring);
    }
    if (!rings.length && +fig.width_mm > 0 && +fig.height_mm > 0) {
      const x = +fig.origin_x_mm, y = +fig.origin_y_mm;
      rings.push(corners({ minX: x, minY: y, maxX: x + +fig.width_mm, maxY: y + +fig.height_mm }));
    }
    if (!rings.length) return [];
    // KiCad stores keepout layers in usage_raw, in physical copper order.
    const layerNames = +fig.figure_type === 2 ? (fig.usage_raw || "").split(",") : [];
    const copperIds = layerNames.flatMap(name => {
      const index = mapKicadLayer(name, copper.length);
      return index !== undefined && copper[index] !== undefined ? [copper[index]] : [];
    });
    return [{ fig, poly: { t: "poly", rings, holes }, copperIds }];
  });
}

type Areas = ReturnType<typeof areas>;
type Shape = { parts: ({ t: string; rings: Point[][]; holes: Point[][] } |
  { t: string; ax: number; ay: number; bx: number; by: number; r: number })[] };

function checkAreas(boardAreas: Areas, shape: Shape, layers: string[], kind: "via" | "placement", edgeMm: number) {
  let nearest = Infinity, insideClearance = -Infinity;
  for (const { fig, poly, copperIds } of boardAreas) {
    if (+fig.figure_type === 3 || +fig.layer_id === 3000) {
      const boundary = { ...poly, rings: [...poly.rings, ...poly.holes] };
      const distance = shapeBoundaryDistance(shape, boundary).d;
      if (shapeInsidePoly(shape, poly)) insideClearance = Math.max(insideClearance, distance);
      else nearest = Math.min(nearest, Math.max(0, distance));
      continue;
    }
    if (+fig.figure_type !== 2) continue;
    const policy = parseKeepoutPolicy(fig.raw_geom_json);
    let data: { layers?: number[]; noVias?: boolean; noComponents?: boolean } = {};
    try { data = JSON.parse(fig.raw_geom_json || "{}") ?? {}; } catch { /* use default policy */ }
    const restricted = Array.isArray(data.layers) && data.layers.length ? data.layers.map(String) : copperIds;
    if (restricted.length && !restricted.some(l => layers.includes(l))) continue;
    const blocked = kind === "via" ? data.noVias ?? policy.blockVia : data.noComponents ?? policy.blockPlace;
    if (blocked && shapeDistance({ parts: [poly] }, shape).d <= 0) {
      throw boardError(409, "placement intersects keepout", { gate: kind + "_keepout", keepoutId: fig.id });
    }
  }
  // Legacy editors also stage objects well off the board (>2 mm).
  const inside = insideClearance > -Infinity;
  if (inside ? insideClearance < dbu(edgeMm) - 1 : nearest < dbu(2)) {
    throw boardError(409, "insufficient board edge clearance", {
      gate: kind + "_board_edge", requiredMm: edgeMm, actualMm: (inside ? insideClearance : -nearest) / 1e6,
    });
  }
}

// BoardEdit contains the proposed positions, while the spatial index still reflects
// the previous committed transaction. Project from the edited rows here.
function componentBounds(board: BoardEdit, regions: Areas) {
  const pins = pinGeometry(board);
  const boxes = new Map<string, Box>(), courtyards = new Map<string, Box>();
  function include(id: string, x: number, y: number, rx = 0, ry = rx, layer?: number) {
    const owner = pins.owners.get(id);
    if (!owner || !Number.isFinite(x + y + rx + ry)) return;
    const map = layer === 2000 || layer === 2001 ? courtyards : boxes;
    const b = map.get(owner.id) ?? { minX: x, minY: y, maxX: x, maxY: y };
    b.minX = Math.min(b.minX, x - rx);
    b.minY = Math.min(b.minY, y - ry);
    b.maxX = Math.max(b.maxX, x + rx);
    b.maxY = Math.max(b.maxY, y + ry);
    map.set(owner.id, b);
  }
  for (const pin of board.rows("component_pin")) {
    const { hole, holeX, holeY, pads } = pins.projectPin(pin);
    if (hole) include(pin.id, holeX, holeY, hole / 2);
    for (const pad of pads) {
      if (pad.outline?.length) {
        for (const pt of pad.outline) include(pin.id, pt.x, pt.y);
      } else {
        const rad = pad.angle * Math.PI / 180;
        const c = Math.abs(Math.cos(rad)), s = Math.abs(Math.sin(rad));
        include(pin.id, pad.x, pad.y, (c * pad.w + s * pad.h) / 2, (s * pad.w + c * pad.h) / 2);
      }
    }
  }
  for (const { fig, poly } of regions) {
    for (const ring of poly.rings) for (const p of ring) include(fig.id, p.x, p.y, 0, 0, +fig.layer_id);
  }
  for (const type of ["graphic_path", "line_figure"]) {
    const paths = new Map(board.rows(type).map(r => [r.id, r]));
    for (const seg of board.rows(type + "_segment")) {
      const path = paths.get(seg[type + "_id"]);
      if (!path) continue;
      const half = (+path.line_width_mm || 0) / 2;
      include(path.id, +seg.x1_mm, +seg.y1_mm, half, half, +path.layer_id);
      include(path.id, +seg.x2_mm, +seg.y2_mm, half, half, +path.layer_id);
    }
  }
  return (row: Row) => courtyards.get(row.id) ?? boxes.get(row.id) ??
    { minX: +row.x_mm, minY: +row.y_mm, maxX: +row.x_mm, maxY: +row.y_mm };
}

export function checkComponentPlacement(board: BoardEdit, part: Row) {
  if (!+part.placed_flag) return;
  const policy = readPolicy(board);
  const regions = areas(board), bounds = componentBounds(board, regions);
  const a = bounds(part);
  for (const other of board.rows("component_instance")) {
    if (other.id === part.id || !+other.placed_flag || +other.is_mirrored !== +part.is_mirrored) continue;
    // Independent AD pads share one synthetic owner spanning the entire board.
    if (other.refdes === "*AD_PADS*" && other.package_name === "AD_FREE_PADS") continue;
    const b = bounds(other);
    const dx = Math.max(a.minX - b.maxX, b.minX - a.maxX);
    const dy = Math.max(a.minY - b.maxY, b.minY - a.maxY);
    if ((dx < 0 && dy < 0) || Math.hypot(Math.max(0, dx), Math.max(0, dy)) < dbu(policy.componentClearanceMm) - 1) {
      throw boardError(409, part.refdes + " conflicts with " + other.refdes, {
        gate: "placement_clearance", component: part.refdes, with: other.refdes,
        requiredClearanceMm: policy.componentClearanceMm,
      });
    }
  }
  checkAreas(regions, { parts: [{ t: "poly", rings: [corners(a)], holes: [] }] },
    [normalizeCopperLayerId(part.layer_id)], "placement", policy.boardEdgeComponentMm);
}

export function checkViaPlacement(board: BoardEdit, via: ReturnType<typeof viaView>) {
  const policy = readPolicy(board);
  if (via.drillDiameter < policy.minDrillMm - 1e-6) {
    throw boardError(400, "via drill too small", {
      gate: "via_drill_min", requiredMm: policy.minDrillMm, actualMm: via.drillDiameter,
    });
  }
  const ring = (via.padDiameter - via.drillDiameter) / 2;
  // Imported projects may already use a qualified 0.50/0.30 mm stack. Do not
  // invalidate its reuse with a fallback rule. An explicit board limit always wins.
  const reused = !policy.explicitRing && ring >= 0.1 - 1e-6 &&
    board.rows("padstack_def").some(stack => stack.id === via.padstackId && /^ad_via_/i.test(stack.definition_key)) &&
    board.rows("via").some(v => v.id !== via.id && v.padstackdef_id === via.padstackId);
  if (!reused && ring < policy.minAnnularRingMm - 1e-6) {
    throw boardError(400, "via annular ring too small", {
      gate: "via_annular_ring", requiredMm: policy.minAnnularRingMm, actualMm: ring,
    });
  }
  const layers = copperSpan(conductorLayers(board), String(via.fromLayer), String(via.toLayer));
  const x = dbu(via.x), y = dbu(via.y);
  checkAreas(areas(board), { parts: [{ t: "cap", ax: x, ay: y, bx: x, by: y, r: dbu(via.padDiameter) / 2 }] },
    layers, "via", policy.boardEdgeViaMm);
  if (policy.allowViaInPad) return;
  const pins = pinGeometry(board);
  for (const pin of board.rows("component_pin")) {
    if (isUnplacedOwned(pins.owners, pin.id) ||
        normalizeCopperLayerId(pin.layer_from_id) !== normalizeCopperLayerId(pin.layer_to_id)) continue;
    const { pads, owner } = pins.projectPin(pin);
    if (pads.some(pad => layers.includes(normalizeCopperLayerId(pad.layer)) && distPointToPad(x, y, pad) <= 0)) {
      throw boardError(409, "via in SMD pad", { gate: "via_in_pad", component: owner?.refdes, pinId: pin.id });
    }
  }
}
