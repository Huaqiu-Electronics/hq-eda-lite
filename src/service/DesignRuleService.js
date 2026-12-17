/**
 * @file DesignRuleService.js
 * @brief JS 版设计规则服务：对齐 PCB_V5 DesignRuleService.cpp，直接用 SQL 读写 designrule_* / global 表。
 *
 * 使用方式：
 *   const { DatabaseSync } = require("node:sqlite");
 *   const { DesignRuleService } = require("./DesignRuleService");
 *   const db = new DatabaseSync("board.hqpcb");
 *   const svc = new DesignRuleService(db);
 *   svc.init(4); // 按导电层数补默认线宽/间距矩阵
 *   const rule = svc.getSpacingDefault();
 *
 * Lite 说明：addTrackWidthRule / addDiffTrackWidthRule / addSpaceRule 的层数取自
 *   构造选项 `_conductorIds` 提供的真实层号，旧调用沿用 `_conductorCount`，或 `SELECT COUNT(DISTINCT layer) FROM designrule_track_width`
 *   （V5 用 LayerSchemaService.getConductorLayer / getAllLayerConfig，此处无该服务）。
 */

"use strict";

const { GlobalKeyType } = require("./ConstraintsService");

/** @brief 与 V5 designrule_invalid_value 一致 */
const DESIGNRULE_INVALID_VALUE = -1;

/** @brief 设计规则对象类型，对齐 V5 DesignRuleObjectType */
const DesignRuleObjectType = Object.freeze({
  eNone: 0,
  eTrack: 1,
  eCopper: 2,
  eThroughVia: 3,
  eBBVia: 4,
  eMicroVia: 5,
  eSmdPin: 6,
  eThroughPin: 7,
  eTestPin: 8,
  eTestVia: 9,
  eHole: 10,
  eBoardOutline: 11,
  eKeepin: 12,
  eCutout: 13,
  eCavity: 14,
});

const TABLES = Object.freeze({
  trackWidth: "designrule_track_width",
  diffTrackWidth: "designrule_diff_track_width",
  space: "designrule_space",
  via: "designrule_via",
  bbVia: "designrule_bb_via",
  viaSpace: "designrule_via_space",
  global: "global",
});

const CONDUCTOR_OBJECT_TYPES = Object.freeze([
  DesignRuleObjectType.eTrack,
  DesignRuleObjectType.eCopper,
  DesignRuleObjectType.eThroughVia,
  DesignRuleObjectType.eBBVia,
  DesignRuleObjectType.eMicroVia,
  DesignRuleObjectType.eSmdPin,
  DesignRuleObjectType.eThroughPin,
  DesignRuleObjectType.eTestPin,
  DesignRuleObjectType.eTestVia,
]);

const BOARD_SPACE_ROWS = Object.freeze([
  DesignRuleObjectType.eBoardOutline,
  DesignRuleObjectType.eKeepin,
  DesignRuleObjectType.eCutout,
  DesignRuleObjectType.eHole,
  DesignRuleObjectType.eCavity,
]);

const BOARD_SPACE_COLS = Object.freeze([
  DesignRuleObjectType.eTrack,
  DesignRuleObjectType.eCopper,
  DesignRuleObjectType.eSmdPin,
  DesignRuleObjectType.eThroughPin,
  DesignRuleObjectType.eThroughVia,
  DesignRuleObjectType.eBBVia,
  DesignRuleObjectType.eMicroVia,
  DesignRuleObjectType.eHole,
]);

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
 * @param {unknown[]} rows
 * @returns {Record<string, unknown>[]}
 */
function normalizeRows(rows) {
  return (rows || []).map((r) => normalizeRow(r)).filter(Boolean);
}

/**
 * @returns {object[]}
 */
function buildBoardSpaceRows() {
  const reVec = [];
  for (const row of BOARD_SPACE_ROWS) {
    for (const col of BOARD_SPACE_COLS) {
      reVec.push({
        object1: row,
        object2: col,
        space: 0.2,
        layer: 0,
        rulename: "",
      });
    }
  }
  return reVec;
}

/**
 * @returns {object[]}
 */
function buildConductorSpacingRows() {
  const reVec = [];
  for (let i = 0; i < CONDUCTOR_OBJECT_TYPES.length; i++) {
    for (let j = i; j < CONDUCTOR_OBJECT_TYPES.length; j++) {
      reVec.push({
        object1: CONDUCTOR_OBJECT_TYPES[i],
        object2: CONDUCTOR_OBJECT_TYPES[j],
        space: 0.2,
      });
    }
  }
  return reVec;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {[string, string]}
 */
function normalizePadStackPair(a, b) {
  const s1 = toStr(a);
  const s2 = toStr(b);
  if (s1 > s2) return [s2, s1];
  return [s1, s2];
}

/**
 * @param {number} type1
 * @param {number} type2
 * @returns {[number, number]}
 */
function normalizeObjectPair(type1, type2) {
  const t1 = toNum(type1);
  const t2 = toNum(type2);
  if (t1 > t2) return [t2, t1];
  return [t1, t2];
}

/**
 * @param {object[]} rows
 * @returns {number}
 */
function pickStrictSpacing(rows) {
  let best = DESIGNRULE_INVALID_VALUE;
  for (const row of rows || []) {
    const space = toNum(row.space);
    if (!Number.isFinite(space) || space < 0) continue;
    if (best < -1e-6 || space > best + 1e-6) best = space;
  }
  return best;
}

/**
 * @param {string} raw
 * @returns {number|null}
 */
function parseGlobalDouble(raw) {
  const s = toStr(raw).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * 设计规则读写服务（对齐 V5 DesignRuleService）。
 */
class DesignRuleService {
  /**
   * @param {import("node:sqlite").DatabaseSync|null} [db]
   * @param {{ _conductorIds?: number[], _conductorCount?: number }} [options]
   */
  constructor(db = null, options = {}) {
    /** @type {import("node:sqlite").DatabaseSync|null} */
    this._db = db || null;
    /** @type {{ getDatabase?: Function, document?: Function }|null} */
    this._workspace = null;
    /** @type {number|undefined} */
    this._conductorCount = options._conductorCount;
    this._conductorIds = options._conductorIds?.slice();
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

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @returns {boolean}
   */
  _begin(db) {
    try {
      db.exec("BEGIN");
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @returns {boolean}
   */
  _commit(db) {
    try {
      db.exec("COMMIT");
      return true;
    } catch (_) {
      try {
        db.exec("ROLLBACK");
      } catch (_) {}
      return false;
    }
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   */
  _rollback(db) {
    try {
      db.exec("ROLLBACK");
    } catch (_) {}
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @param {string} table
   * @returns {number}
   */
  _nextId(db, table) {
    const row = this._get(db, `SELECT MAX(id) AS m FROM ${table}`);
    const m = row ? toNum(row.m) : 0;
    return m > 0 ? m + 1 : 1;
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @returns {number}
   */
  _resolveConductorLayerCount(db) {
    if (this._conductorCount != null && this._conductorCount > 0) {
      return Math.floor(this._conductorCount);
    }
    const row = this._get(
      db,
      `SELECT COUNT(DISTINCT layer) AS c FROM ${TABLES.trackWidth}`
    );
    const c = row ? toNum(row.c) : 0;
    return c > 0 ? c : 0;
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @param {number} keyId
   * @returns {string}
   */
  _globalGet(db, keyId) {
    const row = this._get(db, `SELECT value FROM ${TABLES.global} WHERE id = ?`, [
      toNum(keyId),
    ]);
    return row ? toStr(row.value) : "";
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @param {number} keyId
   * @param {string} value
   * @returns {boolean}
   */
  _globalSet(db, keyId, value) {
    const id = toNum(keyId);
    const existing = this._get(db, `SELECT id FROM ${TABLES.global} WHERE id = ?`, [id]);
    if (!existing) return false;
    return this._run(db, `UPDATE ${TABLES.global} SET value = ? WHERE id = ?`, [
      toStr(value),
      id,
    ]);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @returns {string}
   */
  _fallbackSpacingRuleName(db) {
    const rows = this._all(
      db,
      `SELECT rulename FROM ${TABLES.space} WHERE object1 = ? AND object2 = ?`,
      [DesignRuleObjectType.eTrack, DesignRuleObjectType.eTrack]
    );
    if (!rows || !rows.length) return "";
    for (const row of rows) {
      if (toStr(row.rulename) === "RF-0.2") return "RF-0.2";
    }
    for (const row of rows) {
      const name = toStr(row.rulename);
      if (name) return name;
    }
    return "";
  }

  /**
   * @param {number} nConductor
   * @returns {boolean}
   */
  init(nConductor) {
    const db = this._resolveDb();
    if (!db) return false;
    const n = Math.max(0, Math.floor(toNum(nConductor)));

    const globalSeed = [
      [GlobalKeyType.eDesignruleDefaultTrackWidth, "Wid0.3"],
      [GlobalKeyType.eDesignruleDefaultDiffTrackWidth, "50Ohm"],
      [GlobalKeyType.eDesignruleComponentArea2ComponentArea, "0.2"],
      [GlobalKeyType.eDesignruleComponentArea2AssemblyArea, "0.2"],
      [GlobalKeyType.eDesignruleComponentArea2ComponentKeepout, "0.2"],
      [GlobalKeyType.eDesignruleComponentArea2HeightArea, "0.2"],
      [GlobalKeyType.eDesignruleComponentArea2Keepin, "0.2"],
      [GlobalKeyType.eDesignruleAssemblyArea2AssemblyArea, "0.2"],
      [GlobalKeyType.eDesignruleDifferentNetSpaing, "RF-0.2"],
      [GlobalKeyType.eDesignruleSameNetSpaing, "RF-0.2"],
      [GlobalKeyType.eDesignruleDiif2Diff, "RF-0.2"],
      [GlobalKeyType.eDesignruleDiff2Single, "RF-0.2"],
      [GlobalKeyType.eDesignruleDiff2PowerGnd, "RF-0.2"],
      [GlobalKeyType.eDesignruleViaOnSmdPinAllowed, "true"],
      [GlobalKeyType.eDesignruleViaOnSmdPinBlindViaRequired, "false"],
      [GlobalKeyType.eDesignruleViaOnSmdPinFullyRequired, "true"],
      [GlobalKeyType.eDesignruleViaOnSmdPinCenteredRequired, "true"],
      [GlobalKeyType.eDesignruleDefaultVia, ""],
    ];

    if (!this._begin(db)) return false;
    try {
      let nextGlobalId = this._nextId(db, TABLES.global);
      for (const [key, value] of globalSeed) {
        const kid = toNum(key);
        const exists = this._get(db, `SELECT id FROM ${TABLES.global} WHERE id = ?`, [kid]);
        if (exists) {
          if (
            !this._run(db, `UPDATE ${TABLES.global} SET value = ? WHERE id = ?`, [
              toStr(value),
              kid,
            ])
          ) {
            this._rollback(db);
            return false;
          }
        } else {
          if (
            !this._run(db, `INSERT INTO ${TABLES.global} (id, key, value) VALUES (?, ?, ?)`, [
              kid,
              String(kid),
              toStr(value),
            ])
          ) {
            this._rollback(db);
            return false;
          }
          nextGlobalId = Math.max(nextGlobalId, kid + 1);
        }
      }

      let nextTwId = this._nextId(db, TABLES.trackWidth);
      for (let i = 0; i < n; i++) {
        if (
          !this._run(
            db,
            `INSERT INTO ${TABLES.trackWidth} (id, layer, widthrulename, defaultwidth, minwidth) VALUES (?, ?, ?, ?, ?)`,
            [nextTwId++, i, "Wid0.3", 0.254, 0.15]
          )
        ) {
          this._rollback(db);
          return false;
        }
      }

      let nextDtwId = this._nextId(db, TABLES.diffTrackWidth);
      for (let i = 0; i < n; i++) {
        if (
          !this._run(
            db,
            `INSERT INTO ${TABLES.diffTrackWidth} (id, layer, widthrulename, defaultwidth, minwidth, defaultgap) VALUES (?, ?, ?, ?, ?, ?)`,
            [nextDtwId++, i, "50Ohm", 0.254, 0.15, 0.152]
          )
        ) {
          this._rollback(db);
          return false;
        }
      }

      let nextSpaceId = this._nextId(db, TABLES.space);
      const boardRows = buildBoardSpaceRows();
      for (const row of boardRows) {
        if (
          !this._run(
            db,
            `INSERT INTO ${TABLES.space} (id, object1, object2, space, layer, rulename) VALUES (?, ?, ?, ?, ?, ?)`,
            [nextSpaceId++, row.object1, row.object2, row.space, row.layer, row.rulename]
          )
        ) {
          this._rollback(db);
          return false;
        }
      }

      const spacingTemplate = buildConductorSpacingRows();
      for (let i = 0; i < n; i++) {
        for (const tpl of spacingTemplate) {
          if (
            !this._run(
              db,
              `INSERT INTO ${TABLES.space} (id, object1, object2, space, layer, rulename) VALUES (?, ?, ?, ?, ?, ?)`,
              [nextSpaceId++, tpl.object1, tpl.object2, 0.2, i, "RF-0.2"]
            )
          ) {
            this._rollback(db);
            return false;
          }
        }
      }

      if (!this._commit(db)) return false;
      return true;
    } catch (_) {
      this._rollback(db);
      return false;
    }
  }

  /**
   * @param {string} strRule
   * @param {number} layerType
   * @param {number} type1
   * @param {number} type2
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number}
   */
  getSpaceOfRuleLayerObjectTypes(strRule, layerType, type1, type2, sql) {
    if (!toStr(strRule)) return DESIGNRULE_INVALID_VALUE;
    const db = this._resolveDb(sql);
    if (!db) return DESIGNRULE_INVALID_VALUE;
    const [o1, o2] = normalizeObjectPair(type1, type2);
    // 铜区导入矩阵允许反向存储，同一格按两种方向完整读取，与铺铜使用相同的对象对。
    const copper = o1 === DesignRuleObjectType.eCopper || o2 === DesignRuleObjectType.eCopper;
    const pair = copper && o1 !== o2;
    const rows = this._all(db,
      `SELECT space FROM ${TABLES.space} WHERE rulename = ? AND layer = ? AND
       ((object1 = ? AND object2 = ?)${pair ? " OR (object1 = ? AND object2 = ?)" : ""})`,
      [toStr(strRule), toNum(layerType), o1, o2, ...(pair ? [o2, o1] : [])]);
    if (!rows || !rows.length) return DESIGNRULE_INVALID_VALUE;
    return pickStrictSpacing(rows);
  }

  /**
   * @param {string} strRule
   * @param {number} layerType
   * @param {object} outRow
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {boolean}
   */
  getDiffTrackWidthOfRuleLayer(strRule, layerType, outRow, sql) {
    const db = this._resolveDb(sql);
    if (!db) return false;
    const rows = this._all(
      db,
      `SELECT * FROM ${TABLES.diffTrackWidth} WHERE layer = ? AND widthrulename = ?`,
      [toNum(layerType), toStr(strRule)]
    );
    if (!rows || rows.length !== 1) return false;
    Object.assign(outRow, rows[0]);
    return true;
  }

  /**
   * @param {string} strRule
   * @param {number} layerType
   * @param {object} outRow
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {boolean}
   */
  getTrackWidthOfRuleLayer(strRule, layerType, outRow, sql) {
    const db = this._resolveDb(sql);
    if (!db) return false;
    const rows = this._all(
      db,
      `SELECT * FROM ${TABLES.trackWidth} WHERE layer = ? AND widthrulename = ?`,
      [toNum(layerType), toStr(strRule)]
    );
    if (!rows || rows.length !== 1) return false;
    Object.assign(outRow, rows[0]);
    return true;
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string}
   */
  getSameSpacing(sql) {
    const db = this._resolveDb(sql);
    if (!db) return "";
    return this._globalGet(db, GlobalKeyType.eDesignruleSameNetSpaing);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string}
   */
  getDefaultTrackWidthRule(sql) {
    const db = this._resolveDb(sql);
    if (!db) return "";
    return this._globalGet(db, GlobalKeyType.eDesignruleDefaultTrackWidth);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string}
   */
  getDefaultDiffTrackWidthRule(sql) {
    const db = this._resolveDb(sql);
    if (!db) return "";
    const name = this._globalGet(db, GlobalKeyType.eDesignruleDefaultDiffTrackWidth);
    if (name) return name;
    // 与 V5 一致，只有缺少全局设置的旧工程才按记录顺序取第一条命名规则。
    const first = this._get(db, `SELECT widthrulename FROM ${TABLES.diffTrackWidth}
      WHERE trim(widthrulename) <> '' ORDER BY id LIMIT 1`, []);
    return toStr(first?.widthrulename);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string}
   */
  getSpacingDiff2Single(sql) {
    const db = this._resolveDb(sql);
    if (!db) return "";
    return this._globalGet(db, GlobalKeyType.eDesignruleDiff2Single);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string}
   */
  getSpacingDiff2PowerGnd(sql) {
    const db = this._resolveDb(sql);
    if (!db) return "";
    return this._globalGet(db, GlobalKeyType.eDesignruleDiff2PowerGnd);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string}
   */
  getSpacingDiff2Diff(sql) {
    const db = this._resolveDb(sql);
    if (!db) return "";
    return this._globalGet(db, GlobalKeyType.eDesignruleDiif2Diff);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string}
   */
  getSpacingDefault(sql) {
    const db = this._resolveDb(sql);
    if (!db) return "";
    const value = this._globalGet(db, GlobalKeyType.eDesignruleDifferentNetSpaing);
    if (value) return value;
    return this._fallbackSpacingRuleName(db);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ minMm: number|null, maxMm: number|null }}
   */
  getTrackLengthRule(sql) {
    const db = this._resolveDb(sql);
    const empty = { minMm: null, maxMm: null };
    if (!db) return empty;

    const row = this._get(
      db,
      `SELECT constraint_json FROM rule_definition
       WHERE enabled<>0 AND (
         lower(rule_kind)='track_length' OR lower(rule_kind)='track length' OR lower(name)='track length'
         OR lower(rule_kind) LIKE '%length%' OR lower(name) LIKE '%length%'
       )
       ORDER BY CASE WHEN lower(rule_kind)='track_length' THEN 0
         WHEN lower(rule_kind)='track length' THEN 1 ELSE 2 END,
         priority ASC, row_id ASC
       LIMIT 1`
    );
    if (!row || row.constraint_json == null) return empty;

    let object;
    try {
      const parsed = JSON.parse(toStr(row.constraint_json));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
      object = parsed;
    } catch (_) {
      return empty;
    }

    const readNumber = (keys) => {
      for (const key of keys) {
        const value = object[key];
        if (typeof value === "number" && Number.isFinite(value)) return value;
        if (typeof value === "string") {
          const n = Number(value);
          if (Number.isFinite(n)) return n;
        }
      }
      return null;
    };

    return {
      minMm: readNumber(["min_mm", "minLength", "min_length", "minimum"]),
      maxMm: readNumber(["max_mm", "maxLength", "max_length", "maximum"]),
    };
  }

  /**
   * @param {string} strRule
   */
  setSameSpacing(strRule) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleSameNetSpaing, strRule);
  }

  /**
   * @param {string} strRule
   */
  setDefaultTrackWidthRule(strRule) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleDefaultTrackWidth, strRule);
  }

  /**
   * @param {string} strRule
   */
  setDefaultDiffTrackWidthRule(strRule) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleDefaultDiffTrackWidth, strRule);
  }

  /**
   * @param {string} strRule
   */
  setSpacingDiff2Single(strRule) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleDiff2Single, strRule);
  }

  /**
   * @param {string} strRule
   */
  setSpacingDiff2PowerGnd(strRule) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleDiff2PowerGnd, strRule);
  }

  /**
   * @param {string} strRule
   */
  setSpacingDiff2Diff(strRule) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleDiif2Diff, strRule);
  }

  /**
   * @param {string} strRule
   */
  setSpacingDefault(strRule) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleDifferentNetSpaing, strRule);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {boolean}
   */
  isViaOnSmdPinAllowed(sql) {
    const db = this._resolveDb(sql);
    if (!db) return false;
    return this._globalGet(db, GlobalKeyType.eDesignruleViaOnSmdPinAllowed) === "true";
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {boolean}
   */
  isViaOnSmdPinBlindViaRequired(sql) {
    const db = this._resolveDb(sql);
    if (!db) return false;
    return this._globalGet(db, GlobalKeyType.eDesignruleViaOnSmdPinBlindViaRequired) === "true";
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {boolean}
   */
  isViaOnSmdPinFullyRequired(sql) {
    const db = this._resolveDb(sql);
    if (!db) return false;
    return this._globalGet(db, GlobalKeyType.eDesignruleViaOnSmdPinFullyRequired) === "true";
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {boolean}
   */
  isViaOnSmdPinCenteredRequired(sql) {
    const db = this._resolveDb(sql);
    if (!db) return false;
    return this._globalGet(db, GlobalKeyType.eDesignruleViaOnSmdPinCenteredRequired) === "true";
  }

  /**
   * @param {boolean} bAllowed
   */
  setViaOnSmdPinAllowed(bAllowed) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleViaOnSmdPinAllowed, bAllowed ? "true" : "false");
  }

  /**
   * @param {boolean} bRequired
   */
  setViaOnSmdPinBlindViaRequired(bRequired) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(
      db,
      GlobalKeyType.eDesignruleViaOnSmdPinBlindViaRequired,
      bRequired ? "true" : "false"
    );
  }

  /**
   * @param {boolean} bRequired
   */
  setViaOnSmdPinFullyRequired(bRequired) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(
      db,
      GlobalKeyType.eDesignruleViaOnSmdPinFullyRequired,
      bRequired ? "true" : "false"
    );
  }

  /**
   * @param {boolean} bRequired
   */
  setViaOnSmdPinCenteredRequired(bRequired) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(
      db,
      GlobalKeyType.eDesignruleViaOnSmdPinCenteredRequired,
      bRequired ? "true" : "false"
    );
  }

  /**
   * @param {number} type1
   * @param {number} type2
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number}
   */
  getBoardSpace(type1, type2, sql) {
    const db = this._resolveDb(sql);
    if (!db) return DESIGNRULE_INVALID_VALUE;
    const t1 = toNum(type1);
    const t2 = toNum(type2);
    const row = this._get(
      db,
      `SELECT MAX(space) AS s FROM ${TABLES.space}
       WHERE space>=0 AND ((object1=? AND object2=?) OR (object1=? AND object2=?))`,
      [t1, t2, t2, t1]
    );
    if (!row || row.s == null) return DESIGNRULE_INVALID_VALUE;
    const spacing = toNum(row.s);
    return Number.isFinite(spacing) ? spacing : DESIGNRULE_INVALID_VALUE;
  }

  /**
   * @param {number} type1
   * @param {number} type2
   * @param {number} dValue
   */
  setBoardSpace(type1, type2, dValue) {
    const db = this._resolveDb();
    if (!db) return;
    let rows = this._all(
      db,
      `SELECT * FROM ${TABLES.space} WHERE object1 = ? AND object2 = ?`,
      [toNum(type1), toNum(type2)]
    );
    if (!rows || !rows.length) {
      rows = this._all(db, `SELECT * FROM ${TABLES.space} WHERE object1 = ? AND object2 = ?`, [
        toNum(type2),
        toNum(type1),
      ]);
    }
    if (!rows || rows.length !== 1) return;
    this._run(db, `UPDATE ${TABLES.space} SET space = ? WHERE id = ?`, [
      toNum(dValue),
      toNum(rows[0].id),
    ]);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number}
   */
  getComponentArea2ComponentAreaSpace(sql) {
    return this._readGlobalDouble(GlobalKeyType.eDesignruleComponentArea2ComponentArea, sql);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number}
   */
  getComponentArea2AssemblyAreaSpace(sql) {
    return this._readGlobalDouble(GlobalKeyType.eDesignruleComponentArea2AssemblyArea, sql);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number}
   */
  getComponentArea2ComponentKeepoutSpace(sql) {
    return this._readGlobalDouble(GlobalKeyType.eDesignruleComponentArea2ComponentKeepout, sql);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number}
   */
  getComponentArea2HeightAreaSpace(sql) {
    return this._readGlobalDouble(GlobalKeyType.eDesignruleComponentArea2HeightArea, sql);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number}
   */
  getComponentArea2KeepinSpace(sql) {
    return this._readGlobalDouble(GlobalKeyType.eDesignruleComponentArea2Keepin, sql);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number}
   */
  getAssemblyArea2AssemblyAreaSpace(sql) {
    return this._readGlobalDouble(GlobalKeyType.eDesignruleAssemblyArea2AssemblyArea, sql);
  }

  /**
   * @param {number} keyId
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {number}
   */
  _readGlobalDouble(keyId, sql) {
    const db = this._resolveDb(sql);
    if (!db) return DESIGNRULE_INVALID_VALUE;
    const row = this._get(db, `SELECT value FROM ${TABLES.global} WHERE id = ?`, [toNum(keyId)]);
    if (!row) return DESIGNRULE_INVALID_VALUE;
    const n = parseGlobalDouble(row.value);
    return n == null ? DESIGNRULE_INVALID_VALUE : n;
  }

  /**
   * @param {number} dSpace
   */
  setComponentArea2ComponentAreaSpace(dSpace) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleComponentArea2ComponentArea, String(dSpace));
  }

  /**
   * @param {number} dSpace
   */
  setComponentArea2AssemblyAreaSpace(dSpace) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleComponentArea2AssemblyArea, String(dSpace));
  }

  /**
   * @param {number} dSpace
   */
  setComponentArea2ComponentKeepoutSpace(dSpace) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleComponentArea2ComponentKeepout, String(dSpace));
  }

  /**
   * @param {number} dSpace
   */
  setComponentArea2HeightAreaSpace(dSpace) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleComponentArea2HeightArea, String(dSpace));
  }

  /**
   * @param {number} dSpace
   */
  setComponentArea2KeepinSpace(dSpace) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleComponentArea2Keepin, String(dSpace));
  }

  /**
   * @param {number} dSpace
   */
  setAssemblyArea2AssemblyAreaSpace(dSpace) {
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleAssemblyArea2AssemblyArea, String(dSpace));
  }

  /**
   * @param {string} strPadStack
   */
  addPadStack(strPadStack) {
    const db = this._resolveDb();
    if (!db) return;
    const id = this._nextId(db, TABLES.via);
    this._run(db, `INSERT INTO ${TABLES.via} (id, padstackname, isvia) VALUES (?, ?, 0)`, [
      id,
      toStr(strPadStack),
    ]);
  }

  /**
   * @param {string} strPadStack
   */
  deletePadStack(strPadStack) {
    const db = this._resolveDb();
    if (!db) return;
    const name = toStr(strPadStack);
    if (!this._begin(db)) return;
    try {
      const bbRows =
        this._all(db, `SELECT id FROM ${TABLES.bbVia} WHERE padstack_name = ?`, [name]) || [];
      for (const row of bbRows) {
        if (!this._run(db, `DELETE FROM ${TABLES.bbVia} WHERE id = ?`, [toNum(row.id)])) {
          this._rollback(db);
          return;
        }
      }

      const vsRows = this._all(db, `SELECT id, padstack1, padstack2 FROM ${TABLES.viaSpace}`) || [];
      for (const row of vsRows) {
        if (toStr(row.padstack1) !== name && toStr(row.padstack2) !== name) continue;
        if (!this._run(db, `DELETE FROM ${TABLES.viaSpace} WHERE id = ?`, [toNum(row.id)])) {
          this._rollback(db);
          return;
        }
      }

      const viaRows =
        this._all(db, `SELECT id FROM ${TABLES.via} WHERE padstackname = ?`, [name]) || [];
      if (viaRows.length === 1) {
        if (!this._run(db, `DELETE FROM ${TABLES.via} WHERE id = ?`, [toNum(viaRows[0].id)])) {
          this._rollback(db);
          return;
        }
      }

      if (!this._commit(db)) return;
    } catch (_) {
      this._rollback(db);
    }
  }

  /**
   * @param {string} strVia
   */
  addVia(strVia) {
    const db = this._resolveDb();
    if (!db) return;
    const rows = this._all(db, `SELECT * FROM ${TABLES.via} WHERE padstackname = ?`, [
      toStr(strVia),
    ]);
    if (!rows || rows.length !== 1) return;
    this._run(db, `UPDATE ${TABLES.via} SET isvia = 1 WHERE id = ?`, [toNum(rows[0].id)]);
  }

  /**
   * @param {string} strVia
   */
  deleteVia(strVia) {
    const db = this._resolveDb();
    if (!db) return;
    const rows = this._all(db, `SELECT * FROM ${TABLES.via} WHERE padstackname = ?`, [
      toStr(strVia),
    ]);
    if (!rows || rows.length !== 1) return;
    this._run(db, `UPDATE ${TABLES.via} SET isvia = 0 WHERE id = ?`, [toNum(rows[0].id)]);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string}
   */
  getDefaultVia(sql) {
    const db = this._resolveDb(sql);
    if (!db) return "";
    return this._globalGet(db, GlobalKeyType.eDesignruleDefaultVia);
  }

  /**
   * @param {string} strDefaultVia
   */
  setDefaultVia(strDefaultVia) {
    const vias = this.getAllVias();
    if (!vias.includes(toStr(strDefaultVia))) return;
    const db = this._resolveDb();
    if (!db) return;
    this._globalSet(db, GlobalKeyType.eDesignruleDefaultVia, strDefaultVia);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string[]}
   */
  getAllPadStacks(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(db, `SELECT padstackname FROM ${TABLES.via} ORDER BY padstackname`);
    if (!rows) return [];
    return rows.map((r) => toStr(r.padstackname));
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string[]}
   */
  getAllVias(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(
      db,
      `SELECT padstackname FROM ${TABLES.via} WHERE isvia <> 0 ORDER BY padstackname`
    );
    if (!rows) return [];
    return rows.map((r) => toStr(r.padstackname));
  }

  /**
   * @param {string} strPadStack1
   * @param {string} strPadStack2
   * @param {number} dClearance
   */
  addViaSpace(strPadStack1, strPadStack2, dClearance) {
    const all = this.getAllViaSpaces();
    const [p1, p2] = normalizePadStackPair(strPadStack1, strPadStack2);
    for (const row of all) {
      const [r1, r2] = normalizePadStackPair(row.padstack1, row.padstack2);
      if (r1 === p1 && r2 === p2) return;
    }
    const db = this._resolveDb();
    if (!db) return;
    const id = this._nextId(db, TABLES.viaSpace);
    this._run(
      db,
      `INSERT INTO ${TABLES.viaSpace} (id, padstack1, padstack2, clearance) VALUES (?, ?, ?, ?)`,
      [id, p1, p2, toNum(dClearance)]
    );
  }

  /**
   * @param {string} strPadStack1
   * @param {string} strPadStack2
   * @param {number} dClearance
   */
  updateViaSpace(strPadStack1, strPadStack2, dClearance) {
    const db = this._resolveDb();
    if (!db) return;
    const [p1, p2] = normalizePadStackPair(strPadStack1, strPadStack2);
    const rows = this._all(
      db,
      `SELECT * FROM ${TABLES.viaSpace} WHERE padstack1 = ? AND padstack2 = ?`,
      [p1, p2]
    );
    if (!rows || rows.length !== 1) return;
    this._run(db, `UPDATE ${TABLES.viaSpace} SET clearance = ? WHERE id = ?`, [
      toNum(dClearance),
      toNum(rows[0].id),
    ]);
  }

  /**
   * @param {string} strPadStack1
   * @param {string} strPadStack2
   */
  deleteViaSpace(strPadStack1, strPadStack2) {
    const db = this._resolveDb();
    if (!db) return;
    const [p1, p2] = normalizePadStackPair(strPadStack1, strPadStack2);
    const rows = this._all(
      db,
      `SELECT id FROM ${TABLES.viaSpace} WHERE padstack1 = ? AND padstack2 = ?`,
      [p1, p2]
    );
    if (!rows || rows.length !== 1) return;
    this._run(db, `DELETE FROM ${TABLES.viaSpace} WHERE id = ?`, [toNum(rows[0].id)]);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object[]}
   */
  getAllBBVias(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(
      db,
      `SELECT id, name, padstack_name AS padstackName, start, end FROM ${TABLES.bbVia} ORDER BY name`
    );
    return rows || [];
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object[]}
   */
  getAllViaSpaces(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(
      db,
      `SELECT * FROM ${TABLES.viaSpace} ORDER BY padstack1, padstack2`
    );
    return rows || [];
  }

  /**
   * @param {string} strName
   * @param {string} strPadStack
   * @param {number} from
   * @param {number} to
   */
  addBBVia(strName, strPadStack, from, to) {
    const db = this._resolveDb();
    if (!db) return;
    const id = this._nextId(db, TABLES.bbVia);
    this._run(
      db,
      `INSERT INTO ${TABLES.bbVia} (id, name, padstack_name, start, end) VALUES (?, ?, ?, ?, ?)`,
      [id, toStr(strName), toStr(strPadStack), toNum(from), toNum(to)]
    );
  }

  /**
   * 按 name 定位（修正 V5 updateBBVia 误用 padstackName 过滤的问题）。
   * @param {string} strName
   * @param {string} strPadStack
   * @param {number} from
   * @param {number} to
   */
  updateBBVia(strName, strPadStack, from, to) {
    const db = this._resolveDb();
    if (!db) return;
    const rows = this._all(db, `SELECT * FROM ${TABLES.bbVia} WHERE name = ?`, [toStr(strName)]);
    if (!rows || rows.length !== 1) return;
    this._run(
      db,
      `UPDATE ${TABLES.bbVia} SET name = ?, padstack_name = ?, start = ?, end = ? WHERE id = ?`,
      [toStr(strName), toStr(strPadStack), toNum(from), toNum(to), toNum(rows[0].id)]
    );
  }

  /**
   * 按 name 删除（修正 V5 deleteBBVia 误用 padstackName 过滤的问题）。
   * @param {string} strName
   */
  deleteBBVia(strName) {
    const db = this._resolveDb();
    if (!db) return;
    const rows = this._all(db, `SELECT id FROM ${TABLES.bbVia} WHERE name = ?`, [toStr(strName)]);
    if (!rows || rows.length !== 1) return;
    this._run(db, `DELETE FROM ${TABLES.bbVia} WHERE id = ?`, [toNum(rows[0].id)]);
  }

  /**
   * @param {object} row
   */
  modifyTrackWidth(row) {
    const db = this._resolveDb();
    if (!db) return;
    const rows = this._all(
      db,
      `SELECT * FROM ${TABLES.trackWidth} WHERE widthrulename = ? AND layer = ?`,
      [toStr(row.widthrulename), toNum(row.layer)]
    );
    if (!rows || rows.length !== 1) return;
    this._run(
      db,
      `UPDATE ${TABLES.trackWidth} SET defaultwidth = ?, maxwidth = ?, minwidth = ?, neckwidth = ? WHERE id = ?`,
      [
        toNum(row.defaultwidth),
        toNum(row.maxwidth),
        toNum(row.minwidth),
        toNum(row.neckwidth),
        toNum(rows[0].id),
      ]
    );
  }

  /**
   * @param {string} strWidthRuleName
   */
  deleteTrackWidth(strWidthRuleName) {
    const db = this._resolveDb();
    if (!db) return;
    const rows = this._all(db, `SELECT id FROM ${TABLES.trackWidth} WHERE widthrulename = ?`, [
      toStr(strWidthRuleName),
    ]);
    if (!rows) return;
    for (const row of rows) {
      this._run(db, `DELETE FROM ${TABLES.trackWidth} WHERE id = ?`, [toNum(row.id)]);
    }
  }

  /**
   * @param {string} strOldWidthRuleName
   * @param {string} strNewWidthRuleName
   */
  modifyTrackWidthRule(strOldWidthRuleName, strNewWidthRuleName) {
    const db = this._resolveDb();
    if (!db) return;
    const exists = this._all(db, `SELECT id FROM ${TABLES.trackWidth} WHERE widthrulename = ?`, [
      toStr(strNewWidthRuleName),
    ]);
    if (exists && exists.length) return;
    const rows = this._all(db, `SELECT id FROM ${TABLES.trackWidth} WHERE widthrulename = ?`, [
      toStr(strOldWidthRuleName),
    ]);
    if (!rows) return;
    for (const row of rows) {
      this._run(db, `UPDATE ${TABLES.trackWidth} SET widthrulename = ? WHERE id = ?`, [
        toStr(strNewWidthRuleName),
        toNum(row.id),
      ]);
    }
  }

  /**
   * @param {string} strTrackWidthRule
   */
  addTrackWidthRule(strTrackWidthRule) {
    const db = this._resolveDb();
    if (!db) return;
    const name = toStr(strTrackWidthRule);
    const dup = this._get(db, `SELECT id FROM ${TABLES.trackWidth} WHERE widthrulename = ? LIMIT 1`, [
      name,
    ]);
    if (dup) return;
    const nLayer = this._conductorIds?.length ?? this._resolveConductorLayerCount(db);
    if (nLayer <= 0) return;
    let nextId = this._nextId(db, TABLES.trackWidth);
    for (let i = 0; i < nLayer; i++) {
      if (
        !this._run(
          db,
          `INSERT INTO ${TABLES.trackWidth} (id, layer, widthrulename) VALUES (?, ?, ?)`,
          [nextId++, this._conductorIds?.[i] ?? i, name]
        )
      ) {
        return;
      }
    }
  }

  /**
   * @param {object} row
   */
  modifyDiffTrackWidth(row) {
    const db = this._resolveDb();
    if (!db) return;
    const rows = this._all(
      db,
      `SELECT * FROM ${TABLES.diffTrackWidth} WHERE widthrulename = ? AND layer = ?`,
      [toStr(row.widthrulename), toNum(row.layer)]
    );
    if (!rows || rows.length !== 1) return;
    this._run(
      db,
      `UPDATE ${TABLES.diffTrackWidth}
       SET defaultwidth = ?, maxwidth = ?, minwidth = ?, neckwidth = ?,
           defaultgap = ?, mingap = ?, charz = ?, neckgap = ?
       WHERE id = ?`,
      [
        toNum(row.defaultwidth),
        toNum(row.maxwidth),
        toNum(row.minwidth),
        toNum(row.neckwidth),
        toNum(row.defaultgap),
        toNum(row.mingap),
        toNum(row.charz),
        toNum(row.neckgap),
        toNum(rows[0].id),
      ]
    );
  }

  /**
   * @param {string} strWidthRuleName
   */
  deleteDiffTrackWidth(strWidthRuleName) {
    const db = this._resolveDb();
    if (!db) return;
    const rows = this._all(db, `SELECT id FROM ${TABLES.diffTrackWidth} WHERE widthrulename = ?`, [
      toStr(strWidthRuleName),
    ]);
    if (!rows) return;
    for (const row of rows) {
      this._run(db, `DELETE FROM ${TABLES.diffTrackWidth} WHERE id = ?`, [toNum(row.id)]);
    }
  }

  /**
   * @param {string} strOldWidthRuleName
   * @param {string} strNewWidthRuleName
   */
  modifyDiffTrackWidthRule(strOldWidthRuleName, strNewWidthRuleName) {
    const db = this._resolveDb();
    if (!db) return;
    const exists = this._all(
      db,
      `SELECT id FROM ${TABLES.diffTrackWidth} WHERE widthrulename = ?`,
      [toStr(strNewWidthRuleName)]
    );
    if (exists && exists.length) return;
    const rows = this._all(db, `SELECT id FROM ${TABLES.diffTrackWidth} WHERE widthrulename = ?`, [
      toStr(strOldWidthRuleName),
    ]);
    if (!rows) return;
    for (const row of rows) {
      this._run(db, `UPDATE ${TABLES.diffTrackWidth} SET widthrulename = ? WHERE id = ?`, [
        toStr(strNewWidthRuleName),
        toNum(row.id),
      ]);
    }
  }

  /**
   * @param {string} strTrackWidthRule
   */
  addDiffTrackWidthRule(strTrackWidthRule) {
    const db = this._resolveDb();
    if (!db) return;
    const name = toStr(strTrackWidthRule);
    const dup = this._get(
      db,
      `SELECT id FROM ${TABLES.diffTrackWidth} WHERE widthrulename = ? LIMIT 1`,
      [name]
    );
    if (dup) return;
    const nLayer = this._conductorIds?.length ?? this._resolveConductorLayerCount(db);
    if (nLayer <= 0) return;
    let nextId = this._nextId(db, TABLES.diffTrackWidth);
    for (let i = 0; i < nLayer; i++) {
      if (
        !this._run(
          db,
          `INSERT INTO ${TABLES.diffTrackWidth} (id, layer, widthrulename) VALUES (?, ?, ?)`,
          [nextId++, this._conductorIds?.[i] ?? i, name]
        )
      ) {
        return;
      }
    }
  }

  /**
   * @param {string} strRule
   * @param {number} layerType
   * @param {number} type1
   * @param {number} type2
   * @param {number} dSpace
   */
  modifySpace(strRule, layerType, type1, type2, dSpace) {
    const db = this._resolveDb();
    if (!db) return;
    const [o1, o2] = normalizeObjectPair(type1, type2);
    const rows = this._all(
      db,
      `SELECT * FROM ${TABLES.space}
       WHERE rulename = ? AND layer = ? AND object1 = ? AND object2 = ?`,
      [toStr(strRule), toNum(layerType), o1, o2]
    );
    if (!rows || rows.length !== 1) return;
    this._run(db, `UPDATE ${TABLES.space} SET space = ? WHERE id = ?`, [
      toNum(dSpace),
      toNum(rows[0].id),
    ]);
  }

  /**
   * @param {string} strSpaceRuleName
   */
  deleteSpaceRule(strSpaceRuleName) {
    const db = this._resolveDb();
    if (!db) return;
    const rows = this._all(db, `SELECT id FROM ${TABLES.space} WHERE rulename = ?`, [
      toStr(strSpaceRuleName),
    ]);
    if (!rows) return;
    for (const row of rows) {
      this._run(db, `DELETE FROM ${TABLES.space} WHERE id = ?`, [toNum(row.id)]);
    }
  }

  /**
   * @param {string} strOldSpaceRuleName
   * @param {string} strNewSpaceRuleName
   */
  modifySpaceRule(strOldSpaceRuleName, strNewSpaceRuleName) {
    const db = this._resolveDb();
    if (!db) return;
    const exists = this._all(db, `SELECT id FROM ${TABLES.space} WHERE rulename = ?`, [
      toStr(strNewSpaceRuleName),
    ]);
    if (exists && exists.length) return;
    const rows = this._all(db, `SELECT id FROM ${TABLES.space} WHERE rulename = ?`, [
      toStr(strOldSpaceRuleName),
    ]);
    if (!rows) return;
    for (const row of rows) {
      this._run(db, `UPDATE ${TABLES.space} SET rulename = ? WHERE id = ?`, [
        toStr(strNewSpaceRuleName),
        toNum(row.id),
      ]);
    }
  }

  /**
   * Lite：层数取自导电层 distinct layer 计数（见文件头说明）。
   * @param {string} strRule
   */
  addSpaceRule(strRule) {
    const db = this._resolveDb();
    if (!db) return;
    const name = toStr(strRule);
    const dup = this._get(db, `SELECT id FROM ${TABLES.space} WHERE rulename = ? LIMIT 1`, [name]);
    if (dup) return;
    const nLayer = this._conductorIds?.length ?? this._resolveConductorLayerCount(db);
    if (nLayer <= 0) return;
    const template = buildConductorSpacingRows();
    let nextId = this._nextId(db, TABLES.space);
    for (let i = 0; i < nLayer; i++) {
      for (const tpl of template) {
        if (
          !this._run(
            db,
            `INSERT INTO ${TABLES.space} (id, object1, object2, space, layer, rulename) VALUES (?, ?, ?, ?, ?, ?)`,
            [nextId++, tpl.object1, tpl.object2, 0.2, this._conductorIds?.[i] ?? i, name]
          )
        ) {
          return;
        }
      }
    }
  }
}

module.exports = {
  DesignRuleService,
  DesignRuleObjectType,
  DESIGNRULE_INVALID_VALUE,
  GlobalKeyType,
};
