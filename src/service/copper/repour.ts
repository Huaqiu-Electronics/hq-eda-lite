import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import { typedId } from "../../board/sections";
import { TableId } from "../../kicad/write/ids";
import type { CopperIsland } from "../../board/copper/storedGeometry";
import { CopperBatch } from "./batch";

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
  const insertContour = db.prepare("INSERT INTO copper_pour_contour(id,region_id,contour_type,seq_no) VALUES(?,?,?,?)");
  const insertSegment = db.prepare(`INSERT INTO copper_pour_segment
    (id,contour_id,seq_no,segment_type,x1,y1,x2,y2,cx,cy,radius,sweep_angle_deg,extra_json)
    VALUES(?,?,?,1,?,?,?,?,NULL,NULL,NULL,NULL,NULL)`);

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

/** 单区重铺与批量重铺共用同一执行流程。 */
export function repourSolidCopper(db: DatabaseSync, pourId: string) {
  return new CopperBatch().run(db, [pourId])[0];
}
