import { cellInt, type ProjectTables } from "../../orm";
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
  if (!figures.size) return;
  // 与实际图形出片共用对象树，未放置器件的子图形不提供接触。
  const owners = pinOwners(proj);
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
  for (const fig of figures.values()) {
    for (const outer of fig.outer) if (outer.length) copper.addFill(fig.layer, outer, fig.holes.filter(h => h.length));
  }
}
