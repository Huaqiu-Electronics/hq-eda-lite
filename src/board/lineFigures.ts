import { boardError, type BoardEdit } from "./boardEdit";
import { toDbu } from "./sections";
import { TableId } from "../kicad/write/ids";

const DEFAULT_LINE_WIDTH_MM = 0.2;
const MAX_POINTS = 65_537;

type Point = [number, number];

function readPoints(value: unknown): Point[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_POINTS)
    throw boardError(400, "points must contain 2 to 65537 points");
  const points: Point[] = [];
  for (const point of value) {
    if (!Array.isArray(point) || point.length !== 2 || point.some(
      n => typeof n !== "number" || !Number.isSafeInteger(toDbu(n)) || Math.abs(toDbu(n)) > Number.MAX_SAFE_INTEGER / 4,
    )) throw boardError(400, "point coordinates must be finite millimeters within the design coordinate range");
    const next: Point = [toDbu(point[0]), toDbu(point[1])];
    const previous = points.at(-1);
    if (previous && previous[0] === next[0] && previous[1] === next[1])
      throw boardError(400, "consecutive points must differ");
    points.push(next);
  }
  return points;
}

/** 在工程草稿中追加一条图形线及其有序线段。输入坐标以毫米计，表中的坐标以 DBU 计。 */
export function appendLineFigure(board: BoardEdit, layerId: unknown, inputPoints: unknown) {
  if (typeof layerId !== "number" || !Number.isSafeInteger(layerId) || layerId <= 0 ||
      !board.rows("layer").some(row => Number(row.layer_id) === layerId))
    throw boardError(400, "layer must be a layer ID from the open board");
  const points = readPoints(inputPoints);
  const first = points[0];
  const last = points[points.length - 1];
  const width = toDbu(DEFAULT_LINE_WIDTH_MM);
  let [minX, minY] = first;
  let [maxX, maxY] = first;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }

  const id = board.nextId("line_figure", TableId.LineFigure);
  board.table("line_figure").add({
    id, figure_name: "LineFigure", layer_id: String(layerId),
    origin_x_mm: String(minX - width / 2), origin_y_mm: String(minY - width / 2),
    width_mm: String(maxX - minX + width), height_mm: String(maxY - minY + width),
    line_width_mm: String(width), is_closed: first[0] === last[0] && first[1] === last[1] ? "1" : "0",
  });
  const segments = board.table("line_figure_segment");
  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i - 1];
    const [x2, y2] = points[i];
    segments.add({
      id: board.nextId("line_figure_segment", TableId.LineFigureSegment), line_figure_id: id,
      seq_no: String(i - 1), segment_type: "1",
      x1_mm: String(x1), y1_mm: String(y1), x2_mm: String(x2), y2_mm: String(y2),
    });
  }
  board.addNode(id);
  return { id, layerId, segments: points.length - 1 };
}
