/**
 * pad_geometry_contour(+_segment) helpers.
 * FreePoly / polygon pad outlines live here — not in pad_geometry.raw_geom_json.
 */
import type { Row } from "./boardEdit";
import { TableId } from "../kicad/write/ids";

// 旧版 RS-274X AM 图元 4 的后续点上限，含闭合点。导入与制片使用同一约定。
export const LEGACY_OUTLINE_MAX = 50;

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

/** Native outer contour in local DBU. Arc parameters belong to the edge from start to end. */
export type PadContourEdge = {
  seq: number; st: number;
  x1: number; y1: number; x2: number; y2: number;
  cx: number; cy: number; rad: number; cw: boolean;
};

/** Extract the first exterior ring, retaining native edges for curve-aware consumers. */
export function loadPadGeometryOuterEdges(
  project: { rows(name: string): Row[] },
): Map<string, PadContourEdge[]> {
  return loadPadGeometryEdges(project).outer;
}

/** 保持原有首外环投影，另索引具有唯一外环和唯一孔环的几何。 */
export function loadPadGeometryEdges(project: { rows(name: string): Row[] }) {
  type CMeta = {
    padId: string;
    type: number;
    seq: number;
    segs: PadContourEdge[];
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
      st: Number(row.segment_type) || 1,
      cx: Number(row.cx) || 0, cy: Number(row.cy) || 0,
      rad: Number(row.radius) || 0, cw: Number(row.clockwise) === 1,
      seq: Number(row.seq_no) || 0,
      x1: Number(row.x1) || 0,
      y1: Number(row.y1) || 0,
      x2: Number(row.x2) || 0,
      y2: Number(row.y2) || 0,
    });
  }
  const out = new Map<string, PadContourEdge[]>();
  const holes = new Map<string, PadContourEdge[]>();
  for (const [padId, list] of byPad) {
    const outer = list
      .filter((c) => c.type !== 2)
      .sort((a, b) => a.seq - b.seq)[0];
    if (!outer) continue;
    const segs = outer.segs.slice().sort((a, b) => a.seq - b.seq);
    if (segs.length >= 3 || (segs.length === 2 && segs.some(s => s.st === 2))) {
      out.set(padId, segs);
      const hole = list.length === 2 && outer.type === 1 && list.find(c => c.type === 2);
      if (hole) holes.set(padId, hole.segs.sort((a, b) => a.seq - b.seq));
    }
  }
  return { outer: out, holes };
}

/** Polygon consumers need a point view. Sample only here, never in the stored copper ring. */
export function padContourPoints(edges: readonly PadContourEdge[]): PtDbu[] {
  const points: PtDbu[] = [];
  const step = Math.PI / 18; // Existing Artwork macro convention, 10° from the start of each arc.
  for (const e of edges) {
    points.push({ x: e.x1, y: e.y1 });
    if (e.st !== 2 || !(e.rad > 0)) continue;
    const start = Math.atan2(e.y1 - e.cy, e.x1 - e.cx);
    const end = Math.atan2(e.y2 - e.cy, e.x2 - e.cx);
    const dir = e.cw ? -1 : 1;
    const delta = (end - start) * dir;
    const span = delta > 0 ? delta : delta + 2 * Math.PI;
    // The next edge supplies the exact endpoint, including the closing endpoint.
    for (let i = 1; i * step < span; i++) {
      const angle = start + dir * i * step;
      points.push({
        x: Math.round(e.cx + e.rad * Math.cos(angle)),
        y: Math.round(e.cy + e.rad * Math.sin(angle)),
      });
    }
  }
  return points;
}

/** Preserve the point-only API for outline viewers and editor operations. */
export function loadPadGeometryOuterRings(
  project: { rows(name: string): Row[] },
): Map<string, PtDbu[]> {
  const rings = new Map<string, PtDbu[]>();
  for (const [id, edges] of loadPadGeometryOuterEdges(project)) {
    rings.set(id, padContourPoints(edges));
  }
  return rings;
}
