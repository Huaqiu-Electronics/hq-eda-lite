import { BoardEdit, Input, Row, boardError, dbu, numberArg } from "./boardEdit";
import { copperClearance } from "./copperClearance";
import { Point } from "./trackGeometry";
import { resolvePadstackForAdd } from "./viaPadstacks";
import { insertVia, resolveViaNet, createViaLayerRadiusLookup } from "./vias";

const MAX_STITCH_VIAS = 500;
const MAX_CANDIDATE_GRID = 5000;

function pointInPolyDbu(px: number, py: number, poly: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      (yi > py) !== (yj > py) &&
      px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function normalizeStitchPolygon(args: Input): Point[] {
  if (args.polygon !== undefined && args.bounds !== undefined) {
    throw boardError(400, "provide either polygon or bounds, not both");
  }
  if (args.polygon !== undefined) {
    if (!Array.isArray(args.polygon) || args.polygon.length < 3) {
      throw boardError(400, "polygon must have at least 3 points");
    }
    return args.polygon.map((p: unknown) => {
      if (!p || typeof p !== "object" || Array.isArray(p)) {
        throw boardError(400, "invalid polygon vertex");
      }
      const rec = p as Record<string, unknown>;
      return {
        x: dbu(numberArg(rec.x, "vertex x")),
        y: dbu(numberArg(rec.y, "vertex y")),
      };
    });
  }
  if (args.bounds && typeof args.bounds === "object" && !Array.isArray(args.bounds)) {
    const b = args.bounds as Record<string, unknown>;
    const minX = dbu(numberArg(b.minX, "bounds.minX"));
    const minY = dbu(numberArg(b.minY, "bounds.minY"));
    const maxX = dbu(numberArg(b.maxX, "bounds.maxX"));
    const maxY = dbu(numberArg(b.maxY, "bounds.maxY"));
    if (!(maxX > minX && maxY > minY)) {
      throw boardError(400, "bounds require maxX > minX and maxY > minY");
    }
    return [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
    ];
  }
  throw boardError(400, "stitch requires polygon or bounds");
}

export function stitchVias(board: BoardEdit, args: Input) {
  if (
    board
      .rows("global")
      .some((r) => r.key === "DesignReadOnly" && r.value.trim() === "1")
  ) {
    throw boardError(403, "board is DesignReadOnly");
  }

  const modeRaw = args.mode === undefined ? "grid" : args.mode;
  if (modeRaw !== "grid" && modeRaw !== "perimeter") {
    throw boardError(400, "mode must be grid or perimeter");
  }
  const pitchDbu = dbu(numberArg(args.pitchMm, "pitchMm"));
  if (pitchDbu <= 0) throw boardError(400, "pitchMm must be positive");

  const offsetDbu =
    args.offsetMm === undefined ? 0 : dbu(numberArg(args.offsetMm, "offsetMm"));
  if (offsetDbu < 0) throw boardError(400, "offsetMm must be non-negative");

  let explicitGap: number | undefined;
  if (args.clearance !== undefined) {
    explicitGap = dbu(numberArg(args.clearance, "clearance"));
    if (explicitGap < 0) throw boardError(400, "clearance must be non-negative");
  }

  const dryRun = args.dryRun === true;
  if (args.dryRun !== undefined && typeof args.dryRun !== "boolean") {
    throw boardError(400, "dryRun must be a boolean");
  }

  let maxVias = 200;
  if (args.maxVias !== undefined) {
    if (
      typeof args.maxVias !== "number" ||
      !Number.isInteger(args.maxVias) ||
      args.maxVias < 1 ||
      args.maxVias > MAX_STITCH_VIAS
    ) {
      throw boardError(400, `maxVias must be an integer between 1 and ${MAX_STITCH_VIAS}`);
    }
    maxVias = args.maxVias;
  }

  const net = resolveViaNet(board, args);
  const chosen = resolvePadstackForAdd(board, net, args);
  const poly = normalizeStitchPolygon(args);

  const candidates: Point[] = [];
  if (modeRaw === "grid") {
    const xs = poly.map((p) => p.x);
    const ys = poly.map((p) => p.y);
    const minX = Math.min(...xs) + offsetDbu;
    const maxX = Math.max(...xs) - offsetDbu;
    const minY = Math.min(...ys) + offsetDbu;
    const maxY = Math.max(...ys) - offsetDbu;
    if (maxX >= minX && maxY >= minY) {
      const cols = Math.floor((maxX - minX) / pitchDbu) + 1;
      const rows = Math.floor((maxY - minY) / pitchDbu) + 1;
      if (cols * rows > MAX_CANDIDATE_GRID) {
        throw boardError(400, "grid density exceeds candidate limit; increase pitchMm");
      }
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          const rx = minX + col * pitchDbu;
          const ry = minY + row * pitchDbu;
          if (pointInPolyDbu(rx, ry, poly)) {
            candidates.push({ x: rx, y: ry });
          }
        }
      }
    }
  } else {
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      if (!(segLen > 0)) continue;
      for (let d = offsetDbu; d < segLen; d += pitchDbu) {
        if (candidates.length >= MAX_CANDIDATE_GRID) {
          throw boardError(400, "perimeter density exceeds candidate limit; increase pitchMm");
        }
        const t = d / segLen;
        candidates.push({
          x: Math.round(a.x + (b.x - a.x) * t),
          y: Math.round(a.y + (b.y - a.y) * t),
        });
      }
    }
  }

  const half = Math.round(chosen.padDbu / 2);
  const protoVia: Row = {
    id: "__stitch_probe__",
    net_id: net.id,
    padstackdef_id: chosen.id,
    via_name: chosen.name,
    is_blind_buried: chosen.blindBuried ? "1" : "0",
    layer_from_id: chosen.fromLayerId,
    layer_to_id: chosen.toLayerId,
    bbox_min_x: String(-half),
    bbox_max_x: String(half),
    bbox_min_y: String(-half),
    bbox_max_y: String(half),
  };

  const clearance = copperClearance(board, explicitGap, createViaLayerRadiusLookup(board));
  const accepted: Point[] = [];
  let skippedCount = 0;
  for (const pt of candidates) {
    if (accepted.length >= maxVias) {
      skippedCount += candidates.length - accepted.length - skippedCount;
      break;
    }
    const tooCloseSelf = accepted.some(
      (prev) => Math.hypot(pt.x - prev.x, pt.y - prev.y) < Math.max(chosen.padDbu, pitchDbu - 1),
    );
    if (tooCloseSelf || !clearance.canPlaceVia(protoVia, pt)) {
      skippedCount++;
      continue;
    }
    accepted.push(pt);
  }

  if (dryRun) {
    return {
      dryRun: true,
      mode: modeRaw,
      netId: net.id,
      padstackId: chosen.id,
      placedCount: accepted.length,
      skippedCount,
      vias: accepted.map((pt) => ({
        x: pt.x / 1e6,
        y: pt.y / 1e6,
        netId: net.id,
        padstackId: chosen.id,
      })),
    };
  }

  const placed = accepted.map(pt => insertVia(board, net, chosen, pt.x, pt.y));
  return {
    dryRun: false,
    mode: modeRaw,
    netId: net.id,
    padstackId: chosen.id,
    placedCount: placed.length,
    skippedCount,
    vias: placed,
  };
}
