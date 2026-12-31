import fs from "node:fs";
import path from "node:path";
import { validateOutputPath } from "../infra/paths";

/**
 * @param {import('http').ServerResponse} res
 * @param {any} obj
 * @param {number} [code]
 */
export function writeJSON(
  res: import("http").ServerResponse,
  obj: unknown,
  code?: number
) {
  const body = JSON.stringify(obj);
  res.writeHead(code || 200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * body/query 中的导出落盘路径：`out` | `output` | `save`。
 */
export function pickOutputPath(
  body: Record<string, unknown>,
  u: URL | null | undefined,
  allowedExt?: string[]
): string {
  const raw = String(
    (body && (body.out || body.output || body.save)) ||
      (u && (u.searchParams.get("out") || u.searchParams.get("output") || u.searchParams.get("save"))) ||
      ""
  ).trim();
  if (!raw) return "";
  return validateOutputPath(path.resolve(raw), allowedExt);
}

export function writeFileAtomic(abs: string, data: Buffer) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
}

// 通用 HTML 导出按请求体选择文档处理器，后续处理器复用同一次读取。
const jsonBodies = new WeakMap<import("http").IncomingMessage, Promise<unknown>>();

export function readJSON(req) {
  const pending = jsonBodies.get(req);
  if (pending) return pending;
  const body = new Promise((resolve, reject) => {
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
  jsonBodies.set(req, body);
  return body;
}
