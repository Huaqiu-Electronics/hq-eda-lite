import type { DatabaseSync } from "node:sqlite";
import { boardError, dbu } from "../../board/boardEdit";
import { calculateSolidCopper, subtractTrackKeepouts, type CopperPad, type CopperPoint } from "../../board/copper/solid";
import { decodeCopperRing } from "../../board/copper/storedGeometry";
import { prepareCopperInput, prepareCopperTrackInput } from "./input";

type TrackInput = ReturnType<typeof prepareCopperTrackInput>;
type Contour = {
  role: number;
  ringData?: Uint8Array | string | null;
  segments: Record<string, unknown>[];
};

function samePoint(a: CopperPoint, b: CopperPoint) {
  return a.X === b.X && a.Y === b.Y;
}

function decodeLineRing(contour: Contour): CopperPoint[] {
  const { ringData } = contour;
  const hasRingData = typeof ringData === "string"
    ? !!ringData.replace(/^\\b/, "").trim()
    : !!ringData?.length;
  if (hasRingData) {
    if (contour.segments.length) throw boardError(409, "铺铜轮廓同时包含紧凑点环和逐段几何");
    const points = decodeCopperRing(ringData);
    if (!points) throw boardError(409, "铺铜轮廓的紧凑点环损坏");
    return points.xs.map((X, index) => ({ X, Y: points.ys[index] }));
  }
  if (contour.segments.length < 3 || contour.segments.some(segment => Number(segment.segment_type) !== 1))
    throw boardError(409, "实心铺铜预览需要逐段存储的直线轮廓");

  const starts = contour.segments.map(segment => ({ X: Number(segment.x1), Y: Number(segment.y1) }));
  for (const [index, segment] of contour.segments.entries()) {
    const end = { X: Number(segment.x2), Y: Number(segment.y2) };
    if (!samePoint(end, starts[(index + 1) % starts.length]))
      throw boardError(409, "铺铜轮廓线段没有首尾闭合");
  }
  return starts;
}

function decodeIsland(region: Contour[]) {
  const outer = region.filter(contour => contour.role === 1);
  if (outer.length !== 1 || region.some(contour => contour.role !== 1 && contour.role !== 2))
    throw boardError(409, "铺铜区域必须包含一个外环及其孔");
  return {
    outer: decodeLineRing(outer[0]),
    holes: region.filter(contour => contour.role === 2).map(decodeLineRing),
  };
}

function decodeTracks(tracks: TrackInput["trackObstacles"]) {
  return tracks.map(track => {
    if (Number(track.segment_type) !== 1) throw boardError(409, "实心铺铜预览仅支持直线走线");
    return {
      start: { X: Number(track.x1_mm), Y: Number(track.y1_mm) },
      end: { X: Number(track.x2_mm), Y: Number(track.y2_mm) },
      widthDbu: Number(track.width_dbu),
      clearanceDbu: track.clearanceDbu,
    };
  });
}

/** 用单区 BASE 和异网直线走线试算实心铜面，返回内存预览。 */
export function previewSolidCopperTracks(db: DatabaseSync, pourId: string) {
  const input = prepareCopperTrackInput(db, pourId);
  const islands = subtractTrackKeepouts(input.base.map(decodeIsland), decodeTracks(input.trackObstacles));
  return { pourId, sourceRevision: input.sourceRevision, islands };
}

function sourceMinWidth(rawOptions: string) {
  let options;
  try {
    options = JSON.parse(rawOptions || "{}");
  } catch {
    throw boardError(409, "铜区规则 JSON 无效");
  }
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw boardError(409, "铜区规则格式无效");
  if (options.min_width != null) return Number(options.min_width);
  // KiCad 导入的 min_thickness 保存为以 mm 为单位的单字段列表。
  if (options.min_thickness != null) {
    const values = options.min_thickness;
    if (!Array.isArray(values) || values.length !== 1 || String(values[0]).trim() === "" ||
        !Number.isFinite(Number(values[0])) || Number(values[0]) < 0)
      throw boardError(409, "KiCad 铜区最小铜宽无效");
    return dbu(Number(values[0]));
  }
  return 0;
}

function circle(x: number, y: number, diameter: number, clearanceDbu: number): CopperPad {
  return {
    center: { X: Math.round(x), Y: Math.round(y) },
    widthDbu: diameter, heightDbu: diameter, angleDeg: 0, shape: "circle", clearanceDbu,
  };
}

/** 试算单区实心铜，包含板框、禁铺区、异网走线与焊盘，并返回校验后的内存结果。 */
export function previewSolidCopper(db: DatabaseSync, pourId: string, minWidthDbu?: number) {
  const input = prepareCopperInput(db, pourId);
  const pads = input.padObstacles.flatMap(({ id, pad, holeDbu, holeX, holeY, clearanceDbu }): CopperPad[] => {
    const shape = pad.shape === "square" ? "rect" : pad.shape;
    if (shape !== "circle" && shape !== "rect")
      throw boardError(409, `实心铺铜预览暂不支持焊盘 ${id} 的 ${pad.shape} 形状`);
    const copper: CopperPad = {
      center: { X: Math.round(pad.x), Y: Math.round(pad.y) },
      widthDbu: pad.w, heightDbu: pad.h, angleDeg: pad.angle, shape, clearanceDbu,
    };
    return holeDbu > 0 ? [copper, circle(holeX, holeY, holeDbu, clearanceDbu)] : [copper];
  });
  for (const via of input.viaObstacles) {
    pads.push(circle(via.x, via.y, Math.max(via.diameterDbu, via.holeDbu), via.clearanceDbu));
  }
  const islands = calculateSolidCopper({
    base: input.base.map(decodeIsland),
    board: input.boardOutlines.map(area => decodeIsland(area.rings)),
    keepouts: input.keepouts.map(area => decodeIsland(area.rings)),
    tracks: decodeTracks(input.trackObstacles),
    pads,
    minWidthDbu: minWidthDbu ?? sourceMinWidth(input.rawOptions),
  });
  return { pourId, sourceRevision: input.sourceRevision, islands };
}
