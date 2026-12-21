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
