/**
 * pad_geometry_contour(+_segment) helpers.
 * FreePoly / polygon pad outlines live here — not in pad_geometry.raw_geom_json.
 */
import type { Row } from "./boardEdit";
import { TableId } from "../kicad/write/ids";

export type PtDbu = { x: number; y: number };

type EditLike = {
  nextId(table: string, type: number): string;
  table(name: string): {
    add(row: Record<string, string>): unknown;
    remove?(row: Row): void;
  };
  rows?(name: string): Row[];
};

function closeRing(pts: PtDbu[]): PtDbu[] {
  if (pts.length < 2) return pts;
  const a = pts[0]!;
  const b = pts[pts.length - 1]!;
  if (a.x === b.x && a.y === b.y) return pts.slice(0, -1);
  return pts;
}

/**
 * Write one contour (default outer) + line segments for a pad_geometry row.
 * Coordinates are DBU (mm × 1e6), matching area_figure_segment.
 */
/** Remove existing contours/segments for one pad_geometry id (editor rewrite). */
export function clearPadGeometryContours(
  edit: EditLike & { rows(name: string): Row[] },
  padGeometryId: string,
): void {
  const contours = edit
    .rows("pad_geometry_contour")
    .filter((r) => String(r.pad_geometry_id) === String(padGeometryId));
  if (!contours.length) return;
  const cids = new Set(contours.map((c) => String(c.id)));
  const segTable = edit.table("pad_geometry_contour_segment");
  const contourTable = edit.table("pad_geometry_contour");
  for (const s of edit
    .rows("pad_geometry_contour_segment")
    .filter((row) => cids.has(String(row.contour_id)))) {
    segTable.remove?.(s);
  }
  for (const c of contours) contourTable.remove?.(c);
}

export function writePadGeometryContour(
  edit: EditLike,
  padGeometryId: string,
  ptsDbu: PtDbu[],
  opts?: { contourType?: number; seqNo?: number; replace?: boolean },
): string {
  const ring = closeRing(ptsDbu);
  if (ring.length < 3) return "";
  if (opts?.replace && typeof (edit as { rows?: unknown }).rows === "function") {
    clearPadGeometryContours(
      edit as EditLike & { rows(name: string): Row[] },
      padGeometryId,
    );
  }
  const cid = edit.nextId(
    "pad_geometry_contour",
    TableId.PadGeometryContour,
  );
  edit.table("pad_geometry_contour").add({
    id: cid,
    pad_geometry_id: padGeometryId,
    contour_type: String(opts?.contourType ?? 1),
    seq_no: String(opts?.seqNo ?? 0),
  });
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const sid = edit.nextId(
      "pad_geometry_contour_segment",
      TableId.PadGeometryContourSegment,
    );
    edit.table("pad_geometry_contour_segment").add({
      id: sid,
      contour_id: cid,
      seq_no: String(i),
      segment_type: "1",
      x1: String(a.x),
      y1: String(a.y),
      x2: String(b.x),
      y2: String(b.y),
      cx: "0",
      cy: "0",
      radius: "0",
      clockwise: "0",
    });
  }
  return cid;
}

/** Slim FreePoly meta for pad_geometry.raw_geom_json (no pts / outline). */
export function padCustomMetaJson(opts: {
  anchor?: string;
  merged?: boolean;
  kicadShape?: string;
}): string {
  const body: Record<string, unknown> = {
    kicadShape: opts.kicadShape || "custom",
  };
  if (opts.anchor) body.anchor = opts.anchor;
  if (opts.merged) body.merged = true;
  return JSON.stringify(body);
}

/**
 * Outer-ring points (DBU) keyed by pad_geometry id.
 * Prefers contour_type=1 / lowest seq_no; holes are ignored here (FreePoly flash is one ring).
 */
export function loadPadGeometryOuterRings(
  project: { rows(name: string): Row[] },
): Map<string, PtDbu[]> {
  type CMeta = {
    padId: string;
    type: number;
    seq: number;
    segs: { seq: number; x1: number; y1: number; x2: number; y2: number }[];
  };
  const byContour = new Map<string, CMeta>();
  const byPad = new Map<string, CMeta[]>();
  for (const row of project.rows("pad_geometry_contour")) {
    const cid = String(row.id || "").trim();
    const padId = String(row.pad_geometry_id || "").trim();
    if (!cid || !padId || padId === "0" || padId === "-1") continue;
    const meta: CMeta = {
      padId,
      type: Number(row.contour_type) || 1,
      seq: Number(row.seq_no) || 0,
      segs: [],
    };
    byContour.set(cid, meta);
    if (!byPad.has(padId)) byPad.set(padId, []);
    byPad.get(padId)!.push(meta);
  }
  for (const row of project.rows("pad_geometry_contour_segment")) {
    const cid = String(row.contour_id || "").trim();
    const meta = byContour.get(cid);
    if (!meta) continue;
    meta.segs.push({
      seq: Number(row.seq_no) || 0,
      x1: Number(row.x1) || 0,
      y1: Number(row.y1) || 0,
      x2: Number(row.x2) || 0,
      y2: Number(row.y2) || 0,
    });
  }
  const out = new Map<string, PtDbu[]>();
  for (const [padId, list] of byPad) {
    const outer = list
      .filter((c) => c.type !== 2)
      .sort((a, b) => a.seq - b.seq)[0];
    if (!outer) continue;
    const segs = outer.segs.slice().sort((a, b) => a.seq - b.seq);
    if (segs.length < 3) continue;
    const pts: PtDbu[] = segs.map((s) => ({ x: s.x1, y: s.y1 }));
    out.set(padId, pts);
  }
  return out;
}
