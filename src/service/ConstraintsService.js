/**
 * @file ConstraintsService.js
 * @brief JS 版正式约束服务：对齐 PCB_V5 ConstraintsService.cpp，直接用 SQL 读写同名表。
 *
 * 使用方式：
 *   const { DatabaseSync } = require("node:sqlite");
 *   const { ConstraintsService } = require("./ConstraintsService");
 *   const db = new DatabaseSync("board.hqpcb"); // 写操作需非 readOnly
 *   const svc = new ConstraintsService(db);
 *   const nets = svc.getAllNets();
 */

"use strict";

/** @brief 与 V5 GlobalKeyValue.h 一致的稳定枚举值（只允许末尾追加）。 */
const GlobalKeyType = Object.freeze({
  eNone: 0,
  eCurrentSelectedLayer: 1,
  eLayerSignal: 2,
  eLayerPlane: 3,
  eLayerMirror: 4,
  eViewBoard: 5,
  eViewFootprint: 6,
  eCurrentNetMaxId: 7,
  eConstraintViaLength: 8,
  eDesignruleDefaultTrackWidth: 9,
  eDesignruleDefaultDiffTrackWidth: 10,
  eDesignruleComponentArea2ComponentArea: 11,
  eDesignruleComponentArea2AssemblyArea: 12,
  eDesignruleComponentArea2ComponentKeepout: 13,
  eDesignruleComponentArea2HeightArea: 14,
  eDesignruleComponentArea2Keepin: 15,
  eDesignruleAssemblyArea2AssemblyArea: 16,
  eDesignruleDifferentNetSpaing: 17,
  eDesignruleSameNetSpaing: 18,
  eDesignruleDiif2Diff: 19,
  eDesignruleDiff2Single: 20,
  eDesignruleDiff2PowerGnd: 21,
  eDesignruleViaOnSmdPinAllowed: 22,
  eDesignruleViaOnSmdPinBlindViaRequired: 23,
  eDesignruleViaOnSmdPinFullyRequired: 24,
  eDesignruleViaOnSmdPinCenteredRequired: 25,
  eDesignruleDefaultVia: 26,
  eCopperRuleData: 30,
});

const TABLES = Object.freeze({
  net: "constraint_net",
  netClass: "constraint_net_class",
  netClassClass: "constraint_net_class_class",
  diffPair: "constraint_diff_pair",
  netGroup: "constraint_net_group",
  matchGroup: "constraint_match_group",
  pinPair: "constraint_pin_pair",
  global: "global",
});

const RUNTIME_CONSTRAINT_TABLES = Object.freeze([
  TABLES.net,
  TABLES.netClass,
  TABLES.netClassClass,
  TABLES.diffPair,
  TABLES.netGroup,
  TABLES.matchGroup,
  TABLES.pinPair,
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

/** @returns {object} */
function emptyNetPo() {
  return {
    id: -1,
    netname: "",
    diffnetspace: "",
    samenetspace: "",
    widthrule: "",
    defaultvia: "",
    type: "",
    netclass: "",
    diffpair: "",
    netgroup: "",
    matchgroup: "",
    voltage: 0,
    requiredtestpoint: 0,
    backdrillmaxpthstub: 0,
    rats: 0,
    topology: "",
    maxstublength: "",
    viacount: "",
    targetimpedence: 0,
    pinpairsmode: 0,
    pin1delay: 0,
    pin2delay: 0,
    minpropdelay: 0,
    maxpropdelay: 0,
    pinpairminpropdelay: 0,
    pinpairmaxpropdelay: 0,
    mintotaletchlength: 0,
    maxtotaletchlength: 0,
    color: 0,
    colorvalid: 0,
  };
}

/** @returns {object} */
function emptyNetClassPo() {
  return {
    id: -1,
    name: "",
    member: "",
    diffnetspace: "",
    samenetspace: "",
    widthrule: "",
    defaultvia: "",
  };
}

/** @returns {object} */
function emptyDiffPairPo() {
  return {
    id: -1,
    name: "",
    member: "",
    diffnetspace: "",
    samenetspace: "",
    difftrackwidthrule: "",
    defaultvia: "",
    maxuncoupledlength: 0,
    statictolerance: 0,
    dynamicmaxlength: 0,
    dynamictolerance: 0,
  };
}

/** @returns {object} */
function emptyNetGroupPo() {
  return {
    id: -1,
    name: "",
    member: "",
    diffnetspace: "",
    samenetspace: "",
    widthrule: "",
    defaultvia: "",
    type: "",
    voltage: 0,
    requiredtestpoint: 0,
    backdrillmaxpthstub: 0,
    topology: 0,
    maxstublength: 0,
    viacount: 0,
    targetimpedence: 0,
    pinpairsmode: 0,
    pin1delay: 0,
    pin2delay: 0,
    minpropdelay: 0,
    maxpropdelay: 0,
    mintotaletchlength: 0,
    maxtotaletchlength: 0,
  };
}

/** @returns {object} */
function emptyNetClassClassPo() {
  return { id: -1, netclass1: "", netclass2: "", value: "" };
}

/** @returns {object} */
function emptyMatchGroupPo() {
  return { id: -1, name: "", member: "", relativedelay: 0, baseline: 0 };
}

/** @returns {object} */
function emptyPinPairPo() {
  return {
    id: -1,
    pinpair: "",
    netid: 0,
    minpropdelay: 0,
    maxpropdelay: 0,
    matchGroup: "",
  };
}

/**
 * @param {Record<string, unknown>|null} row
 * @param {() => object} factory
 * @returns {object}
 */
function mapPo(row, factory) {
  const base = factory();
  if (!row) return base;
  for (const k of Object.keys(base)) {
    if (Object.prototype.hasOwnProperty.call(row, k)) {
      const def = base[k];
      base[k] = typeof def === "number" ? toNum(row[k]) : toStr(row[k]);
    }
  }
  return base;
}

/** 空格分隔网络身份字段编解码（对齐 C++ NetMemberText）。 */
const NetMemberText = {
  /**
   * @param {number[]} nets
   * @returns {string}
   */
  encode(nets) {
    let result = "";
    for (const id of nets || []) {
      if (result) result += " ";
      result += String(id);
    }
    return result;
  },
  /**
   * @param {string} text
   * @returns {number[]}
   */
  decode(text) {
    const result = [];
    const parts = String(text || "")
      .trim()
      .split(/\s+/);
    for (const item of parts) {
      if (!item) continue;
      const n = Number.parseInt(item, 10);
      if (Number.isFinite(n)) result.push(n);
    }
    return result;
  },
};

/**
 * @param {string} str
 * @returns {string[]}
 */
function splitPinPairString(str) {
  const result = [];
  let start = 0;
  while (true) {
    const pos = str.indexOf(":", start);
    const part = pos < 0 ? str.slice(start) : str.slice(start, pos);
    const dotPos = part.indexOf(".");
    if (dotPos >= 0) {
      result.push(part.slice(0, dotPos));
      result.push(part.slice(dotPos + 1));
    } else {
      result.push(part);
    }
    if (pos < 0) break;
    start = pos + 1;
  }
  return result;
}

/**
 * 正式约束读写服务（对齐 V5 ConstraintsService）。
 * 构造时可传入 node:sqlite DatabaseSync，也可后续 setDatabase / setWorkspace。
 */
class ConstraintsService {
  /**
   * @param {import("node:sqlite").DatabaseSync|null} [db]
   */
  constructor(db = null) {
    /** @type {import("node:sqlite").DatabaseSync|null} */
    this._db = db || null;
    /** @type {{ getDatabase?: Function, document?: Function }|null} */
    this._workspace = null;
    /** @type {object|null} */
    this._queryRegistry = null;
    this._runtimeTablesRegistered = false;
    /** @type {string[]} */
    this._registeredTables = [];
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
   * @returns {Record<string, unknown>[]}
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
   * @param {string[]} vecNets
   * @returns {boolean}
   */
  init(vecNets) {
    const db = this._resolveDb();
    if (!db) return false;

    const setNets = new Set();
    for (const n of vecNets || []) {
      const s = toStr(n).trim();
      if (s) setNets.add(s);
    }
    const names = Array.from(setNets);

    if (!this._begin(db)) return false;
    try {
      if (!this._run(db, `DELETE FROM ${TABLES.net}`)) {
        this._rollback(db);
        return false;
      }

      const insertNet = db.prepare(
        `INSERT INTO ${TABLES.net} (id, netname) VALUES (?, ?)`
      );
      let id = 0;
      for (const name of names) {
        id += 1;
        insertNet.run(id, name);
      }

      // 只清理约束相关全局键，保留其它模块配置。
      for (const key of [
        GlobalKeyType.eCurrentNetMaxId,
        GlobalKeyType.eConstraintViaLength,
      ]) {
        this._run(db, `DELETE FROM ${TABLES.global} WHERE id = ?`, [key]);
      }

      if (
        !this._run(
          db,
          `INSERT INTO ${TABLES.global} (id, key, value) VALUES (?, ?, ?)`,
          [GlobalKeyType.eCurrentNetMaxId, String(GlobalKeyType.eCurrentNetMaxId), String(id)]
        )
      ) {
        this._rollback(db);
        return false;
      }
      if (
        !this._run(
          db,
          `INSERT INTO ${TABLES.global} (id, key, value) VALUES (?, ?, ?)`,
          [GlobalKeyType.eConstraintViaLength, String(GlobalKeyType.eConstraintViaLength), "false"]
        )
      ) {
        this._rollback(db);
        return false;
      }

      if (!this._commit(db)) return false;
      return true;
    } catch (_) {
      this._rollback(db);
      return false;
    }
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {Array<[number, string]>}
   */
  getAllNets(sql) {
    const rows = this.getNetRecordPOs(sql);
    return rows.map((r) => [toNum(r.id), toStr(r.netname)]);
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object[]}
   */
  getNetRecordPOs(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(db, `SELECT * FROM ${TABLES.net}`);
    if (!rows) return [];
    return rows.map((r) => mapPo(r, emptyNetPo));
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object[]}
   */
  getNetClassRecordPOs(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(db, `SELECT * FROM ${TABLES.netClass}`);
    if (!rows) return [];
    return rows.map((r) => mapPo(r, emptyNetClassPo));
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object[]}
   */
  getDiffPairRecordPOs(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(db, `SELECT * FROM ${TABLES.diffPair}`);
    if (!rows) return [];
    return rows.map((r) => mapPo(r, emptyDiffPairPo));
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object[]}
   */
  getNetGroupRecordPOs(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(db, `SELECT * FROM ${TABLES.netGroup}`);
    if (!rows) return [];
    return rows.map((r) => mapPo(r, emptyNetGroupPo));
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object[]}
   */
  getNetClassClassRecordPOs(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(db, `SELECT * FROM ${TABLES.netClassClass}`);
    if (!rows) return [];
    return rows.map((r) => mapPo(r, emptyNetClassClassPo));
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object[]}
   */
  getMatchGroupRecordPOs(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(db, `SELECT * FROM ${TABLES.matchGroup}`);
    if (!rows) return [];
    return rows.map((r) => mapPo(r, emptyMatchGroupPo));
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object[]}
   */
  getPinPairRecordPOs(sql) {
    const db = this._resolveDb(sql);
    if (!db) return [];
    const rows = this._all(db, `SELECT * FROM ${TABLES.pinPair}`);
    if (!rows) return [];
    return rows.map((r) => mapPo(r, emptyPinPairPo));
  }

  /**
   * @param {number} netId
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string}
   */
  netType2String(netId, sql) {
    const db = this._resolveDb(sql);
    if (!db) return "";
    const row = this._get(db, `SELECT netname FROM ${TABLES.net} WHERE id = ?`, [
      toNum(netId),
    ]);
    return row ? toStr(row.netname) : "";
  }

  /**
   * @param {number[]|Iterable<number>} netIds
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {Map<number, string>|Record<string, string>}
   */
  netNamesByIds(netIds, sql) {
    /** @type {Map<number, string>} */
    const names = new Map();
    const db = this._resolveDb(sql);
    if (!db) return names;

    const ids = [];
    const seen = new Set();
    for (const raw of netIds || []) {
      const id = toNum(raw);
      if (id > 0 && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    if (!ids.length) return names;

    try {
      const exists = this._get(
        db,
        `SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?`,
        [TABLES.net]
      );
      if (!exists) return names;
    } catch (_) {
      return names;
    }

    const placeholders = ids.map(() => "?").join(",");
    const rows = this._all(
      db,
      `SELECT id, netname FROM ${TABLES.net} WHERE id IN (${placeholders})`,
      ids
    );
    if (!rows) return names;
    for (const row of rows) {
      const id = toNum(row.id);
      const netname = toStr(row.netname).trim();
      if (id > 0 && netname) names.set(id, netname);
    }
    return names;
  }

  /**
   * @param {number} netId
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object}
   */
  getNetRecordPoOfNet(netId, sql) {
    const db = this._resolveDb(sql);
    if (!db) return emptyNetPo();
    const row = this._get(db, `SELECT * FROM ${TABLES.net} WHERE id = ?`, [toNum(netId)]);
    if (!row) return emptyNetPo();
    return mapPo(row, emptyNetPo);
  }

  /**
   * @param {object} po
   */
  modifyNetRecordPo(po) {
    const db = this._resolveDb();
    if (!db || !po) return;
    const cols = Object.keys(emptyNetPo()).filter((k) => k !== "id");
    const sets = cols.map((c) => `${c} = ?`).join(", ");
    const params = cols.map((c) => (typeof emptyNetPo()[c] === "number" ? toNum(po[c]) : toStr(po[c])));
    params.push(toNum(po.id));
    this._run(db, `UPDATE ${TABLES.net} SET ${sets} WHERE id = ?`, params);
  }

  /**
   * @param {string} strDiffPairName
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object}
   */
  getDiffPairRecordPoOfName(strDiffPairName, sql) {
    const db = this._resolveDb(sql);
    if (!db) return emptyDiffPairPo();
    const rows = this._all(db, `SELECT * FROM ${TABLES.diffPair} WHERE name = ?`, [
      toStr(strDiffPairName),
    ]);
    if (!rows || rows.length !== 1) return emptyDiffPairPo();
    return mapPo(rows[0], emptyDiffPairPo);
  }

  /**
   * @param {object} po
   */
  modifyDiffPairRecordPo(po) {
    const db = this._resolveDb();
    if (!db || !po) return;
    const rows = this._all(db, `SELECT * FROM ${TABLES.diffPair} WHERE name = ?`, [
      toStr(po.name),
    ]);
    if (!rows || rows.length !== 1) return;
    const stored = mapPo(rows[0], emptyDiffPairPo);
    stored.member = toStr(po.member);
    stored.diffnetspace = toStr(po.diffnetspace);
    stored.samenetspace = toStr(po.samenetspace);
    stored.difftrackwidthrule = toStr(po.difftrackwidthrule);
    stored.defaultvia = toStr(po.defaultvia);
    stored.maxuncoupledlength = toNum(po.maxuncoupledlength);
    stored.statictolerance = toNum(po.statictolerance);
    stored.dynamicmaxlength = toNum(po.dynamicmaxlength);
    stored.dynamictolerance = toNum(po.dynamictolerance);
    this._run(
      db,
      `UPDATE ${TABLES.diffPair} SET member=?, diffnetspace=?, samenetspace=?, difftrackwidthrule=?, defaultvia=?, maxuncoupledlength=?, statictolerance=?, dynamicmaxlength=?, dynamictolerance=? WHERE id=?`,
      [
        stored.member,
        stored.diffnetspace,
        stored.samenetspace,
        stored.difftrackwidthrule,
        stored.defaultvia,
        stored.maxuncoupledlength,
        stored.statictolerance,
        stored.dynamicmaxlength,
        stored.dynamictolerance,
        stored.id,
      ]
    );
  }

  /**
   * @param {string} strNetClass1
   * @param {string} strNetClass2
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object}
   */
  getNetClassClassRecordPoOfName(strNetClass1, strNetClass2, sql) {
    const db = this._resolveDb(sql);
    if (!db) return emptyNetClassClassPo();
    let a = toStr(strNetClass1);
    let b = toStr(strNetClass2);
    if (a > b) {
      const t = a;
      a = b;
      b = t;
    }
    const rows = this._all(
      db,
      `SELECT * FROM ${TABLES.netClassClass} WHERE netclass1 = ? AND netclass2 = ?`,
      [a, b]
    );
    if (!rows || rows.length !== 1) return emptyNetClassClassPo();
    return mapPo(rows[0], emptyNetClassClassPo);
  }

  /**
   * @param {object} po
   */
  modifyNetClassClassRecordPo(po) {
    const db = this._resolveDb();
    if (!db || !po) return;
    let a = toStr(po.netclass1);
    let b = toStr(po.netclass2);
    if (a > b) {
      const t = a;
      a = b;
      b = t;
    }
    const rows = this._all(
      db,
      `SELECT * FROM ${TABLES.netClassClass} WHERE netclass1 = ? AND netclass2 = ?`,
      [a, b]
    );
    if (!rows || rows.length !== 1) return;
    const stored = mapPo(rows[0], emptyNetClassClassPo);
    this._run(db, `UPDATE ${TABLES.netClassClass} SET value = ? WHERE id = ?`, [
      toStr(po.value),
      stored.id,
    ]);
  }

  /**
   * @param {string} strNetGroupName
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object}
   */
  getNetGroupRecordPoOfName(strNetGroupName, sql) {
    const db = this._resolveDb(sql);
    if (!db) return emptyNetGroupPo();
    const rows = this._all(db, `SELECT * FROM ${TABLES.netGroup} WHERE name = ?`, [
      toStr(strNetGroupName),
    ]);
    if (!rows || rows.length !== 1) return emptyNetGroupPo();
    return mapPo(rows[0], emptyNetGroupPo);
  }

  /**
   * @param {object} po
   */
  modifyNetGroupRecordPo(po) {
    const db = this._resolveDb();
    if (!db || !po) return;
    const rows = this._all(db, `SELECT * FROM ${TABLES.netGroup} WHERE name = ?`, [
      toStr(po.name),
    ]);
    if (!rows || rows.length !== 1) return;
    const stored = mapPo(rows[0], emptyNetGroupPo);
    const fields = [
      "member",
      "diffnetspace",
      "samenetspace",
      "widthrule",
      "defaultvia",
      "type",
      "voltage",
      "requiredtestpoint",
      "backdrillmaxpthstub",
      "topology",
      "maxstublength",
      "viacount",
      "targetimpedence",
      "pinpairsmode",
      "pin1delay",
      "pin2delay",
      "minpropdelay",
      "maxpropdelay",
      "mintotaletchlength",
      "maxtotaletchlength",
    ];
    for (const f of fields) {
      stored[f] = typeof emptyNetGroupPo()[f] === "number" ? toNum(po[f]) : toStr(po[f]);
    }
    const sets = fields.map((f) => `${f} = ?`).join(", ");
    const params = fields.map((f) => stored[f]);
    params.push(stored.id);
    this._run(db, `UPDATE ${TABLES.netGroup} SET ${sets} WHERE id = ?`, params);
  }

  /**
   * @param {string} strNetClassName
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object}
   */
  getNetClassRecordPoOfName(strNetClassName, sql) {
    const db = this._resolveDb(sql);
    if (!db) return emptyNetClassPo();
    const rows = this._all(db, `SELECT * FROM ${TABLES.netClass} WHERE name = ?`, [
      toStr(strNetClassName),
    ]);
    if (!rows || rows.length !== 1) return emptyNetClassPo();
    return mapPo(rows[0], emptyNetClassPo);
  }

  /**
   * @param {object} po
   */
  modifyNetClassRecordPo(po) {
    const db = this._resolveDb();
    if (!db || !po) return;
    const rows = this._all(db, `SELECT * FROM ${TABLES.netClass} WHERE name = ?`, [
      toStr(po.name),
    ]);
    if (!rows || rows.length !== 1) return;
    const stored = mapPo(rows[0], emptyNetClassPo);
    stored.member = toStr(po.member);
    stored.diffnetspace = toStr(po.diffnetspace);
    stored.samenetspace = toStr(po.samenetspace);
    stored.widthrule = toStr(po.widthrule);
    stored.defaultvia = toStr(po.defaultvia);
    this._run(
      db,
      `UPDATE ${TABLES.netClass} SET member=?, diffnetspace=?, samenetspace=?, widthrule=?, defaultvia=? WHERE id=?`,
      [
        stored.member,
        stored.diffnetspace,
        stored.samenetspace,
        stored.widthrule,
        stored.defaultvia,
        stored.id,
      ]
    );
  }

  /**
   * @param {number} netId
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string}
   */
  getNetDiffPairName(netId, sql) {
    const db = this._resolveDb(sql);
    if (!db) return "";
    const row = this._get(db, `SELECT diffpair FROM ${TABLES.net} WHERE id = ?`, [
      toNum(netId),
    ]);
    return row ? toStr(row.diffpair) : "";
  }

  /**
   * lite 无 V5 Query 内核：保留 API。若 registry 提供 registerRuntimeTable 则登记表名。
   * @param {{ registerRuntimeTable?: Function, unregisterRuntimeTable?: Function }|null} registry
   * @returns {boolean}
   */
  registerRuntimeTables(registry) {
    if (!registry) return false;
    if (this._runtimeTablesRegistered && this._queryRegistry === registry) return true;
    if (this._runtimeTablesRegistered && this._queryRegistry) {
      this.unregisterRuntimeTables(this._queryRegistry);
    }

    const registered = [];
    for (const name of RUNTIME_CONSTRAINT_TABLES) {
      if (typeof registry.registerRuntimeTable === "function") {
        const ok = registry.registerRuntimeTable(name, {
          columns: [],
          primaryKey: "id",
          streamRows: null,
        });
        if (!ok) {
          for (const old of registered) {
            if (typeof registry.unregisterRuntimeTable === "function") {
              registry.unregisterRuntimeTable(old);
            }
          }
          this._registeredTables = [];
          return false;
        }
      }
      registered.push(name);
    }
    this._registeredTables = registered;
    this._queryRegistry = registry;
    this._runtimeTablesRegistered = true;
    return true;
  }

  /**
   * @param {{ unregisterRuntimeTable?: Function }|null} [registry]
   */
  unregisterRuntimeTables(registry) {
    const target = registry || this._queryRegistry;
    if (this._runtimeTablesRegistered && target === this._queryRegistry && target) {
      for (const name of this._registeredTables) {
        if (typeof target.unregisterRuntimeTable === "function") {
          target.unregisterRuntimeTable(name);
        }
      }
    }
    this._registeredTables = [];
    this._runtimeTablesRegistered = false;
    this._queryRegistry = null;
  }

  /**
   * @param {string} strRefDes0
   * @param {string} strPinNumber0
   * @param {string} strRefDes1
   * @param {string} strPinNumber1
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {Array<{
   *   strRefDes0: string,
   *   strPinNumber0: string,
   *   strRefDes1: string,
   *   strPinNumber1: string,
   *   dRelativedelay: number,
   *   bBaseLine: boolean,
   *   netId: number
   * }>}
   */
  getMatchGroupPinPairOfPinPair(
    strRefDes0,
    strPinNumber0,
    strRefDes1,
    strPinNumber1,
    sql
  ) {
    if (!strRefDes0 || !strPinNumber0 || !strRefDes1 || !strPinNumber1) return [];
    const db = this._resolveDb(sql);
    if (!db) return [];

    const strN = `${strRefDes0}.${strPinNumber0}:${strRefDes1}.${strPinNumber1}`;
    const strP = `${strRefDes1}.${strPinNumber1}:${strRefDes0}.${strPinNumber0}`;

    let pinRows = this._all(db, `SELECT * FROM ${TABLES.pinPair} WHERE pinpair = ?`, [strN]);
    if (!pinRows) return [];
    if (!pinRows.length) {
      pinRows = this._all(db, `SELECT * FROM ${TABLES.pinPair} WHERE pinpair = ?`, [strP]);
      if (!pinRows) return [];
    }
    if (!pinRows.length) return [];

    const matchName = toStr(pinRows[0].matchGroup);
    const mgRows = this._all(db, `SELECT * FROM ${TABLES.matchGroup} WHERE name = ?`, [
      matchName,
    ]);
    if (!mgRows || mgRows.length !== 1) return [];

    const dRelativedelay = toNum(mgRows[0].relativedelay);
    const baseNetId = toNum(mgRows[0].baseline);

    pinRows = this._all(db, `SELECT * FROM ${TABLES.pinPair} WHERE matchGroup = ?`, [
      matchName,
    ]);
    if (!pinRows) return [];

    const reVec = [];
    for (const data of pinRows) {
      const vec = splitPinPairString(toStr(data.pinpair));
      if (vec.length !== 4) continue;
      const result = {
        strRefDes0: vec[0],
        strPinNumber0: vec[1],
        strRefDes1: vec[2],
        strPinNumber1: vec[3],
        dRelativedelay: 0,
        bBaseLine: false,
        netId: toNum(data.netid),
      };
      if (result.netId === baseNetId) {
        result.bBaseLine = true;
        result.dRelativedelay = dRelativedelay;
      }
      reVec.push(result);
    }
    return reVec;
  }

  /**
   * @param {object} po
   */
  addPinPairRecordPo(po) {
    const db = this._resolveDb();
    if (!db || !po) return;
    if (!toStr(po.pinpair) || toNum(po.netid) <= 0) return;
    if (!this._begin(db)) return;

    try {
      const matchName = toStr(po.matchGroup);
      const mgRows = this._all(db, `SELECT * FROM ${TABLES.matchGroup} WHERE name = ?`, [
        matchName,
      ]);
      if (!mgRows || mgRows.length >= 2) {
        this._rollback(db);
        return;
      }

      if (!mgRows.length) {
        if (
          !this._run(
            db,
            `INSERT INTO ${TABLES.matchGroup} (name, member, relativedelay, baseline) VALUES (?, ?, 0, 0)`,
            [matchName, String(toNum(po.netid))]
          )
        ) {
          this._rollback(db);
          return;
        }
      } else {
        const members = NetMemberText.decode(toStr(mgRows[0].member));
        const netId = toNum(po.netid);
        if (!members.includes(netId)) members.push(netId);
        if (
          !this._run(db, `UPDATE ${TABLES.matchGroup} SET member = ? WHERE id = ?`, [
            NetMemberText.encode(members),
            toNum(mgRows[0].id),
          ])
        ) {
          this._rollback(db);
          return;
        }
      }

      if (
        !this._run(
          db,
          `INSERT INTO ${TABLES.pinPair} (pinpair, netid, minpropdelay, maxpropdelay, matchGroup) VALUES (?, ?, ?, ?, ?)`,
          [
            toStr(po.pinpair),
            toNum(po.netid),
            toNum(po.minpropdelay),
            toNum(po.maxpropdelay),
            matchName,
          ]
        )
      ) {
        this._rollback(db);
        return;
      }
      if (!this._commit(db)) return;
    } catch (_) {
      this._rollback(db);
    }
  }

  /**
   * @param {object} po
   */
  modifyMatchGroupRecordPo(po) {
    const db = this._resolveDb();
    if (!db || !po || !toStr(po.name)) return;
    const rows = this._all(db, `SELECT * FROM ${TABLES.matchGroup} WHERE name = ?`, [
      toStr(po.name),
    ]);
    if (!rows || rows.length !== 1) return;
    this._run(
      db,
      `UPDATE ${TABLES.matchGroup} SET member = ?, relativedelay = ?, baseline = ? WHERE id = ?`,
      [toStr(po.member), toNum(po.relativedelay), toNum(po.baseline), toNum(rows[0].id)]
    );
  }

  /**
   * @param {object} po
   */
  addMatchGroupRecordPo(po) {
    const db = this._resolveDb();
    if (!db || !po) return;
    if (!toStr(po.name) || toNum(po.baseline) < 0) return;

    const memberNetIds = [];
    for (const netId of NetMemberText.decode(toStr(po.member))) {
      if (netId <= 0 || memberNetIds.includes(netId)) continue;
      memberNetIds.push(netId);
    }
    if (!memberNetIds.length || !memberNetIds.includes(toNum(po.baseline))) return;

    if (!this._begin(db)) return;
    try {
      const sameName = this._all(db, `SELECT * FROM ${TABLES.matchGroup} WHERE name = ?`, [
        toStr(po.name),
      ]);
      if (!sameName || sameName.length) {
        this._rollback(db);
        return;
      }

      const memberNets = [];
      for (const netId of memberNetIds) {
        const net = this._get(db, `SELECT * FROM ${TABLES.net} WHERE id = ?`, [netId]);
        if (!net) {
          this._rollback(db);
          return;
        }
        memberNets.push(mapPo(net, emptyNetPo));
      }

      if (
        !this._run(
          db,
          `INSERT INTO ${TABLES.matchGroup} (name, member, relativedelay, baseline) VALUES (?, ?, ?, ?)`,
          [
            toStr(po.name),
            NetMemberText.encode(memberNetIds),
            toNum(po.relativedelay),
            toNum(po.baseline),
          ]
        )
      ) {
        this._rollback(db);
        return;
      }

      for (const net of memberNets) {
        if (
          !this._run(db, `UPDATE ${TABLES.net} SET matchgroup = ? WHERE id = ?`, [
            toStr(po.name),
            net.id,
          ])
        ) {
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
   * @param {string} strMatchGroupName
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object}
   */
  getMatchGroupRecordPoOfName(strMatchGroupName, sql) {
    if (!toStr(strMatchGroupName)) return emptyMatchGroupPo();
    const db = this._resolveDb(sql);
    if (!db) return emptyMatchGroupPo();
    const rows = this._all(db, `SELECT * FROM ${TABLES.matchGroup} WHERE name = ?`, [
      toStr(strMatchGroupName),
    ]);
    if (!rows || rows.length !== 1) return emptyMatchGroupPo();
    return mapPo(rows[0], emptyMatchGroupPo);
  }

  /**
   * @param {string} strRefDes0
   * @param {string} strPinNumber0
   * @param {string} strRefDes1
   * @param {string} strPinNumber1
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {object}
   */
  getPinPairRecordPOOfPinPair(
    strRefDes0,
    strPinNumber0,
    strRefDes1,
    strPinNumber1,
    sql
  ) {
    if (!strRefDes0 || !strPinNumber0 || !strRefDes1 || !strPinNumber1) {
      return emptyPinPairPo();
    }
    const db = this._resolveDb(sql);
    if (!db) return emptyPinPairPo();

    const strN = `${strRefDes0}.${strPinNumber0}:${strRefDes1}.${strPinNumber1}`;
    const strP = `${strRefDes1}.${strPinNumber1}:${strRefDes0}.${strPinNumber0}`;
    let rows = this._all(db, `SELECT * FROM ${TABLES.pinPair} WHERE pinpair = ?`, [strN]);
    if (!rows) return emptyPinPairPo();
    if (!rows.length) {
      rows = this._all(db, `SELECT * FROM ${TABLES.pinPair} WHERE pinpair = ?`, [strP]);
      if (!rows) return emptyPinPairPo();
    }
    if (!rows.length) return emptyPinPairPo();
    return mapPo(rows[0], emptyPinPairPo);
  }

  /**
   * @param {string} strDiffPair
   * @param {number[]} vecNets
   */
  addDiffPairRecordPo(strDiffPair, vecNets) {
    const db = this._resolveDb();
    if (!db) return;
    if (!this._begin(db)) return;
    try {
      const existing = this._all(db, `SELECT * FROM ${TABLES.diffPair} WHERE name = ?`, [
        toStr(strDiffPair),
      ]);
      if (!existing || existing.length) {
        this._rollback(db);
        return;
      }
      if (
        !this._run(
          db,
          `INSERT INTO ${TABLES.diffPair} (name, member) VALUES (?, ?)`,
          [toStr(strDiffPair), NetMemberText.encode(vecNets || [])]
        )
      ) {
        this._rollback(db);
        return;
      }
      for (const id of vecNets || []) {
        const row = this._get(db, `SELECT * FROM ${TABLES.net} WHERE id = ?`, [toNum(id)]);
        if (!row) {
          this._rollback(db);
          return;
        }
        if (
          !this._run(db, `UPDATE ${TABLES.net} SET diffpair = ? WHERE id = ?`, [
            toStr(strDiffPair),
            toNum(id),
          ])
        ) {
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
   * @param {string} strDiffPair
   */
  deleteDiffPairRecordPo(strDiffPair) {
    const db = this._resolveDb();
    if (!db) return;
    if (!this._begin(db)) return;
    try {
      const rows = this._all(db, `SELECT * FROM ${TABLES.diffPair} WHERE name = ?`, [
        toStr(strDiffPair),
      ]);
      if (!rows || rows.length !== 1) {
        this._rollback(db);
        return;
      }
      if (!this._run(db, `DELETE FROM ${TABLES.diffPair} WHERE id = ?`, [toNum(rows[0].id)])) {
        this._rollback(db);
        return;
      }
      for (const id of NetMemberText.decode(toStr(rows[0].member))) {
        const row = this._get(db, `SELECT * FROM ${TABLES.net} WHERE id = ?`, [id]);
        if (!row) {
          this._rollback(db);
          return;
        }
        if (!this._run(db, `UPDATE ${TABLES.net} SET diffpair = ? WHERE id = ?`, ["", id])) {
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
   * @param {string} strNetGroup
   * @param {number[]} vecNets
   */
  addNetGroupRecordPo(strNetGroup, vecNets) {
    const db = this._resolveDb();
    if (!db) return;
    if (!this._begin(db)) return;
    try {
      const existing = this._all(db, `SELECT * FROM ${TABLES.netGroup} WHERE name = ?`, [
        toStr(strNetGroup),
      ]);
      if (!existing || existing.length) {
        this._rollback(db);
        return;
      }
      if (
        !this._run(db, `INSERT INTO ${TABLES.netGroup} (name, member) VALUES (?, ?)`, [
          toStr(strNetGroup),
          NetMemberText.encode(vecNets || []),
        ])
      ) {
        this._rollback(db);
        return;
      }
      for (const id of vecNets || []) {
        const row = this._get(db, `SELECT * FROM ${TABLES.net} WHERE id = ?`, [toNum(id)]);
        if (!row) {
          this._rollback(db);
          return;
        }
        if (
          !this._run(db, `UPDATE ${TABLES.net} SET netgroup = ? WHERE id = ?`, [
            toStr(strNetGroup),
            toNum(id),
          ])
        ) {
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
   * @param {string} strNetGroup
   */
  deleteNetGroupRecordPo(strNetGroup) {
    const db = this._resolveDb();
    if (!db) return;
    if (!this._begin(db)) return;
    try {
      const rows = this._all(db, `SELECT * FROM ${TABLES.netGroup} WHERE name = ?`, [
        toStr(strNetGroup),
      ]);
      if (!rows || rows.length !== 1) {
        this._rollback(db);
        return;
      }
      if (!this._run(db, `DELETE FROM ${TABLES.netGroup} WHERE id = ?`, [toNum(rows[0].id)])) {
        this._rollback(db);
        return;
      }
      for (const id of NetMemberText.decode(toStr(rows[0].member))) {
        const row = this._get(db, `SELECT * FROM ${TABLES.net} WHERE id = ?`, [id]);
        if (!row) {
          this._rollback(db);
          return;
        }
        if (!this._run(db, `UPDATE ${TABLES.net} SET netgroup = ? WHERE id = ?`, ["", id])) {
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
   * @param {string} strNetClass
   * @param {number[]} vecNets
   */
  addNetClassRecordPo(strNetClass, vecNets) {
    const db = this._resolveDb();
    if (!db) return;
    if (!this._begin(db)) return;
    try {
      const existing = this._all(db, `SELECT * FROM ${TABLES.netClass} WHERE name = ?`, [
        toStr(strNetClass),
      ]);
      if (!existing || existing.length) {
        this._rollback(db);
        return;
      }

      const classClassRows = this._all(db, `SELECT * FROM ${TABLES.netClassClass}`);
      if (!classClassRows) {
        this._rollback(db);
        return;
      }
      const setClassClasses = new Set();
      for (const info of classClassRows) {
        setClassClasses.add(toStr(info.netclass1));
        setClassClasses.add(toStr(info.netclass2));
      }

      if (
        !this._run(db, `INSERT INTO ${TABLES.netClass} (name, member) VALUES (?, ?)`, [
          toStr(strNetClass),
          NetMemberText.encode(vecNets || []),
        ])
      ) {
        this._rollback(db);
        return;
      }

      for (const id of vecNets || []) {
        const row = this._get(db, `SELECT * FROM ${TABLES.net} WHERE id = ?`, [toNum(id)]);
        if (!row) {
          this._rollback(db);
          return;
        }
        if (
          !this._run(db, `UPDATE ${TABLES.net} SET netclass = ? WHERE id = ?`, [
            toStr(strNetClass),
            toNum(id),
          ])
        ) {
          this._rollback(db);
          return;
        }
      }

      for (const strClassClass of setClassClasses) {
        let netclass1;
        let netclass2;
        if (strClassClass > strNetClass) {
          netclass1 = toStr(strNetClass);
          netclass2 = strClassClass;
        } else {
          netclass1 = strClassClass;
          netclass2 = toStr(strNetClass);
        }
        if (
          !this._run(
            db,
            `INSERT INTO ${TABLES.netClassClass} (netclass1, netclass2, value) VALUES (?, ?, ?)`,
            [netclass1, netclass2, ""]
          )
        ) {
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
   * @param {string} strNetClass
   */
  deleteClassRecordPo(strNetClass) {
    const db = this._resolveDb();
    if (!db) return;
    if (!this._begin(db)) return;
    try {
      const rows = this._all(db, `SELECT * FROM ${TABLES.netClass} WHERE name = ?`, [
        toStr(strNetClass),
      ]);
      if (!rows || rows.length !== 1) {
        this._rollback(db);
        return;
      }
      if (!this._run(db, `DELETE FROM ${TABLES.netClass} WHERE id = ?`, [toNum(rows[0].id)])) {
        this._rollback(db);
        return;
      }
      for (const id of NetMemberText.decode(toStr(rows[0].member))) {
        const row = this._get(db, `SELECT * FROM ${TABLES.net} WHERE id = ?`, [id]);
        if (!row) {
          this._rollback(db);
          return;
        }
        if (!this._run(db, `UPDATE ${TABLES.net} SET netclass = ? WHERE id = ?`, ["", id])) {
          this._rollback(db);
          return;
        }
      }

      const side1 = this._all(
        db,
        `SELECT * FROM ${TABLES.netClassClass} WHERE netclass1 = ?`,
        [toStr(strNetClass)]
      );
      const side2 = this._all(
        db,
        `SELECT * FROM ${TABLES.netClassClass} WHERE netclass2 = ?`,
        [toStr(strNetClass)]
      );
      if (!side1 || !side2) {
        this._rollback(db);
        return;
      }
      for (const rowInfo of side1.concat(side2)) {
        if (
          !this._run(db, `DELETE FROM ${TABLES.netClassClass} WHERE id = ?`, [
            toNum(rowInfo.id),
          ])
        ) {
          this._rollback(db);
          return;
        }
      }
      if (!this._commit(db)) return;
    } catch (_) {
      this._rollback(db);
    }
  }

  /** 对齐 C++ 析构：仅清注册状态。 */
  dispose() {
    this._runtimeTablesRegistered = false;
    this._queryRegistry = null;
    this._registeredTables = [];
  }
}

module.exports = {
  ConstraintsService,
  GlobalKeyType,
  TABLES,
  NetMemberText,
};
