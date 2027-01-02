import { cellInt, type ProjectTables } from "../../orm";
import { V5_LAYER_TYPE } from "../board/v5Layers";
import type { SegInput } from "./geomSample";
import type { GerbvImage } from "./gerbvNative";
import { segFromRow, segsToLpcCmds } from "./gerbvShapeGeometry";

const kPhotoplotOutlineUsage = "ALLEGRO_PHOTOPLOT_OUTLINE";

/** The manufacturing Plot Outline is an input to the negative copper film. */
export function isAllegroPhotoplotOutline(row: Record<string, string>): boolean {
  return cellInt(row, "layer_id", -1) === V5_LAYER_TYPE.PlotOutline &&
    row.usage_raw === kPhotoplotOutlineUsage;
}

export function projectPhotoplotOutline(proj: ProjectTables): SegInput[] | undefined {
  const outlines = proj.rows("area_figure").filter(isAllegroPhotoplotOutline);
  if (outlines.length !== 1) return;
  const contours = proj.rows("area_figure_contour").filter(
    (row) => row.area_figure_id === outlines[0]!.id,
  );
  if (contours.length !== 1 || cellInt(contours[0]!, "contour_type") !== 1) return;
  const segments = proj.rows("area_figure_segment")
    .filter((row) => row.contour_id === contours[0]!.id)
    .sort((a, b) => cellInt(a, "seq_no") - cellInt(b, "seq_no"))
    .map((row) => segFromRow(row, "x1", "y1", "x2", "y2", "cx", "cy", "radius"));
  // A missing segment or an open manufacturing contour cannot define a film background.
  if (segments.length < 3 || segments.some((seg, i) => {
    const next = segments[(i + 1) % segments.length]!;
    return seg.x2 !== next.x1 || seg.y2 !== next.y1;
  })) return;
  return segments;
}

/** 正片的制造框只选完全在框外的普通闪盘。坐标、直径均以工程纳米单位传入。 */
export function outsidePhotoplotFrame(proj: ProjectTables) {
  const edges=projectPhotoplotOutline(proj);
  if (edges?.length!==4) return;
  // 单一闭环必须是四个不同的直角顶点。不能从弧、折返边或多个框估算窗口。
  if (edges.some(e=>e.st!==1 || (e.x1===e.x2)===(e.y1===e.y2))) return;
  const xs=new Set(edges.map(e=>e.x1)), ys=new Set(edges.map(e=>e.y1));
  if (xs.size!==2 || ys.size!==2 || new Set(edges.map(e=>e.x1+","+e.y1)).size!==4) return;
  const left=Math.min(...xs), right=Math.max(...xs), bottom=Math.min(...ys), top=Math.max(...ys);
  return (x:number,y:number,diameter:number) => {
    // 窗口和闪盘外框只要相交或相切，保留整个闪盘。这里不裁剪区域或钻孔。
    const r=diameter/2;
    return x+r<left || x-r>right || y+r<bottom || y-r>top;
  };
}

/** PIN 胶片的板框限单一闭合矩形，不用铜皮或焊盘包围盒补缺。 */
export function solderPadFrame(proj: ProjectTables) {
  const figures = proj.rows("area_figure").filter(r => Number(r.layer_id) === 3000 &&
    r.usage_raw === "BOARD_GEOMETRY" && /^allegro_board_outline_\d+$/.test(r.figure_name ?? ""));
  if (figures.length !== 1) return;
  const rings = proj.rows("area_figure_contour").filter(r => r.area_figure_id === figures[0]!.id);
  if (rings.length !== 1 || Number(rings[0]!.contour_type) !== 1) return;
  const edges = proj.rows("area_figure_segment").filter(r => r.contour_id === rings[0]!.id)
    .sort((a, b) => cellInt(a, "seq_no") - cellInt(b, "seq_no"));
  if (edges.length !== 4) return;
  const xs = edges.map(e => cellInt(e, "x1")), ys = edges.map(e => cellInt(e, "y1"));
  for (const [i, e] of edges.entries()) {
    const j = (i + 1) % 4;
    if (cellInt(e, "segment_type") !== 1 || cellInt(e, "x2") !== xs[j] || cellInt(e, "y2") !== ys[j]) return;
    // 每条边只改变一个坐标，且不能折回相同顶点。
    if ((xs[i] === xs[j]) === (ys[i] === ys[j])) return;
    if (xs[i] === xs[(i + 2) % 4] || ys[i] === ys[(i + 2) % 4]) return;
  }
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}

/** 负片上嵌在其它岛 VOID 内的 ACTUAL 岛，在宿主暗孔之后再开窗。 */
export function renderNestedPhotoplotWindows(image: GerbvImage, windows: SegInput[][]): void {
  if (!windows.length) return;
  image.appendRegionLpc?.([], windows.map((ring) => segsToLpcCmds(ring)), { collapseNearCircle: false });
}

type Ring = { xs: number[]; ys: number[] };

function bounds(r: Ring) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < r.xs.length; i++) {
    minX = Math.min(minX, r.xs[i]!); maxX = Math.max(maxX, r.xs[i]!);
    minY = Math.min(minY, r.ys[i]!); maxY = Math.max(maxY, r.ys[i]!);
  }
  return { minX, minY, maxX, maxY };
}

/** 从正式铺铜次序恢复批次。只接受整层完整的连续层级，避免旧工程被部分重排。 */
export function declaredNegativeDepths(orders:readonly number[]):number[] | undefined {
  if (!orders.length || orders.some(n=>!Number.isSafeInteger(n) || n<1 || n>orders.length)) return;
  const levels=new Set(orders);
  if (orders.some(n=>n>levels.size)) return;
  return orders.map(n=>n-1);
}

function inside(r: Ring, x: number, y: number) {
  let hit = false;
  for (let i = 0, j = r.xs.length - 1; i < r.xs.length; j = i++) {
    const xi = r.xs[i]!, yi = r.ys[i]!, xj = r.xs[j]!, yj = r.ys[j]!;
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

/** 每个岛的嵌套深度：其外环全部落在另一岛某个 VOID 内时，深度为该宿主深度加一。 */
export function photoplotNestingDepths(islands: readonly { outers: Ring[]; holes: Ring[] }[]): number[] {
  const outerBoxes = islands.map(i => bounds({ xs: i.outers.flatMap(o => o.xs), ys: i.outers.flatMap(o => o.ys) }));
  const host = islands.map(() => -1);
  islands.forEach((owner, h) => {
    for (const hole of owner.holes) {
      if (hole.xs.length < 3) continue;
      const b = bounds(hole);
      islands.forEach((island, i) => {
        const o = outerBoxes[i]!;
        if (i === h || host[i]! >= 0 || o.minX < b.minX || o.minY < b.minY || o.maxX > b.maxX || o.maxY > b.maxY) return;
        if (island.outers.every(r => r.xs.length && r.xs.every((x, k) => inside(hole, x, r.ys[k]!)))) host[i] = h;
      });
    }
  });
  return islands.map((_, i) => {
    let depth = 0;
    for (let k = host[i]!; k >= 0; k = host[k]!) {
      if (++depth > islands.length) return 0;
    }
    return depth;
  });
}

/** Paint the dark frame and the union of clear ACTUAL islands before dark pad/void exposures. */
export function renderPhotoplotWindows(
  image: GerbvImage,
  outline: SegInput[],
  windows: SegInput[][],
): void {
  image.appendRegionLpc?.(
    segsToLpcCmds(outline),
    windows.map((ring) => segsToLpcCmds(ring)),
    { collapseNearCircle: false },
  );
}
