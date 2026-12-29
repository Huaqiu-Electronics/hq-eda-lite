import type { DatabaseSync } from "node:sqlite";
import { boardError, dbu } from "../../board/boardEdit";
import type { CopperPoint } from "../../board/copper/storedGeometry";
import { outlineBounds, outlineIssue } from "../../geometry/integerOutline";
import { TableId } from "../../kicad/write/ids";
import { idAllocator, writeCopperGeometry } from "./repour";
import { CopperBatch } from "./batch";
import { CopperOptions } from "./options";

function readOutline(value: unknown): CopperPoint[] {
  if (!Array.isArray(value) || value.length < 3 || value.length > 256)
    throw boardError(400, "铜区需要 3 至 256 个顶点");
  const points = value.map(point => {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
        Math.abs(point.x) > 2147 || Math.abs(point.y) > 2147)
      throw boardError(400, "铜区顶点坐标无效");
    return { X: dbu(point.x), Y: dbu(point.y) };
  });
  const issue = outlineIssue(points);
  if (issue) throw boardError(400, {
    duplicate: "铜区轮廓包含重复顶点",
    self_intersection: "铜区轮廓自交",
    zero_area: "铜区轮廓面积为零",
  }[issue]);
  return points;
}

/** 向画布提供当前工程的导电层和可选网络，主键保留为字符串。 */
export function copperCreateOptions(db: DatabaseSync) {
  const layers = db.prepare(`
    SELECT l.layer_id AS id, l.cad_layer_name AS name,
      EXISTS(SELECT 1 FROM copper_pour p WHERE p.layer_id=l.layer_id) AS occupied
    FROM layer l WHERE l.is_conductor<>0 ORDER BY l.conductor_index
  `).all().map(row => ({ id: Number(row.id), name: String(row.name || ""), occupied: Boolean(Number(row.occupied)) }));
  const nets = db.prepare("SELECT CAST(id AS TEXT) AS id, netname AS name FROM constraint_net WHERE id>0 ORDER BY netname").all();
  return { layers, nets };
}

/** 在调用方的同一草稿事务中创建 BASE 并首次重铺。输入坐标和最小铜宽使用 mm。 */
export function createSolidCopper(db: DatabaseSync, body: unknown) {
  const input = body as { outline?: unknown; layer?: number; netId?: string; minWidthMm?: number; minCopperSideMm?: number;
    smooth_mode?: string; smooth_radius_mm?: number; sharp_radius?: number; sharp_radius_mm?: number } | null;
  const outline = readOutline(input?.outline);
  const layer = input?.layer;
  const netId = input?.netId;
  const minWidthMm = input?.minWidthMm ?? 0.25;
  if (!Number.isSafeInteger(layer) || !db.prepare("SELECT 1 FROM layer WHERE layer_id=? AND is_conductor<>0").get(layer))
    throw boardError(400, "请选择有效的导电层");
  if (typeof netId !== "string" || !/^(0|[1-9]\d*)$/.test(netId) ||
      (netId !== "0" && !db.prepare("SELECT 1 FROM constraint_net WHERE id=?").get(netId)))
    throw boardError(400, "请选择工程中的网络");
  if (!Number.isFinite(minWidthMm) || minWidthMm < 0 || minWidthMm > 2147)
    throw boardError(400, "最小铜宽无效");

  const id = idAllocator(db, "copper_pour", TableId.CopperPour)();
  const root = idAllocator(db, "object_node", TableId.ObjectNode)();
  const { minX, minY, maxX, maxY } = outlineBounds(outline);
  const settings = { fill_mode: 1, fill_options: { min_width: dbu(minWidthMm), island_policy: "keep_all" } };
  const rules = JSON.stringify(new CopperOptions().read(JSON.stringify(settings), true, undefined, input).raw);
  db.prepare(`
    INSERT INTO copper_pour(id,obj_type,shape_type,figure_name,geometry_type,layer_id,net_id,
      width_mm,height_mm,raw_geom_json,min_x,min_y,max_x,max_y)
    VALUES(?,2,1,'Copper zone',4,?,?,?,?,?,?,?,?,?)
  `).run(id, layer, netId, maxX - minX, maxY - minY, rules, minX, minY, maxX, maxY);
  db.prepare("INSERT INTO object_node(id,object_id,parent_node_id) VALUES(?,?,0)").run(root, id);
  writeCopperGeometry(db, String(id), String(root), "BASE", 1, 0, 0, [{ outer: outline, holes: [] }]);
  // 新区可能先于既有无网络铜区铺铜；整层按依赖重算，保留各区自己的规则和铜宽。
  // 调用方草稿事务同时覆盖 BASE 创建和整层发布，失败不会留下半成品。
  const batch = new CopperBatch();
  const targets = batch.list(db, { includeSplitPlanes: true }).filter(zone => Number(zone.layer) === layer).map(zone => zone.id);
  return batch.run(db, targets).find(result => result.pourId === String(id))!;
}
