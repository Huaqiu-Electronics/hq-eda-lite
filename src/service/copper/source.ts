import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import { CopperCurveCodec, type CopperContour } from "../../board/copper/curveCodec";

/** 仅从正式版本槽位读取几何，不用包围盒、显示缓存或旧 ACTUAL 冒充 BASE。 */
export class CopperSource {
  /** 历史固定铜可以只有 ACTUAL，仍须检查状态及修订。 */
  fixed(db: DatabaseSync, id: string) {
    const get = db.prepare("SELECT source_rev,fill_state FROM copper_pour_geometry WHERE pour_id=? AND geom_role=?");
    const actual = get.get(id, "ACTUAL"), base = get.get(id, "BASE");
    if (Number(actual?.fill_state) !== 2 || !(Number(actual.source_rev) > 0) ||
        (base && Number(actual.source_rev) !== Math.max(1, Number(base.source_rev))))
      throw boardError(409, "copper.fixed_actual_stale: " + id);
    return this.read(db, id, "ACTUAL", true);
  }

  baseOrigin(db: DatabaseSync, id: string) {
    const row = db.prepare("SELECT * FROM copper_pour_geometry WHERE pour_id=? AND geom_role='BASE'").get(id);
    return String(row?.origin ?? "");
  }
  read(db: DatabaseSync, id: string, role = "BASE", normalizeActualInput = false) {
    // 未接入原生精度解码器时，禁止以公共段代替精确几何或删除已绑定的结果。
    if (db.prepare(`SELECT 1 FROM copper_pour_geometry WHERE pour_id=? AND precision_data IS NOT NULL
        AND (geom_role=? OR ?='BASE')`).get(id, role, role))
      throw boardError(409, "copper.precision_codec_required: " + id);
    const slots = db.prepare(`SELECT CAST(id AS TEXT) AS id, source_rev, generation, fill_state, origin FROM copper_pour_geometry
      WHERE pour_id=? AND geom_role=?`).all(id, role);
    if (slots.length !== 1) throw boardError(409, `铜区 ${id} 缺少唯一 ${role} 槽位`);
    const slot = slots[0];
    const regions = db.prepare("SELECT CAST(id AS TEXT) AS id FROM copper_pour_region WHERE geometry_id=? ORDER BY seq_no,id").all(String(slot.id));
    const contour = db.prepare(`SELECT CAST(id AS TEXT) AS id,contour_type
      FROM copper_pour_contour WHERE region_id=? ORDER BY seq_no,id`);
    const segment = db.prepare("SELECT seq_no,segment_type,x1,y1,x2,y2,cx,cy,radius,sweep_angle_deg FROM copper_pour_segment WHERE contour_id=? ORDER BY seq_no,id");
    const data = regions.map(region => contour.all(String(region.id)).map(row => ({
      role: Number(row.contour_type), segments: segment.all(String(row.id)),
    } as CopperContour)));
    if (role === "BASE" && !data.length) throw boardError(409, `铜区 ${id} 缺少 BASE 岛`);
    const codec = new CopperCurveCodec();
    return { slot, curves: role === "BASE" ? codec.sourceRegions(data, () => this.baseOrigin(db, id))
      : codec.regions(data, role === "ACTUAL" && !normalizeActualInput) };
  }
}
