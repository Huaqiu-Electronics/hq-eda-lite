import type { DatabaseSync } from "node:sqlite";
import { boardError, dbu } from "../../board/boardEdit";
import type { CopperPoint } from "../../board/copper/solid";
import { TableId } from "../../kicad/write/ids";
import { idAllocator, repourSolidCopper, writeCopperGeometry } from "./repour";

function turn(a: CopperPoint, b: CopperPoint, c: CopperPoint) {
  return BigInt(b.X - a.X) * BigInt(c.Y - a.Y) - BigInt(b.Y - a.Y) * BigInt(c.X - a.X);
}

function edgesMeet(a: CopperPoint, b: CopperPoint, c: CopperPoint, d: CopperPoint) {
  if (Math.max(a.X, b.X) < Math.min(c.X, d.X) || Math.max(c.X, d.X) < Math.min(a.X, b.X) ||
      Math.max(a.Y, b.Y) < Math.min(c.Y, d.Y) || Math.max(c.Y, d.Y) < Math.min(a.Y, b.Y)) return false;
  return turn(a, b, c) * turn(a, b, d) <= 0n && turn(c, d, a) * turn(c, d, b) <= 0n;
}

function readOutline(value: unknown): CopperPoint[] {
  if (!Array.isArray(value) || value.length < 3 || value.length > 256)
    throw boardError(400, "铜区需要 3 至 256 个顶点");
  const points = value.map(point => {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
        Math.abs(point.x) > 2147 || Math.abs(point.y) > 2147)
      throw boardError(400, "铜区顶点坐标无效");
    return { X: dbu(point.x), Y: dbu(point.y) };
  });
  if (new Set(points.map(p => `${p.X},${p.Y}`)).size !== points.length)
    throw boardError(400, "铜区轮廓包含重复顶点");
  let area = 0n;
  for (const [i, a] of points.entries()) {
    const b = points[(i + 1) % points.length];
    area += BigInt(a.X) * BigInt(b.Y) - BigInt(a.Y) * BigInt(b.X);
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue;
      if (edgesMeet(a, b, points[j], points[(j + 1) % points.length]))
        throw boardError(400, "铜区轮廓自交");
    }
  }
  if (!area) throw boardError(400, "铜区轮廓面积为零");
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
  const input = body as { outline?: unknown; layer?: number; netId?: string; minWidthMm?: number } | null;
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
  if (db.prepare("SELECT 1 FROM copper_pour WHERE layer_id=? LIMIT 1").get(layer))
    throw boardError(409, "当前仅支持同层单铜区");

  const id = idAllocator(db, "copper_pour", TableId.CopperPour)();
  const root = idAllocator(db, "object_node", TableId.ObjectNode)();
  const xs = outline.map(point => point.X);
  const ys = outline.map(point => point.Y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const rules = JSON.stringify({ fill_mode: 1, fill_options: { min_width: dbu(minWidthMm), island_policy: "keep_all" } });
  db.prepare(`
    INSERT INTO copper_pour(id,obj_type,shape_type,figure_name,geometry_type,layer_id,net_id,
      width_mm,height_mm,raw_geom_json,min_x,min_y,max_x,max_y)
    VALUES(?,2,1,'Copper zone',4,?,?,?,?,?,?,?,?,?)
  `).run(id, layer, netId, maxX - minX, maxY - minY, rules, minX, minY, maxX, maxY);
  db.prepare("INSERT INTO object_node(id,object_id,parent_node_id) VALUES(?,?,0)").run(root, id);
  writeCopperGeometry(db, String(id), String(root), "BASE", 1, 0, 0, [{ outer: outline, holes: [] }]);
  return repourSolidCopper(db, String(id));
}
