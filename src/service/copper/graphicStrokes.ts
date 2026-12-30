import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import type { TrackRow } from "./input";

/** 只接收板级图形。5000–5999 层的禁布笔画投影到所有铜层，保留原始线宽。 */
export function graphicStrokes(db: DatabaseSync, layers: number[]): TrackRow[] {
  const present = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name));
  if (!present.has("graphic_path")) return [];
  const targets = `FROM graphic_path g WHERE (g.layer_id IN (${layers.map(() => "?").join(",")})
      OR g.layer_id BETWEEN 5000 AND 5999)
      AND g.source_shape_type IN (2,3,4)
      AND NOT EXISTS (SELECT 1 FROM object_node n WHERE n.object_id=g.id AND n.parent_node_id<>0)`;
  const paths = db.prepare(`SELECT CAST(g.id AS TEXT) id, layer_id, source_shape_type, usage_raw,
    origin_x_mm, origin_y_mm, width_mm, height_mm, line_width_mm, raw_geom_json
    ${targets} ORDER BY g.id`).all(...layers);
  if (!paths.length) return [];
  const byId = new Map(paths.map(p => [String(p.id), p]));
  type Segment = Pick<TrackRow, "id" | "segment_type" | "x1_mm" | "y1_mm" | "x2_mm" | "y2_mm" |
    "cx_mm" | "cy_mm" | "radius_mm" | "clockwise">;
  const segments = new Map<string, Segment[]>();
  if (present.has("graphic_path_segment")) {
    const rows = db.prepare(`SELECT CAST(graphic_path_id AS TEXT) path, CAST(id AS TEXT) id,
      segment_type,x1_mm,y1_mm,x2_mm,y2_mm,cx_mm,cy_mm,radius_mm,clockwise
      FROM graphic_path_segment WHERE graphic_path_id IN (SELECT g.id ${targets})
      ORDER BY graphic_path_id,seq_no,id`);
    for (const row of rows.iterate(...layers)) {
      const key = String(row.path);
      if (!segments.has(key)) segments.set(key, []);
      segments.get(key)!.push(row as Segment);
    }
  }
  const result: TrackRow[] = [];
  for (const [id, p] of byId) {
    const layer = Number(p.layer_id), width = Number(p.line_width_mm);
    const global = layer >= 5000 && layer < 6000;
    const circle = Number(p.source_shape_type) === 4;
    if (circle && !global) continue;
    if (!(width > 0)) {
      if (!global) continue;
      throw boardError(409, "graphic_path.invalid_keepout_width " + id);
    }
    const divider = p.usage_raw === "DIVIDE_LINE";
    const common = { effective_layer: layer, graphic: true, divider, pathGroup: "graphic:" + id,
      width_dbu: width, net_id: null, raw_geom_json: global || divider ? "" : String(p.raw_geom_json ?? "") };
    const parts = segments.get(id);
    if (circle) {
      const diameter = Number(p.width_mm);
      if (!(diameter > 0) || diameter !== Number(p.height_mm))
        throw boardError(409, "graphic_path.invalid_keepout_circle " + id);
      // 原生参数圆以 origin 为圆心。AD 图形的 origin 是包围盒左下角，另有圆心段。
      const arc = p.usage_raw === "altium_arc" ? parts?.find(s => Number(s.segment_type) === 2) : undefined;
      const x = Number(arc?.cx_mm ?? p.origin_x_mm), y = Number(arc?.cy_mm ?? p.origin_y_mm);
      const radius = diameter / 2, seam = x + Math.ceil(radius);
      result.push({ ...common, id: "circle:" + id, segment_type: 2, x1_mm: seam, y1_mm: y,
        x2_mm: seam, y2_mm: y, cx_mm: x, cy_mm: y, radius_mm: radius, clockwise: 0 });
      continue;
    }
    if (!parts?.length) throw boardError(409, "graphic_path.missing_segments " + id);
    for (const s of parts) {
      if (![1, 2].includes(Number(s.segment_type)) || (Number(s.segment_type) === 2 && !(Number(s.radius_mm) > 0)))
        throw boardError(409, "graphic_path.invalid_stroke " + id);
      result.push({ ...s, ...common, id: "graphic:" + s.id });
    }
  }
  return result;
}
