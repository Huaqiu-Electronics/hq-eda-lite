import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import { CopperCurveCodec, type CopperContour } from "../../board/copper/curveCodec";

/** 仅从正式版本槽位读取几何，不用包围盒、显示缓存或旧 ACTUAL 冒充 BASE。 */
export class CopperSource {
  baseOrigin(db: DatabaseSync, id: string) {
    const row = db.prepare("SELECT * FROM copper_pour_geometry WHERE pour_id=? AND geom_role='BASE'").get(id);
    return String(row?.origin ?? "");
  }
  read(db: DatabaseSync, id: string, role = "BASE", normalizeActualInput = false) {
    const slots = db.prepare(`SELECT CAST(id AS TEXT) AS id, source_rev, generation, fill_state, origin FROM copper_pour_geometry
      WHERE pour_id=? AND geom_role=?`).all(id, role);
    if (slots.length !== 1) throw boardError(409, `铜区 ${id} 缺少唯一 ${role} 槽位`);
    const slot = slots[0];
    const regions = db.prepare("SELECT CAST(id AS TEXT) AS id FROM copper_pour_region WHERE geometry_id=? ORDER BY seq_no,id").all(String(slot.id));
    const contour = db.prepare("SELECT CAST(id AS TEXT) AS id,contour_type,ring_data,is_closed FROM copper_pour_contour WHERE region_id=? ORDER BY seq_no,id");
    const segment = db.prepare("SELECT * FROM copper_pour_segment WHERE contour_id=? ORDER BY seq_no,id");
    // 导入的参考铜形通常由大量直线组成。先取解码直线所需列，遇到弧或旧表缺列时仍用完整记录。
    const fields = ["segment_type", "x1", "y1", "x2", "y2"];
    const columns = normalizeActualInput && role === "ACTUAL"
      ? new Set(db.prepare("PRAGMA table_info(copper_pour_segment)").all().map(row => row.name)) : undefined;
    const lines = columns && fields.every(name => columns.has(name))
      ? db.prepare(`SELECT ${fields.join(",")} FROM copper_pour_segment WHERE contour_id=? ORDER BY seq_no,id`) : undefined;
    const readSegments = (id: string) => {
      const rows = lines?.all(id);
      return rows && rows.every(row => Number(row.segment_type) === 1) ? rows : segment.all(id);
    };
    const data = regions.map(region => contour.all(String(region.id)).map(row => ({
      role: Number(row.contour_type), ringData: row.ring_data, segments: readSegments(String(row.id)),
    } as CopperContour)));
    if (role === "BASE" && !data.length) throw boardError(409, `铜区 ${id} 缺少 BASE 岛`);
    const codec = new CopperCurveCodec();
    return { slot, curves: role === "BASE" ? codec.sourceRegions(data, () => this.baseOrigin(db, id))
      : codec.regions(data, role === "ACTUAL" && !normalizeActualInput) };
  }
}
