import { cellInt, cellNum, type ProjectTables } from "../../orm";
import { pinOwners, isUnplacedOwned } from "../board/objectViews";
import { isHoleContour } from "./gerbvCommon";
import { segFromRow } from "./gerbvShapeGeometry";
import type { MidLayerCopper } from "./midLayerCopper";
import type { SegInput } from "./geomSample";

type Contour = (SegInput & { seq: number })[];
type Figure = { layer: number; outer: Contour[]; holes: Contour[] };

/** 固定 Fill 在 area_figure 中独立于可重铺的铜岛。仅索引有去盘要求的正片实铜。 */
export function indexFixedCopper(proj: ProjectTables, layers: Set<number>, copper: MidLayerCopper) {
  const figures = new Map<string, Figure>();
  for (const row of proj.rows("area_figure")) {
    if (!layers.has(+row.layer_id) || !cellInt(row, "is_filled") || cellInt(row, "figure_type") === 3) continue;
    figures.set(row.id, { layer: +row.layer_id, outer: [], holes: [] });
  }
  // 无网弧仍是正片导体。保留图形身份，不能为了去盘计算而创建网络或复制走线。
  const owners = pinOwners(proj);
  const paths = new Map<string, { layer: number; width: number; circle: boolean }>();
  for (const row of proj.rows("graphic_path")) {
    const layer = cellInt(row, "layer_id"), width = cellNum(row, "line_width_mm");
    if (!layers.has(layer) || !(width > 0) || isUnplacedOwned(owners, row.id) ||
        String(row.usage_raw ?? "").toLowerCase().includes("keepout")) continue;
    paths.set(row.id, { layer, width, circle: cellInt(row, "source_shape_type") === 4 });
  }
  if (paths.size) for (const row of proj.rows("graphic_path_segment")) {
    const path = paths.get(row.graphic_path_id);
    if (!path || cellInt(row,"segment_type") !== 2) continue;
    const arc = segFromRow(row, "x1_mm","y1_mm","x2_mm","y2_mm","cx_mm","cy_mm","radius_mm");
    if (!(arc.rad > 0)) continue;
    copper.addRoute(path.layer, "", arc, path.width);
    // 圆图元的路径段为首个半圆，另一半由正式圆类型定义。普通弧不自动闭合。
    if (path.circle) copper.addRoute(path.layer, "", { ...arc,
      x1:arc.x2, y1:arc.y2, x2:arc.x1, y2:arc.y1 }, path.width);
  }
  if (!figures.size) return;
  const contours = new Map<string, Contour>();
  for (const row of proj.rows("area_figure_contour")) {
    const fig = figures.get(row.area_figure_id);
    if (!fig || isUnplacedOwned(owners, row.area_figure_id)) continue;
    const contour: Contour = [];
    contours.set(row.id, contour);
    (isHoleContour(cellInt(row, "contour_type")) ? fig.holes : fig.outer).push(contour);
  }
  for (const row of proj.rows("area_figure_segment")) {
    const target = contours.get(row.contour_id);
    if (!target) continue;
    const seg = segFromRow(row, "x1", "y1", "x2", "y2", "cx", "cy", "radius");
    target.push({ ...seg, seq: cellInt(row, "seq_no") });
  }
  // 孔只属于当前图形，不能拿一块铜面的孔去扣另一块相邻铜面。
  for (const ring of contours.values()) ring.sort((a, b) => a.seq - b.seq);
  for (const [id, fig] of figures) {
    // 从对象树恢复实际器件。不同器件即使共用封装定义也有独立的实例 ID。
    const owner = owners.get(id)?.id;
    for (const outer of fig.outer) if (outer.length) copper.addFill(fig.layer, outer, fig.holes.filter(h => h.length), owner);
  }
}
