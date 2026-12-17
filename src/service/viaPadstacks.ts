import { parseViaPsk, resolvePskLayers } from "./viaPsk";
import { writePadGeometryContour } from "../board/padContour";
import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../board/boardEdit";
import { toDbu } from "../board/sections";
import { TableId } from "../kicad/write/ids";

export type ViaPadstack = { name: string; diameter: number; drill: number; xml?: string; outerOnly?: boolean };

/** 保留 HTTP 预览入口名称。预览和 Apply 使用相同的 XML 解析器。 */
export const parseCircularPsk = parseViaPsk;

/** 生成和 BoardEdit 一致的类型主键与高水位，保留撤销、删除后的 ID 历史。 */
function nextId(db: DatabaseSync, table: string, type: number) {
  const base = BigInt(type) << 48n;
  const key = "pcb_lite.max_id." + table;
  const marker = db.prepare("SELECT CAST(id AS TEXT) AS id, value FROM global WHERE key = ?").get(key);
  const stored = db.prepare(`SELECT CAST(MAX(id) AS TEXT) AS id FROM ${table} WHERE id >= ? AND id < ?`)
    .get(base, base + (1n << 48n));
  const high = [base, BigInt(String(stored?.id ?? base)), BigInt(String(marker?.value ?? base))]
    .filter((id) => id >> 48n === BigInt(type)).reduce((a, b) => a > b ? a : b);
  const next = high + 1n;
  if (marker) db.prepare("UPDATE global SET value = ? WHERE id = ?").run(String(next), String(marker.id));
  else db.prepare(`INSERT INTO global (id,key,value) SELECT MIN(-100, COALESCE(MIN(id),0)-1),?,? FROM global`).run(key, String(next));
  return next;
}

/** 在 Via 规则事务中创建已有格式的圆形通孔定义、各层铜焊盘和钻孔。 */
export function createViaPadstack(db: DatabaseSync, pad: ViaPadstack, layers: number[]) {
  if (typeof pad.name !== "string" || !pad.name.trim() || pad.name !== pad.name.trim() ||
      pad.name.length > 128 || /[\r\n]/.test(pad.name) || !Number.isFinite(pad.drill) ||
      !Number.isFinite(pad.diameter) || toDbu(pad.drill) <= 0 || toDbu(pad.diameter) <= toDbu(pad.drill) ||
      pad.diameter > 1000 || layers.length < 2)
    throw boardError(400, "焊盘栈需要唯一名称、至少两层以及 0 < 钻径 < 焊盘直径 ≤ 1000 mm");
  if (db.prepare("SELECT 1 FROM padstack_def WHERE padstack_name = ? OR definition_key = ?").get(pad.name, pad.name))
    throw boardError(409, "焊盘栈名称已存在");
  const from = layers[0], to = layers[layers.length - 1];
  const stack = nextId(db, "padstack_def", TableId.PadstackDef);
  db.prepare(`INSERT INTO padstack_def (id,padstack_name,definition_key,unit_name,object_type,drill_type,layer_from_id,layer_to_id,raw_definition)
    VALUES (?,?,?,'mm',2,1,?,?,?)`).run(stack, pad.name, pad.name, from, to, pad.xml ?? "");
  const { addNode, parent } = stackNodes(db, stack);
  const diameter = toDbu(pad.diameter);
  const insertPad = db.prepare(`INSERT INTO pad_geometry (id,layer_scope,layer_id,pad_use_type,geometry_type,width_mm,height_mm,diameter_mm)
    VALUES (?,?,?,1,2,?,?,?)`);
  for (const [index, layer] of layers.entries()) {
    if (pad.outerOnly && layer !== from && layer !== to) continue;
    const id = nextId(db, "pad_geometry", TableId.PadGeometry);
    insertPad.run(id, layer === from ? "Begin" : layer === to ? "End" : `Inner${index}`, layer, diameter, diameter, diameter);
    addNode(id, parent, index + 1);
  }
  const drill = nextId(db, "drill_geometry", TableId.DrillGeometry);
  db.prepare("INSERT INTO drill_geometry (id,drill_name,drill_type,diameter_mm) VALUES (?,?,1,?)")
    .run(drill, pad.name, toDbu(pad.drill));
  addNode(drill, parent, layers.length + 1);
}

/** 在当前连接内创建定义根节点，几何及钻孔按源顺序挂在同一个父节点上。 */
function stackNodes(db: DatabaseSync, stack: bigint) {
  const addNode = (object: bigint, parent: bigint, order: number) => {
    const id = nextId(db, "object_node", 18);
    db.prepare("INSERT INTO object_node (id,object_id,parent_node_id,sort_order) VALUES (?,?,?,?)").run(id, object, parent, order);
    return id;
  };
  const rootOrder = Number(db.prepare("SELECT COALESCE(MAX(sort_order),0) AS n FROM object_node WHERE parent_node_id=0").get()?.n);
  const parent = addNode(stack, 0n, rootOrder + 1);
  return { addNode, parent };
}

/** 复用板编辑器的轮廓编码。旧工程若无轮廓表则拒绝写入，避免异形焊盘丢失。 */
function outlineStore(db: DatabaseSync) {
  return {
    nextId: (table: string, type: number) => String(nextId(db, table, type)),
    table(name: string) {
      if (!["pad_geometry_contour", "pad_geometry_contour_segment"].includes(name) ||
          !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
        throw boardError(409, "工程缺少异形焊盘轮廓表：" + name);
      return { add(row: Record<string, string>) {
        // 列名仅来自 writePadGeometryContour 的固定记录结构，参数值保持十进制文本。
        const keys = Object.keys(row);
        db.prepare("INSERT INTO " + name + "(" + keys.join(",") + ") VALUES(" + keys.map(() => "?").join(",") + ")")
          .run(...Object.values(row));
      } };
    },
  };
}

/** PSK 独立定义与手工圆孔共用主键和对象树。按实际层展开几何，保留普通、避让和热焊盘用途。 */
export function saveViaPsk(db: DatabaseSync, pad: ReturnType<typeof parseViaPsk>, layers: {id: string; title: string}[]) {
  if (layers.length < 2) throw boardError(400, "PSK 导入需要两个导体层");
  const existing = db.prepare("SELECT raw_definition FROM padstack_def WHERE definition_key=? OR padstack_name=?")
    .get(pad.name, pad.name);
  if (existing) {
    if (existing.raw_definition === pad.xml) return;
    throw boardError(409, "工程已存在不同的同名焊盘栈");
  }
  const resolve = resolvePskLayers(layers);
  const stack = nextId(db, "padstack_def", TableId.PadstackDef);
  const insert = db.prepare(`INSERT INTO padstack_def(id,padstack_name,definition_key,unit_name,object_type,usage_raw,
    drill_type,layer_from_id,layer_to_id,raw_definition) VALUES(?,?,?,?,?,?,?,?,?,?)`);
  insert.run(stack, pad.name, pad.name, pad.unit, pad.drillType ? 2 : 1, pad.usage,
    pad.drillType, layers[0].id, layers[layers.length - 1].id, pad.xml);
  // 支持新版字典的独立金属化字段，同时不改变旧库结构。
  if (db.prepare("SELECT 1 FROM pragma_table_info('padstack_def') WHERE name='plating'").get())
    db.prepare("UPDATE padstack_def SET plating=? WHERE id=?").run(pad.plating, stack);
  const { parent, addNode } = stackNodes(db, stack);
  const geometry = db.prepare(`INSERT INTO pad_geometry(id,layer_scope,layer_id,pad_use_type,geometry_type,shape_class,
    width_mm,height_mm,diameter_mm,corner_radius_mm,offset_x_mm,offset_y_mm,rotation_deg,polygon_side_count,raw_geom_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  // 新库使用正式轮廓表，未具备这些表的旧版工程沿用 ShapeSymbol 的 XML 和 outline 表达。
  const contours = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pad_geometry_contour'").get();
  let order = 0;
  for (const g of pad.pads) {
    // 阻焊层按名称映射；未解析到真实层时禁止错误地写到顶层铜。
    const mask = g.mask && db.prepare("SELECT layer_id FROM layer WHERE logical_layer_name=? OR cad_layer_name=?")
      .get(g.scope, g.scope);
    if (g.mask && !mask) throw boardError(400, "PSK 阻焊层无法映射：" + g.scope);
    for (const layer of mask ? [Number(mask.layer_id)] : resolve(g.scope)) {
      const id = nextId(db, "pad_geometry", TableId.PadGeometry);
      geometry.run(id, g.scope, layer, g.use, g.kind, g.shape, g.width, g.height, g.diameter, g.radius,
        g.x, g.y, g.rotation, g.sides, g.raw);
      if (g.points && contours) writePadGeometryContour(outlineStore(db), String(id), g.points);
      addNode(id, parent, ++order);
    }
  }
  if (!order && !pad.drillType) throw boardError(400, "PSK 在工程中没有可落地的几何");
  if (pad.drillType) {
    const id = nextId(db, "drill_geometry", TableId.DrillGeometry);
    db.prepare(`INSERT INTO drill_geometry(id,drill_name,drill_type,diameter_mm,slot_width_mm,slot_height_mm)
      VALUES(?,?,?,?,?,?)`).run(id, pad.drillName || pad.name, pad.drillType, pad.diameter, pad.slotX, pad.slotY);
    addNode(id, parent, ++order);
  }
}
