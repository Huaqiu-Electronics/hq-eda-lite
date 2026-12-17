import { boardError, type BoardEdit, type Row } from "./boardEdit";
import { CurveMath } from "../geometry/curveMath";
import { toDbu } from "./sections";
import { TableId } from "../kicad/write/ids";

const DEFAULT_LINE_WIDTH_MM = 0.2;
const MAX_POINTS = 65_537;

type Point = [number, number];

function requireWritable(board: BoardEdit) {
  if (board.rows("global").some(row => row.key === "DesignReadOnly" && row.value.trim() === "1"))
    throw boardError(403, "board is DesignReadOnly");
}

/** 图形线不继承走线宽度。按工程精度取整后，笔画至少要占一个 DBU。 */
function readWidth(value: unknown) {
  const dbu = typeof value === "number" ? toDbu(value) : NaN;
  if (!Number.isSafeInteger(dbu) || dbu <= 0)
    throw boardError(400, "width must be positive millimeters representable in DBU");
  return dbu;
}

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

/** 从原始线段取极值，避免重复改宽时累积旧包围盒的取整误差。 */
function* extrema(segments: Row[]): Generator<Point> {
  const math = new CurveMath();
  for (const row of segments) {
    const a = { x: Number(row.x1_mm), y: Number(row.y1_mm) };
    const b = { x: Number(row.x2_mm), y: Number(row.y2_mm) };
    yield [a.x, a.y];
    yield [b.x, b.y];
    if (row.segment_type === "1") continue;
    const center = { x: Number(row.cx_mm), y: Number(row.cy_mm) };
    const radius = Number(row.radius_mm);
    if (row.segment_type !== "2" || !Number.isSafeInteger(radius) || radius <= 0 ||
        ![a, b].every(p => Math.abs(math.distance(p, center) - radius) <= Math.max(1, radius * 1e-6)))
      throw boardError(409, "unsupported or invalid line segment");
    const edge = { a, b, center, radius, clockwise: Number(row.clockwise) !== 0 };
    // 用整数偏移构造四个轴向极值，只有落在有向圆弧上的点才影响范围。
    for (const [dx, dy] of [[radius, 0], [0, radius], [-radius, 0], [0, -radius]]) {
      const p = { x: center.x + dx, y: center.y + dy };
      if (math.parameter(edge, p) <= 1) yield [p.x, p.y];
    }
  }
}

/** width_mm/height_mm 表示含笔画的外接矩形，line_width_mm 单独保存真实线宽。 */
function dimensions(points: Iterable<Point>, width: number) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }

  // 整数坐标两侧都向外取整，奇数 DBU 宽度也不会写入半个 DBU。
  const pad = Math.ceil(width / 2);
  const x = minX - pad, y = minY - pad;
  const right = maxX + pad, top = maxY + pad;
  if (![x, y, right, top, right - x, top - y].every(Number.isSafeInteger))
    throw boardError(400, "line bounds exceed the design coordinate range");
  return { origin_x_mm: String(x), origin_y_mm: String(y), width_mm: String(right - x),
    height_mm: String(top - y), line_width_mm: String(width) };
}

function checkLayer(board: BoardEdit, layerId: unknown): asserts layerId is number {
  if (typeof layerId !== "number" || !Number.isSafeInteger(layerId) || layerId <= 0 ||
      !board.rows("layer").some(row => Number(row.layer_id) === layerId))
    throw boardError(400, "layer must be a layer ID from the open board");
}

/** 输入点列和可选线宽均为毫米，返回量化后的实际线宽。 */
export function appendLineFigure(board: BoardEdit, layerId: unknown, inputPoints: unknown,
  widthMm: unknown = DEFAULT_LINE_WIDTH_MM) {
  requireWritable(board);
  checkLayer(board, layerId);
  const points = readPoints(inputPoints);
  const first = points[0], last = points[points.length - 1];
  const width = readWidth(widthMm);
  const bounds = dimensions(points, width);
  const id = board.nextId("line_figure", TableId.LineFigure);
  board.table("line_figure").add({
    id, figure_name: "LineFigure", layer_id: String(layerId),
    ...bounds, is_closed: first[0] === last[0] && first[1] === last[1] ? "1" : "0",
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
  return { id, layerId, segments: points.length - 1, widthMm: width / 1e6 };
}

/** 只更新板级图形主记录。保留段 ID、原生弧、闭合状态和对象树关系。 */
export function updateLineFigureWidth(board: BoardEdit, id: unknown, widthMm: unknown) {
  requireWritable(board);
  if (typeof id !== "string" || !/^[1-9]\d*$/.test(id))
    throw boardError(400, "id must be a positive decimal string");
  const width = readWidth(widthMm);
  const [row] = board.table("line_figure").lookup("id", id);
  if (!row) throw boardError(404, "line not found");
  const nodes = board.table("object_node").lookup("object_id", id);
  if (nodes.length !== 1 || nodes[0].parent_node_id !== "0")
    throw boardError(409, "line must have a unique board-level object node");
  if (Number(row.is_locked)) throw boardError(409, "line is locked");
  const layerId = Number(row.layer_id);
  checkLayer(board, layerId);
  const segments = board.rows("line_figure_segment").filter(segment => segment.line_figure_id === id);
  if (!segments.length) throw boardError(409, "line has no segments");
  Object.assign(row, dimensions(extrema(segments), width));
  board.markSpatialDirty("line_figure", id);
  return { id, layerId, segments: segments.length, widthMm: width / 1e6 };
}
