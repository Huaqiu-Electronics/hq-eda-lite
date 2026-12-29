import { createHash } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import { TableId } from "../../kicad/write/ids";
import { CurveMath } from "../../geometry/curveMath";
import type { CurveSet } from "../../geometry/curveTypes";
import type { CopperPrepared } from "./fillService";
import { checkEngineeringOutput } from "../../geometry/engineeringOutput";
type Output = { curves: CurveSet; state: number; report: object };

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

/** ACTUAL 原子发布。工程输出仅允许整数直线环，BASE 的原生弧段不参与写入。 */
export class CopperStore {
  private counters = new Map<string, bigint>();
  private generation: number;
  private readonly insertRegion: StatementSync;
  private readonly insertNode: StatementSync;
  private readonly insertContour: StatementSync;
  private readonly insertSegment: StatementSync;
  private readonly segments: StatementSync;
  private readonly slots: StatementSync;
  private readonly regions: StatementSync;
  private readonly contours: StatementSync;
  constructor(private db: DatabaseSync) {
    this.insertRegion = db.prepare("INSERT INTO copper_pour_region(id,geometry_id,seq_no) VALUES(?,?,?)");
    this.insertNode = db.prepare("INSERT INTO object_node(id,object_id,parent_node_id) VALUES(?,?,?)");
    this.insertContour = db.prepare("INSERT INTO copper_pour_contour(id,region_id,contour_type,seq_no) VALUES(?,?,?,?)");
    this.insertSegment = db.prepare(`INSERT INTO copper_pour_segment
      (id,contour_id,seq_no,segment_type,x1,y1,x2,y2,cx,cy,radius,sweep_angle_deg,extra_json)
      VALUES(?,?,?,1,?,?,?,?,NULL,NULL,NULL,NULL,NULL)`);
    this.segments = db.prepare(`SELECT seq_no,segment_type,x1,y1,x2,y2,cx,cy,radius,sweep_angle_deg,extra_json
      FROM copper_pour_segment WHERE contour_id=? ORDER BY seq_no,id`);
    this.slots = db.prepare(`SELECT CAST(id AS TEXT) AS id,source_rev,generation,fill_state
    FROM copper_pour_geometry WHERE pour_id=? AND geom_role='ACTUAL'`);
    this.regions = db.prepare(`SELECT CAST(id AS TEXT) AS id,seq_no
    FROM copper_pour_region WHERE geometry_id=? ORDER BY seq_no,id`);
    this.contours = db.prepare(`SELECT CAST(id AS TEXT) AS id,contour_type,seq_no
      FROM copper_pour_contour WHERE region_id=? ORDER BY seq_no,id`);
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

  // 调用者持有工程保存点。先读高水位，再按目标集合删除旧代，最后按原顺序分配新 ID。
  writeBatch(entries: { source: CopperPrepared; output: Output }[]) {
    const roots = new Map<string, bigint>();
    for (const { output } of entries) checkEngineeringOutput(output.curves);
    // 每个参数块只扫描一次对象树，兼容 SQLite 较低的绑定参数上限。
    for (let i = 0; i < entries.length; i += 500) {
      const ids = entries.slice(i, i + 500).map(e => e.source.id);
      const params = ids.map(() => "?").join(",");
      const rows = this.db.prepare(`SELECT CAST(object_id AS TEXT) AS pour, CAST(id AS TEXT) AS node
        FROM object_node WHERE object_id IN (${params})`).all(...ids);
      for (const row of rows) {
        const id = String(row.pour);
        if (roots.has(id)) throw boardError(409, "铜区缺少唯一工程对象节点");
        roots.set(id, BigInt(String(row.node)));
      }
      if (ids.some(id => !roots.has(id))) throw boardError(409, "铜区缺少唯一工程对象节点");
      this.remove(ids, params);
    }
    const published = entries.map(({ source, output }) => this.write(source, output, roots.get(source.id)!));
    // 全部写入后再核对，后续写入或触发器若改变前面铜区的结果，也会使整批失败。
    for (const [i, result] of published.entries()) this.verify(result, entries[i].output.curves);
    return published;
  }

  private remove(ids: string[], params: string) {
    const geometry = `SELECT id FROM copper_pour_geometry WHERE pour_id IN (${params}) AND geom_role='ACTUAL'`;
    if (this.db.prepare(`SELECT 1 FROM copper_pour_geometry WHERE pour_id IN (${params})
      AND precision_data IS NOT NULL LIMIT 1`).get(...ids)) throw boardError(409, "copper.precision_codec_required");
    if (!this.db.prepare(geometry).get(...ids)) return;
    const regions = `SELECT id FROM copper_pour_region WHERE geometry_id IN (${geometry})`;
    const contours = `SELECT id FROM copper_pour_contour WHERE region_id IN (${regions})`;
    this.db.prepare(`WITH old_geom AS (${geometry}),
      old_regions AS (SELECT id FROM copper_pour_region WHERE geometry_id IN old_geom),
      old_contours AS (SELECT id FROM copper_pour_contour WHERE region_id IN old_regions)
      DELETE FROM object_node WHERE object_id IN (
        SELECT id FROM copper_pour_segment WHERE contour_id IN old_contours
        UNION ALL SELECT id FROM old_contours UNION ALL SELECT id FROM old_regions UNION ALL SELECT id FROM old_geom
      )`).run(...ids);
    this.db.prepare(`DELETE FROM copper_pour_segment WHERE contour_id IN (${contours})`).run(...ids);
    this.db.prepare(`DELETE FROM copper_pour_contour WHERE region_id IN (${regions})`).run(...ids);
    this.db.prepare(`DELETE FROM copper_pour_region WHERE geometry_id IN (${geometry})`).run(...ids);
    this.db.prepare(`DELETE FROM copper_pour_geometry WHERE pour_id IN (${params}) AND geom_role='ACTUAL'`).run(...ids);
  }

  private write(source: CopperPrepared, result: Output, root: bigint) {
    const db = this.db;
    const current = db.prepare("SELECT source_rev FROM copper_pour_geometry WHERE pour_id=? AND geom_role='BASE'").get(source.id);
    if (!current || Number(current.source_rev) !== source.revision) throw boardError(409, "铜区 BASE 已变更");
    if (!Number.isSafeInteger(++this.generation) || this.generation < 1) throw boardError(409, "铺铜代次无效");
    const revision = Math.max(1, source.revision), diagnostic = JSON.stringify(result.report);
    const options = source.rules.raw.fill_options_json ?? "{}";
    const hash = createHash("sha256").update(options).digest("hex");
    const addNode = (id: bigint) => this.insertNode.run(this.id("object_node"), id, root);
    if (revision !== source.revision) db.prepare("UPDATE copper_pour_geometry SET source_rev=? WHERE pour_id=? AND geom_role='BASE'").run(revision, source.id);
    const geometry = this.id("copper_pour_geometry");
    db.prepare(`INSERT INTO copper_pour_geometry(id,pour_id,geom_role,source_rev,generation,fill_state,options_hash,diagnostic,origin)
      VALUES(?,?,'ACTUAL',?,?,?,?,?,'lite_native_ts')`).run(geometry, source.id, revision, this.generation, result.state, hash, diagnostic);
    addNode(geometry);
    for (const [index, region] of result.curves.entries()) {
      const regionId = this.id("copper_pour_region");
      this.insertRegion.run(regionId, geometry, index);
      addNode(regionId);
      for (const [seq, ring] of [region.outer, ...region.holes].entries()) {
        const contourId = this.id("copper_pour_contour");
        this.insertContour.run(contourId, regionId, seq ? 2 : 1, seq);
        for (const [n, { a, b }] of ring.entries())
          this.insertSegment.run(this.id("copper_pour_segment"), contourId, n, a.x, a.y, b.x, b.y);
        addNode(contourId);
      }
    }
    const { minX, minY, maxX, maxY } = actualCopperBounds(result.curves);
    db.prepare("UPDATE copper_pour SET properties_json=?,min_x=?,min_y=?,max_x=?,max_y=? WHERE id=?")
      .run(JSON.stringify(source.rules.raw), minX, minY, maxX, maxY, source.id);
    return { pourId: source.id, geometryId: String(geometry), sourceRevision: revision, generation: this.generation,
      fillState: result.state, islands: result.curves.length, holes: result.curves.reduce((n, r) => n + r.holes.length, 0), report: result.report };
  }

  // 写前已检查拓扑。读回必须证明同代、同岛、同孔角色、同顺序且逐点完全相等，
  // 此时闭合直线环的每条边已唯一确定，无须重建对象树再次扫描交叉。
  private verify(result: { pourId: string; geometryId: string; sourceRevision: number; generation: number; fillState: number },
    expected: CurveSet) {
    const changed = () => boardError(409, "copper.dto_value_changed");
    const slots = this.slots.all(result.pourId);
    if (slots.length !== 1 || slots[0].id !== result.geometryId || Number(slots[0].source_rev) !== result.sourceRevision ||
        Number(slots[0].generation) !== result.generation || Number(slots[0].fill_state) !== result.fillState) throw changed();
    const regions = this.regions.all(result.geometryId);
    if (regions.length !== expected.length) throw changed();
    for (const [i, region] of regions.entries()) {
      if (Number(region.seq_no) !== i) throw changed();
      const rings = [expected[i].outer, ...expected[i].holes];
      let index = 0;
      for (const row of this.contours.iterate(region.id)) {
        if (index >= rings.length || Number(row.seq_no) !== index ||
            Number(row.contour_type) !== (index ? 2 : 1)) throw changed();
        const ring = rings[index];
        let n = 0;
        for (const s of this.segments.iterate(row.id)) {
          const edge = ring[n];
          if (!edge || Number(s.seq_no) !== n || Number(s.segment_type) !== 1 ||
              Number(s.x1) !== edge.a.x || Number(s.y1) !== edge.a.y ||
              Number(s.x2) !== edge.b.x || Number(s.y2) !== edge.b.y ||
              s.cx != null || s.cy != null || s.radius != null || s.sweep_angle_deg != null || s.extra_json != null) throw changed();
          n++;
        }
        if (n !== ring.length) throw changed();
        index++;
      }
      if (index !== rings.length) throw changed();
    }
  }
}
