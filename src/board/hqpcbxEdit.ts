/**
 * .hqpcbx 文本编辑：基于 BoardEdit 事务原子追加走线（trace_path + trace_segment + object_node + 可选 via）并写回。
 */
import fs from "fs";
import path from "path";
import {
  BoardEdit,
  Input,
  boardError,
  dbu,
  editBoard,
  numberArg,
} from "./boardEdit";
import { conductorLayers, copperSpan } from "./layerSpan";
import { toDbu, typedId } from "./sections";
import { addVia } from "./vias";

const TABLE_TRACE_PATH = 28;
const TABLE_TRACE_SEG = 31;

function assertAngle45(x1: number, y1: number, x2: number, y2: number) {
  const dx = Math.abs(x2 - x1);
  const dy = Math.abs(y2 - y1);
  if (dx === 0 && dy === 0) {
    throw boardError(400, "zero-length track");
  }
  if (dx === 0 || dy === 0 || dx === dy) return;
  throw boardError(
    400,
    "track must be H/V/45° (got dx=" + dx + " dy=" + dy + " dbu)",
  );
}

function normalizePointsMm(track: Record<string, unknown>): {
  x: number;
  y: number;
}[] {
  if (track.points !== undefined) {
    if (!Array.isArray(track.points) || track.points.length < 2) {
      throw boardError(400, "points must be an array with >= 2 vertices");
    }
    const pts: { x: number; y: number }[] = [];
    for (const p of track.points) {
      if (Array.isArray(p) && p.length >= 2) {
        pts.push({
          x: numberArg(p[0], "point x"),
          y: numberArg(p[1], "point y"),
        });
      } else if (p && typeof p === "object" && !Array.isArray(p)) {
        const o = p as Record<string, unknown>;
        pts.push({
          x: numberArg(o.x, "point x"),
          y: numberArg(o.y, "point y"),
        });
      } else {
        throw boardError(400, "invalid point in points[]");
      }
    }
    return pts;
  }
  if (
    track.x1 === undefined ||
    track.y1 === undefined ||
    track.x2 === undefined ||
    track.y2 === undefined
  ) {
    throw boardError(400, "need points[] or x1,y1,x2,y2");
  }
  return [
    { x: numberArg(track.x1, "x1"), y: numberArg(track.y1, "y1") },
    { x: numberArg(track.x2, "x2"), y: numberArg(track.y2, "y2") },
  ];
}

function normalizeNetIdInput(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw boardError(400, "netId must be a positive integer or non-empty string");
    }
    return String(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw boardError(400, "netId must be a non-empty string");
    }
    return trimmed;
  }
  throw boardError(400, "netId must be a string or integer");
}

function normalizeNetNameInput(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw boardError(400, "net must be a non-empty string");
  }
  return raw.trim();
}

export function appendTrackAndVias(
  board: BoardEdit,
  track: Record<string, unknown>,
) {
  if (
    board
      .rows("global")
      .some((r) => r.key === "DesignReadOnly" && r.value.trim() === "1")
  ) {
    throw boardError(403, "board is DesignReadOnly");
  }

  const ptsMm = normalizePointsMm(track);
  const ptsDbu = ptsMm.map((p) => ({ x: dbu(p.x), y: dbu(p.y) }));
  for (let i = 0; i < ptsDbu.length - 1; i++) {
    assertAngle45(
      ptsDbu[i].x,
      ptsDbu[i].y,
      ptsDbu[i + 1].x,
      ptsDbu[i + 1].y,
    );
  }

  const widthMm =
    track.width !== undefined ? numberArg(track.width, "width") : 0.25;
  const width = dbu(widthMm);
  if (width <= 0) {
    throw boardError(400, "track width must be positive");
  }

  let layer = 0;
  if (track.layer !== undefined) {
    if (
      typeof track.layer !== "number" ||
      !Number.isInteger(track.layer)
    ) {
      throw boardError(400, "layer must be an integer copper layer ID");
    }
    layer = track.layer;
  }
  const copper = conductorLayers(board);
  if (!copper.includes(String(layer))) {
    throw boardError(400, "unknown copper layer " + layer);
  }

  if (track.vias !== undefined && !Array.isArray(track.vias)) {
    throw boardError(400, "vias must be an array");
  }
  const viaInputs = (track.vias as unknown[] | undefined) || [];

  const reqNetId = normalizeNetIdInput(track.netId);
  const reqNetName = normalizeNetNameInput(track.net);
  const definedNets = board.rows("constraint_net");
  let resolvedNetId = "1";
  let resolvedNet = "GND";
  if (reqNetId !== undefined || reqNetName !== undefined) {
    const matches = definedNets.filter(
      (r) =>
        (reqNetId === undefined || r.id === reqNetId) &&
        (reqNetName === undefined || r.netname === reqNetName),
    );
    if (matches.length !== 1) {
      throw boardError(400, "unknown or inconsistent track net");
    }
    resolvedNetId = matches[0].id;
    resolvedNet = matches[0].netname;
  } else {
    const defaultNet = definedNets.find((r) => r.id === "1");
    if (defaultNet) {
      resolvedNetId = defaultNet.id;
      resolvedNet = defaultNet.netname;
    } else if (viaInputs.length > 0) {
      throw boardError(400, "track net or netId is required");
    }
  }

  const segCount = ptsDbu.length - 1;
  const pathId = board.nextId("trace_path", TABLE_TRACE_PATH);
  const first = ptsDbu[0];
  const last = ptsDbu[ptsDbu.length - 1];
  board.table("trace_path").add({
    id: pathId,
    net_id: resolvedNetId,
    layer_id: String(layer),
    width_mm: String(width),
    segment_count: String(segCount),
    x1_mm: String(first.x),
    y1_mm: String(first.y),
    x2_mm: String(last.x),
    y2_mm: String(last.y),
  });
  const parentNodeId = board.addNode(pathId);
  const rawNetObj = {
    net: resolvedNet,
    netId: /^\d+$/.test(resolvedNetId) && Number.isSafeInteger(Number(resolvedNetId))
      ? Number(resolvedNetId)
      : resolvedNetId,
  };
  const segmentIds: string[] = [];
  for (let i = 0; i < segCount; i++) {
    const a = ptsDbu[i];
    const b = ptsDbu[i + 1];
    const segId = board.nextId("trace_segment", TABLE_TRACE_SEG);
    board.table("trace_segment").add({
      id: segId,
      layer_id: String(layer),
      seq_no: String(i),
      segment_type: "1",
      x1_mm: String(a.x),
      y1_mm: String(a.y),
      x2_mm: String(b.x),
      y2_mm: String(b.y),
      width_mm: String(width),
      raw_geom_json: JSON.stringify(rawNetObj),
    });
    board.addNode(segId, parentNodeId);
    segmentIds.push(segId);
  }

  const vias = viaInputs.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw boardError(400, "each via must be a JSON object");
    }
    const viaArgs = item as Input;
    const viaNetId = normalizeNetIdInput(viaArgs.netId);
    const viaNet = normalizeNetNameInput(viaArgs.net);
    if (viaNetId !== undefined && viaNetId !== resolvedNetId) {
      throw boardError(400, "via netId must match track net");
    }
    if (viaNet !== undefined && viaNet !== resolvedNet) {
      throw boardError(400, "via net must match track net");
    }
    const created = addVia(board, {
      ...viaArgs,
      netId: resolvedNetId,
      net: resolvedNet,
    });
    const viaSpan = copperSpan(
      copper,
      String(created.fromLayer),
      String(created.toLayer),
    );
    if (!viaSpan.includes(String(layer))) {
      throw boardError(
        400,
        "via layer span does not include track layer " + layer,
      );
    }
    return created;
  });

  return {
    pathId,
    segmentIds,
    segmentId: segmentIds[0],
    net: resolvedNet,
    netId: resolvedNetId,
    layer,
    widthMm,
    points: ptsMm.map((p) => [p.x, p.y]),
    x1: ptsMm[0].x,
    y1: ptsMm[0].y,
    x2: ptsMm[ptsMm.length - 1].x,
    y2: ptsMm[ptsMm.length - 1].y,
    segmentCount: segCount,
    ...(track.vias !== undefined ? { vias } : {}),
  };
}

/**
 * 在 .hqpcbx 原子追加一条走线（及可选过孔）；任一子操作失败整笔回滚。
 */
function addTrackToHqpcbx(filePath: string, track: Record<string, unknown>) {
  return editBoard(filePath, (board) => appendTrackAndVias(board, track));
}

/**
 * 保存：目前编辑直接写盘；本函数用于显式 save / save-as。
 */
function saveHqpcbx(srcPath: string, destPath?: string) {
  const src = path.resolve(srcPath);
  const dest = path.resolve(destPath || src);
  if (path.extname(src).toLowerCase() !== ".hqpcbx") {
    throw boardError(403, "save only supports .hqpcbx");
  }
  if (path.extname(dest).toLowerCase() !== ".hqpcbx") {
    throw boardError(403, "save destination must be .hqpcbx");
  }
  if (dest !== src) {
    fs.copyFileSync(src, dest);
  } else {
    const st = fs.statSync(src);
    fs.utimesSync(src, st.atime, new Date());
  }
  return { path: dest, bytes: fs.statSync(dest).size };
}

export {
  addTrackToHqpcbx,
  saveHqpcbx,
  typedId,
  toDbu,
  TABLE_TRACE_PATH,
  TABLE_TRACE_SEG,
};
