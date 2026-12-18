/**
 * @file drcCommon.js
 * @brief DRC 共用工具：表探测、名称表、等级阈值、报告行辅助。
 */

"use strict";

const DBU_PER_MM = 1000000;

/** 与 V5 DrcSettings 默认等级阈值一致。 */
const DEFAULT_SETTINGS = Object.freeze({ highLevel: 10, mediumLevel: 5, lowLevel: 0 });

/** @param {import("node:sqlite").DatabaseSync} db @param {string} name */
function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} table @param {string} column */
function hasColumn(db, table, column) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all();
    const want = String(column).toLowerCase();
    return rows.some((r) => String(r.name || "").toLowerCase() === want);
  } catch {
    return false;
  }
}

/** 读出所有行；失败（表不存在等）返回空数组。 */
function safeAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  }
}

function num(v, fallback = 0) {
  if (v == null || v === "") return fallback;
  const n = typeof v === "bigint" ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function round4(mm) {
  return Math.round(mm * 10000) / 10000;
}

function levelText(settings, actualMm, ruleMm) {
  const ratio = ruleMm > 1e-12 ? ((ruleMm - actualMm) / ruleMm) * 10 : 10;
  if (ratio >= settings.highLevel) return "High";
  if (ratio >= settings.mediumLevel) return "Medium";
  if (ratio >= settings.lowLevel) return "Low";
  return "";
}

/** 网络 / 层名查找表。 */
function loadNames(db) {
  const nets = new Map();
  for (const r of safeAll(db, "SELECT id, netname FROM constraint_net")) nets.set(num(r.id), String(r.netname ?? ""));
  const layers = new Map();
  for (const r of safeAll(db, "SELECT layer_id, logical_layer_name, cad_layer_name FROM layer")) {
    layers.set(num(r.layer_id), String(r.logical_layer_name || r.cad_layer_name || ""));
  }
  return { nets, layers };
}

/** 板级间距：优先 DesignRuleService.getBoardSpace，否则 designrule_space 最大值。 */
function boardSpaceMm(db, designRule, type1, type2) {
  if (designRule) {
    try {
      const s = designRule.getBoardSpace(type1, type2, db);
      if (Number.isFinite(s) && s >= 0 && s !== -1) return s;
    } catch {
      /* 回退 SQL */
    }
  }
  const row = safeAll(
    db,
    "SELECT MAX(space) AS m FROM designrule_space WHERE space>=0 AND ((object1=? AND object2=?) OR (object1=? AND object2=?))",
    [type1, type2, type2, type1],
  )[0];
  if (!row || row.m == null) return null;
  const n = num(row.m, NaN);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function ptMm(xDbu, yDbu) {
  return `(${(xDbu / DBU_PER_MM).toFixed(4)},${(yDbu / DBU_PER_MM).toFixed(4)})`;
}

function finishItem(item, shapeBox) {
  const b = shapeBox(item.shape);
  item.minX = b.minX;
  item.minY = b.minY;
  item.maxX = b.maxX;
  item.maxY = b.maxY;
  return item;
}

/**
 * 同网连通并查集（对齐 V5 DrcConnGraph）。
 * 合法接触的同网对象不报 Same net clearance。
 */
class ConnGraph {
  constructor() {
    /** @type {Map<number, Map<string, string>>} */
    this.parent = new Map();
    /** @type {Map<string, number>} */
    this.netOf = new Map();
  }

  /** @param {string} type */
  norm(type) {
    const value = String(type || "").trim().toLowerCase();
    if (value === "component_pin" || value === "pin") return "pin";
    if (value === "trace_segment" || value === "track_segment" || value === "trace_endpoint") return "track";
    if (value === "copper_pour" || value === "shape_anchor") return "copper";
    return value;
  }

  key(type, id) {
    return `${this.norm(type)}:${id}`;
  }

  add(netId, itemKey) {
    if (!this.parent.has(netId)) this.parent.set(netId, new Map());
    const p = this.parent.get(netId);
    if (!p.has(itemKey)) p.set(itemKey, itemKey);
  }

  root(netId, itemKey) {
    const p = this.parent.get(netId);
    if (!p) return "";
    const current = p.get(itemKey);
    if (!current || current === itemKey) return current || "";
    const top = this.root(netId, current);
    p.set(itemKey, top);
    return top;
  }

  unite(netId, first, second) {
    this.add(netId, first);
    this.add(netId, second);
    const a = this.root(netId, first);
    const b = this.root(netId, second);
    if (a && b && a !== b) this.parent.get(netId).set(b, a);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @param {object[]} items
   */
  load(db, items) {
    this.parent.clear();
    this.netOf.clear();
    for (const item of items) {
      if (!item.netId || !item.connKey) continue;
      this.add(item.netId, item.connKey);
      this.netOf.set(item.connKey, item.netId);
    }
    if (!hasTable(db, "connectivity_edge")) return true;
    for (const r of safeAll(
      db,
      "SELECT coalesce(net_id,0) AS net_id, src_type, src_id, dst_type, dst_id FROM connectivity_edge LIMIT 100000",
    )) {
      const first = this.key(r.src_type, num(r.src_id));
      const second = this.key(r.dst_type, num(r.dst_id));
      const firstNet = this.netOf.get(first) || 0;
      const secondNet = this.netOf.get(second) || 0;
      if (first === second || !firstNet || firstNet !== secondNet) continue;
      const edgeNet = num(r.net_id);
      if (edgeNet !== 0 && edgeNet !== firstNet) continue;
      this.unite(firstNet, first, second);
    }
    return true;
  }

  isConn(a, b) {
    if (!a.netId || a.netId !== b.netId || !a.connKey || !b.connKey) return false;
    const p = this.parent.get(a.netId);
    if (!p || !p.has(a.connKey) || !p.has(b.connKey)) return false;
    return this.root(a.netId, a.connKey) === this.root(b.netId, b.connKey);
  }
}

module.exports = {
  DBU_PER_MM,
  DEFAULT_SETTINGS,
  hasTable,
  hasColumn,
  safeAll,
  num,
  round4,
  levelText,
  loadNames,
  boardSpaceMm,
  ptMm,
  finishItem,
  ConnGraph,
};
