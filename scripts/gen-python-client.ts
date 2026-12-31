#!/usr/bin/env node
/**
 * 从 OpenAPI（buildOpenApi）生成 Python 客户端到 client/python/hqpcb_lite/。
 * 由 scripts/sync.sh|.cmd 调用；也可单独：node scripts/gen-python-client.js
 */
import fs from "fs";
import path from "path";
import { buildOpenApi } from "../src/http/documentApi";

const LITE_ROOT = path.resolve(__dirname, "..");
const SAMPLE_BOARD = "samples/04_all_basics.hqpcbx";
const OUT_PKG = path.join(LITE_ROOT, "client", "python", "hqpcb_lite");
const OUT_OPENAPI = path.join(LITE_ROOT, "openapi.json");

/** @type {Record<string,string>} */
const OP_ID_TABLE = {
  "get /api/health": "get_health",
  "get /api/info": "get_info",
  "get /api/session": "list_sessions",
  "post /api/session": "create_session",
  "get /api/session/{id}": "get_session",
  "delete /api/session/{id}": "delete_session",
  "get /api/pcb/scene": "get_scene",
  "get /api/sch/scene": "get_sch_scene",
  "post /api/sch/new": "create_sch",
  "post /api/sch/save": "save_sch",
  "get /api/sch/pages": "list_sch_pages",
  "post /api/sch/pages": "add_sch_page",
  "delete /api/sch/pages": "delete_sch_page",
  "post /api/sch/page/delete": "delete_sch_page_post",
  "post /api/sch/page/rename": "rename_sch_page",
  "get /api/sch/pins": "list_sch_pins",
  "get /api/sch/wire": "list_sch_wires",
  "post /api/sch/wire": "place_sch_wire",
  "delete /api/sch/wire": "delete_sch_wire",
  "post /api/sch/wire/delete": "delete_sch_wire_post",
  "get /api/sch/part": "list_sch_parts",
  "post /api/sch/part": "place_sch_part",
  "delete /api/sch/part": "delete_sch_part",
  "post /api/sch/part/delete": "delete_sch_part_post",
  "post /api/sch/part/move": "move_sch_part",
  "get /api/sch/symbol": "list_sch_symbols",
  "post /api/sch/symbol": "place_sch_symbol",
  "delete /api/sch/symbol": "delete_sch_symbol",
  "post /api/sch/symbol/delete": "delete_sch_symbol_post",
  "post /api/sch/symbol/move": "move_sch_symbol",
  "get /api/sch/block": "list_sch_blocks",
  "post /api/sch/block": "place_sch_block",
  "delete /api/sch/block": "delete_sch_block",
  "post /api/sch/block/delete": "delete_sch_block_post",
  "post /api/sch/block/move": "move_sch_block",
  "get /api/sch/lib": "list_sch_lib",
  "post /api/sch/lib": "create_sch_lib",
  "post /api/sch/lib/part": "create_sch_lib_part",
  "post /api/sch/lib/symbol": "create_sch_lib_symbol",
  "get /api/sch/netlist": "export_sch_netlist",
  "post /api/sch/netlist": "export_sch_netlist_post",
  "get /api/pcb/step": "get_step",
  "get /api/pcb/events": "get_events",
  "get /api/sch/events": "get_sch_events",
  "post /api/pcb/notify": "post_notify",
  "post /api/sch/notify": "post_sch_notify",
  "post /api/pcb/shutdown": "post_shutdown",
  "get /api/plugins": "list_plugins",
  "get /api/plugins/{id}/{file}": "get_plugin_file",
  "post /api/plugin/host": "post_plugin_host",
  "get /api/plugin/host/pull": "pull_plugin_host",
  "post /api/plugin/host/reply": "reply_plugin_host",
  "get /api/pcb/gerber": "export_gerber",
  "post /api/pcb/gerber": "export_gerber_post",
  "get /api/pcb/png": "export_png",
  "post /api/pcb/png": "export_png_post",
  "get /api/sch/png": "export_sch_png",
  "post /api/sch/png": "export_sch_png_post",
  "post /api/session/{id}/export/html": "export_session_html",
  "post /api/pcb/html": "export_pcb_html",
  // 这三个接口读取现有制造文件，与从工程出片的 export_gerber 分开命名。
  // 预览返回图层 JSON。HTML 接口未提供 out 时以 raw=True 获取文件内容。
  "get /api/gerber/preview": "get_gerber_preview",
  "get /api/gerber/html": "get_gerber_html",
  "post /api/gerber/html": "export_gerber_html",
  "post /api/sch/html": "export_sch_html",
  "get /openapi.json": "get_openapi",
  "get /swagger": "get_swagger",
  "get /pcbview": "get_pcbview",
  "get /schview": "get_schview",
};

/**
 * @param {string} method
 * @param {string} p
 * @returns {string}
 */
function deriveOpId(method, p) {
  // 同一 Gerber 地址的 GET 和 POST 分别接受查询参数和 JSON，必须生成两个方法。
  const key = String(method || "").toLowerCase() + " " + p;
  if (OP_ID_TABLE[key]) return OP_ID_TABLE[key];
  const parts = String(p || "")
    .split("/")
    .filter(Boolean)
    .map((seg) => {
      if (seg.startsWith("{") && seg.endsWith("}")) {
        return "by_" + seg.slice(1, -1).replace(/[^a-zA-Z0-9_]/g, "_");
      }
      return seg.replace(/[^a-zA-Z0-9_]/g, "_");
    });
  return String(method || "op").toLowerCase() + "_" + (parts.join("_") || "root");
}

/**
 * OpenAPI 参数名可包含连字符或 Python 保留字，转换只作用于调用方标识符。
 * @param {string} name
 * @returns {string}
 */
function pySafe(name) {
  const n = String(name).replace(/[^a-zA-Z0-9_]/g, "_");
  if (/^[0-9]/.test(n)) return "p_" + n;
  const kw = new Set([
    "from",
    "class",
    "def",
    "import",
    "return",
    "pass",
    "None",
    "True",
    "False",
    "global",
    "async",
    "await",
  ]);
  return kw.has(n) ? n + "_" : n;
}

/**
 * @param {string} s
 * @returns {string}
 */
function pyStr(s) {
  return JSON.stringify(String(s));
}

/**
 * @param {object} doc
 * @returns {string}
 */
function renderClient(doc) {
  const sample = SAMPLE_BOARD;
  /** @type {Array<{opId:string,method:string,path:string,summary:string,params:any[],hasBody:boolean}>} */
  const ops = [];
  for (const [p, item] of Object.entries(doc.paths || {})) {
    for (const method of Object.keys(item)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      const op = item[method];
      const params = Array.isArray(op.parameters)
        ? op.parameters.map((x) => ({
            name: x.name,
            in: x.in,
            required: !!x.required,
          }))
        : [];
      ops.push({
        opId: pySafe(op.operationId || deriveOpId(method, p)),
        method: method.toUpperCase(),
        path: p,
        summary: String(op.summary || ""),
        params,
        hasBody: !!(op.requestBody && op.requestBody.content),
      });
    }
  }

  const methods = ops
    .map((op) => {
      const pathParams = op.params.filter((x) => x.in === "path");
      const queryParams = op.params.filter((x) => x.in === "query");
      const args = ["self"];
      for (const p of pathParams) args.push(pySafe(p.name) + ": str");
      for (const p of queryParams) {
        args.push(
          p.required
            ? pySafe(p.name) + ": str"
            : pySafe(p.name) + ": Optional[str] = None"
        );
      }
      if (op.hasBody) args.push("body: Optional[Dict[str, Any]] = None");
      args.push("**kwargs: Any");

      // 会话 ID 作为单个路径段编码，避免特殊字符改变导出接口的层级。
      let pathExpr = pyStr(op.path);
      for (const p of pathParams) {
        pathExpr +=
          '.replace("{' +
          p.name +
          '}", quote(str(' +
          pySafe(p.name) +
          '), safe=""))';
      }

      const lines = [];
      lines.push("    def " + op.opId + "(" + args.join(", ") + ") -> Any:");
      lines.push(
        '        """' +
          (op.summary || op.opId).replace(/\\/g, "\\\\").replace(/"""/g, "''") +
          " (" +
          op.method +
          " " +
          op.path +
          ')."""'
      );
      // Gerber 与 PCB 均可按本机路径读取。端点变量不能覆盖调用方传入的 path。
      const endpointVar = queryParams.some((p) => p.name === "path")
        ? "endpoint"
        : "path";
      lines.push("        " + endpointVar + " = " + pathExpr);
      if (queryParams.length) {
        // 可选参数为 None 时跳过，避免把字符串 "None" 当作文件路径或会话 ID。
        lines.push("        q: Dict[str, str] = {}");
        for (const p of queryParams) {
          const n = pySafe(p.name);
          if (p.required) {
            lines.push('        q["' + p.name + '"] = str(' + n + ")");
          } else {
            lines.push("        if " + n + " is not None:");
            lines.push('            q["' + p.name + '"] = str(' + n + ")");
          }
        }
      }
      if (op.hasBody) {
        // 显式 body 优先，兼容调用方传入 json= 的用法。
        lines.push(
          '        payload = body if body is not None else kwargs.pop("json", None)'
        );
      } else {
        lines.push("        payload = None");
      }
      if (queryParams.length) {
        lines.push(
          "        return self._request(" +
            pyStr(op.method) +
            ", " +
            endpointVar +
            ", query=q, json_body=payload, **kwargs)"
        );
      } else {
        lines.push(
          "        return self._request(" +
            pyStr(op.method) +
            ", " +
            endpointVar +
            ", json_body=payload, **kwargs)"
        );
      }
      return lines.join("\n") + "\n";
    })
    .join("\n");

  return [
    "# -*- coding: utf-8 -*-",
    '"""hqpcb-lite REST 客户端（由 scripts/gen-python-client.js 根据 OpenAPI 生成，勿手改）。"""',
    "from __future__ import annotations",
    "",
    "import gzip",
    "import json",
    "from typing import Any, Dict, Optional",
    "from urllib.error import HTTPError, URLError",
    "from urllib.parse import quote, urlencode, urlsplit, urlunsplit",
    "from urllib.request import Request, urlopen",
    "",
    "SAMPLE_BOARD = " + pyStr(sample),
    "SAMPLE_SCH = " + pyStr("samples/music.HQSch"),
    "OPENAPI_TITLE = " + pyStr((doc.info && doc.info.title) || "hqpcb-lite"),
    "OPENAPI_VERSION = " + pyStr((doc.info && doc.info.version) || ""),
    "",
    "",
    "class HqpcbLiteError(RuntimeError):",
    '    """HTTP / 协议错误。"""',
    "",
    "    def __init__(self, message: str, status: int = 0, body: Any = None) -> None:",
    "        super().__init__(message)",
    "        self.status = status",
    "        self.body = body",
    "",
    "",
    "class HqpcbLiteClient:",
    '    """hqpcb-lite OpenAPI 客户端（stdlib urllib，无第三方依赖）。"""',
    "",
    "    def __init__(self, base_url: str, timeout: float = 30.0) -> None:",
    '        """base_url 形如 http://127.0.0.1:PORT ；timeout 单位秒。"""',
    '        self.base_url = str(base_url or "").rstrip("/") + "/"',
    "        self.timeout = float(timeout)",
    "",
    "    def _url(self, path: str, query: Optional[Dict[str, str]] = None) -> str:",
    '        p = str(path or "")',
    '        if not p.startswith("/"):',
    '            p = "/" + p',
    "        parts = urlsplit(self.base_url)",
    '        url = urlunsplit((parts.scheme, parts.netloc, p, "", ""))',
    "        if query:",
    '            url = url + "?" + urlencode(query)',
    "        return url",
    "",
    "    def _request(",
    "        self,",
    "        method: str,",
    "        path: str,",
    "        query: Optional[Dict[str, str]] = None,",
    "        json_body: Any = None,",
    "        raw: bool = False,",
    "        **kwargs: Any,",
    "    ) -> Any:",
    '        if "raw" in kwargs:',
    '            raw = bool(kwargs.pop("raw"))',
    "        url = self._url(path, query)",
    "        data = None",
    '        headers = {"Accept": "*/*"}',
    "        if json_body is not None:",
    '            data = json.dumps(json_body).encode("utf-8")',
    '            headers["Content-Type"] = "application/json; charset=utf-8"',
    "        req = Request(url, data=data, headers=headers, method=str(method).upper())",
    "        try:",
    "            with urlopen(req, timeout=self.timeout) as resp:",
    "                blob = resp.read()",
    '                ctype = (resp.headers.get("Content-Type") or "").lower()',
    '                cenc = (resp.headers.get("Content-Encoding") or "").lower()',
    "                if raw:",
    "                    return blob",
    '                if "gzip" in cenc or (len(blob) >= 2 and blob[0] == 0x1F and blob[1] == 0x8B):',
    "                    try:",
    "                        blob = gzip.decompress(blob)",
    "                    except Exception:",
    "                        pass",
    '                if "application/json" in ctype or (blob[:1] in (b"{", b"[")):',
    "                    try:",
    '                        return json.loads(blob.decode("utf-8"))',
    "                    except Exception:",
    "                        return blob",
    '                if ctype.startswith("text/") or "javascript" in ctype or "ndjson" in ctype:',
    '                    return blob.decode("utf-8", errors="replace")',
    "                return blob",
    "        except HTTPError as e:",
    "            try:",
    "                raw_body = e.read()",
    "                try:",
    '                    body: Any = json.loads(raw_body.decode("utf-8"))',
    "                except Exception:",
    '                    body = raw_body.decode("utf-8", errors="replace")',
    "            except Exception:",
    '                body = ""',
    "            raise HqpcbLiteError(",
    '                "HTTP %s %s: %s" % (e.code, method, path),',
    "                status=int(e.code),",
    "                body=body,",
    "            ) from e",
    "        except URLError as e:",
    '            raise HqpcbLiteError("request failed: %s" % (e.reason,)) from e',
    "",
    "    # --- OpenAPI operations ---",
    "",
    methods,
    "    def create_session_sample(self, readonly: bool = False) -> Any:",
    '        """用捆绑样例 samples/04_all_basics.hqpcbx 申请会话。"""',
    "        board = SAMPLE_BOARD",
    "        try:",
    "            info = self.get_info()",
    '            if isinstance(info, dict) and info.get("sampleBoard"):',
    '                board = str(info["sampleBoard"])',
    "        except Exception:",
    "            pass",
    '        return self.create_session(body={"board": board, "readonly": bool(readonly)})',
    "",
    "    def create_session_sample_sch(self, readonly: bool = True) -> Any:",
    '        """用捆绑样例 samples/music.HQSch 申请原理图会话。"""',
    "        board = SAMPLE_SCH",
    "        try:",
    "            info = self.get_info()",
    '            if isinstance(info, dict) and info.get("sampleSch"):',
    '                board = str(info["sampleSch"])',
    "        except Exception:",
    "            pass",
    '        return self.create_session(body={"board": board, "readonly": bool(readonly)})',
    "",
  ].join("\n");
}

function main() {
  // 生成的示例只使用仓库相对路径，不能写入构建机器的绝对路径。
  const doc = buildOpenApi({
    sampleBoard: SAMPLE_BOARD,
    sampleSch: "samples/music.HQSch",
    sessionMode: "multi",
  });
  // 给每个 operation 写入稳定 operationId，便于 OpenAPI 与客户端对齐
  for (const [p, item] of Object.entries(doc.paths || {})) {
    for (const method of Object.keys(item)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      if (!item[method].operationId) {
        item[method].operationId = deriveOpId(method, p);
      }
    }
  }

  // 保存带 operationId 的同一份描述，保证客户端方法名与打包的接口定义一致。
  fs.writeFileSync(OUT_OPENAPI, JSON.stringify(doc, null, 2) + "\n", "utf8");
  fs.mkdirSync(OUT_PKG, { recursive: true });
  fs.writeFileSync(path.join(OUT_PKG, "client.py"), renderClient(doc), "utf8");
  fs.writeFileSync(
    path.join(OUT_PKG, "__init__.py"),
    [
      "# -*- coding: utf-8 -*-",
      '"""hqpcb-lite Python 客户端（OpenAPI 生成）。"""',
      "from .client import SAMPLE_BOARD, SAMPLE_SCH, HqpcbLiteClient, HqpcbLiteError",
      "",
      '__all__ = ["HqpcbLiteClient", "HqpcbLiteError", "SAMPLE_BOARD", "SAMPLE_SCH"]',
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(LITE_ROOT, "client", "python", "README.md"),
    [
      "# hqpcb-lite Python client",
      "",
      "由 `scripts/sync.sh`（或 `node scripts/gen-python-client.js`）根据 OpenAPI 生成。",
      "",
      "```python",
      "import sys",
      "sys.path.insert(0, 'client/python')",
      "from hqpcb_lite import HqpcbLiteClient, SAMPLE_BOARD, SAMPLE_SCH",
      "",
      "c = HqpcbLiteClient('http://127.0.0.1:PORT')",
      "print(c.get_health())",
      "s = c.create_session_sample()",
      "sid = s['session']['id']",
      "scene = c.get_scene(session=sid, raw=True)",
      "",
      "sch = c.create_session_sample_sch()",
      "sch_scene = c.get_sch_scene(session=sch['session']['id'])",
      "```",
      "",
    ].join("\n"),
    "utf8"
  );

  console.log("wrote " + path.relative(LITE_ROOT, OUT_OPENAPI));
  console.log("wrote " + path.relative(LITE_ROOT, path.join(OUT_PKG, "client.py")));
  console.log("paths " + Object.keys(doc.paths || {}).length);
}

main();
