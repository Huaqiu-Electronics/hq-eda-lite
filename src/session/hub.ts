/**
 * 会话中枢：一会话 = 一块板 + 一个 view URL。
 * mode=single：同时仅一个会话；mode=multi：可并存多个。
 */
import { SchDocument } from "./schDocument";
import crypto from "crypto";
import { BoardDocuments } from "./boardDocuments";
import { safeRealpath } from "../board/boardEdit";
import { closeOpenedProject } from "../../orm/openHqpcbxProject";
import fs from "fs";
import path from "path";
import { docKindOf, validateBoardPath, validateDocumentPath } from "../infra/paths";
import { SseHub } from "../http/sse";

export interface SessionRec {
  id: string;
  board: string;
  kind: "pcb" | "sch" | "gerber";
  readonly: boolean;
  createdAt: string;
  sse: SseHub;
  sch?: SchDocument;
}

class SessionHub {
  mode: "single" | "multi";
  baseUrl: string;
  readonlyDefault: boolean;
  map: Map<string, SessionRec>;
  currentId: string;
  readonly documents = new BoardDocuments();

  /**
   * @param {{mode?:string, baseUrl?:string, readonlyDefault?:boolean}} opts
   */
  constructor(opts: {
    mode?: string;
    baseUrl?: string;
    readonlyDefault?: boolean;
  }) {
    const mode = String(opts.mode || "multi").toLowerCase();
    this.mode = mode === "single" ? "single" : "multi";
    this.baseUrl = String(opts.baseUrl || "").replace(/\/$/, "");
    this.readonlyDefault = !!opts.readonlyDefault;
    this.map = new Map();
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
    const input = String(boardPath || "").trim();
    if (!input) throw Error("missing board path");
    const abs = path.resolve(input);
    validateDocumentPath(abs);
    if (!fs.existsSync(abs)) {
      throw new Error("board not found: " + abs);
    }

    const kind = docKindOf(abs);
    const sch = kind === "sch" ? new SchDocument(abs) : undefined;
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
      kind,
      sch,
      // Gerber 只提供制造数据的查看与导出，不能建立可写的工程草稿。
      readonly: kind === "gerber" || (opts.readonly != null ? !!opts.readonly : this.readonlyDefault),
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
    if (rec.kind !== "gerber") this.releaseBoard(rec.board);
    if (this.currentId === rec.id) {
      const next = this.map.keys().next();
      this.currentId = next.done ? "" : next.value;
    }
    return true;
  }

  schDocument(file: string) {
    const abs = path.resolve(file);
    for (const rec of this.map.values()) {
      if (rec.sch && (rec.board === abs || safeRealpath(rec.board) === safeRealpath(abs))) return rec.sch;
    }
    return undefined;
  }

  releaseBoard(file: string) {
    const key = safeRealpath(file);
    if (![...this.map.values()].some(rec => safeRealpath(rec.board) === key)) {
      this.documents.discard(file);
      closeOpenedProject(file);
    }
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
    const kind = rec.kind || docKindOf(rec.board);
    const viewPath = { pcb: "/pcbview", sch: "/schview", gerber: "/gerberview" }[kind];
    // path= 保留给 web 查看器；session= 供 API/SSE 绑定会话。
    const viewUrl =
      this.baseUrl +
      viewPath +
      "?session=" +
      encodeURIComponent(rec.id) +
      "&readonly=" +
      ro +
      "&path=" +
      encodeURIComponent(rec.board);
    return {
      id: rec.id,
      board: rec.board,
      kind,
      readonly: rec.readonly,
      ...(rec.sch && { dirty: rec.sch.dirty, dirtyPages: [...rec.sch.dirtyPages] }),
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

export { SessionHub };
