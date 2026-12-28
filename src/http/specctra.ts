import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { loadProject } from "../../orm";
import { boardError, writeBoardFile } from "../board/boardEdit";
import { parseSes } from "../board/ses";
import { exportDsn } from "../export/dsn";
import { pickOutputPath, readJSON, writeJSON } from "./io";
import type { LiteServer } from "./server";

/** 与 Gerber 接口一样，session 读取未保存的草稿，显式 path 读取磁盘。 */
export async function handleDsn(server: LiteServer, req: IncomingMessage, res: ServerResponse, url: URL) {
  if (req.method !== "GET" && req.method !== "POST")
    return writeJSON(res, { ok: false, error: "GET/POST only" }, 405);
  try {
    const body = req.method === "GET" ? {} : await readJSON(req).catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw boardError(400, "bad json");
    const args = body as Record<string, unknown>;
    const { session, board } = server.resolveReadableBoard(
      String(args.session ?? args.sessionId ?? url.searchParams.get("session") ?? ""),
      String(args.path ?? args.board ?? url.searchParams.get("path") ?? ""),
    );
    if (!/\.hqpcbx?$/i.test(board)) throw boardError(400, "DSN 导出需要 PCB 工程");
    let out: string;
    try {
      out = pickOutputPath(args, url, [".dsn"]);
    } catch (error) {
      throw boardError(400, (error as Error).message);
    }
    const draft = session && server.sessions?.documents.get(board);
    const text = exportDsn(draft?.database.project(board) ?? loadProject(board));
    const bytes = Buffer.byteLength(text);
    if (out) {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      writeBoardFile(out, text);
      return writeJSON(res, { ok: true, path: out, bytes, board, session: session?.id });
    }
    // 中文工程名用 RFC 5987 编码，避免将非 ASCII 字符直接写入响应头。
    const file = path.basename(board, path.extname(board)) + ".dsn";
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8", "Content-Length": bytes, "Cache-Control": "no-store",
      "Content-Disposition": "attachment; filename=\"board.dsn\"; filename*=UTF-8''" + encodeURIComponent(file).replace(/'/g, "%27"),
    });
    res.end(text);
  } catch (error) {
    server.writeBoardError(res, error);
  }
}

/** 在打开写事务前完成输入校验。path 与 ses 都表示服务端文件，text 用于客户端直接提交。 */
export function readSes(body: Record<string, unknown>) {
  if ([body.path, body.ses, body.text].filter(v => v !== undefined).length !== 1)
    throw boardError(400, "请提供 SES path 或 text，二选一");
  let text = body.text;
  if (text === undefined) {
    const file = body.path ?? body.ses;
    if (typeof file !== "string" || !/\.ses$/i.test(file) || file.includes("\0"))
      throw boardError(400, "需要 .ses 文件路径");
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw boardError(404, "SES 文件不存在");
    text = fs.readFileSync(file, "utf8");
  }
  if (typeof text !== "string" || !text.trim()) throw boardError(400, "SES 内容为空");
  return parseSes(text);
}
