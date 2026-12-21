import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import { TableId } from "../../kicad/write/ids";
import { CopperRingCodec } from "../../board/copper/ringCodec";
import { CurveMath } from "../../geometry/curveMath";
import type { CurveSet } from "../../geometry/curveTypes";
import type { CopperPrepared } from "./fillService";
import { checkEngineeringOutput } from "../../geometry/engineeringOutput";
import { CopperSource } from "./source";

/** 外环逐边合并范围，避免大型铜区将全部坐标展开成函数参数。 */
export function actualCopperBounds(curves: CurveSet) {
  const math = new CurveMath();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const region of curves) for (const edge of region.outer) {
    const box = math.box(edge);
    minX = Math.min(minX, box.minX); minY = Math.min(minY, box.minY);
    maxX = Math.max(maxX, box.maxX); maxY = Math.max(maxY, box.maxY);
  }
  return minX === Infinity ? { minX: 0, minY: 0, maxX: 0, maxY: 0 } :
    { minX: Math.floor(minX), minY: Math.floor(minY), maxX: Math.ceil(maxX), maxY: Math.ceil(maxY) };
}

/** ACTUAL 原子发布；纯线环存 BLOB，含弧环存原生参数，不创建逐边对象树节点。 */
export class CopperStore {
  private counters = new Map<string, bigint>();
  private generation: number;
  constructor(private db: DatabaseSync) {
    this.generation = Number(db.prepare("SELECT COALESCE(MAX(generation),0) AS n FROM copper_pour_geometry").get()?.n);
    // 删除原代之前固定各表高水位，避免新结果复用正在撤销的记录身份。
    for (const [table, type] of [["copper_pour_geometry", TableId.CopperPourGeometry], ["copper_pour_region", TableId.CopperPourRegion],
      ["copper_pour_contour", TableId.CopperPourContour], ["copper_pour_segment", TableId.CopperPourSegment], ["object_node", TableId.ObjectNode]] as const) {
      const prefix = BigInt(type) << 48n;
      const row = db.prepare(`SELECT CAST(MAX(id) AS TEXT) AS id FROM ${table} WHERE id BETWEEN ? AND ?`).get(prefix, prefix | ((1n << 48n) - 1n));
      this.counters.set(table, row?.id ? BigInt(String(row.id)) : prefix);
    }
  }
  private id(table: string) {
    const value = this.counters.get(table) + 1n;
    if ((value & ((1n << 48n) - 1n)) === 0n) throw boardError(409, "铺铜记录 ID 已用尽");
    this.counters.set(table, value); return value;
  }
  private remove(pour: string) {
    const geometry = "SELECT id FROM copper_pour_geometry WHERE pour_id=? AND geom_role='ACTUAL'";
    const regions = `SELECT id FROM copper_pour_region WHERE geometry_id IN (${geometry})`;
    const contours = `SELECT id FROM copper_pour_contour WHERE region_id IN (${regions})`;
    const segments = `SELECT id FROM copper_pour_segment WHERE contour_id IN (${contours})`;
    for (const query of [segments, contours, regions, geometry]) this.db.prepare(`DELETE FROM object_node WHERE object_id IN (${query})`).run(pour);
    this.db.prepare(`DELETE FROM copper_pour_segment WHERE contour_id IN (${contours})`).run(pour);
    this.db.prepare(`DELETE FROM copper_pour_contour WHERE region_id IN (${regions})`).run(pour);
    this.db.prepare(`DELETE FROM copper_pour_region WHERE geometry_id IN (${geometry})`).run(pour);
    this.db.prepare("DELETE FROM copper_pour_geometry WHERE pour_id=? AND geom_role='ACTUAL'").run(pour);
  }
  write(source: CopperPrepared, result: { curves: CurveSet; state: number; report: object }) {
    checkEngineeringOutput(result.curves);
    const db = this.db, math = new CurveMath();
    const current = db.prepare("SELECT source_rev FROM copper_pour_geometry WHERE pour_id=? AND geom_role='BASE'").get(source.id);
    if (!current || Number(current.source_rev) !== source.revision) throw boardError(409, "铜区 BASE 已变更");
    const root = db.prepare("SELECT CAST(id AS TEXT) AS id FROM object_node WHERE object_id=?").all(source.id);
    if (root.length !== 1) throw boardError(409, "铜区缺少唯一工程对象节点");
    if (!Number.isSafeInteger(++this.generation) || this.generation < 1) throw boardError(409, "铺铜代次无效");
    const revision = Math.max(1, source.revision), diagnostic = JSON.stringify(result.report);
    const hash = createHash("sha256").update(JSON.stringify(source.rules.values)).digest("hex");
    const node = db.prepare("INSERT INTO object_node(id,object_id,parent_node_id) VALUES(?,?,?)");
    const addNode = (id: bigint) => node.run(this.id("object_node"), id, BigInt(String(root[0].id)));
    const contour = db.prepare("INSERT INTO copper_pour_contour(id,region_id,contour_type,seq_no,is_closed,ring_data) VALUES(?,?,?,?,1,?)");
    const segment = db.prepare(`INSERT INTO copper_pour_segment(id,contour_id,seq_no,segment_type,x1,y1,x2,y2,cx,cy,radius,clockwise,start_angle_deg,sweep_angle_deg)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    this.remove(source.id);
    if (revision !== source.revision) db.prepare("UPDATE copper_pour_geometry SET source_rev=? WHERE pour_id=? AND geom_role='BASE'").run(revision, source.id);
    const geometry = this.id("copper_pour_geometry");
    db.prepare(`INSERT INTO copper_pour_geometry(id,pour_id,geom_role,source_rev,generation,fill_state,options_hash,diagnostic,origin)
      VALUES(?,?,'ACTUAL',?,?,?,?,?,'lite_native_ts')`).run(geometry, source.id, revision, this.generation, result.state, hash, diagnostic);
    addNode(geometry);
    for (const [index, region] of result.curves.entries()) {
      const regionId = this.id("copper_pour_region");
      db.prepare("INSERT INTO copper_pour_region(id,geometry_id,seq_no) VALUES(?,?,?)").run(regionId, geometry, index); addNode(regionId);
      for (const [seq, ring] of [region.outer, ...region.holes].entries()) {
        const contourId = this.id("copper_pour_contour"), pureLine = ring.every(edge => !edge.center);
        contour.run(contourId, regionId, seq ? 2 : 1, seq, pureLine ? new CopperRingCodec().encode(ring.map(edge => edge.a)) : null);
        addNode(contourId);
        if (!pureLine) for (const [order, edge] of ring.entries()) segment.run(this.id("copper_pour_segment"), contourId, order,
          edge.center ? 2 : 1, edge.a.x, edge.a.y, edge.b.x, edge.b.y, edge.center?.x ?? 0, edge.center?.y ?? 0,
          edge.radius ?? 0, edge.clockwise ? 1 : 0, edge.center ? Math.atan2(edge.a.y - edge.center.y, edge.a.x - edge.center.x) * 180 / Math.PI : 0,
          math.sweep(edge) * 180 / Math.PI);
      }
    }
    const { minX, minY, maxX, maxY } = actualCopperBounds(result.curves);
    const raw = JSON.stringify({ ...source.rules.raw, fill_state: result.state, last_fill_revision: result.state === 2 ? revision : 0, fill_diagnostic: diagnostic });
    db.prepare("UPDATE copper_pour SET is_filled=?,raw_geom_json=?,min_x=?,min_y=?,max_x=?,max_y=?,width_mm=?,height_mm=? WHERE id=?")
      .run(Number(result.state === 2), raw, minX, minY, maxX, maxY, maxX - minX, maxY - minY, source.id);
    // 工程发布须逐顶点、逐环往返相等；只在同版正式ACTUAL读回通过后返回成功。
    const persisted = new CopperSource().read(db, source.id, "ACTUAL").curves;
    const points = (material: CurveSet) => material.map(region => [region.outer, ...region.holes].map(ring => ring.map(edge => edge.a)));
    if (JSON.stringify(points(persisted)) !== JSON.stringify(points(result.curves))) throw boardError(409, "copper.dto_value_changed");
    return { pourId: source.id, geometryId: String(geometry), sourceRevision: revision, generation: this.generation,
      fillState: result.state, islands: result.curves.length, holes: result.curves.reduce((n, r) => n + r.holes.length, 0), report: result.report };
  }
}
