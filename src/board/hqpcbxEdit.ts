/**
 * .hqpcbx 文本编辑：基于 BoardEdit 事务原子追加走线（trace_path + trace_segment + object_node + 可选 via）并写回。
 */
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
import { addVia, createViaLayerRadiusLookup } from "./vias";
import { createBoardClearanceResolver } from "./boardRules";
import { copperClearance } from "./copperClearance";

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

/** 两端点和多段折线请求统一转为毫米坐标，写入前再量化。 */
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

/** 构造路径和线段的整型 DBU 数据，避免交互校验与批量导入使用不同的落库精度。 */
export function trackRows(ptsDbu: { x: number; y: number }[], layer: number, width: number, resolvedNetId: string) {
  const segCount = ptsDbu.length - 1;
  const route = { net_id: resolvedNetId, layer_id: String(layer), width_mm: String(width) };
  const legs = ptsDbu.slice(1).map((end, i) => ({
    layer_id: route.layer_id, width_mm: route.width_mm, segment_type: "1",
    x1_mm: String(ptsDbu[i].x), y1_mm: String(ptsDbu[i].y),
    x2_mm: String(end.x), y2_mm: String(end.y),
  }));
  return { route, legs, segCount };
}

/** 仅写入已解析的几何及对象树。交互布线在调用前检查角度与间距，SES 保留外部布线结果。 */
export function insertTrack(board: BoardEdit, resolvedNet: string, rows: ReturnType<typeof trackRows>) {
  const { route, legs, segCount } = rows;
  const resolvedNetId = route.net_id;
  const pathId = board.nextId("trace_path", TABLE_TRACE_PATH);
  const first = legs[0], last = legs[segCount - 1];
  board.table("trace_path").add({
    id: pathId,
    ...route,
    segment_count: String(segCount),
    x1_mm: first.x1_mm,
    y1_mm: first.y1_mm,
    x2_mm: last.x2_mm,
    y2_mm: last.y2_mm,
  });
  const parentNodeId = board.addNode(pathId);
  // 兼容旧版仅从线段读取网络的路径，超出安全整数范围的 ID 保留文本。
  const rawNetObj = {
    net: resolvedNet,
    netId: /^\d+$/.test(resolvedNetId) && Number.isSafeInteger(Number(resolvedNetId))
      ? Number(resolvedNetId)
      : resolvedNetId,
  };
  const segmentIds: string[] = [];
  for (let i = 0; i < segCount; i++) {
    // 使用前面校验过的整数坐标，保持每段的线宽与父路径一致。
    const segId = board.nextId("trace_segment", TABLE_TRACE_SEG);
    board.table("trace_segment").add({
      id: segId,
      ...legs[i],
      seq_no: String(i),
      raw_geom_json: JSON.stringify(rawNetObj),
    });
    board.addNode(segId, parentNodeId);
    segmentIds.push(segId);
  }

  return { pathId, segmentIds };
}

/** 按目标网络及真实导体层解析规则。所有子操作共用调用方的编辑事务。 */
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

  // 层号与 Design Rules 中的 layer_id 相同，不使用导体层序号。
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

  // 同时传入名称和 ID 时必须唯一指向同一网络。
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

  // 网络归属确定后才能选择单端或差分线宽，返回值与实际写入精度一致。
  const rules = createBoardClearanceResolver(board);
  const width = rules.trackWidth(resolvedNetId, layer, track.width);
  const widthMm = width / 1e6;
  const rows = trackRows(ptsDbu, layer, width, resolvedNetId);
  const { route, legs, segCount } = rows;
  // 完整检查每一段，失败时连路径 ID 的高水位都不修改。
  copperClearance(board, undefined, createViaLayerRadiusLookup(board), rules)
    .checkTracks(new Map(legs.map(leg => [leg, route])));

  const { pathId, segmentIds } = insertTrack(board, resolvedNet, rows);

  // 随线创建的过孔只允许连接当前网络并跨越目标层。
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
    // 过孔落点由 addVia 校验，此处核对层跨度。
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
    // 单段接口仍可通过 segmentId 引用第一段。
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

export {
  addTrackToHqpcbx,
  typedId,
  toDbu,
  TABLE_TRACE_PATH,
  TABLE_TRACE_SEG,
};
