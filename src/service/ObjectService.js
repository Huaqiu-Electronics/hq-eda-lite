/**
 * @file ObjectService.js
 * @brief JS 版对象服务：对齐 PCB_V5 ObjectService.cpp / ObjectCopper.cpp，SQL 直读 PCB 表。
 *
 * 使用方式：
 *   const { DatabaseSync } = require("node:sqlite");
 *   const { ObjectService } = require("./ObjectService");
 *   const db = new DatabaseSync("board.hqpcb");
 *   const svc = new ObjectService(db);
 *   const parent = svc.getParent(trackId);
 */

"use strict";

const { CopperRingCodec } = require("../board/copper/ringCodec");
const { TableId } = require("../kicad/write/ids");

/** @brief 复用写入器的表前缀，服务端只读副本不影响写入器。 */
const ObjectNodeTableId = Object.freeze({ ...TableId });

const K_NODE_TBL_SHIFT = 48;
const K_NODE_TBL_MAX = 255;
const K_NODE_LOCAL_MASK = (1n << 48n) - 1n;

const TABLES = Object.freeze({
  tracePath: "trace_path",
  traceSegment: "trace_segment",
  copperPour: "copper_pour",
  componentPin: "component_pin",
  componentInstance: "component_instance",
  via: "via",
  objectNode: "object_node",
  padGeometry: "pad_geometry",
  symbolPinDef: "symbol_pin_def",
  copperPourContour: "copper_pour_contour",
  copperPourSegment: "copper_pour_segment",
});

/** @brief ComponentRepository::collectPlacedPinIds 递归 CTE（字面量与 V5 一致）。 */
const PLACED_PIN_SUBTREE_SQL = [
  "WITH RECURSIVE subtree(id, object_id) AS (",
  "  SELECT n.id, n.object_id",
  "    FROM object_node n",
  "    INNER JOIN component_instance c ON c.id = n.object_id AND c.placed_flag = 1",
  "  UNION ALL",
  "  SELECT n.id, n.object_id",
  "    FROM object_node n",
  "    INNER JOIN subtree s ON n.parent_node_id = s.id",
  ")",
  "SELECT object_id FROM subtree",
].join(" ");

/**
 * @param {unknown} v
 * @returns {number}
 */
function toNum(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "bigint") return Number(v);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * @param {unknown} v
 * @returns {string}
 */
function toStr(v) {
  if (v == null) return "";
  return String(v);
}

/**
 * @param {Record<string, unknown>|null|undefined} row
 * @returns {Record<string, unknown>|null}
 */
function normalizeRow(row) {
  if (!row) return null;
  const out = {};
  for (const k of Object.keys(row)) {
    const v = row[k];
    out[k] = typeof v === "bigint" ? Number(v) : v;
  }
  return out;
}

/**
 * @param {unknown[]|null} rows
 * @returns {Record<string, unknown>[]}
 */
function normalizeRows(rows) {
  return (rows || []).map((r) => normalizeRow(r)).filter(Boolean);
}

/**
 * @param {string} key
 * @returns {string}
 */
function snakeToCamel(key) {
  return key.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
}

/**
 * @param {Record<string, unknown>|null|undefined} row
 * @returns {Record<string, unknown>|null}
 */
function mapRow(row) {
  const base = normalizeRow(row);
  if (!base) return null;
  for (const k of Object.keys(base)) {
    if (k.includes("_")) {
      const camel = snakeToCamel(k);
      if (!Object.prototype.hasOwnProperty.call(base, camel)) {
        base[camel] = base[k];
      }
    }
  }
  return base;
}

/**
 * @param {unknown[]|null} rows
 * @returns {Record<string, unknown>[]}
 */
function mapRows(rows) {
  return normalizeRows(rows).map((r) => mapRow(r)).filter(Boolean);
}

/**
 * @param {unknown} id
 * @returns {bigint}
 */
function toIdBigInt(id) {
  if (typeof id === "bigint") return id;
  if (id == null || id === "") return 0n;
  try {
    return BigInt(id);
  } catch (_) {
    const n = toNum(id);
    return n > 0 ? BigInt(Math.trunc(n)) : 0n;
  }
}

/**
 * @brief 将表号和表内序号合成为 V5 对象 ID，保留低 48 位序号的全部精度。
 * @param {number} tableId 1 到 255 的整数表号。
 * @param {number} localId 1 到 2^48-1 的表内整数序号。
 * @returns {number|bigint} 越界时返回 0，安全整数返回 number，更大的 ID 返回 bigint。
 */
function makeNodeId(tableId, localId) {
  const t = BigInt(toNum(tableId));
  const l = BigInt(toNum(localId));
  if (t <= 0n || t > BigInt(K_NODE_TBL_MAX) || l <= 0n || l > K_NODE_LOCAL_MASK) return 0;
  const composed = (t << BigInt(K_NODE_TBL_SHIFT)) | l;
  // 超出安全范围后，提前转成 Number 会丢失低位，甚至进位到下一个表号。
  return composed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(composed) : composed;
}

/**
 * @param {number|bigint} id
 * @returns {number|null}
 */
function objectId2Kind(id) {
  const bi = toIdBigInt(id);
  if (bi <= 0n) return null;
  return Number((bi >> BigInt(K_NODE_TBL_SHIFT)) & BigInt(K_NODE_TBL_MAX));
}

/**
 * @param {string} [scope]
 * @param {boolean} [versioned]
 * @returns {string}
 */
function copperRegionsSql(scope = "", versioned = true) {
  const legacy =
    "SELECT r.id,r.seq_no," +
    (versioned ? "r.geometry_id" : "0 AS geometry_id") +
    ",p.id AS pour_id FROM " +
    scope +
    "copper_pour_region r JOIN " +
    scope +
    "copper_pour p ON " +
    "(r.id & 281474976710655)=(p.id & 281474976710655) WHERE p.is_filled=1";
  if (!versioned) return "(" + legacy + ")";
  const actual =
    "SELECT r.id,r.seq_no,r.geometry_id,p.id AS pour_id FROM " +
    scope +
    "copper_pour_geometry g JOIN " +
    scope +
    "copper_pour p ON p.id=g.pour_id " +
    "JOIN " +
    scope +
    "copper_pour_region r ON r.geometry_id=g.id " +
    "WHERE g.geom_role='ACTUAL' AND g.fill_state=2 AND g.source_rev>0 " +
    "AND g.source_rev=MAX(1,CASE WHEN json_valid(p.raw_geom_json) " +
    "THEN COALESCE(CAST(json_extract(p.raw_geom_json,'$.last_fill_revision') AS INTEGER),1) " +
    "ELSE 1 END)";
  const guard =
    " AND COALESCE(r.geometry_id,0)=0 AND NOT EXISTS(SELECT 1 FROM " +
    scope +
    "copper_pour_geometry g WHERE g.pour_id=" +
    "CASE WHEN p.island_index>0 AND p.zone_row_id>0 THEN p.zone_row_id ELSE p.id END) " +
    "AND NOT EXISTS(SELECT 1 FROM " +
    scope +
    "copper_pour owner WHERE owner.id=" +
    "CASE WHEN p.island_index>0 AND p.zone_row_id>0 THEN p.zone_row_id ELSE p.id END " +
    "AND CASE WHEN json_valid(owner.raw_geom_json) THEN " +
    "json_extract(owner.raw_geom_json,'$.schema')='pcb.copper.base.v1' ELSE 0 END)";
  return "(" + actual + " UNION ALL " + legacy + guard + ")";
}

/**
 * @param {Iterable<number>|number[]|Set<number>|null|undefined} netIds
 * @returns {Set<number>}
 */
function toNetIdSet(netIds) {
  if (!netIds) return new Set();
  if (netIds instanceof Set) {
    const out = new Set();
    for (const id of netIds) {
      const n = toNum(id);
      if (n > 0) out.add(n);
    }
    return out;
  }
  const out = new Set();
  for (const id of netIds || []) {
    const n = toNum(id);
    if (n > 0) out.add(n);
  }
  return out;
}

/** @returns {{ vecTracks: object[], vecCopper: object[], vecPins: object[], vecVias: object[] }} */
function emptyConductorsBucket() {
  return { vecTracks: [], vecCopper: [], vecPins: [], vecVias: [] };
}

/**
 * 对象 DB 读写 + 简化内存对象表（无 Qt 总线）。
 */
class ObjectService {
  /**
   * @param {import("node:sqlite").DatabaseSync|null} [db]
   * @param {{ onChange?: () => void }} [options]
   */
  constructor(db = null, options = {}) {
    /** @type {import("node:sqlite").DatabaseSync|null} */
    this._db = db || null;
    /** @type {{ getDatabase?: Function, document?: Function }|null} */
    this._workspace = null;
    /** @type {import("./ConstraintsService").ConstraintsService|null} */
    this._constraintsService = null;
    /** @type {import("./DesignRuleService").DesignRuleService|null} */
    this._designRuleService = null;
    /** @type {Map<number, object>} */
    this._objects = new Map();
    /** @type {number[]} */
    this._objectOrder = [];
    /** @type {number} */
    this._nextObjectId = 1;
    /** @type {number} */
    this._batchUpdateDepth = 0;
    /** @type {(() => void)|undefined} */
    this._onChange = typeof options.onChange === "function" ? options.onChange : undefined;
  }

  /**
   * @param {{ getDatabase?: Function, document?: Function }|null} workspace
   */
  setWorkspace(workspace) {
    this._workspace = workspace || null;
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} db
   */
  setDatabase(db) {
    this._db = db || null;
  }

  /**
   * @param {import("./ConstraintsService").ConstraintsService|null} svc
   */
  setConstraintsService(svc) {
    this._constraintsService = svc || null;
  }

  /** @returns {import("./ConstraintsService").ConstraintsService|null} */
  getConstraintsService() {
    return this._constraintsService;
  }

  /**
   * @param {import("./DesignRuleService").DesignRuleService|null} svc
   */
  setDesignRuleService(svc) {
    this._designRuleService = svc || null;
  }

  /** @returns {import("./DesignRuleService").DesignRuleService|null} */
  getDesignRuleService() {
    return this._designRuleService;
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null|undefined} [sql]
   * @returns {import("node:sqlite").DatabaseSync|null}
   */
  _resolveDb(sql) {
    if (sql) return sql;
    if (this._db) return this._db;
    const ws = this._workspace;
    if (!ws) return null;
    if (typeof ws.getDatabase === "function") {
      const d = ws.getDatabase();
      if (d) return d;
    }
    if (typeof ws.document === "function") {
      const doc = ws.document();
      if (doc && typeof doc.getDataBaseRef === "function") return doc.getDataBaseRef();
      if (doc && typeof doc.getDatabase === "function") return doc.getDatabase();
      if (doc && doc.db) return doc.db;
    }
    if (ws.document && typeof ws.document === "object") {
      const doc = ws.document;
      if (typeof doc.getDataBaseRef === "function") return doc.getDataBaseRef();
      if (doc.db) return doc.db;
    }
    return null;
  }

  /**
   * @returns {boolean}
   */
  _isDocumentOpen() {
    if (this._db) return true;
    const ws = this._workspace;
    if (!ws) return false;
    const doc = typeof ws.document === "function" ? ws.document() : ws.document;
    if (!doc) return false;
    if (typeof doc.isOpen === "function") return !!doc.isOpen();
    return true;
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @param {string} sql
   * @param {unknown[]} [params]
   * @returns {Record<string, unknown>[]|null}
   */
  _all(db, sql, params = []) {
    try {
      const stmt = db.prepare(sql);
      if (typeof stmt.setReadBigInts === "function") stmt.setReadBigInts(true);
      return normalizeRows(stmt.all(...params));
    } catch (_) {
      return null;
    }
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @param {string} sql
   * @param {unknown[]} [params]
   * @returns {Record<string, unknown>|null}
   */
  _get(db, sql, params = []) {
    try {
      const stmt = db.prepare(sql);
      if (typeof stmt.setReadBigInts === "function") stmt.setReadBigInts(true);
      return normalizeRow(stmt.get(...params));
    } catch (_) {
      return null;
    }
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @param {string} sql
   * @param {unknown[]} [params]
   * @returns {boolean}
   */
  _run(db, sql, params = []) {
    try {
      const stmt = db.prepare(sql);
      stmt.run(...params);
      return true;
    } catch (_) {
      return false;
    }
  }

  _emitChange() {
    if (this._batchUpdateDepth > 0) return;
    if (this._onChange) this._onChange();
  }

  /** @returns {boolean} */
  isEmpty() {
    return this._objects.size === 0;
  }

  /** @returns {object[]} */
  objects() {
    const list = [];
    for (const id of this._objectOrder) {
      const obj = this._objects.get(id);
      if (obj) list.push(obj);
    }
    return list;
  }

  /** @returns {Map<number, object>} */
  objectMap() {
    return new Map(this._objects);
  }

  /**
   * @param {number} id
   * @returns {object|null}
   */
  object(id) {
    const n = toNum(id);
    if (n === 0) return null;
    return this._objects.get(n) || null;
  }

  /**
   * @param {object|null|undefined} obj
   * @returns {number}
   */
  _ensureObjectId(obj) {
    if (!obj) return 0;
    let id = toNum(obj.id);
    if (id !== 0 && (!this._objects.has(id) || this._objects.get(id) === obj)) {
      return id;
    }
    while (this._nextObjectId === 0 || this._objects.has(this._nextObjectId)) {
      this._nextObjectId += 1;
    }
    id = this._nextObjectId++;
    obj.id = id;
    return id;
  }

  /**
   * @param {object|null|undefined} obj
   */
  append(obj) {
    if (!obj) return;
    const id = this._ensureObjectId(obj);
    if (id === 0) return;
    if (!this._objects.has(id)) {
      this._objectOrder.push(id);
    }
    this._objects.set(id, obj);
    if (this._batchUpdateDepth === 0) this._emitChange();
  }

  /**
   * @param {object|null|undefined} obj
   */
  remove(obj) {
    if (!obj) return;
    const id = toNum(obj.id);
    const cur = this._objects.get(id);
    if (cur && cur === obj) {
      this._objects.delete(id);
      this._objectOrder = this._objectOrder.filter((x) => x !== id);
      if (this._batchUpdateDepth === 0) this._emitChange();
    }
  }

  clear() {
    this._objects.clear();
    this._objectOrder = [];
    if (this._batchUpdateDepth === 0) this._emitChange();
  }

  /**
   * @param {object[]} list
   */
  setObjects(list) {
    this._objects.clear();
    this._objectOrder = [];
    for (const obj of list || []) {
      const id = this._ensureObjectId(obj);
      if (id === 0) continue;
      const isNew = !this._objects.has(id);
      this._objects.set(id, obj);
      if (isNew) this._objectOrder.push(id);
    }
    if (this._batchUpdateDepth === 0) this._emitChange();
  }

  beginBatchUpdate() {
    this._batchUpdateDepth += 1;
  }

  /**
   * @param {boolean} [emitChanged]
   */
  endBatchUpdate(emitChanged = true) {
    if (this._batchUpdateDepth <= 0) return;
    this._batchUpdateDepth -= 1;
    if (this._batchUpdateDepth === 0 && emitChanged) this._emitChange();
  }

  /**
   * @param {object|null|undefined} obj
   */
  notifyUpdated(obj) {
    if (!obj) return;
    const id = toNum(obj.id);
    const cur = this._objects.get(id);
    if (cur && cur === obj && this._batchUpdateDepth === 0) {
      this._emitChange();
    }
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @returns {Set<number>}
   */
  _collectPlacedPinIds(db) {
    const placed = new Set();
    const rows = this._all(db, PLACED_PIN_SUBTREE_SQL);
    if (!rows) return placed;
    for (const row of rows) {
      const objectId = toNum(row.object_id);
      if (objectId <= 0) continue;
      const kind = objectId2Kind(objectId);
      if (kind === ObjectNodeTableId.ComponentPin) {
        placed.add(objectId);
      }
    }
    return placed;
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @param {Set<number>} netSet
   * @returns {Record<number, ReturnType<typeof emptyConductorsBucket>>}
   */
  _buildConductorMap(db, netSet) {
    /** @type {Record<number, ReturnType<typeof emptyConductorsBucket>>} */
    const map = {};
    const tracks = mapRows(this._all(db, `SELECT * FROM ${TABLES.tracePath}`) || []);
    const coppers = mapRows(this._all(db, `SELECT * FROM ${TABLES.copperPour}`) || []);
    const pins = mapRows(this._all(db, `SELECT * FROM ${TABLES.componentPin}`) || []);
    const vias = mapRows(this._all(db, `SELECT * FROM ${TABLES.via}`) || []);
    const placed = this._collectPlacedPinIds(db);
    const allNets = netSet.size === 0;
    const ensure = (netId) => {
      if (!map[netId]) map[netId] = emptyConductorsBucket();
      return map[netId];
    };
    for (const track of tracks) {
      const netId = toNum(track.netId ?? track.net_id);
      if (allNets || netSet.has(netId)) ensure(netId).vecTracks.push(track);
    }
    for (const copper of coppers) {
      const netId = toNum(copper.netId ?? copper.net_id);
      if (netId > 0 && (allNets || netSet.has(netId))) ensure(netId).vecCopper.push(copper);
    }
    for (const pin of pins) {
      const pinId = toNum(pin.id);
      if (!placed.has(pinId)) continue;
      const netId = toNum(pin.netId ?? pin.net_id);
      if (allNets || netSet.has(netId)) ensure(netId).vecPins.push(pin);
    }
    for (const via of vias) {
      const netId = toNum(via.netId ?? via.net_id);
      if (allNets || netSet.has(netId)) ensure(netId).vecVias.push(via);
    }
    return map;
  }

  /**
   * @param {Iterable<number>|number[]|Set<number>} netIdsSetOrArray
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ok: boolean, mapNet2Conductors: Record<number, ReturnType<typeof emptyConductorsBucket>> }}
   */
  getConductors(netIdsSetOrArray, sql) {
    const netSet = toNetIdSet(netIdsSetOrArray);
    if (netSet.size === 0) {
      return { ok: false, mapNet2Conductors: {} };
    }
    const db = this._resolveDb(sql);
    if (!db) return { ok: false, mapNet2Conductors: {} };
    if (!sql && !this._isDocumentOpen()) {
      return { ok: false, mapNet2Conductors: {} };
    }
    return { ok: true, mapNet2Conductors: this._buildConductorMap(db, netSet) };
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ok: boolean, mapNet2Conductors: Record<number, ReturnType<typeof emptyConductorsBucket>> }}
   */
  getAllConductors(sql) {
    if (sql) {
      const db = sql;
      return { ok: true, mapNet2Conductors: this._buildConductorMap(db, new Set()) };
    }
    const db = this._resolveDb();
    if (!db) return { ok: false, mapNet2Conductors: {} };
    if (!this._isDocumentOpen()) return { ok: false, mapNet2Conductors: {} };
    return { ok: true, mapNet2Conductors: this._buildConductorMap(db, new Set()) };
  }

  /**
   * @param {Iterable<number>|number[]|Set<number>} netIds
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {Record<number, { vecTracks: number[] }>}
   */
  getTracksOfNetIds(netIds, sql) {
    /** @type {Record<number, { vecTracks: number[] }>} */
    const map = {};
    const netSet = toNetIdSet(netIds);
    if (netSet.size === 0) return map;
    const db = this._resolveDb(sql);
    if (!db) return map;
    if (!sql && !this._isDocumentOpen()) return map;
    const tracks = this._all(db, `SELECT id, net_id FROM ${TABLES.tracePath}`);
    if (!tracks) return map;
    for (const row of tracks) {
      const netId = toNum(row.net_id);
      const trackId = toNum(row.id);
      if (!netSet.has(netId)) continue;
      if (!map[netId]) map[netId] = { vecTracks: [] };
      map[netId].vecTracks.push(trackId);
    }
    return map;
  }

  /**
   * @param {number} id
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ok: boolean, row: Record<string, unknown>|null }}
   */
  getSegmentOfId(id, sql) {
    if (toNum(id) <= 0) return { ok: false, row: null };
    const db = this._resolveDb(sql);
    if (!db) return { ok: false, row: null };
    if (!sql && !this._isDocumentOpen()) return { ok: false, row: null };
    const row = this._get(db, `SELECT * FROM ${TABLES.traceSegment} WHERE id = ?`, [id]);
    return { ok: !!row, row: mapRow(row) };
  }

  /**
   * @param {number} id
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ok: boolean, row: Record<string, unknown>|null }}
   */
  getCopperOfId(id, sql) {
    if (toNum(id) <= 0) return { ok: false, row: null };
    const db = this._resolveDb(sql);
    if (!db) return { ok: false, row: null };
    if (!sql && !this._isDocumentOpen()) return { ok: false, row: null };
    const row = this._get(db, `SELECT * FROM ${TABLES.copperPour} WHERE id = ?`, [id]);
    return { ok: !!row, row: mapRow(row) };
  }

  /**
   * @param {number} id
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ok: boolean, row: Record<string, unknown>|null }}
   */
  getTrackOfId(id, sql) {
    if (toNum(id) <= 0) return { ok: false, row: null };
    const db = this._resolveDb(sql);
    if (!db) return { ok: false, row: null };
    if (!sql && !this._isDocumentOpen()) return { ok: false, row: null };
    const row = this._get(db, `SELECT * FROM ${TABLES.tracePath} WHERE id = ?`, [id]);
    return { ok: !!row, row: mapRow(row) };
  }

  /**
   * @param {number} id
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ok: boolean, row: Record<string, unknown>|null }}
   */
  getComponentPinOfId(id, sql) {
    if (toNum(id) <= 0) return { ok: false, row: null };
    const db = this._resolveDb(sql);
    if (!db) return { ok: false, row: null };
    if (!sql && !this._isDocumentOpen()) return { ok: false, row: null };
    const row = this._get(db, `SELECT * FROM ${TABLES.componentPin} WHERE id = ?`, [id]);
    return { ok: !!row, row: mapRow(row) };
  }

  /**
   * @param {number} id
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ok: boolean, row: Record<string, unknown>|null }}
   */
  getViaOfId(id, sql) {
    if (toNum(id) <= 0) return { ok: false, row: null };
    const db = this._resolveDb(sql);
    if (!db) return { ok: false, row: null };
    if (!sql && !this._isDocumentOpen()) return { ok: false, row: null };
    const row = this._get(db, `SELECT * FROM ${TABLES.via} WHERE id = ?`, [id]);
    return { ok: !!row, row: mapRow(row) };
  }

  /**
   * @param {number} id
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ok: boolean, row: Record<string, unknown>|null }}
   */
  getSymbolPinOfId(id, sql) {
    if (toNum(id) <= 0) return { ok: false, row: null };
    const db = this._resolveDb(sql);
    if (!db) return { ok: false, row: null };
    if (!sql && !this._isDocumentOpen()) return { ok: false, row: null };
    const row = this._get(db, `SELECT * FROM ${TABLES.symbolPinDef} WHERE id = ?`, [id]);
    return { ok: !!row, row: mapRow(row) };
  }

  /**
   * @param {number} id
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ok: boolean, row: Record<string, unknown>|null }}
   */
  getComponentInstanceOfId(id, sql) {
    if (toNum(id) <= 0) return { ok: false, row: null };
    const db = this._resolveDb(sql);
    if (!db) return { ok: false, row: null };
    if (!sql && !this._isDocumentOpen()) return { ok: false, row: null };
    const row = this._get(db, `SELECT * FROM ${TABLES.componentInstance} WHERE id = ?`, [id]);
    return { ok: !!row, row: mapRow(row) };
  }

  /**
   * @param {number} id 业务 object_id
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number}
   */
  getParent(id, sql) {
    const db = this._resolveDb(sql);
    if (!db || toNum(id) <= 0) return -1;
    const rows = this._all(db, `SELECT id, parent_node_id FROM ${TABLES.objectNode} WHERE object_id = ?`, [
      id,
    ]);
    if (!rows || rows.length !== 1) return -1;
    const parentNodeId = toNum(rows[0].parent_node_id);
    if (parentNodeId <= 0) return -1;
    const parent = this._get(db, `SELECT object_id FROM ${TABLES.objectNode} WHERE id = ?`, [parentNodeId]);
    if (!parent) return -1;
    return toNum(parent.object_id);
  }

  /**
   * @param {number} id 业务 object_id
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number[]}
   */
  getChildren(id, sql) {
    const db = this._resolveDb(sql);
    if (!db || toNum(id) <= 0) return [];
    const rows = this._all(db, `SELECT id FROM ${TABLES.objectNode} WHERE object_id = ?`, [id]);
    if (!rows || rows.length !== 1) return [];
    const nodeId = toNum(rows[0].id);
    const children = this._all(
      db,
      `SELECT object_id, sort_order FROM ${TABLES.objectNode} WHERE parent_node_id = ?`,
      [nodeId]
    );
    if (!children || children.length === 0) return [];
    children.sort((a, b) => {
      const sa = toNum(a.sort_order);
      const sb = toNum(b.sort_order);
      return sa !== sb ? sa - sb : toNum(a.object_id) - toNum(b.object_id);
    });
    return children.map((r) => toNum(r.object_id));
  }

  /**
   * @param {number} viaId
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {Record<string, unknown>[]}
   */
  getPadOfViaId(viaId, sql) {
    const via = this.getViaOfId(viaId, sql);
    if (!via.ok || !via.row) return [];
    return this._padsOfPadstackDefId(toNum(via.row.padstackdefId ?? via.row.padstackdef_id), sql);
  }

  /**
   * @param {number} componentPinId
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {Record<string, unknown>[]}
   */
  getPadOfComponentId(componentPinId, sql) {
    const pin = this.getComponentPinOfId(componentPinId, sql);
    if (!pin.ok || !pin.row) return [];
    const symId = toNum(pin.row.symbolPinDefId ?? pin.row.symbol_pin_def_id);
    const db = this._resolveDb(sql);
    if (!db) return [];
    const sym = this._get(db, `SELECT padstack_def_id FROM ${TABLES.symbolPinDef} WHERE id = ?`, [symId]);
    if (!sym) return [];
    return this._padsOfPadstackDefId(toNum(sym.padstack_def_id), sql);
  }

  /**
   * @param {number} padstackDefId
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {Record<string, unknown>[]}
   */
  _padsOfPadstackDefId(padstackDefId, sql) {
    if (padstackDefId <= 0) return [];
    const db = this._resolveDb(sql);
    if (!db) return [];
    const defNodes = this._all(db, `SELECT id FROM ${TABLES.objectNode} WHERE object_id = ?`, [
      padstackDefId,
    ]);
    if (!defNodes || defNodes.length !== 1) return [];
    const padNodes = this._all(
      db,
      `SELECT object_id FROM ${TABLES.objectNode} WHERE parent_node_id = ?`,
      [defNodes[0].id]
    );
    if (!padNodes || padNodes.length === 0) return [];
    const padIds = padNodes.map((r) => toNum(r.object_id));
    const placeholders = padIds.map(() => "?").join(", ");
    const rows = this._all(db, `SELECT * FROM ${TABLES.padGeometry} WHERE id IN (${placeholders})`, padIds);
    if (!rows) return [];
    const mapped = mapRows(rows);
    mapped.sort((a, b) => toNum(a.layerId ?? a.layer_id) - toNum(b.layerId ?? b.layer_id));
    return mapped;
  }

  /**
   * @param {number} trackId
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {Record<string, unknown>[]}
   */
  getSegmentOfTrackId(trackId, sql) {
    if (toNum(trackId) < 0) return [];
    if (objectId2Kind(trackId) !== ObjectNodeTableId.TracePath) return [];
    const segIds = this.getChildren(trackId, sql);
    /** @type {Record<string, unknown>[]} */
    const result = [];
    for (const segId of segIds) {
      const seg = this.getSegmentOfId(segId, sql);
      if (!seg.ok || !seg.row) return [];
      if (
        result.length > 0 &&
        (toNum(result[result.length - 1].x2Mm) !== toNum(seg.row.x1Mm) ||
          toNum(result[result.length - 1].y2Mm) !== toNum(seg.row.y1Mm))
      ) {
        return [];
      }
      result.push(seg.row);
    }
    return result;
  }

  /**
   * @param {number} copperId CopperPour 主键
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ vecOutlines: Record<string, unknown>[], vecHoles: Record<string, unknown>[][] }[]}
   */
  getPtOfCopperId(copperId, sql) {
    if (toNum(copperId) <= 0) return [];
    const db = this._resolveDb(sql);
    if (!db) return [];
    if (!sql && !this._isDocumentOpen()) return [];

    const regionsSub = copperRegionsSql();
    const regionRows = this._all(
      db,
      `SELECT id FROM ${regionsSub} AS effective WHERE pour_id = ? ORDER BY seq_no, id`,
      [copperId]
    );
    if (!regionRows) return [];

    /** @type {{ vecOutlines: Record<string, unknown>[], vecHoles: Record<string, unknown>[][] }[]} */
    const result = [];

    const bySequence = (left, right) => {
      const sa = toNum(left.seqNo ?? left.seq_no);
      const sb = toNum(right.seqNo ?? right.seq_no);
      if (sa !== sb) return sa - sb;
      return toNum(left.id) - toNum(right.id);
    };

    for (const regionRow of regionRows) {
      const regionId = toNum(regionRow.id);
      const contours =
        this._all(
          db,
          `SELECT * FROM ${TABLES.copperPourContour} WHERE region_id = ? ORDER BY seq_no, id`,
          [regionId]
        ) || [];
      contours.sort((a, b) => bySequence(a, b));

      /** @type {{ vecOutlines: Record<string, unknown>[], vecHoles: Record<string, unknown>[][] }} */
      const outline = { vecOutlines: [], vecHoles: [] };

      for (const contour of contours) {
        const contourType = toNum(contour.contour_type);
        if (contourType !== 1 && contourType !== 2) continue;
        const contourId = toNum(contour.id);
        let segments =
          this._all(
            db,
            `SELECT * FROM ${TABLES.copperPourSegment} WHERE contour_id = ? ORDER BY seq_no, id`,
            [contourId]
          ) || [];
        const codec = new CopperRingCodec();
        if (codec.bytes(contour.ring_data).length) {
          if (segments.length) throw new Error("copper.ring_duplicate_material");
          const points = codec.decode(contour.ring_data);
          // 仅向旧的值查询接口投影 Line；无效主键表明它们不是持久化叶对象。
          segments = points.map((point, index) => ({ id: -1, contour_id: contour.id, seq_no: index, segment_type: 1,
            x1: point.x, y1: point.y, x2: points[(index + 1) % points.length].x, y2: points[(index + 1) % points.length].y }));
        }
        segments = mapRows(segments);
        segments.sort((a, b) => bySequence(a, b));
        if (segments.length === 0) continue;
        if (contourType === 1) {
          if (outline.vecOutlines.length > 0) continue;
          outline.vecOutlines = segments;
        } else {
          outline.vecHoles.push(segments);
        }
      }

      if (outline.vecOutlines.length === 0) continue;
      result.push(outline);
    }
    return result;
  }

  /**
   * 组合 DesignRuleService + ConstraintsService 的规则查询门面（对齐 V5 ObjectRuleService）。
   * 延迟 require，避免与 ObjectRuleService 的循环依赖。
   * @returns {import("./ObjectRuleService").ObjectRuleService}
   */
  _objectRule() {
    const { ObjectRuleService } = require("./ObjectRuleService");
    return new ObjectRuleService({
      objectService: this,
      constraintsService: this._constraintsService,
      designRuleService: this._designRuleService,
      db: this._db,
    });
  }

  /** @returns {{ ruleName: string, space: number }} */
  getRuleSpaceOfConductors(...args) {
    return this._objectRule().getRuleSpaceOfConductors(...args);
  }

  /** @returns {{ ruleName: string, space: number }} */
  getRuleSpaceOfConductorIds(id1, id2, layer, sql) {
    return this._objectRule().getRuleSpaceOfConductorIds(id1, id2, layer, sql);
  }

  /** @returns {{ ruleName: string, isDiff: boolean }} */
  getWidthRuleOfNet(net, sql) {
    return this._objectRule().getWidthRuleOfNet(net, sql);
  }

  /** @returns {{ minMm: number, maxMm: number }} */
  getRuleLengthOfNet(net, sql) {
    return this._objectRule().getRuleLengthOfNet(net, sql);
  }

  /** @returns {{ ruleName: string, type: number }} */
  getSpaceRuleOfNet(net, sql) {
    return this._objectRule().getSpaceRuleOfNet(net, sql);
  }

  /** @returns {string[]} */
  getSpaceRuleOfNets(net1, net2, sql) {
    return this._objectRule().getSpaceRuleOfNets(net1, net2, sql);
  }
}

module.exports = {
  ObjectService,
  ObjectNodeTableId,
  objectId2Kind,
  copperRegionsSql,
  makeNodeId,
  mapRow,
  TABLES,
};
