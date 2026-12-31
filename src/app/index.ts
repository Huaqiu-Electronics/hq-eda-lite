/**
 * hqpcb-lite 进程入口：HTTP + 会话中枢（独立运行，仅 REST）。
 */
import http from "http";
import path from "path";
import fs from "fs";
import { spawn } from "child_process";
import { DEFAULT_PORT } from "../http/server";
import { DocumentServer } from "../http/documentServer";
import { SessionHub } from "../session/hub";
import {
  resolveAssetsDir,
  resolvePluginsRoot,
  validateDocumentPath,
  defaultPortFile,
} from "../infra/paths";
import { writePortFile, removePortFileIfOurs } from "../infra/portfile";

type ActiveRuntime = {
  server: DocumentServer;
  httpServer: import("http").Server;
  result: Record<string, unknown>;
  portFile: string;
  done: Promise<void>;
  resolveDone: (() => void) | null;
  sessions: SessionHub;
};

let active: ActiveRuntime | null = null;

/**
 * @param {string} listen
 * @param {Function} handler
 */
function listenHttp(
  listen: string,
  handler: (req: import("http").IncomingMessage, res: import("http").ServerResponse) => void
): Promise<{ server: import("http").Server; port: number; url: string }> {
  return new Promise((resolve, reject) => {
    let addr = String(listen || "").trim();
    if (!addr || addr === "random" || addr.endsWith(":0")) {
      if (!addr || addr === "random") addr = "127.0.0.1:0";
      else if (addr.startsWith(":")) addr = "127.0.0.1" + addr;
    }
    const server = http.createServer(handler);
    server.on("error", reject);
    const [host, portStr] = splitHostPort(addr);
    server.listen(Number(portStr), host, () => {
      const a = server.address();
      const port = typeof a === "object" && a ? a.port : 0;
      let displayHost = host;
      if (!displayHost || displayHost === "0.0.0.0" || displayHost === "::") {
        displayHost = "127.0.0.1";
      }
      resolve({
        server,
        port,
        url: "http://" + displayHost + ":" + port,
      });
    });
  });
}

/**
 * @param {string} addr
 * @returns {[string,string]}
 */
function splitHostPort(addr) {
  if (addr.startsWith("[")) {
    const i = addr.lastIndexOf("]:");
    if (i > 0) return [addr.slice(1, i), addr.slice(i + 2)];
  }
  const i = addr.lastIndexOf(":");
  if (i < 0) return ["127.0.0.1", "0"];
  return [addr.slice(0, i) || "127.0.0.1", addr.slice(i + 1) || "0"];
}

/**
 * @param {{
 *   listen?:string,
 *   assets?:string,
 *   plugins?:string,
 *   board?:string,
 *   portFile?:string,
 *   readonly?:boolean,
 *   sessionMode?:string,
 *   mode?:string,
 * }} cfg
 */
async function start(cfg) {
  if (active) return active.result;

  const assets = resolveAssetsDir(cfg.assets || "");
  let plugins = "";
  try {
    plugins = resolvePluginsRoot(cfg.plugins || "");
  } catch (_) {
    plugins = "";
  }

  const sessionMode =
    String(cfg.sessionMode || process.env.PCB_LITE_SESSION_MODE || "multi")
      .trim()
      .toLowerCase() === "single"
      ? "single"
      : "multi";

  const sessions = new SessionHub({
    mode: sessionMode,
    readonlyDefault: !!cfg.readonly,
  });

  let boardPath = String(cfg.board || "").trim();
  if (boardPath) {
    boardPath = path.resolve(boardPath);
    validateDocumentPath(boardPath);
    if (!fs.existsSync(boardPath)) {
      throw new Error("board not found: " + boardPath);
    }
  }

  const lite = new DocumentServer({
    assets,
    plugins,
    sessions,
  });

  const listenAddr =
    String(cfg.listen || process.env.PCB_LITE_LISTEN || "").trim() ||
    "127.0.0.1:" + DEFAULT_PORT;
  const listened = await listenHttp(listenAddr, lite.handler());
  lite.port = listened.port;
  lite.httpServer = listened.server;
  sessions.setBaseUrl(listened.url);

  /** @type {any} */
  let bootSession = null;
  if (boardPath) {
    bootSession = sessions.create(boardPath, { readonly: !!cfg.readonly });
  }

  const viewUrl = bootSession
    ? bootSession.viewUrl
    : listened.url + "/swagger";

  const portFile = String(cfg.portFile || "").trim() || defaultPortFile();
  const mode = String(cfg.mode || "process").trim() || "process";
  try {
    writePortFile(portFile, {
      port: listened.port,
      pid: process.pid,
      url: listened.url,
      mode,
    });
  } catch (e) {
    process.stderr.write(
      "hqpcb-lite: warn port-file: " + (e && e.message ? e.message : e) + "\n"
    );
  }

  let resolveDone: (() => void) | null = null;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  lite.onShutdown = () => {
    stop().catch(() => {});
  };

  listened.server.on("close", () => {
    if (resolveDone) resolveDone();
  });

  const result = {
    url: listened.url,
    viewUrl,
    swaggerUrl: listened.url + "/swagger",
    openapiUrl: listened.url + "/openapi.json",
    port: listened.port,
    pid: process.pid,
    portFile,
    assets,
    plugins,
    board: boardPath,
    mode,
    sessionMode,
    session: bootSession,
    sessions: sessions.list(),
    standalone: true,
  };

  active = {
    server: lite,
    httpServer: listened.server,
    result,
    portFile,
    done,
    resolveDone,
    sessions,
  };
  return result;
}

async function stop() {
  const cur = active;
  active = null;
  if (!cur) return;
  try {
    for (const s of cur.sessions.list()) {
      cur.sessions.close(s.id, "app.stop");
    }
    cur.server.sse.broadcast("session.closed", {
      ok: true,
      readonly: true,
      reason: "pcbweb.stop",
    });
  } catch (_) {}
  await new Promise<void>((resolve) => {
    cur.httpServer.close(() => resolve());
    setTimeout(() => resolve(), 2000);
  });
  removePortFileIfOurs(cur.portFile, process.pid);
  if (cur.resolveDone) cur.resolveDone();
}

async function wait() {
  if (!active) throw new Error("hqpcb-lite: not running");
  await active.done;
}

/**
 * @param {string} url
 */
function openBrowser(url) {
  let cmd;
  let args;
  if (process.platform === "darwin") {
    cmd = "open";
    args = [url];
  } else if (process.platform === "win32") {
    cmd = "rundll32";
    args = ["url.dll,FileProtocolHandler", url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
  } catch (_) {}
}

export { start, stop, wait, openBrowser };
