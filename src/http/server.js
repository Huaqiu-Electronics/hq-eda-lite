/**
 * HTTP 路由：对齐 Interop/PcbWeb（health/scene/SSE/notify/plugins/host/静态）。
 */
"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const { URL } = require("url");
const { SseHub } = require("./sse");
const { HostBridge } = require("./hostBridge");
const { SceneCache } = require("../scene/cache");
const { loadProject } = require("../../orm");
const { readStepFromProject } = require("../scene/stepUnwrap");
const { knownPlugins, setPluginContentType } = require("./plugins");
const { validateBoardPath } = require("../infra/paths");
const { fulfillHostOp } = require("./hostOps");
const { buildOpenApi, sampleBoardPath } = require("./openapi");
const {
  resolveSwaggerUiDir,
  swaggerHtml,
  contentTypeFor,
  safeJoin,
} = require("./swagger");

const VERSION = "0.1.0";

/**
 * @param {import('http').IncomingMessage} req
 * @returns {boolean}
 */
function isLoopback(req) {
  const ra = String(req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "");
  return (
    ra === "127.0.0.1" ||
    ra === "::1" ||
    ra === "::ffff:127.0.0.1" ||
    ra.endsWith("127.0.0.1")
  );
}

/**
 * @param {import('http').ServerResponse} res
 * @param {any} obj
 * @param {number} [code]
 */
function writeJSON(res, obj, code) {
  const body = JSON.stringify(obj);
  res.writeHead(code || 200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * @param {import('http').IncomingMessage} req
 * @returns {Promise<any>}
 */
function readJSON(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

/**
 * @param {string} assetsRoot
 * @param {string} urlPath
 * @returns {string|null}
 */
function safeJoinUnder(assetsRoot, urlPath) {
  const rel = path.posix.normalize("/" + String(urlPath || "")).replace(/^\/+/, "");
  if (!rel || rel === "." || rel.startsWith("..")) return null;
  const full = path.resolve(assetsRoot, ...rel.split("/"));
  const root = path.resolve(assetsRoot);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

class LiteServer {
  /**
   * @param {{assets:string,plugins:string,port?:number,sessions?:import('../session/hub').SessionHub}} opts
   */
  constructor(opts) {
    this.assets = opts.assets;
    this.plugins = opts.plugins || "";
    this.port = opts.port | 0;
    this.version = VERSION;
    this.sse = new SseHub();
    this.bridge = new HostBridge();
    this.scene = new SceneCache();
    /** @type {import('../session/hub').SessionHub|null} */
    this.sessions = opts.sessions || null;
    /** @type {http.Server|null} */
    this.httpServer = null;
    /** @type {(() => void)|null} */
    this.onShutdown = null;
    /** @type {string} */
    this.swaggerUiDir = "";
    try {
      this.swaggerUiDir = resolveSwaggerUiDir();
    } catch (_) {
      this.swaggerUiDir = "";
    }
  }

  handler() {
    const self = this;
    return function (req, res) {
      if (!isLoopback(req)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("forbidden: loopback only");
        return;
      }
      const pathOnly = String((req.url || "/").split("?")[0] || "/");
      // Swagger 页免 COEP，避免 UI 字体/地图等旁路资源被拦；pcbview 仍要 COOP/COEP。
      const isDocs =
        pathOnly === "/swagger" ||
        pathOnly === "/swagger/" ||
        pathOnly.startsWith("/swagger/") ||
        pathOnly === "/openapi.json";
      if (!isDocs) {
        res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
        res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      }
      self.dispatch(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        }
        res.end(String(err && err.message ? err.message : err));
      });
    };
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async dispatch(req, res) {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const p = u.pathname;

    if (p === "/api/health") return this.handleHealth(res);
    if (p === "/api/info") return this.handleInfo(res);
    if (p === "/api/session" || p === "/api/sessions") {
      return this.handleSessionCollection(req, res);
    }
    if (p.startsWith("/api/session/") || p.startsWith("/api/sessions/")) {
      return this.handleSessionItem(req, res, p);
    }
    if (p === "/api/pcb/scene") return this.handleScene(req, res, u);
    if (p === "/api/pcb/step") return this.handleStep(req, res, u);
    if (p === "/api/pcb/events") return this.handleEvents(req, res, u);
    if (p === "/api/pcb/notify") return this.handleNotify(req, res, u);
    if (p === "/api/pcb/shutdown") return this.handleShutdown(req, res);
    if (p === "/api/plugins") return this.handlePluginsList(req, res);
    if (p.startsWith("/api/plugins/")) return this.handlePluginFile(req, res, p);
    if (p === "/api/plugin/host") return this.handlePluginHost(req, res);
    if (p === "/api/plugin/host/pull") return this.handlePluginHostPull(req, res, u);
    if (p === "/api/plugin/host/reply") return this.handlePluginHostReply(req, res);
    if (p === "/openapi.json") return this.handleOpenApi(res);
    if (p === "/swagger" || p === "/swagger/") return this.handleSwaggerIndex(res);
    if (p.startsWith("/swagger/ui/")) return this.handleSwaggerAsset(res, p);
    if (p === "/pcbview" || p === "/") return this.serveFile(res, path.join(this.assets, "index.html"));
    return this.handleStatic(req, res, p);
  }

  handleOpenApi(res) {
    const doc = buildOpenApi({
      version: this.version,
      sessionMode: this.sessions ? this.sessions.mode : "",
    });
    writeJSON(res, doc);
  }

  handleSwaggerIndex(res) {
    if (!this.swaggerUiDir) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("swagger-ui-dist missing; run npm install in lite/");
      return;
    }
    const body = swaggerHtml();
    const buf = Buffer.from(body, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": buf.length,
      "Cache-Control": "no-store",
    });
    res.end(buf);
  }

  /**
   * @param {import('http').ServerResponse} res
   * @param {string} pathname
   */
  handleSwaggerAsset(res, pathname) {
    if (!this.swaggerUiDir) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("swagger-ui-dist missing");
      return;
    }
    const rel = pathname.slice("/swagger/ui/".length);
    const full = safeJoin(this.swaggerUiDir, rel);
    if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    const data = fs.readFileSync(full);
    res.writeHead(200, {
      "Content-Type": contentTypeFor(full),
      "Content-Length": data.length,
      "Cache-Control": "public, max-age=86400",
    });
    res.end(data);
  }

  handleHealth(res) {
    writeJSON(res, {
      ok: true,
      port: this.port,
      version: this.version,
      pid: process.pid,
      host: "hqpcb-lite",
      sessionMode: this.sessions ? this.sessions.mode : "",
      sessions: this.sessions ? this.sessions.map.size : 0,
    });
  }

  handleInfo(res) {
    writeJSON(res, {
      ok: true,
      port: this.port,
      version: this.version,
      assets: this.assets,
      plugins: this.plugins,
      pid: process.pid,
      standalone: true,
      sampleBoard: sampleBoardPath(),
      host: "hqpcb-lite",
      sessionMode: this.sessions ? this.sessions.mode : "",
      sessions: this.sessions ? this.sessions.list() : [],
    });
  }

  /**
   * REST：POST 申请会话；GET 列举。
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async handleSessionCollection(req, res) {
    if (!this.sessions) {
      writeJSON(res, { ok: false, error: "sessions disabled" }, 503);
      return;
    }
    if (req.method === "GET") {
      writeJSON(res, {
        ok: true,
        mode: this.sessions.mode,
        sessions: this.sessions.list(),
      });
      return;
    }
    if (req.method === "POST") {
      let body;
      try {
        body = await readJSON(req);
      } catch (_) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("bad json");
        return;
      }
      try {
        const pub = this.sessions.create(body.board || body.path || "", {
          readonly: body.readonly,
          id: body.id || body.sessionId,
        });
        writeJSON(res, { ok: true, session: pub }, 201);
      } catch (e) {
        writeJSON(
          res,
          { ok: false, error: String(e && e.message ? e.message : e) },
          400
        );
      }
      return;
    }
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("GET/POST only");
  }

  /**
   * REST：GET/DELETE /api/session/:id
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {string} pathname
   */
  handleSessionItem(req, res, pathname) {
    if (!this.sessions) {
      writeJSON(res, { ok: false, error: "sessions disabled" }, 503);
      return;
    }
    const rest = pathname.replace(/^\/api\/sessions?\//, "").replace(/\/$/, "");
    const id = decodeURIComponent(rest.split("/")[0] || "");
    if (!id) {
      writeJSON(res, { ok: false, error: "empty session id" }, 400);
      return;
    }
    if (req.method === "GET") {
      const rec = this.sessions.get(id);
      if (!rec) {
        writeJSON(res, { ok: false, error: "unknown session" }, 404);
        return;
      }
      writeJSON(res, { ok: true, session: this.sessions.toPublic(rec) });
      return;
    }
    if (req.method === "DELETE") {
      const ok = this.sessions.close(id, "rest.delete");
      writeJSON(res, { ok, id }, ok ? 200 : 404);
      return;
    }
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("GET/DELETE only");
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} u
   */
  handleScene(req, res, u) {
    let abs;
    let sessionId = "";
    try {
      const resolved = this.sessions
        ? this.sessions.resolveBoard({
            session: u.searchParams.get("session") || "",
            path: u.searchParams.get("path") || "",
          })
        : {
            session: null,
            board: (() => {
              const board = String(u.searchParams.get("path") || "").trim();
              if (!board) throw new Error("missing path=");
              const p = path.resolve(board);
              validateBoardPath(p);
              return p;
            })(),
          };
      abs = resolved.board;
      sessionId = resolved.session ? resolved.session.id : "";
    } catch (e) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(String(e.message || e));
      return;
    }
    let st;
    try {
      st = fs.statSync(abs);
    } catch (e) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end(String(e.message || e));
      return;
    }
    try {
      const payload = this.scene.getOrExtract(abs, st.mtimeMs);
      const headers = {
        "Content-Type": "application/x-ndjson",
        "Content-Encoding": "gzip",
        "Cache-Control": "no-store",
        "X-PCB-Path": abs,
        "Content-Length": payload.length,
      };
      if (sessionId) headers["X-PCB-Session"] = sessionId;
      res.writeHead(200, headers);
      res.end(payload);
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      const code = /not found/i.test(msg) ? 404 : 500;
      res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(msg);
    }
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} u
   */
  handleStep(req, res, u) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    const defStr = String(u.searchParams.get("def") || "").trim();
    if (!defStr) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("missing def=");
      return;
    }
    let abs;
    try {
      abs = this.sessions
        ? this.sessions.resolveBoard({
            session: u.searchParams.get("session") || "",
            path: u.searchParams.get("path") || "",
          }).board
        : (() => {
            const board = String(u.searchParams.get("path") || "").trim();
            if (!board) throw new Error("missing path=");
            const p = path.resolve(board);
            validateBoardPath(p);
            return p;
          })();
    } catch (e) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(String(e.message || e));
      return;
    }
    try {
      const blob = readStepFromProject(loadProject(abs), defStr);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "X-PCB-Step-Def": defStr,
        "Content-Length": blob.length,
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(blob);
    } catch (e) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(String(e && e.message ? e.message : e));
    }
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} u
   */
  handleEvents(req, res, u) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const sid = String((u && u.searchParams.get("session")) || "").trim();
    const hub =
      sid && this.sessions && this.sessions.get(sid)
        ? this.sessions.get(sid).sse
        : this.sse;
    hub.add(res);
    hub.sendOne(res, "hello", {
      ok: true,
      port: this.port,
      host: "hqpcb-lite",
      session: sid || null,
      sessionMode: this.sessions ? this.sessions.mode : "",
    });
    const timer = setInterval(() => {
      try {
        hub.sendOne(res, "heartbeat", { t: Date.now() });
      } catch (_) {}
    }, 15000);
    const cleanup = () => {
      clearInterval(timer);
      hub.remove(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} [u]
   */
  async handleNotify(req, res, u) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    const body = await readJSON(req);
    const sid = String(
      (body && (body.session || body.sessionId)) ||
        (u && u.searchParams.get("session")) ||
        ""
    ).trim();
    /** @type {import('./sse').SseHub[]} */
    const hubs = [];
    if (sid && this.sessions && this.sessions.get(sid)) {
      hubs.push(this.sessions.get(sid).sse);
    } else if (this.sessions && this.sessions.map.size) {
      for (const rec of this.sessions.map.values()) hubs.push(rec.sse);
      hubs.push(this.sse);
    } else {
      hubs.push(this.sse);
    }
    for (const h of hubs) {
      if (body && body.reload) {
        h.broadcast("scene.reload", { reason: String(body.reload), session: sid || null });
      } else {
        h.broadcast("scene.patch", body || {});
        h.broadcast("scene.reload", { reason: "render.patch", session: sid || null });
      }
    }
    this.scene.clear();
    writeJSON(res, { ok: true, session: sid || null });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async handleShutdown(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    this.sse.broadcast("session.closed", {
      ok: true,
      readonly: true,
      reason: "doc.session.closed",
    });
    writeJSON(res, { ok: true, stopping: true });
    setTimeout(() => {
      if (typeof this.onShutdown === "function") this.onShutdown();
    }, 50);
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  handlePluginsList(req, res) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    if (!this.plugins) {
      writeJSON(res, { ok: true, plugins: [] });
      return;
    }
    const list = knownPlugins(this.plugins).map((p) => {
      const item = {
        id: p.id,
        name: p.name,
        entry: p.entry,
        runtime: p.runtime,
        jco: !!p.jco,
        aot: !!p.aot,
        base: "/api/plugins/" + p.id + "/",
      };
      if (p.aotRoot) item.aotRoot = p.aotRoot;
      return item;
    });
    writeJSON(res, { ok: true, plugins: list });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {string} pathname
   */
  handlePluginFile(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET/HEAD only");
      return;
    }
    if (!this.plugins) {
      res.writeHead(404);
      res.end();
      return;
    }
    const rest = pathname.slice("/api/plugins/".length).replace(/^\/+|\/+$/g, "");
    if (!rest) return this.handlePluginsList(req, res);
    const parts = rest.split("/");
    const id = parts[0];
    let rel = parts.slice(1).join("/") || "plugin.wasm";
    const plugins = knownPlugins(this.plugins);
    const ent = plugins.find((p) => p.id === id);
    if (!ent) {
      res.writeHead(404);
      res.end();
      return;
    }
    const full = safeJoinUnder(ent.dir, rel);
    if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    setPluginContentType(rel.toLowerCase(), res);
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    if (req.method === "HEAD") {
      res.writeHead(200);
      res.end();
      return;
    }
    this.serveFile(res, full);
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async handlePluginHost(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    let body;
    try {
      body = await readJSON(req);
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    const op = String((body && body.op) || "");
    if (!op) {
      writeJSON(res, { ok: false, error: "empty op" });
      return;
    }
    // 独立运行：仅本机兑现；未知 op 立即失败，不再挂桌面/Service 桥。
    const fulfilled = fulfillHostOp(op, body.args || {}, { sessions: this.sessions });
    if (fulfilled) {
      writeJSON(res, fulfilled);
      return;
    }
    writeJSON(res, {
      ok: false,
      result: "",
      error: "standalone lite: unsupported host op " + JSON.stringify(op),
    });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} u
   */
  async handlePluginHostPull(req, res, u) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    let waitMs = parseInt(String(u.searchParams.get("wait") || "0"), 10);
    if (!Number.isFinite(waitMs) || waitMs < 0) waitMs = 0;
    if (waitMs > 25000) waitMs = 25000;
    const job = await this.bridge.pull(waitMs);
    if (!job) {
      writeJSON(res, { ok: true, empty: true });
      return;
    }
    writeJSON(res, {
      ok: true,
      id: job.id,
      op: job.op,
      args: job.args || {},
    });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async handlePluginHostReply(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    let body;
    try {
      body = await readJSON(req);
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    if (!body || !body.id) {
      writeJSON(res, { ok: false, error: "no bridge or empty id" });
      return;
    }
    const ok = this.bridge.complete(String(body.id), {
      ok: !!body.ok,
      result: body.result != null ? String(body.result) : "",
      error: body.error != null ? String(body.error) : "",
    });
    writeJSON(res, { ok });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {string} pathname
   */
  handleStatic(req, res, pathname) {
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const full = safeJoinUnder(this.assets, pathname);
    if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    this.serveFile(res, full);
  }

  /**
   * @param {import('http').ServerResponse} res
   * @param {string} filePath
   */
  serveFile(res, filePath) {
    const lower = filePath.toLowerCase();
    if (lower.endsWith(".html")) res.setHeader("Content-Type", "text/html; charset=utf-8");
    else if (lower.endsWith(".js") || lower.endsWith(".mjs"))
      res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    else if (lower.endsWith(".css")) res.setHeader("Content-Type", "text/css; charset=utf-8");
    else if (lower.endsWith(".json")) res.setHeader("Content-Type", "application/json; charset=utf-8");
    else if (lower.endsWith(".wasm")) res.setHeader("Content-Type", "application/wasm");
    else if (lower.endsWith(".png")) res.setHeader("Content-Type", "image/png");
    else if (lower.endsWith(".svg")) res.setHeader("Content-Type", "image/svg+xml");
    const data = fs.readFileSync(filePath);
    res.writeHead(200, { "Content-Length": data.length });
    res.end(data);
  }
}

module.exports = { LiteServer, writeJSON };
