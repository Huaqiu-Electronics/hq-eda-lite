import type { DatabaseSync } from "node:sqlite";
import { boardError, type Row } from "../board/boardEdit";
import { pinOwners } from "../board/objectViews";
import { ConstraintsService } from "./ConstraintsService";
import { DesignRuleService } from "./DesignRuleService";
import { ObjectRuleService } from "./ObjectRuleService";
import { ObjectService } from "./ObjectService";

const hasTable = (db: DatabaseSync, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

function areaRuleNames(keys: unknown) {
  const source = String(keys ?? "");
  const fields = new Map<string, string>();
  try {
    const value = JSON.parse(source);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, rule] of Object.entries(value)) if (typeof rule === "string") fields.set(key.toLowerCase(), rule);
    }
  } catch {
    for (const item of source.split(/[;,]/)) {
      const separator = item.search(/[:=]/);
      if (separator > 0) fields.set(item.slice(0, separator).trim().toLowerCase(), item.slice(separator + 1).trim());
    }
  }
  const rule = (...names: string[]) => names.map((name) => fields.get(name)).find(Boolean) || "";
  return { widthRule: rule("trackwidth", "widthrule", "width"),
    differentNetSpacing: rule("diffnet", "differentnet", "differentnetspacing", "diffnetspace"),
    sameNetSpacing: rule("samenet", "samenetspacing", "samenetspace"), defaultVia: rule("defaultvia") };
}

/** 按工程对象树读取器件与实例引脚。主键在 SQLite 侧转为文本，避免截断。 */
export function readConstraintParts(db: DatabaseSync, readOnly: boolean) {
  const tables: Record<string, string> = {
    component_instance: "CAST(id AS TEXT) AS id, refdes, package_name, CAST(symbol_def_id AS TEXT) AS symbol_def_id",
    object_node: "CAST(id AS TEXT) AS id, CAST(object_id AS TEXT) AS object_id, CAST(parent_node_id AS TEXT) AS parent_node_id",
    component_pin: "CAST(id AS TEXT) AS id, CAST(symbol_pin_def_id AS TEXT) AS symbol_pin_def_id",
    symbol_pin_def: "CAST(id AS TEXT) AS id, pin_number",
    symbol_def: "CAST(id AS TEXT) AS id, footprint_name, package_name",
  };
  const rows = (name: string) => hasTable(db, name) ? db.prepare(`SELECT ${tables[name]} FROM ${name} ORDER BY id`).all() as Row[] : [];
  const owners = pinOwners({ rows });
  const pinNames = new Map(rows("symbol_pin_def").map((pin) => [pin.id, pin.pin_number]));
  const symbols = new Map(rows("symbol_def").map((symbol) => [symbol.id, symbol]));
  const pins = new Map<string, Row[]>();
  let orphanPins = 0;
  for (const pin of rows("component_pin")) {
    const owner = owners.get(pin.id);
    if (!owner) { orphanPins++; continue; }
    const children = pins.get(owner.id) || [];
    children.push(pin);
    pins.set(owner.id, children);
  }
  const result = rows("component_instance").flatMap((part) => {
    const symbol = symbols.get(part.symbol_def_id);
    const footprint = symbol?.footprint_name || "";
    const packageName = part.package_name || symbol?.package_name || "";
    const suffix = "_" + footprint;
    const partName = footprint && packageName.endsWith(suffix) ? packageName.slice(0, -suffix.length) : packageName;
    const details = { component_id: part.id, ref_des: part.refdes, part_name: partName, footprint, model: null };
    return (pins.get(part.id) || [null]).map((pin) => ({
      ...details, pin_id: pin?.id || "", pin_number: pinNames.get(pin?.symbol_pin_def_id || "") || "",
    }));
  });
  return { rows: result, edit: { section: "part", rows: result, orphanPins, readOnly, canWrite: false,
    writeNote: "已读取工程器件与引脚" } };
}

/** 从已有 rule_area 表读取区域及规则提示；历史工程没有该表时返回空列表。 */
export function readRuleAreas(db: DatabaseSync, readOnly: boolean) {
  let rows: Record<string, unknown>[] = [];
  if (hasTable(db, "rule_area")) {
    const columns = new Set(db.prepare("PRAGMA table_info(rule_area)").all().map((row) => row.name));
    const id = columns.has("row_id") ? "row_id" : columns.has("id") ? "id" : "";
    if (!id) throw boardError(409, "Rule Area 表缺少区域标识");
    const select = (names: string[], fallback = "''") => names.find((name) => columns.has(name)) || fallback;
    rows = db.prepare(`SELECT CAST(${id} AS TEXT) AS area_id,
      ${select(["area_name", "name"], "''")} AS area_name, ${select(["class_name"])} AS class_name,
      ${select(["rule_keys"])} AS rule_keys FROM rule_area ORDER BY ${id}`).all().map((row) => ({
        ...row, ...areaRuleNames(row.rule_keys), areaList: row.area_name || String(row.area_id), className: row.class_name,
      }));
  }
  return { rows, edit: { section: "ruleArea", rows, readOnly, canWrite: false,
    writeNote: rows.length ? "已读取工程规则区域" : "当前工程没有可读取的规则区域" } };
}

/** 通过现有服务查询两个网络、两个导体，或单条网络的线长约束。 */
export function readObjectRule(db: DatabaseSync, query: URLSearchParams) {
  const constraints = new ConstraintsService(db);
  const rules = new ObjectRuleService({ db, constraintsService: constraints,
    designRuleService: new DesignRuleService(db), objectService: new ObjectService(db) });
  const operation = query.get("operation");
  const text = (key: string) => (query.get(key) || "").trim();
  const network = (key: string) => {
    const value = text(key);
    const matching = constraints.getAllNets().filter(([id, name]) => name === value || String(id) === value);
    if (matching.length !== 1) throw boardError(400, "请输入唯一的工程网络名或网络 ID");
    return matching[0][0];
  };
  if (operation === "length") return { length: rules.getRuleLengthOfNet(network("first")) };
  if (operation === "nets") return { spacingRules: rules.getSpaceRuleOfNets(network("first"), network("second")) };
  if (operation === "objects") {
    const numbers = ["first", "second", "layer"].map((key) => /^\d+$/.test(text(key)) ? Number(text(key)) : NaN);
    if (numbers.some((value) => !Number.isSafeInteger(value)) || numbers[0] <= 0 || numbers[1] <= 0)
      throw boardError(400, "请输入两个导体对象 ID 和有效层号");
    return { spacing: rules.getRuleSpaceOfConductorIds(numbers[0], numbers[1], numbers[2], db) };
  }
  throw boardError(400, "不支持的对象规则查询");
}
