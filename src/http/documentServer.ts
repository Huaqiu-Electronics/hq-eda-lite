/** 在 lite 的回环 HTTP、会话与 HTML 导出入口上增加只读制造文档。 */
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { LiteServer } from "./server";
import { readJSON, writeJSON, pickOutputPath } from "./io";
import { buildOpenApi } from "./documentApi";
import { docKindOf } from "../infra/paths";
import { boundedRead, maxInputBytes, openFilms, openGerberPath } from "../gerber/files";
import { plotGerber } from "../gerber/plot";
import { gerberPage, packGerberHtml } from "../gerber/html";
import { writeAtomicFile } from "../cli/util";

type Body = Record<string, unknown>;

// 浏览器只上传用户选择的内容，服务端不按上传文件名打开路径或写入磁盘。
async function uploadedFilms(req: IncomingMessage) {
  const type = req.headers["content-type"] || "";
  if (!/^multipart\/form-data;/i.test(type)) throw Error("需要 multipart/form-data 格式的 files");
  const data = await boundedRead(req, maxInputBytes);
  const form = await new Response(data, { headers: { "Content-Type": type } }).formData();
  const files = form.getAll("files").filter(f => typeof f !== "string");
  // 相对路径仅作显示标签，不能用来访问磁盘或改变图层类型。
  const paths = form.getAll("paths");
  return openFilms(files.map((f, i) => {
    const label = String(paths[i] || "");
    const name = label.split("/").pop() === f.name && !/(^|\/)\.{1,2}\/|^\/|\\/.test(label) ? label : f.name;
    return { name, read: async () => Buffer.from(await f.arrayBuffer()) };
  }), String(form.get("title") || ""));
}

function replyError(res: ServerResponse, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  writeJSON(res, { ok: false, error: message }, (error as NodeJS.ErrnoException)?.code === "ENOENT" ? 404 : 400);
}

export class DocumentServer extends LiteServer {
  /** 复用 LiteServer.handler 的回环检查和跨域隔离，仅接管制造文档路由。 */
  override async dispatch(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const route = url.pathname;
    if (route !== "/gerberview" && route !== "/gerberview/" &&
        route !== "/api/gerber/preview" && route !== "/api/gerber/html") return super.dispatch(req, res);
    res.setHeader("Cache-Control", "no-store");
    if (route.startsWith("/gerberview")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(gerberPage({ lang: url.searchParams.get("lang"), theme: url.searchParams.get("theme") }));
      return;
    }
    if (req.method !== "GET" && req.method !== "POST") return writeJSON(res, { ok: false, error: "GET/POST only" }, 405);
    if (route === "/api/gerber/html") return this.handleExportHtml(req, res, url, route);
    try {
      const set = req.method === "POST" ? await uploadedFilms(req)
        : await openGerberPath(this.source(url, {}).board);
      writeJSON(res, await plotGerber(set));
    } catch (err) { replyError(res, err); }
  }

  /** 会话优先级和单会话默认值与 PCB、Sch 导出保持一致。 */
  private source(url: URL | null, body: Body, forced?: string) {
    const q = url?.searchParams;
    let id = String(forced || body.session || q?.get("session") || "").trim();
    const file = String(body.path || body.board || q?.get("path") || q?.get("board") || "").trim();
    if (!id && !file && this.sessions?.mode === "single") id = this.sessions.currentId;
    const session = id ? this.sessions?.get(id) : null;
    if (id && !session) throw Object.assign(Error("unknown session: " + id), { code: "ENOENT" });
    const board = session?.board || (file && path.resolve(file));
    return { board, id, kind: session?.kind || (board && docKindOf(board)) };
  }

  /** 会话导出与独立转换共用打包器，已有 PCB 和 Sch 请求仍交给原处理器。 */
  override async handleExportHtml(req: IncomingMessage, res: ServerResponse, url: URL | null, route: string, forced?: string) {
    if (req.method !== "POST" && req.method !== "GET") return super.handleExportHtml(req, res, url, route, forced);
    try {
      const body = req.method === "POST" ? await readJSON(req) as Body : {};
      const { board, id, kind } = this.source(url, body, forced);
      if (kind !== "gerber") {
        if (route === "/api/gerber/html") throw Error("需要 Gerber 文件、目录、ZIP 或会话");
        return super.handleExportHtml(req, res, url, route, forced);
      }
      if (route.includes("/pcb/") || route.includes("/sch/")) throw Error("请使用 /api/gerber/html");
      const option = (key: string) => String(body[key] || url?.searchParams.get(key) || "");
      const out = pickOutputPath(body, url, [".html", ".htm"]);
      const packed = await packGerberHtml(board, { lang: option("lang"), theme: option("theme"), title: option("title") });
      const { html, ...info } = packed;
      if (out) {
        writeAtomicFile(out, html);
        return writeJSON(res, { ok: true, ...info, board, session: id || undefined, path: out });
      }
      // 非 ASCII 名称用 RFC 5987 编码，避免中文文件名触发 Node 响应头错误。
      const filename = encodeURIComponent(path.parse(board).name + ".gerber.html");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8", "Content-Length": info.bytes,
        "Content-Disposition": "attachment; filename=gerber.html; filename*=UTF-8''" + filename,
        "Cache-Control": "no-store", "X-HTML-Kind": "gerber",
      });
      res.end(html);
    } catch (err) { replyError(res, err); }
  }

  override handleOpenApi(res: ServerResponse) {
    const doc = buildOpenApi({ version: this.version, sessionMode: this.sessions?.mode });
    writeJSON(res, doc);
  }
}
