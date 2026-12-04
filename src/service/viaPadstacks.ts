import { DOMParser } from "@xmldom/xmldom";
import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../board/boardEdit";
import { toDbu } from "../board/sections";
import { TableId } from "../kicad/write/ids";

export type ViaPadstack = { name: string; diameter: number; drill: number; xml?: string; outerOnly?: boolean };

/** 读取可无损映射到圆形通孔焊盘栈的 PSK。其他几何明确拒绝。 */
export function parseCircularPsk(xml: unknown): ViaPadstack {
  const invalid = () => boardError(400, "PSK 需要毫米单位、同径圆形铜焊盘和圆形通孔；该文件包含不支持的定义");
  if (typeof xml !== "string" || !xml || xml.length > 256_000 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw invalid();
  const document = new DOMParser({ onError: () => { throw invalid(); } }).parseFromString(xml, "text/xml");
  const root = document.documentElement;
  if (!root || root.nodeName !== "Padstack") throw invalid();
  const children = (node: typeof root) => Array.from(node.childNodes).filter((child) => child.nodeType === 1)
    .map((child) => child as typeof root);
  const attribute = (node: typeof root, key: string) => node.getAttribute(key) ?? "";
  const onlyAttributes = (node: typeof root, keys: string[]) => Array.from(node.attributes)
    .every((item) => keys.includes(item.name));
  const nodes = children(root);
  const units = nodes.find((node) => node.nodeName === "Units");
  const drill = nodes.find((node) => node.nodeName === "Drill");
  const layers = nodes.filter((node) => node.nodeName === "DesignLayer");
  const holes = drill ? children(drill) : [];
  const padList = layers.flatMap(children);
  const at = layers.map((node) => attribute(node, "Usage"));
  if (!onlyAttributes(root, ["Name", "Usage"]) || !units || !drill ||
      nodes.length !== layers.length + 2 || !["Millimeter", "mm"].includes(attribute(units, "Type")) ||
      !onlyAttributes(units, ["Type"]) || children(units).length ||
      !onlyAttributes(drill, ["Name"]) || holes.length !== 1 || holes[0].nodeName !== "Hole" ||
      !onlyAttributes(holes[0], ["FinishedSize"]) || children(holes[0]).length ||
      !(at.length === 1 && at[0] === "All") && !(at.length === 2 && at.includes("Begin") && at.includes("End")) ||
      layers.some((node) => !onlyAttributes(node, ["Usage"]) || children(node).length !== 1) ||
      padList.some((pad) => pad.nodeName !== "RegularPad" || attribute(pad, "Geometry") !== "Circle" ||
        !onlyAttributes(pad, ["Geometry", "Diameter"]) || children(pad).length))
    throw invalid();
  const diameters = padList.map((pad) => Number(attribute(pad, "Diameter")));
  if (!diameters.every((value) => value === diameters[0])) throw invalid();
  return { name: attribute(root, "Name").trim(), diameter: diameters[0],
    drill: Number(attribute(holes[0], "FinishedSize")), xml, outerOnly: at.length === 2 };
}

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
  const addNode = (object: bigint, parent: bigint, order: number) => {
    const id = nextId(db, "object_node", 18);
    db.prepare("INSERT INTO object_node (id,object_id,parent_node_id,sort_order) VALUES (?,?,?,?)").run(id, object, parent, order);
    return id;
  };
  const rootOrder = Number(db.prepare("SELECT COALESCE(MAX(sort_order),0) AS n FROM object_node WHERE parent_node_id=0").get()?.n);
  const parent = addNode(stack, 0n, rootOrder + 1);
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
