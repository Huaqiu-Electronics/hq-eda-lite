import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import { typedId } from "../../board/sections";
import { TableId } from "../../kicad/write/ids";
import type { CopperIsland } from "../../board/copper/solid";
import { previewSolidCopper } from "./solidPreview";

const READY = 2;
const INITIAL_REVISION = 1;
const LOCAL_ID_MASK = (1n << 48n) - 1n;

export function idAllocator(db: DatabaseSync, table: string, type: number) {
  const prefix = BigInt(type) << 48n;
  const row = db.prepare(`SELECT CAST(MAX(id) AS TEXT) AS id FROM ${table} WHERE id BETWEEN ? AND ?`)
    .get(prefix, prefix | LOCAL_ID_MASK);
  let local = row?.id ? BigInt(String(row.id)) & LOCAL_ID_MASK : 0n;
  return () => {
    if (++local > LOCAL_ID_MASK) throw boardError(409, "铺铜记录 ID 已用尽");
    return BigInt(typedId(type, Number(local)));
  };
}

function validateScope(db: DatabaseSync, pourId: string) {
  const row = db.prepare("SELECT layer_id, shape_type, raw_geom_json FROM copper_pour WHERE id=?").get(pourId);
  if (!row) throw boardError(404, "铜区不存在");
  if (Number(row.shape_type) !== 1) throw boardError(409, "仅支持重铺动态多边形铜区");
  if (db.prepare("SELECT 1 FROM copper_pour WHERE layer_id=? AND id<>? LIMIT 1").get(row.layer_id, pourId))
    throw boardError(409, "当前重铺仅支持同层单铜区");
  let raw;
  let rules;
  try {
    raw = JSON.parse(String(row.raw_geom_json || "{}"));
    rules = raw.fill_options_json == null ? raw.fill_options ?? raw : JSON.parse(raw.fill_options_json);
  } catch {
    throw boardError(409, "铜区填充参数无效");
  }
  if (!rules || typeof rules !== "object" || Array.isArray(rules) ||
      (raw.fill_mode != null && raw.fill_mode !== 1) ||
      (rules.pad_connection != null && rules.pad_connection !== "solid") || rules.thermal_relief === true ||
      rules.avoid_enabled === false || Number(rules.sharp_radius || 0) !== 0 ||
      rules.fixed_copper === true ||
      rules.thermal != null || rules.hatch != null || rules.hatch_square != null ||
      rules.unsupported_source_rules != null ||
      (rules.island_policy != null && rules.island_policy !== "keep_all") ||
      (Array.isArray(raw.fill) && raw.fill.includes("hatch")))
    throw boardError(409, "当前仅支持实心填充、普通避让和保留孤岛");
  const minWidth = rules.min_width;
  if (minWidth != null && (!Number.isSafeInteger(minWidth) || minWidth < 0))
    throw boardError(409, "铜区最小铜宽必须为非负整数 DBU");
  return minWidth as number | undefined;
}

function removeActual(db: DatabaseSync, pourId: string) {
  const geometry = "SELECT id FROM copper_pour_geometry WHERE pour_id=? AND geom_role='ACTUAL'";
  const regions = `SELECT id FROM copper_pour_region WHERE geometry_id IN (${geometry})`;
  const contours = `SELECT id FROM copper_pour_contour WHERE region_id IN (${regions})`;
  const segments = `SELECT id FROM copper_pour_segment WHERE contour_id IN (${contours})`;
  for (const query of [segments, contours, regions, geometry])
    db.prepare(`DELETE FROM object_node WHERE object_id IN (${query})`).run(pourId);
  db.prepare(`DELETE FROM copper_pour_segment WHERE contour_id IN (${contours})`).run(pourId);
  db.prepare(`DELETE FROM copper_pour_contour WHERE region_id IN (${regions})`).run(pourId);
  db.prepare(`DELETE FROM copper_pour_region WHERE geometry_id IN (${geometry})`).run(pourId);
  db.prepare("DELETE FROM copper_pour_geometry WHERE pour_id=? AND geom_role='ACTUAL'").run(pourId);
}

/** 在草稿事务内写入同一套线段轮廓合同，供 BASE 和 ACTUAL 共用。 */
export function writeCopperGeometry(db: DatabaseSync, pourId: string, rootId: string, role: "BASE" | "ACTUAL",
  sourceRevision: number, generation: number, state: number, islands: CopperIsland[]) {
  const allocateGeometry = idAllocator(db, "copper_pour_geometry", TableId.CopperPourGeometry);
  const allocateRegion = idAllocator(db, "copper_pour_region", TableId.CopperPourRegion);
  const allocateContour = idAllocator(db, "copper_pour_contour", TableId.CopperPourContour);
  const allocateSegment = idAllocator(db, "copper_pour_segment", TableId.CopperPourSegment);
  const allocateNode = idAllocator(db, "object_node", TableId.ObjectNode);
  const insertNode = db.prepare("INSERT INTO object_node(id,object_id,parent_node_id) VALUES(?,?,?)");
  const addNode = (id: bigint) => insertNode.run(allocateNode(), id, BigInt(rootId));
  const insertGeometry = db.prepare(`
    INSERT INTO copper_pour_geometry(id,pour_id,geom_role,source_rev,generation,fill_state,origin)
    VALUES(?,?,?,?,?,?,'lite_solid')
  `);
  const insertRegion = db.prepare("INSERT INTO copper_pour_region(id,geometry_id,seq_no) VALUES(?,?,?)");
  const insertContour = db.prepare(`
    INSERT INTO copper_pour_contour(id,region_id,contour_type,seq_no,is_closed) VALUES(?,?,?,?,1)
  `);
  const insertSegment = db.prepare(`
    INSERT INTO copper_pour_segment(id,contour_id,seq_no,segment_type,x1,y1,x2,y2) VALUES(?,?,?,1,?,?,?,?)
  `);

  const geometryId = allocateGeometry();
  insertGeometry.run(geometryId, pourId, role, sourceRevision, generation, state);
  addNode(geometryId);
  for (const [regionIndex, island] of islands.entries()) {
    const regionId = allocateRegion();
    insertRegion.run(regionId, geometryId, regionIndex);
    addNode(regionId);
    for (const [ringIndex, ring] of [island.outer, ...island.holes].entries()) {
      const contourId = allocateContour();
      insertContour.run(contourId, regionId, ringIndex === 0 ? 1 : 2, ringIndex);
      addNode(contourId);
      for (const [index, start] of ring.entries()) {
        const end = ring[(index + 1) % ring.length];
        const segmentId = allocateSegment();
        insertSegment.run(segmentId, contourId, index, start.X, start.Y, end.X, end.Y);
        addNode(segmentId);
      }
    }
  }
  return geometryId;
}

/** 在调用方的工程草稿事务内重铺并替换 ACTUAL。 */
export function repourSolidCopper(db: DatabaseSync, pourId: string) {
  if (!/^[1-9]\d*$/.test(pourId)) throw boardError(400, "请输入有效的铜区 ID");
  const minWidth = validateScope(db, pourId);
  const preview = previewSolidCopper(db, pourId, minWidth);
  const base = db.prepare("SELECT source_rev FROM copper_pour_geometry WHERE pour_id=? AND geom_role='BASE'").get(pourId);
  if (!base || Number(base.source_rev) !== preview.sourceRevision)
    throw boardError(409, "铜区 BASE 已变更，请重新铺铜");
  const sourceRevision = Math.max(INITIAL_REVISION, preview.sourceRevision);
  const generation = Number(db.prepare("SELECT COALESCE(MAX(generation),0) AS value FROM copper_pour_geometry").get()?.value) + 1;
  if (!Number.isSafeInteger(generation) || generation < 1) throw boardError(409, "铺铜代次无效");
  const root = db.prepare("SELECT CAST(id AS TEXT) AS id FROM object_node WHERE object_id=?").get(pourId);
  if (!root?.id) throw boardError(409, "铜区缺少工程对象节点");
  removeActual(db, pourId);
  if (sourceRevision !== preview.sourceRevision)
    db.prepare("UPDATE copper_pour_geometry SET source_rev=? WHERE pour_id=? AND geom_role='BASE'").run(sourceRevision, pourId);
  const geometryId = writeCopperGeometry(db, pourId, String(root.id), "ACTUAL",
    sourceRevision, generation, READY, preview.islands);
  db.prepare("UPDATE copper_pour SET is_filled=? WHERE id=?").run(Number(preview.islands.length > 0), pourId);
  return { pourId, geometryId: String(geometryId), sourceRevision, generation,
    islands: preview.islands.length, holes: preview.islands.reduce((total, island) => total + island.holes.length, 0) };
}
