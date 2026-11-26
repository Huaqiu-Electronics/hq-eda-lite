/**
 * 会话中枢：一会话 = 一块板 + 一个 view URL。
 * mode=single：同时仅一个会话；mode=multi：可并存多个。
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { validateBoardPath } = require("../infra/paths");
const { SseHub } = require("../http/sse");

/**
 * @typedef {object} SessionRec
 * @property {string} id
 * @property {string} board 绝对路径
 * @property {boolean} readonly
 * @property {string} createdAt ISO
 * @property {import('../http/sse').SseHub} sse
 */

class SessionHub {
  /**
   * @param {{mode?:string, baseUrl?:string, readonlyDefault?:boolean}} opts
   */
  constructor(opts) {
    const mode = String(opts.mode || "multi").toLowerCase();
    /** @type {'single'|'multi'} */
    this.mode = mode === "single" ? "single" : "multi";
    this.baseUrl = String(opts.baseUrl || "").replace(/\/$/, "");
    this.readonlyDefault = !!opts.readonlyDefault;
    /** @type {Map<string, SessionRec>} */
    this.map = new Map();
    /** 单会话模式下的当前 id */
    this.currentId = "";
  }

  /** @param {string} baseUrl */
  setBaseUrl(baseUrl) {
    this.baseUrl = String(baseUrl || "").replace(/\/$/, "");
  }

  /**
   * @param {string} boardPath
   * @param {{readonly?:boolean, id?:string}} [opts]
   * @returns {SessionRec & {viewUrl:string, mode:string}}
   */
  create(boardPath, opts) {
    opts = opts || {};
    const abs = path.resolve(String(boardPath || "").trim());
    validateBoardPath(abs);
    if (!fs.existsSync(abs)) {
      throw new Error("board not found: " + abs);
    }

    if (this.mode === "single" && this.map.size > 0) {
      // 单会话：关闭既有，再开新
      for (const id of [...this.map.keys()]) {
        this.close(id, "replaced");
      }
    }

    const id =
      String(opts.id || "").trim() ||
      crypto.randomBytes(8).toString("hex");
    if (this.map.has(id)) {
      throw new Error("session id already exists: " + id);
    }

    /** @type {SessionRec} */
    const rec = {
      id,
      board: abs,
      readonly: opts.readonly != null ? !!opts.readonly : this.readonlyDefault,
      createdAt: new Date().toISOString(),
      sse: new SseHub(),
    };
    this.map.set(id, rec);
    this.currentId = id;
    return this.toPublic(rec);
  }

  /**
   * @param {string} id
   * @param {string} [reason]
   * @returns {boolean}
   */
  close(id, reason) {
    const rec = this.map.get(String(id || ""));
    if (!rec) return false;
    try {
      rec.sse.broadcast("session.closed", {
        ok: true,
        readonly: true,
        reason: reason || "session.close",
        session: rec.id,
      });
    } catch (_) {}
    this.map.delete(rec.id);
    if (this.currentId === rec.id) {
      const next = this.map.keys().next();
      this.currentId = next.done ? "" : next.value;
    }
    return true;
  }

  /** @param {string} id @returns {SessionRec|null} */
  get(id) {
    return this.map.get(String(id || "")) || null;
  }

  /**
   * 解析 session 查询参数或单会话当前板；兼容 path= 直开（无会话）。
   * @param {{session?:string, path?:string}} q
   * @returns {{session:SessionRec|null, board:string}}
   */
  resolveBoard(q) {
    const sid = String((q && q.session) || "").trim();
    if (sid) {
      const rec = this.get(sid);
      if (!rec) throw new Error("unknown session: " + sid);
      return { session: rec, board: rec.board };
    }
    const p = String((q && q.path) || "").trim();
    if (p) {
      const abs = path.resolve(p);
      validateBoardPath(abs);
      return { session: null, board: abs };
    }
    if (this.mode === "single" && this.currentId) {
      const rec = this.get(this.currentId);
      if (rec) return { session: rec, board: rec.board };
    }
    throw new Error("missing session= or path=");
  }

  /** @returns {Array<ReturnType<SessionHub['toPublic']>>} */
  list() {
    return [...this.map.values()].map((r) => this.toPublic(r));
  }

  /**
   * @param {SessionRec} rec
   */
  toPublic(rec) {
    const ro = rec.readonly ? "1" : "0";
    // path= 保留给 pcbcloud_view boot；session= 供 API/SSE 绑定会话。
    const viewUrl =
      this.baseUrl +
      "/pcbview?session=" +
      encodeURIComponent(rec.id) +
      "&readonly=" +
      ro +
      "&path=" +
      encodeURIComponent(rec.board);
    return {
      id: rec.id,
      board: rec.board,
      readonly: rec.readonly,
      createdAt: rec.createdAt,
      viewUrl,
      mode: this.mode,
    };
  }

  /**
   * @param {string} id
   * @returns {string}
   */
  viewUrlOf(id) {
    const rec = this.get(id);
    if (!rec) throw new Error("unknown session: " + id);
    return this.toPublic(rec).viewUrl;
  }
}

module.exports = { SessionHub };
