/**
 * hqpcb-lite OpenAPI 3.0（Swagger 示例默认用 samples/04_all_basics.hqpcbx）。
 */
import { boardObjectPaths, footprintSchemas } from "./boardObjectApi";
import { VERSION } from "./version";
import { specctraPaths } from "./specctraApi";
import { copperPaths, copperSchemas } from "./copperApi";
import fs from "fs";
import path from "path";

function bundledSamplePath(file: string) {
  const root = path.resolve(__dirname, "..", "..");
  const sample = path.join("samples", file);
  const local = path.join(root, sample);
  if (!fs.existsSync(local) && path.basename(root) === "dist") {
    return path.resolve(root, "..", sample);
  }
  return local;
}

function sampleBoardPath() {
  return bundledSamplePath("04_all_basics.hqpcbx");
}

function sampleSchPath() {
  return bundledSamplePath("music.HQSch");
}

// Both modes prepare local fabrication files without uploading the board.
const orderSchemas = {
  PcbOrderFacts: {
    type: "object",
    description: "从当前板读取的工艺。缺失的可选数值表示无法确定，不代表零或表单默认值。",
    required: ["layers", "widthMm", "heightMm", "materials", "warnings"],
    properties: {
      layers: { type: "integer", enum: [1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20], description: "铜层数" },
      widthMm: { type: "number", description: "板框宽度（mm）" },
      heightMm: { type: "number", description: "板框长度（mm）" },
      thicknessMm: { type: "number", description: "物理叠层总厚度（mm），含有效阻焊层" },
      minTrackMm: { type: "number", description: "铜层最小走线宽度（mm），不代表实测线距" },
      minViaDrillMm: { type: "number", description: "最小过孔钻径（mm）" },
      outerOz: { type: "number", description: "外层铜重档位（oz）" },
      innerOz: { type: "number", description: "内层铜重档位（oz）" },
      materials: { type: "array", items: { type: "string" }, description: "介质材料名称，去重" },
      warnings: { type: "array", items: { type: "string" }, description: "提交前需人工核实的工艺提示" },
    },
  },
  PcbOrderPackage: {
    type: "object",
    required: ["ok", "facts", "files", "digest"],
    properties: {
      ok: { type: "boolean", enum: [true] },
      facts: { $ref: "#/components/schemas/PcbOrderFacts" },
      files: {
        type: "array",
        description: "Gerber 与钻孔文件。preview 仅列清单，open 每项附带 data。",
        items: {
          type: "object", required: ["name", "bytes"],
          properties: {
            name: { type: "string", example: "board.gtl" },
            bytes: { type: "integer", minimum: 0, description: "原始字节数" },
            data: { type: "string", format: "byte", description: "仅 open 返回，文件内容以 Base64 编码" },
          },
        },
      },
      digest: { type: "string", pattern: "^[0-9a-f]{64}$", description: "工艺及生产文件的 SHA-256 摘要，供预览与导出比对" },
    },
  },
  GerberExportError: {
    type: "object", required: ["ok", "error"],
    properties: { ok: { type: "boolean", enum: [false] }, error: { type: "string" } },
  },
};

// Small synthetic excerpt for Swagger UI. Both modes describe the same board.
const orderPreviewExample = {
  ok: true,
  facts: {
    layers: 2, widthMm: 60, heightMm: 40, minTrackMm: 0.25, minViaDrillMm: 0.4,
    materials: [], warnings: [],
  },
  files: [{ name: "Drill.drl", bytes: 4 }],
  digest: "0".repeat(64),
};

function gerberError(description: string, error: string) {
  return { description, content: { "application/json": {
    schema: { $ref: "#/components/schemas/GerberExportError" }, example: { ok: false, error },
  } } };
}

/**
 * @param {{version?:string, sessionMode?:string, sampleBoard?:string}} [opts]
 * @returns {object}
 */
function buildOpenApi(opts) {
  opts = opts || {};
  const version = String(opts.version || VERSION);
  const sessionMode = String(opts.sessionMode || "multi");
  const sample =
    String(opts.sampleBoard || "").trim() || sampleBoardPath();
  const sampleSch =
    String(opts.sampleSch || "").trim() || sampleSchPath();
  const sampleSchStatus = path.isAbsolute(sampleSch)
    ? (fs.existsSync(sampleSch) ? "（存在）" : "（缺失）")
    : "";
  const sampleHint = path.isAbsolute(sample)
    ? "绝对路径（本机）：`" + sample + "`" +
      (fs.existsSync(sample) ? "（文件存在）" : "（文件缺失，请检查 lite/samples）")
    : "调用时请将示例路径替换为服务端板文件的绝对路径。";

  const sessionSchema = {
    type: "object",
    properties: {
      id: { type: "string", description: "会话 id" },
      board: {
        type: "string",
        description: "文档绝对路径（.hqpcb / .hqpcbx / .hqsch）",
      },
      kind: { type: "string", enum: ["pcb", "sch"], description: "文档类型" },
      readonly: { type: "boolean" },
      createdAt: { type: "string", format: "date-time" },
      viewUrl: {
        type: "string",
        description: "浏览器打开 URL（PCB→/pcbview，Sch→/schview）",
      },
      mode: { type: "string", enum: ["multi", "single"] },
    },
  };

  return {
    openapi: "3.0.3",
    info: {
      title: "hqpcb-lite",
      description:
        "独立 Node HTTP 网关：会话（multi|single）+ Scene + 自有 web 前端 + 插件静态。仅 REST，无 Arrow/RPC / AiAgentBase。" +
        "当前 sessionMode=" +
        sessionMode +
        "。\n\n" +
        "**示例工程**：`samples/04_all_basics.hqpcbx`\n\n" +
        sampleHint +
        "\n\n" +
        "**HQSch 样例**（version-4 sexpr）：`samples/music.HQSch` → `" +
        sampleSch +
        "`" +
        sampleSchStatus +
        "\n\n" +
        "PCB：`POST /api/session` → `viewUrl` → `GET /api/pcb/scene?session=`。\n" +
        "Sch：`POST /api/session`（board=.HQSch）→ `/schview` → `GET /api/sch/scene?session=`。\n" +
        "Sch 新建：`POST /api/sch/new` 写出空白 `.HQSch` 并返回 `session`（含 viewUrl）。\n" +
        "Sch 保存：`POST /api/sch/save`（另存 `path=` 并切换会话；编辑只更新内存，关闭前按需保存）。\n" +
        "Sch 纸面图元：`GET|POST /api/sch/graphic`（line/rect/polyline/circle/arc/text）；`POST /api/sch/graphic/update` 修改；`DELETE /api/sch/graphic` 或 `POST …/delete`（按 id/ids；SSE）。\n" +
        "Sch 管脚/导线查询：`GET /api/sch/pins`、`GET /api/sch/wires`（纸面 mil / Y 向下）。\n" +
        "Sch 页面：`GET|POST /api/sch/pages` 列举/新建；`POST /api/sch/page/rename` 改名；`DELETE /api/sch/pages` 或 `POST /api/sch/page/delete` 删除（SSE `scene.reload`）。\n" +
        "Sch 放置导线：`POST /api/sch/wire`（mil，Y 向下，正交；对齐 yuanlitu PlaceWire）。\n" +
        "Sch 删除导线：`DELETE /api/sch/wire` 或 `POST /api/sch/wire/delete`（按 id/ids 或端点；SSE `scene.reload`）。\n" +
        "Sch 放置/删除元件：`POST /api/sch/part`（`.HQSchLib` / `.kicad_sym` / design cache）；`DELETE /api/sch/part`（SSE）。`POST /api/sch/part/rotate` 旋转（`rot` 0–3 或 `delta`）。`POST /api/sch/part/move` 移动（`x`/`y` 或 `dx`/`dy`）。\n" +
        "Sch 元件/符号属性：`GET /api/sch/part/attrs`、`GET /api/sch/symbol/attrs` 列举；`POST …/attr` 添加、`POST …/attr/update` 修改、`POST …/attr/delete` 删除（part 按 id/ref；symbol 按 id；SSE）。\n" +
        "Sch 放置/删除连接符号：`GET|POST /api/sch/symbol`（电源/地/离页符/端口；cache 或 `.HQSchLib`）；`DELETE /api/sch/symbol`（SSE）。`POST /api/sch/symbol/rotate` 按实例 id 旋转。`POST /api/sch/symbol/move` 按实例 id 移动。\n" +
        "Sch 新建/删除层次块：`GET|POST /api/sch/block`（drawn；`ref` + `cview`）；`DELETE /api/sch/block`（SSE）。`POST /api/sch/block/move` 移动左上角。\n" +
        "Sch 新建库/元件/符号：`POST /api/sch/lib`、`/api/sch/lib/part`、`/api/sch/lib/symbol`（对齐 yuanlitu onNewPart/onNewSymbol）。\n" +
        "Sch KiCad 符号库：`POST /api/sch/lib/import/kicad`（`.kicad_sym` → `.HQSchLib`）。\n" +
        "Sch Altium 原理图：`POST /api/sch/import/altium`（`.SchDoc` / `.PrjPcb` → `.hqsch`，含层次子页，默认建 schview 会话）。\n" +
        "Sch 导出网表：`GET|POST /api/sch/netlist` → HQPCB `.vnt`（对齐 yuanlitu ExportMars）。\n" +
        "Sch 按页 PNG：`GET|POST /api/sch/png`（`page`/`pageIndex`/`pageName`；有 `out` 写盘，否则返回 image/png）。\n" +
        "Sch SSE：`GET /api/sch/events?session=`；编辑后广播 `scene.reload`，schview 自动刷新。\n" +
        "PCB 芯灵在线封装库：`GET /api/pcb/library/categories` 分类树；`GET|POST /api/pcb/library/search` 分页检索器件；`GET|POST /api/pcb/library/detail` 查器件详情与 CAD/3D STEP 链接；`POST /api/pcb/components` 支持 `xinling` / `kicadFootprint` / `footprintUrl` 放置并自动烘焙 3D STEP。\n" +
        "单一 HTML：会话后 `POST /api/session/{id}/export/html`（或 `/api/pcb/html` / `/api/sch/html`），可选 `out=` 落盘。",
      version,
    },
    servers: [{ url: "/", description: "本机 hqpcb-lite" }],
    tags: [
      { name: "meta", description: "健康与信息" },
      { name: "session", description: "会话申请 / 列举 / 关闭" },
      { name: "pcb", description: "Scene / STEP / SSE / 通知" },
      { name: "sch", description: "HQSch Scene / 放置 / schview" },
      { name: "plugins", description: "插件清单与静态资源" },
      { name: "host", description: "浏览器 Guest host op" },
      { name: "docs", description: "本 OpenAPI / Swagger" },
    ],
    components: { schemas: { ...footprintSchemas, ...copperSchemas, ...orderSchemas } },
    paths: {
      "/api/health": {
        get: {
          tags: ["meta"],
          summary: "健康检查",
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      port: { type: "integer" },
                      version: { type: "string" },
                      pid: { type: "integer" },
                      host: { type: "string" },
                      sessionMode: { type: "string" },
                      sessions: { type: "integer" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/api/info": {
        get: {
          tags: ["meta"],
          summary: "进程与会话信息",
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      standalone: { type: "boolean" },
                      sampleBoard: { type: "string" },
                      sessions: { type: "array", items: sessionSchema },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/api/session": {
        get: {
          tags: ["session"],
          summary: "列举会话",
          responses: {
            "200": {
              description: "会话列表",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      mode: { type: "string" },
                      sessions: { type: "array", items: sessionSchema },
                    },
                  },
                },
              },
            },
          },
        },
        post: {
          tags: ["session"],
          summary: "申请会话（一会话 = 一文档 + 一 viewUrl）",
          description:
            "PCB 样例 `samples/04_all_basics.hqpcbx`；原理图样例 `samples/music.HQSch`（version-4 sexpr）。single 模式下新建会替换旧会话。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["board"],
                  properties: {
                    board: {
                      type: "string",
                      description:
                        "绝对路径 .hqpcb / .hqpcbx / .hqsch（亦接受 path）",
                      example: sample,
                    },
                    path: { type: "string" },
                    readonly: { type: "boolean", example: false },
                    id: { type: "string", description: "可选固定会话 id" },
                    sessionId: { type: "string" },
                  },
                },
                examples: {
                  all_basics: {
                    summary: "samples/04_all_basics.hqpcbx",
                    value: { board: sample, readonly: false },
                  },
                  hqsch_music: {
                    summary: "samples/music.HQSch",
                    value: { board: sampleSch, readonly: true },
                  },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "已创建",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      session: sessionSchema,
                      history: {
                        type: "object",
                        properties: {
                          canUndo: { type: "boolean" },
                          canRedo: { type: "boolean" },
                          undoDepth: { type: "integer" },
                          redoDepth: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
            "400": { description: "参数或板路径错误" },
          },
        },
      },
      "/api/session/{id}": {
        get: {
          tags: ["session"],
          summary: "查询会话",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
              example: "demo01",
            },
          ],
          responses: {
            "200": {
              description: "会话详情",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      session: sessionSchema,
                      history: {
                        type: "object",
                        properties: {
                          canUndo: { type: "boolean" },
                          canRedo: { type: "boolean" },
                          undoDepth: { type: "integer" },
                          redoDepth: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
            "404": { description: "未知会话" },
          },
        },
        delete: {
          tags: ["session"],
          summary: "关闭会话",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "已关闭" },
            "404": { description: "未知会话" },
          },
        },
      },
      "/api/session/{id}/discard": {
        post: {
          tags: ["session"], operationId: "discard_board_edits",
          summary: "放弃同一工程全部未保存修改，所有共享会话恢复磁盘版本",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "已放弃" }, "403": { description: "需可写的 .hqpcbx 会话" }, "404": { description: "未知会话" } },
        },
      },
      "/api/session/{id}/undo": {
        post: {
          tags: ["session"], operationId: "undo_board_edit",
          summary: "撤销同一工程最近一步未保存编辑并增量刷新视图",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "已撤销",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      session: { type: "string" },
                      action: { type: "string", enum: ["undo"] },
                      canUndo: { type: "boolean" },
                      canRedo: { type: "boolean" },
                      undoDepth: { type: "integer" },
                      redoDepth: { type: "integer" },
                      version: { type: "integer" },
                    },
                  },
                },
              },
            },
            "403": { description: "需可写的 .hqpcbx 会话" },
            "404": { description: "未知会话" },
            "409": { description: "无可撤销步骤" },
          },
        },
      },
      "/api/session/{id}/redo": {
        post: {
          tags: ["session"], operationId: "redo_board_edit",
          summary: "重做同一工程最近一次撤销的编辑并增量刷新视图",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "已重做",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      session: { type: "string" },
                      action: { type: "string", enum: ["redo"] },
                      canUndo: { type: "boolean" },
                      canRedo: { type: "boolean" },
                      undoDepth: { type: "integer" },
                      redoDepth: { type: "integer" },
                      version: { type: "integer" },
                    },
                  },
                },
              },
            },
            "403": { description: "需可写的 .hqpcbx 会话" },
            "404": { description: "未知会话" },
            "409": { description: "无可重做步骤" },
          },
        },
      },
      "/api/session/{id}/export/html": {
        post: {
          tags: ["session"],
          summary: "导出单一自包含 HTML（PCB 或 Sch）",
          description:
            "先 `POST /api/session` 打开板文件，再对本接口导出。" +
            "PCB 嵌入 scene+viewer；Sch 嵌入 scene+schview（离线无 HQML dock）。" +
            "有 `out` 时写盘返回 JSON；无 `out` 时直接下载 HTML。",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    out: {
                      type: "string",
                      description: "绝对路径 .html",
                      example: "/tmp/music.sch.html",
                    },
                    theme: { type: "string", enum: ["light", "dark"] },
                    lang: { type: "string", enum: ["zh", "en"] },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "有 out → JSON；无 out → HTML 附件",
              content: {
                "application/json": { schema: { type: "object" } },
                "text/html": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "400": { description: "参数错误" },
            "404": { description: "未知会话" },
            "500": { description: "导出失败" },
          },
        },
      },
      "/api/pcb/html": {
        post: {
          tags: ["pcb"],
          summary: "导出 PCB 单一 HTML",
          description:
            "优先 `session=`；也可用 `path=`。等价于会话 export/html（仅板文件）。",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    path: { type: "string", example: sample },
                    out: { type: "string", example: "/tmp/board.pcb.html" },
                    theme: { type: "string", enum: ["light", "dark"] },
                    lang: { type: "string", enum: ["zh", "en"] },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "有 out → JSON；无 out → HTML",
              content: {
                "application/json": { schema: { type: "object" } },
                "text/html": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "400": { description: "缺参数 / 非板文件" },
            "500": { description: "导出失败" },
          },
        },
      },
      "/api/sch/html": {
        post: {
          tags: ["sch"],
          summary: "导出 Sch 单一 HTML",
          description:
            "优先 `session=`；也可用 `path=`。仅 `.HQSch`。",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    path: { type: "string", example: sampleSch },
                    out: { type: "string", example: "/tmp/music.sch.html" },
                    theme: { type: "string", enum: ["light", "dark"] },
                    lang: { type: "string", enum: ["zh", "en"] },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "有 out → JSON；无 out → HTML",
              content: {
                "application/json": { schema: { type: "object" } },
                "text/html": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "400": { description: "缺参数 / 非 .hqsch" },
            "500": { description: "导出失败" },
          },
        },
      },
      "/api/sch/png": {
        get: {
          tags: ["sch"],
          summary: "按页导出 Sch PNG（GET）",
          description:
            "HQSch scene → 单页 PNG（对齐 schview 子集）。" +
            "用 `page` / `pageIndex` / `pageName` 选页（缺省第 0 页）。" +
            "传绝对路径 `out` 时服务端写盘并返回 JSON；否则返回 image/png。" +
            "scale 默认 4（width≈800×scale）；坐标 mil、Y 向下。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            {
              name: "path",
              in: "query",
              schema: { type: "string" },
              example: sampleSch,
            },
            {
              name: "page",
              in: "query",
              schema: { oneOf: [{ type: "integer" }, { type: "string" }] },
              description: "页下标（0-based）或页名 / title",
              example: "PAGE1",
            },
            {
              name: "pageIndex",
              in: "query",
              schema: { type: "integer" },
              example: 0,
            },
            {
              name: "pageName",
              in: "query",
              schema: { type: "string" },
              example: "PAGE1",
            },
            {
              name: "out",
              in: "query",
              schema: { type: "string" },
              description: "落盘绝对路径（.png）",
              example: "/tmp/sch-page1.png",
            },
            {
              name: "scale",
              in: "query",
              schema: { type: "number", default: 4 },
              description: "放大倍率，默认 4（未设 width 时 width≈800×scale）",
              example: 4,
            },
            {
              name: "width",
              in: "query",
              schema: { type: "integer" },
              description: "输出宽度 px（优先于 scale）",
            },
            { name: "height", in: "query", schema: { type: "integer" } },
            { name: "padding", in: "query", schema: { type: "number" } },
            {
              name: "theme",
              in: "query",
              schema: { type: "string", enum: ["light", "dark"] },
              example: "light",
            },
            {
              name: "background",
              in: "query",
              schema: { type: "string" },
              example: "#fafbfc",
            },
            {
              name: "grid",
              in: "query",
              schema: { type: "boolean" },
              description: "是否画 100mil 网格；默认 false",
            },
          ],
          responses: {
            "200": {
              description: "有 out → JSON；无 out → PNG 二进制",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      path: { type: "string" },
                      bytes: { type: "integer" },
                      pageIndex: { type: "integer" },
                      pageTitle: { type: "string" },
                      width: { type: "integer" },
                      height: { type: "integer" },
                    },
                  },
                },
                "image/png": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "400": { description: "缺参数 / 非 HQSch / 页不存在" },
            "500": { description: "导出失败" },
          },
        },
        post: {
          tags: ["sch"],
          summary: "按页导出 Sch PNG（POST）",
          description:
            "同 GET；body 可用 `page`/`pageIndex`/`pageName`、`region`、`out`。",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    path: { type: "string", example: sampleSch },
                    page: {
                      oneOf: [{ type: "integer" }, { type: "string" }],
                      example: "PAGE1",
                    },
                    pageIndex: { type: "integer", example: 0 },
                    pageName: { type: "string", example: "PAGE1" },
                    out: {
                      type: "string",
                      description: "落盘绝对路径（.png）",
                      example: "/tmp/sch-page1.png",
                    },
                    scale: {
                      type: "number",
                      default: 4,
                      description:
                        "放大倍率，默认 4；未设 width 时 width≈800×scale",
                    },
                    width: { type: "integer" },
                    height: { type: "integer" },
                    padding: { type: "integer", example: 24 },
                    theme: { type: "string", enum: ["light", "dark"] },
                    background: { type: "string", example: "#fafbfc" },
                    grid: { type: "boolean", default: false },
                    region: {
                      type: "object",
                      description:
                        "mil；minX..maxY 或 x,y,width,height（Y 向下）",
                      properties: {
                        minX: { type: "number" },
                        minY: { type: "number" },
                        maxX: { type: "number" },
                        maxY: { type: "number" },
                        x: { type: "number" },
                        y: { type: "number" },
                        width: { type: "number" },
                        height: { type: "number" },
                      },
                    },
                  },
                },
                examples: {
                  byName: {
                    summary: "按页名写盘",
                    value: {
                      path: sampleSch,
                      page: "PAGE1",
                      out: "/tmp/sch-page1.png",
                      scale: 4,
                      theme: "light",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "有 out → JSON；无 out → PNG",
              content: {
                "application/json": { schema: { type: "object" } },
                "image/png": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "400": { description: "缺参数 / 非 HQSch / 页不存在" },
            "500": { description: "导出失败" },
          },
        },
      },
      "/api/pcb/scene": {
        get: {
          tags: ["pcb"],
          summary: "Cloud Scene（gzip NDJSON）",
          description:
            "优先 `session=`；也可用 `path=` 直接指向样例板（无需先建会话）。",
          parameters: [
            {
              name: "session",
              in: "query",
              schema: { type: "string" },
              description: "会话 id（优先）",
            },
            {
              name: "path",
              in: "query",
              schema: { type: "string" },
              description: "板绝对路径（无会话时）",
              example: sample,
            },
          ],
          responses: {
            "200": {
              description: "gzip NDJSON",
              content: {
                "application/x-ndjson": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "400": { description: "缺少 session/path" },
            "404": { description: "板不存在" },
          },
        },
      },
      "/api/sch/netlist": {
        get: {
          tags: ["sch"],
          summary: "导出 HQPCB 网表（.vnt）",
          description:
            "从 `.HQSch` 生成华秋 HQPCB 网表（对齐 yuanlitu `VxNetlist::ExportMars` / 工具→生成网表→HQPCB）。" +
            "默认返回 `.vnt` XML 附件；`format=json` 返回结构化对象；`out=` 落盘并返回元数据。",
          parameters: [
            {
              name: "session",
              in: "query",
              schema: { type: "string" },
              description: "会话 id（优先）",
            },
            {
              name: "path",
              in: "query",
              schema: { type: "string" },
              description: ".HQSch 绝对路径",
              example: sampleSch,
            },
            {
              name: "format",
              in: "query",
              schema: { type: "string", enum: ["vnt", "json"] },
              description: "vnt=XML 附件（默认）；json=结构化",
            },
            {
              name: "out",
              in: "query",
              schema: { type: "string" },
              description: "可选落盘路径（.vnt/.xml）",
            },
          ],
          responses: {
            "200": {
              description: "XML 附件，或 JSON（format=json / out=）",
              content: {
                "application/xml": { schema: { type: "string" } },
                "application/json": { schema: { type: "object" } },
              },
            },
            "400": { description: "缺少 session/path 或非 .HQSch" },
            "404": { description: "文件不存在" },
            "500": { description: "解析/导出失败" },
          },
        },
        post: {
          tags: ["sch"],
          summary: "导出 HQPCB 网表（.vnt）",
          description:
            "同 GET。body 可含 session/path/out/format。",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    path: { type: "string" },
                    board: { type: "string" },
                    out: { type: "string", description: "落盘 .vnt 路径" },
                    format: {
                      type: "string",
                      enum: ["vnt", "json"],
                      description: "默认 vnt 附件；json 返回对象",
                    },
                  },
                },
                examples: {
                  to_file: {
                    summary: "落盘 .vnt",
                    value: {
                      session: "demo",
                      out: "/tmp/Sample.vnt",
                    },
                  },
                  as_json: {
                    summary: "结构化 JSON",
                    value: { session: "demo", format: "json" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "XML 附件或 JSON 元数据/网表" },
            "400": { description: "参数无效" },
            "404": { description: "未知会话或文件" },
            "500": { description: "导出失败" },
          },
        },
      },
      "/api/sch/pages": {
        get: {
          tags: ["sch"],
          summary: "列举原理图页面",
          description: "返回 `{schematic,page}` 列表。亦支持 `/api/session/{id}/sch/pages`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "path", in: "query", schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "页面列表" },
            "400": { description: "非 HQSch" },
            "404": { description: "未知会话或文件" },
          },
        },
        post: {
          tags: ["sch"],
          summary: "新建空白页面",
          description:
            "在指定 schematic 下追加空白 page（对齐 yuanlitu onNewPage）。" +
            "省略 `page`/`name` 时自动 PAGE2、PAGE3…。编辑后 SSE 广播 `scene.reload`（reason=`sch.page.add`）。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string", default: "SCHEMATIC1" },
                    page: { type: "string", description: "新页名（亦接受 name）" },
                    name: { type: "string" },
                    paper: { type: "string", default: "B", description: "A–E / A4–A0" },
                  },
                },
                examples: {
                  auto: {
                    summary: "自动命名新页",
                    value: { session: "SID", schematic: "SCHEMATIC1", paper: "B" },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已新建；含 page、pages" },
            "400": { description: "参数无效" },
            "409": { description: "页名已存在" },
          },
        },
        delete: {
          tags: ["sch"],
          summary: "删除原理图页面",
          description:
            "删除指定 schematic 下的 page（不允许删最后一页）。编辑后 SSE `scene.reload`（reason=`sch.page.delete`）。" +
            "亦支持 `POST /api/sch/page/delete`、`/api/session/{id}/sch/pages/delete`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "schematic", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" } },
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string", description: "页名（亦接受 name）" },
                    name: { type: "string" },
                  },
                },
                examples: {
                  by_name: {
                    summary: "删除 DEMO_PAGE",
                    value: {
                      session: "SID",
                      schematic: "SCHEMATIC1",
                      page: "DEMO_PAGE",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已删除；含 page、pages" },
            "400": { description: "缺少页名" },
            "404": { description: "页不存在" },
            "409": { description: "不能删除最后一页" },
          },
        },
      },
      "/api/sch/page/delete": {
        post: {
          tags: ["sch"],
          summary: "删除原理图页面（POST 别名）",
          description:
            "同 `DELETE /api/sch/pages`：删除 page；SSE `scene.reload`（reason=`sch.page.delete`）。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "page"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    name: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已删除" },
            "400": { description: "参数无效" },
            "404": { description: "页不存在" },
            "409": { description: "不能删除最后一页" },
          },
        },
      },
      "/api/sch/page/rename": {
        post: {
          tags: ["sch"],
          summary: "重命名原理图页面",
          description:
            "将 `page`/`from` 改为 `name`/`to`。编辑后 SSE 广播 `scene.reload`（reason=`sch.page.rename`）。" +
            "亦支持 `/api/session/{id}/sch/pages/rename`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string", description: "原名（亦接受 from/old）" },
                    from: { type: "string" },
                    name: { type: "string", description: "新名（亦接受 to/new）" },
                    to: { type: "string" },
                  },
                },
                examples: {
                  rename: {
                    summary: "PAGE2 → DEMO_PAGE",
                    value: {
                      session: "SID",
                      schematic: "SCHEMATIC1",
                      page: "PAGE2",
                      name: "DEMO_PAGE",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已改名；含 from、to、pages" },
            "404": { description: "原页不存在" },
            "409": { description: "新名已存在" },
          },
        },
      },
      "/api/sch/graphic": {
        get: {
          tags: ["sch"],
          summary: "列举纸面基础图元",
          description:
            "返回线段、矩形、多段线、圆（ellipseinst）、圆弧、文字实例（mil，**Y 向下**）。" +
            "可按 `page`/`schematic`/`kind`/`id` 过滤。亦支持 `/api/session/{id}/sch/graphics`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "path", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" } },
            { name: "schematic", in: "query", schema: { type: "string" } },
            {
              name: "kind",
              in: "query",
              schema: {
                type: "string",
                enum: ["line", "rect", "polyline", "circle", "arc", "text"],
              },
            },
            { name: "id", in: "query", schema: { type: "integer" } },
          ],
          responses: {
            "200": { description: "graphics[]" },
            "400": { description: "非 HQSch" },
            "404": { description: "未知会话或文件" },
          },
        },
        post: {
          tags: ["sch"],
          summary: "放置纸面图元",
          description:
            "支持 `kind`：line、rect、polyline、circle、arc、text。坐标 mil，**Y 向下**；落盘嵌套 `(line …)` 等。" +
            "线：`x1,y1,x2,y2` 或 `start`/`end`；矩形/圆/弧：`min`/`max` 或 `x,y,w,h`；圆也可 `x,y,w` 作直径；" +
            "多段线：`points`；文字：`text`/`s` 与 `x`,`y`。编辑后 SSE `sch.graphic.place`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "kind"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    kind: {
                      type: "string",
                      enum: ["line", "rect", "polyline", "circle", "arc", "text"],
                    },
                    x1: { type: "number" },
                    y1: { type: "number" },
                    x2: { type: "number" },
                    y2: { type: "number" },
                    start: { type: "array", items: { type: "number" }, minItems: 2 },
                    end: { type: "array", items: { type: "number" }, minItems: 2 },
                    min: { type: "array", items: { type: "number" }, minItems: 2 },
                    max: { type: "array", items: { type: "number" }, minItems: 2 },
                    x: { type: "number" },
                    y: { type: "number" },
                    w: { type: "number" },
                    h: { type: "number" },
                    points: {
                      type: "array",
                      items: { type: "array", items: { type: "number" }, minItems: 2 },
                    },
                    text: { type: "string" },
                    s: { type: "string" },
                    lw: { type: "number", default: 2 },
                    color: {
                      oneOf: [
                        { type: "string" },
                        { type: "array", items: { type: "number" } },
                      ],
                    },
                    filled: { type: "boolean" },
                    rot: { type: "integer", default: 0 },
                    tj: { type: "integer", description: "文字对齐 0–8" },
                    fontId: { type: "integer" },
                    snap_to_grid: { type: "boolean", default: true },
                    grid: { type: "number", default: 10 },
                  },
                },
                examples: {
                  line: {
                    summary: "线段",
                    value: {
                      session: "SID",
                      schematic: "SCHEMATIC1",
                      page: "PAGE1",
                      kind: "line",
                      x1: 100,
                      y1: -200,
                      x2: 300,
                      y2: -200,
                    },
                  },
                  text: {
                    summary: "文字",
                    value: {
                      session: "SID",
                      kind: "text",
                      x: 150,
                      y: -180,
                      text: "NOTE",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已放置；返回 graphic{id,kind,…}" },
            "400": { description: "参数无效" },
            "403": { description: "会话只读或非 .HQSch" },
          },
        },
        delete: {
          tags: ["sch"],
          summary: "删除纸面图元",
          description:
            "按 `id` 或 body 内 `ids` 删除。SSE `sch.graphic.delete`。亦支持 `POST /api/sch/graphic/delete`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "id", in: "query", schema: { type: "integer" } },
            { name: "page", in: "query", schema: { type: "string" } },
            { name: "schematic", in: "query", schema: { type: "string" } },
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    ids: { type: "array", items: { type: "integer" } },
                    page: { type: "string" },
                    schematic: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已删除；返回 deleted[]" },
            "404": { description: "图元不存在" },
          },
        },
      },
      "/api/sch/graphic/update": {
        post: {
          tags: ["sch"],
          summary: "修改纸面图元",
          description:
            "按放置返回的 `id` 局部更新几何或样式；未提供的字段保留原值。SSE `sch.graphic.update`。" +
            "亦支持 `PATCH /api/sch/graphic` 或 `/api/session/{id}/sch/graphic/update`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "id"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    lw: { type: "number" },
                    color: { type: "string" },
                    filled: { type: "boolean" },
                    x1: { type: "number" },
                    y1: { type: "number" },
                    x2: { type: "number" },
                    y2: { type: "number" },
                    points: { type: "array", items: { type: "array", items: { type: "number" } } },
                    text: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已更新；返回 graphic" },
            "404": { description: "图元不存在" },
          },
        },
      },
      "/api/sch/graphic/delete": {
        post: {
          tags: ["sch"],
          summary: "删除纸面图元（POST 别名）",
          description: "同 `DELETE /api/sch/graphic`；SSE `sch.graphic.delete`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    ids: { type: "array", items: { type: "integer" } },
                    page: { type: "string" },
                    schematic: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已删除" },
            "404": { description: "图元不存在" },
          },
        },
      },
      "/api/sch/pins": {
        get: {
          tags: ["sch"],
          summary: "查询纸面管脚热点",
          description:
            "返回器件管脚电气热点与朝向（mil，**Y 向下**，与 `/api/sch/scene` / `POST /api/sch/wire` 一致）。" +
            "可按 `ref`（位号）、`number`/`pin`（脚号）、`name`、`page` 过滤。亦支持 `/api/session/{id}/sch/pins`。",
          parameters: [
            {
              name: "session",
              in: "query",
              schema: { type: "string" },
              description: "会话 id（与 path 二选一）",
            },
            {
              name: "path",
              in: "query",
              schema: { type: "string" },
              description: "绝对路径 .HQSch",
            },
            { name: "page", in: "query", schema: { type: "string" }, example: "PAGE1" },
            { name: "ref", in: "query", schema: { type: "string" }, example: "U2" },
            {
              name: "number",
              in: "query",
              schema: { type: "string" },
              description: "脚号（亦接受 pin=）",
              example: "5",
            },
            { name: "name", in: "query", schema: { type: "string" }, example: "VOUT" },
          ],
          responses: {
            "200": {
              description: "管脚列表",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      count: { type: "integer" },
                      pins: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            ref: { type: "string" },
                            number: { type: "string" },
                            name: { type: "string" },
                            x: { type: "number", description: "热点 mil" },
                            y: { type: "number" },
                            x0: { type: "number", description: "靠本体端" },
                            y0: { type: "number" },
                            side: {
                              type: "string",
                              enum: ["left", "right", "up", "down"],
                            },
                            page: { type: "string" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            "400": { description: "参数无效" },
            "404": { description: "未知会话或文件" },
          },
        },
      },
      "/api/sch/wire": {
        get: {
          tags: ["sch"],
          summary: "查询纸面导线段与端点",
          description:
            "返回导线段起终点（mil，**Y 向下**）。`net=` 按网络名过滤；每段含 `ends`。" +
            "亦支持 `/api/session/{id}/sch/wires`。放置导线仍用 POST。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "path", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" }, example: "PAGE1" },
            { name: "net", in: "query", schema: { type: "string" }, example: "-VAA" },
          ],
          responses: {
            "200": {
              description: "导线段列表",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      count: { type: "integer" },
                      wires: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            net: { type: "string" },
                            x1: { type: "number" },
                            y1: { type: "number" },
                            x2: { type: "number" },
                            y2: { type: "number" },
                            ends: {
                              type: "array",
                              items: {
                                type: "object",
                                properties: {
                                  x: { type: "number" },
                                  y: { type: "number" },
                                },
                              },
                            },
                            page: { type: "string" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            "400": { description: "参数无效" },
            "404": { description: "未知会话或文件" },
          },
        },
        post: {
          tags: ["sch"],
          summary: "放置导线（.HQSch）",
          description:
            "在可写会话的 `.HQSch` 中追加正交导线（对齐华秋 EDA「放置 → 导线」/ yuanlitu `PlaceWire`）。" +
            "坐标单位 mil，**Y 向下**（与 `/api/sch/scene` 一致；落盘时翻转为文件 Y 向上）。" +
            "单段用 `x1,y1,x2,y2`；多段折线用 `points:[[x,y],…]`（每段须水平或竖直）。" +
            "`snap_to_grid` 默认 true，网格默认 10 mil。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    schematic: {
                      type: "string",
                      description: "原理图名（(schematic NAME)）；省略则用第一个匹配页",
                      example: "SCHEMATIC1",
                    },
                    page: {
                      type: "string",
                      description: "页名；省略则用该原理图第一页",
                      example: "PAGE1",
                    },
                    points: {
                      type: "array",
                      description: "折线顶点 mil（Y 向下），长度≥2；优先于 x1..y2",
                      items: {
                        type: "array",
                        items: { type: "number" },
                        minItems: 2,
                        maxItems: 2,
                      },
                    },
                    x1: { type: "number", example: 100 },
                    y1: { type: "number", example: -200 },
                    x2: { type: "number", example: 300 },
                    y2: { type: "number", example: -200 },
                    net: {
                      type: "string",
                      description: "网络名；省略则自动生成 Nxxxxxxx",
                      example: "NET_DEMO",
                    },
                    snap_to_grid: {
                      type: "boolean",
                      default: true,
                      description: "是否吸附网格",
                    },
                    grid: {
                      type: "number",
                      default: 10,
                      description: "网格 mil",
                    },
                  },
                },
                examples: {
                  sample_h_wire: {
                    summary: "单段水平导线",
                    value: {
                      session: "demo",
                      page: "PAGE1",
                      x1: 100,
                      y1: -200,
                      x2: 300,
                      y2: -200,
                      net: "NET_DEMO",
                      snap_to_grid: true,
                    },
                  },
                  sample_polyline: {
                    summary: "正交折线（H+V）",
                    value: {
                      session: "demo",
                      points: [
                        [100, -200],
                        [300, -200],
                        [300, -100],
                      ],
                      net: "NET_DEMO",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已追加到内存" },
            "400": { description: "参数无效、非正交或零长度" },
            "403": { description: "会话只读或非 .HQSch" },
            "404": { description: "未知会话、页或文件" },
            "409": { description: "会话状态冲突" },
            "500": { description: "内部或文件 I/O 错误" },
          },
        },
        delete: {
          tags: ["sch"],
          summary: "删除导线（.HQSch）",
          description:
            "按 `id`/`ids`（place 返回）或端点 `x1,y1,x2,y2`（mil，Y 向下）删除导线。" +
            "父 net/bus 仅含该 wire 时整块移除。编辑后 SSE `scene.reload`（reason=`sch.wire.delete`）。" +
            "亦支持 `POST /api/sch/wire/delete`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "id", in: "query", schema: { type: "integer" } },
            { name: "ids", in: "query", schema: { type: "string" }, description: "逗号分隔 id" },
            { name: "page", in: "query", schema: { type: "string" } },
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    id: { type: "integer", example: 10000001 },
                    ids: {
                      type: "array",
                      items: { type: "integer" },
                    },
                    x1: { type: "number" },
                    y1: { type: "number" },
                    x2: { type: "number" },
                    y2: { type: "number" },
                  },
                },
                examples: {
                  by_id: {
                    summary: "按 id 删除",
                    value: { session: "demo", id: 10000001 },
                  },
                  by_ends: {
                    summary: "按端点删除",
                    value: {
                      session: "demo",
                      page: "PAGE1",
                      x1: 100,
                      y1: -200,
                      x2: 300,
                      y2: -200,
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已从内存删除；返回 deleted[]" },
            "400": { description: "缺少 id/端点" },
            "403": { description: "会话只读或非 .HQSch" },
            "404": { description: "未知会话或导线" },
            "409": { description: "会话状态冲突" },
          },
        },
      },
      "/api/sch/wire/delete": {
        post: {
          tags: ["sch"],
          summary: "删除导线（POST 别名）",
          description:
            "同 `DELETE /api/sch/wire`：按 id/ids 或端点删除；SSE `scene.reload`（reason=`sch.wire.delete`）。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    id: { type: "integer" },
                    ids: { type: "array", items: { type: "integer" } },
                    x1: { type: "number" },
                    y1: { type: "number" },
                    x2: { type: "number" },
                    y2: { type: "number" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已从内存删除" },
            "400": { description: "参数无效" },
            "403": { description: "会话只读或非 .HQSch" },
            "404": { description: "未知会话或导线" },
          },
        },
      },
      "/api/sch/part": {
        get: {
          tags: ["sch"],
          summary: "列举纸面元件实例",
          description:
            "返回 part 位号/封装/坐标（mil，**Y 向下**）。可按 `page`/`ref` 过滤。亦支持 `/api/session/{id}/sch/parts`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "path", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" } },
            { name: "ref", in: "query", schema: { type: "string" } },
            { name: "schematic", in: "query", schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "元件列表" },
            "400": { description: "非 HQSch" },
            "404": { description: "未知会话或文件" },
          },
        },
        post: {
          tags: ["sch"],
          summary: "放置元件（.HQSch）",
          description:
            "对齐 yuanlitu `place_part`：从 `.HQSchLib` / `.kicad_sym` 或设计 cache 放置元件。" +
            "坐标 mil，**Y 向下**。必要时写入 `(cache (package …))`。" +
            "编辑后 SSE `scene.reload`（reason=`sch.part.place`）。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "x", "y"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    x: { type: "number", example: 200 },
                    y: { type: "number", example: -300 },
                    libPath: {
                      type: "string",
                      description: ".HQSchLib 或 .kicad_sym 绝对/相对路径",
                      example: "samples/libs/RC0603FR-075K1L.HQSchLib",
                    },
                    lib: { type: "string", description: "库路径或库名（亦接受 library）" },
                    part: {
                      type: "string",
                      description: "元件名（HQ package / KiCad symbol；亦接受 pkg/name）",
                      example: "RC0603FR-075K1L",
                    },
                    pkg: {
                      type: "string",
                      description: "仅 design cache 时可用：已有 package 名",
                    },
                    ref: { type: "string", description: "位号；省略则自动编号" },
                    value: { type: "string" },
                    rot: { type: "integer", default: 0 },
                    mirror: { type: "integer", default: 0 },
                    section: { type: "integer", default: 0 },
                    snap_to_grid: { type: "boolean", default: true },
                    grid: { type: "number", default: 10 },
                  },
                },
                examples: {
                  hqschlib: {
                    summary: "从 HQSchLib 放置",
                    value: {
                      session: "SID",
                      libPath: "samples/libs/RC0603FR-075K1L.HQSchLib",
                      part: "RC0603FR-075K1L",
                      x: 200,
                      y: -300,
                    },
                  },
                  kicad: {
                    summary: "从 kicad_sym 放置",
                    value: {
                      session: "SID",
                      libPath: "samples/libs/Device_R.kicad_sym",
                      part: "R",
                      x: 400,
                      y: -300,
                    },
                  },
                  cache: {
                    summary: "从 design cache 放置",
                    value: { session: "SID", pkg: "LM358N", x: 600, y: -400 },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已放置；返回 part{id,ref,pkg,…}" },
            "400": { description: "参数无效" },
            "403": { description: "会话只读或非 .HQSch" },
            "404": { description: "库/元件不存在" },
            "409": { description: "位号冲突" },
          },
        },
        delete: {
          tags: ["sch"],
          summary: "删除元件",
          description:
            "按 `id` 或 `ref` 删除页面 part 实例（不删 cache）。SSE `sch.part.delete`。" +
            "亦支持 `POST /api/sch/part/delete`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "id", in: "query", schema: { type: "integer" } },
            { name: "ref", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" } },
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    ref: { type: "string" },
                    page: { type: "string" },
                    schematic: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已删除；返回 deleted[]" },
            "400": { description: "缺少 id/ref" },
            "404": { description: "元件不存在" },
          },
        },
      },
      "/api/sch/part/delete": {
        post: {
          tags: ["sch"],
          summary: "删除元件（POST 别名）",
          description: "同 `DELETE /api/sch/part`；SSE `sch.part.delete`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    ref: { type: "string" },
                    page: { type: "string" },
                    schematic: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已删除" },
            "400": { description: "参数无效" },
            "404": { description: "元件不存在" },
          },
        },
      },
      "/api/sch/part/rotate": {
        post: {
          tags: ["sch"],
          summary: "旋转元件",
          description:
            "`rot` 为绝对档位 0–3（0°/90°/180°/270°）。省略 `rot` 时按 `delta` 转动，默认 +1。" +
            "用 `schematic`、`page` 和实例 `id` 定位（多张原理图同名页时必须带 `schematic`）。" +
            "同步烘焙 `portinst` 的 hot/start。SSE `sch.part.rotate`。亦支持 `/api/session/{id}/sch/part/rotate`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "schematic", "id"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    id: { type: "integer", description: "元件实例 id" },
                    rot: { type: "integer", description: "绝对档位 0–3" },
                    delta: { type: "integer", description: "相对档位，默认 1", default: 1 },
                  },
                },
                examples: {
                  quarter: {
                    summary: "按原理图和 id 转 90°",
                    value: {
                      session: "SID",
                      schematic: "SCHEMATIC1",
                      page: "PAGE1",
                      id: 12,
                    },
                  },
                  absolute: {
                    summary: "转到 180°",
                    value: {
                      session: "SID",
                      schematic: "SCHEMATIC1",
                      page: "PAGE1",
                      id: 12,
                      rot: 2,
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已旋转；返回 parts[]" },
            "400": { description: "缺少 id" },
            "404": { description: "元件不存在" },
          },
        },
      },
      "/api/sch/connectivity": {
        post: {
          tags: ["sch"],
          operationId: "compare_sch_connectivity",
          summary: "保存或比较当前会话的电气连接快照",
          description: "编辑前用 snapshot 获取 token。编辑后在同一会话用 compare 和该 token 比较引脚连接。每个会话只保留最近一次快照。比较不写文件，也不会撤销编辑。",
          requestBody: {
            required: true,
            content: { "application/json": { schema: {
              type: "object",
              required: ["session", "action"],
              properties: {
                session: { type: "string" },
                action: { type: "string", enum: ["snapshot", "compare"] },
                token: { type: "string", description: "compare 时必填，取自 snapshot 响应" },
              },
            } } },
          },
          responses: {
            "200": { description: "返回 counts 和 token 或 comparison。比较成功不代表连接未变。" },
            "400": { description: "参数错误或不是 HQSch 会话" },
            "404": { description: "会话不存在" },
            "409": { description: "快照失效或属于其他会话" },
          },
        },
      },
      "/api/sch/part/move": {
        post: {
          tags: ["sch"],
          operationId: "move_sch_part",
          summary: "移动元件",
          description:
            "`x`/`y` 为绝对纸面坐标（mil，**Y 向下**）。省略时按 `dx`/`dy` 相对移动。" +
            "用 `schematic`、`page` 和实例 `id` 或 `ref` 定位。默认只移实例；保持接线时显式传 preserveConnections=true，无法保持连接时拒绝写入。" +
            "SSE `sch.part.move`。亦支持 `/api/session/{id}/sch/part/move`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    id: { type: "integer", description: "元件实例 id" },
                    ref: { type: "string" },
                    x: { type: "number", description: "绝对 x（mil）" },
                    y: { type: "number", description: "绝对 y（mil，Y 向下）" },
                    dx: { type: "number", description: "相对 x（mil）" },
                    dy: { type: "number", description: "相对 y（mil，Y 向下）" },
                    preserveConnections: { type: "boolean", default: false, description: "同步调整导线并验证移动前后的电气连接" },
                    snap_to_grid: { type: "boolean", default: false },
                    grid: { type: "number", default: 10 },
                  },
                },
                examples: {
                  absolute: {
                    summary: "移到绝对坐标",
                    value: {
                      session: "SID",
                      schematic: "SCHEMATIC1",
                      page: "PAGE1",
                      id: 12,
                      x: 400,
                      y: -200,
                    },
                  },
                  delta: {
                    summary: "相对平移",
                    value: { session: "SID", id: 12, page: "PAGE1", dx: 100, dy: 0, preserveConnections: true },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已移动；返回 parts[]" },
            "400": { description: "缺少坐标或 id/ref" },
            "403": { description: "当前预览只读" },
            "409": { description: "会话或连接发生冲突" },
            "404": { description: "元件不存在" },
          },
        },
      },
      "/api/sch/part/attrs": {
        get: {
          tags: ["sch"],
          summary: "列举元件实例属性",
          description:
            "返回 `(attrs (attr KEY VALUE …))`（坐标 **Y 向下**）。按 `schematic`/`page`/`id`/`ref` 过滤；`key` 只保留同名属性。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "path", in: "query", schema: { type: "string" } },
            { name: "schematic", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" } },
            { name: "id", in: "query", schema: { type: "integer" } },
            { name: "ref", in: "query", schema: { type: "string" } },
            { name: "key", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": { description: "parts[]{ attributes[] }" } },
        },
      },
      "/api/sch/part/attr": {
        post: {
          tags: ["sch"],
          summary: "添加元件属性",
          description:
            "需 `session`、实例 `id` 或 `ref`、`key`、`value`。改 `Part Reference`/`Value` 会同步 `(ref)`/`(value)`。" +
            "省略 `dt` 时默认为 **1**（纸面显示）。SSE `sch.part.attr.add`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "key", "value"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    id: { type: "integer" },
                    ref: { type: "string" },
                    key: { type: "string", example: "Description" },
                    value: { type: "string" },
                    x: { type: "number", description: "part 局部 x（mil）；y 为 -局部 y，与 GET attrs 中 Value y=-30 一致" },
                    y: { type: "number" },
                    dt: { type: "integer" },
                    tj: { type: "integer" },
                    fid: { type: "integer" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "返回 part{ attributes[] }" },
            "409": { description: "属性已存在" },
          },
        },
      },
      "/api/sch/part/attr/update": {
        post: {
          tags: ["sch"],
          summary: "修改元件属性",
          description: "按 `key` 更新；未传字段保留原值。SSE `sch.part.attr.update`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "key"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    ref: { type: "string" },
                    key: { type: "string" },
                    value: { type: "string" },
                    x: { type: "number" },
                    y: { type: "number" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "已更新" }, "404": { description: "属性不存在" } },
        },
      },
      "/api/sch/part/attr/delete": {
        post: {
          tags: ["sch"],
          summary: "删除元件属性",
          description: "按 `key` 或 `keys[]`。SSE `sch.part.attr.delete`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    ref: { type: "string" },
                    key: { type: "string" },
                    keys: { type: "array", items: { type: "string" } },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "deleted[] + part" } },
        },
      },
      "/api/sch/symbol/attrs": {
        get: {
          tags: ["sch"],
          summary: "列举连接符号实例属性",
          description: "电源/地等主要为 `Name`（网络名）。按 `id` 过滤实例。坐标 **Y 向下**。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "schematic", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" } },
            { name: "kind", in: "query", schema: { type: "string" } },
            { name: "id", in: "query", schema: { type: "integer" } },
            { name: "key", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": { description: "symbols[]{ attributes[] }" } },
        },
      },
      "/api/sch/symbol/attr": {
        post: {
          tags: ["sch"],
          summary: "添加连接符号属性",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "id", "key", "value"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    key: { type: "string" },
                    value: { type: "string" },
                    x: { type: "number" },
                    y: { type: "number" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "symbol" } },
        },
      },
      "/api/sch/symbol/attr/update": {
        post: {
          tags: ["sch"],
          summary: "修改连接符号属性",
          description: "改 `Name` 即改显示网络名。SSE `sch.symbol.attr.update`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "id", "key"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    key: { type: "string", example: "Name" },
                    value: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "已更新" } },
        },
      },
      "/api/sch/symbol/attr/delete": {
        post: {
          tags: ["sch"],
          summary: "删除连接符号属性",
          description: "不能删光全部属性。SSE `sch.symbol.attr.delete`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "id", "key"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    key: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "deleted + symbol" } },
        },
      },
      "/api/sch/symbol": {
        get: {
          tags: ["sch"],
          summary: "列举纸面连接符号",
          description:
            "返回电源/地/离页符/端口实例（mil，**Y 向下**）。可按 `page`/`kind`/`symbol` 过滤。" +
            "亦支持 `/api/session/{id}/sch/symbols`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "path", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" } },
            { name: "schematic", in: "query", schema: { type: "string" } },
            {
              name: "kind",
              in: "query",
              schema: { type: "string", enum: ["global", "power", "ground", "offpage", "port"] },
            },
            { name: "symbol", in: "query", schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "symbols[]" },
            "400": { description: "非 HQSch" },
            "404": { description: "未知会话或文件" },
          },
        },
        post: {
          tags: ["sch"],
          summary: "放置连接符号（.HQSch）",
          description:
            "对齐 yuanlitu `place_symbol`：从 design cache 或 `.HQSchLib` 放置 global/offpage/port。" +
            "`kind` 为 power/ground 时写成 global，网络名默认 VCC/GND。坐标 mil，**Y 向下**。" +
            "编辑后 SSE `scene.reload`（reason=`sch.symbol.place`）。不删除库定义。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "symbol", "x", "y"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    symbol: { type: "string", description: "符号定义名；亦接受 sym/name", example: "GND_FIELD_SIGNAL" },
                    kind: {
                      type: "string",
                      enum: ["global", "power", "ground", "offpage", "port"],
                      default: "global",
                    },
                    net: { type: "string", description: "显示名/网络名；省略则按符号名推断" },
                    libPath: { type: "string", description: ".HQSchLib；cache 已有定义时可省略" },
                    x: { type: "number", example: 200 },
                    y: { type: "number", example: -300 },
                    rot: { type: "integer", default: 0 },
                    mirror: { type: "integer", default: 0 },
                    snap_to_grid: { type: "boolean", default: true },
                    grid: { type: "number", default: 10 },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已放置；返回 symbol{id,kind,symbol,net,…}" },
            "400": { description: "参数无效" },
            "403": { description: "会话只读或非 .HQSch" },
            "404": { description: "符号不在 cache 且未给库路径" },
          },
        },
        delete: {
          tags: ["sch"],
          summary: "删除连接符号",
          description:
            "按 `id` 或 `symbol`（可加 `net`/`kind`）删除页面实例，不删 cache。" +
            "SSE `sch.symbol.delete`。亦支持 `POST /api/sch/symbol/delete`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "id", in: "query", schema: { type: "integer" } },
            { name: "symbol", in: "query", schema: { type: "string" } },
            { name: "net", in: "query", schema: { type: "string" } },
            { name: "kind", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" } },
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    symbol: { type: "string" },
                    net: { type: "string" },
                    kind: { type: "string" },
                    page: { type: "string" },
                    schematic: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已删除；返回 deleted[]" },
            "400": { description: "缺少 id/symbol" },
            "404": { description: "符号不存在" },
          },
        },
      },
      "/api/sch/symbol/delete": {
        post: {
          tags: ["sch"],
          summary: "删除连接符号（POST 别名）",
          description: "同 `DELETE /api/sch/symbol`；SSE `sch.symbol.delete`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    symbol: { type: "string" },
                    net: { type: "string" },
                    kind: { type: "string" },
                    page: { type: "string" },
                    schematic: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已删除" },
            "400": { description: "参数无效" },
            "404": { description: "符号不存在" },
          },
        },
      },
      "/api/sch/symbol/rotate": {
        post: {
          tags: ["sch"],
          summary: "旋转连接符号",
          description:
            "按放置返回的实例 `id` 旋转。同页可以有多个相同 `symbol`/`net`，不能靠这两者定位。" +
            "`rot` 为绝对档位 0–3。省略 `rot` 时按 `delta` 转动，默认 +1。" +
            "Name 属性的页坐标绕放置点转动。SSE `sch.symbol.rotate`。亦支持 `/api/session/{id}/sch/symbol/rotate`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "id"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer", description: "放置返回的实例 id" },
                    rot: { type: "integer", description: "绝对档位 0–3" },
                    delta: { type: "integer", description: "相对档位，默认 1", default: 1 },
                  },
                },
                examples: {
                  quarter: {
                    summary: "按实例 id 转 90°",
                    value: { session: "SID", id: 1776321754 },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已旋转；返回 symbols[]" },
            "400": { description: "缺少实例 id" },
            "404": { description: "符号不存在" },
          },
        },
      },
      "/api/sch/symbol/move": {
        post: {
          tags: ["sch"],
          operationId: "move_sch_symbol",
          summary: "移动连接符号",
          description:
            "按放置返回的实例 `id` 移动。同页可以有多个相同 `symbol`/`net`，不能靠这两者定位。" +
            "`x`/`y` 为绝对纸面坐标（mil，**Y 向下**）。省略时按 `dx`/`dy`。" +
            "Name 等页坐标一起平移。SSE `sch.symbol.move`。亦支持 `/api/session/{id}/sch/symbol/move`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "id"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer", description: "放置返回的实例 id" },
                    x: { type: "number" },
                    y: { type: "number" },
                    dx: { type: "number" },
                    dy: { type: "number" },
                    snap_to_grid: { type: "boolean", default: false },
                    grid: { type: "number", default: 10 },
                  },
                },
                examples: {
                  delta: {
                    summary: "按实例 id 右移 100 mil",
                    value: { session: "SID", id: 1776321754, dx: 100, dy: 0 },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已移动；返回 symbols[]" },
            "400": { description: "缺少实例 id 或坐标" },
            "404": { description: "符号不存在" },
          },
        },
      },
      "/api/sch/block": {
        get: {
          tags: ["sch"],
          summary: "列举纸面层次块",
          description:
            "返回 drawn 层次块（mil，**Y 向下**，`x`/`y` 为方框左上角）。可按 `page`/`ref`/`cview` 过滤。" +
            "亦支持 `/api/session/{id}/sch/blocks`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "path", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" } },
            { name: "schematic", in: "query", schema: { type: "string" } },
            { name: "ref", in: "query", schema: { type: "string" } },
            { name: "cview", in: "query", schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "blocks[]" },
            "400": { description: "非 HQSch" },
            "404": { description: "未知会话或文件" },
          },
        },
        post: {
          tags: ["sch"],
          summary: "新建层次块（.HQSch）",
          description:
            "在页面上写入 `(drawn …)`。`ref` 是块引用，`cview` 是它指向的原理图名称。" +
            "`x`/`y` 为左上角，mil，**Y 向下**；省略 `w`/`h` 时为 200×200。" +
            "`pins[].side` 为 left|right|top|bottom，或直接给 `x`/`y`。" +
            "`cview` 还不是文件里的原理图时，会补一张空白 PAGE1；已有原理图则只多一条出现记录。" +
            "编辑后 SSE `scene.reload`，schview 的项目树和页下拉跟着刷新。" +
            "同页引用重复返回 409。编辑后 SSE `scene.reload`（reason=`sch.block.place`）。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "ref", "cview", "x", "y"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string", description: "所在原理图，默认第一张" },
                    page: { type: "string" },
                    ref: { type: "string", example: "BLK1" },
                    cview: { type: "string", description: "原理图名称", example: "CHILD" },
                    value: { type: "string", description: "省略时等于 cview" },
                    x: { type: "number", example: 200 },
                    y: { type: "number", example: -400 },
                    w: { type: "number", default: 200 },
                    h: { type: "number", default: 200 },
                    pins: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["name"],
                        properties: {
                          name: { type: "string" },
                          type: { type: "integer", default: 1, description: "0 输入 1 双向 2 输出" },
                          side: { type: "string", enum: ["left", "right", "top", "bottom"] },
                          x: { type: "number" },
                          y: { type: "number" },
                        },
                      },
                    },
                    snap_to_grid: { type: "boolean", default: true },
                    grid: { type: "number", default: 10 },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已新建；返回 block{id,ref,cview,pins,…}" },
            "400": { description: "参数无效，或 cview 与当前原理图同名" },
            "403": { description: "会话只读或非 .HQSch" },
            "409": { description: "同页引用已存在" },
          },
        },
        delete: {
          tags: ["sch"],
          summary: "删除层次块",
          description:
            "按 `id` 或 `ref` 删除页面上的 drawn。只给 `id` 时在全部页面中查找。" +
            "SSE `sch.block.delete`。亦支持 `POST /api/sch/block/delete`。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            { name: "id", in: "query", schema: { type: "integer" } },
            { name: "ref", in: "query", schema: { type: "string" } },
            { name: "cview", in: "query", schema: { type: "string" } },
            { name: "page", in: "query", schema: { type: "string" } },
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    ref: { type: "string" },
                    cview: { type: "string" },
                    page: { type: "string" },
                    schematic: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已删除；返回 deleted[]" },
            "400": { description: "缺少 id/ref" },
            "404": { description: "层次块不存在" },
          },
        },
      },
      "/api/sch/block/delete": {
        post: {
          tags: ["sch"],
          summary: "删除层次块（POST 别名）",
          description: "同 `DELETE /api/sch/block`；SSE `sch.block.delete`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    id: { type: "integer" },
                    ref: { type: "string" },
                    cview: { type: "string" },
                    page: { type: "string" },
                    schematic: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已删除" },
            "400": { description: "参数无效" },
            "404": { description: "层次块不存在" },
          },
        },
      },
      "/api/sch/block/move": {
        post: {
          tags: ["sch"],
          operationId: "move_sch_block",
          summary: "移动层次块",
          description:
            "`x`/`y` 为方框左上角（mil，**Y 向下**）。省略时按 `dx`/`dy`。" +
            "方框、属性锚点和管脚一起平移，宽高不变。按 `id` 或 `ref` 定位。" +
            "SSE `sch.block.move`。亦支持 `/api/session/{id}/sch/block/move`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    schematic: { type: "string" },
                    page: { type: "string" },
                    id: { type: "integer" },
                    ref: { type: "string" },
                    cview: { type: "string" },
                    x: { type: "number", description: "左上角 x（mil）" },
                    y: { type: "number", description: "左上角 y（mil，Y 向下）" },
                    dx: { type: "number" },
                    dy: { type: "number" },
                    snap_to_grid: { type: "boolean", default: false },
                    grid: { type: "number", default: 10 },
                  },
                },
                examples: {
                  absolute: {
                    summary: "左上角移到 (300,-400)",
                    value: {
                      session: "SID",
                      schematic: "SCHEMATIC1",
                      page: "PAGE1",
                      ref: "BLK1",
                      x: 300,
                      y: -400,
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已移动；返回 blocks[]" },
            "400": { description: "缺少坐标或 id/ref" },
            "404": { description: "层次块不存在" },
          },
        },
      },
      "/api/sch/lib": {
        get: {
          tags: ["sch"],
          summary: "列举库 / design cache 条目",
          description: "`path=` 指向 `.HQSchLib` 或 `.HQSch`；亦可用 `session=` 读会话板卡 cache。",
          parameters: [
            { name: "path", in: "query", schema: { type: "string" } },
            { name: "session", in: "query", schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "entries[]：package / global / offpage / port / titleblock" },
            "400": { description: "缺少 path/session" },
            "404": { description: "文件不存在" },
          },
        },
        post: {
          tags: ["sch"],
          summary: "新建空白 .HQSchLib",
          description: "写出空库文件。已存在且未 `overwrite` 时返回现有路径。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["path"],
                  properties: {
                    path: { type: "string", example: "samples/libs/Demo.HQSchLib" },
                    libPath: { type: "string" },
                    overwrite: { type: "boolean", default: false },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已创建" },
            "200": { description: "已存在（未覆盖）" },
            "400": { description: "路径无效" },
          },
        },
      },
      "/api/sch/lib/part": {
        post: {
          tags: ["sch"],
          summary: "新建空白元件（package）",
          description:
            "对齐 yuanlitu `onNewPart`：在 `.HQSchLib` 或会话 design cache 写入空白 package（bbox + 属性；可选 pins）。" +
            "写 cache 时 SSE `sch.lib.part`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: {
                    session: { type: "string", description: "写入会话 HQSch cache" },
                    libPath: { type: "string", description: "写入 .HQSchLib" },
                    name: { type: "string", example: "MyPart" },
                    refdes: { type: "string", default: "U" },
                    footprint: { type: "string" },
                    sections: { type: "integer", default: 1 },
                    homogeneous: { type: "boolean", default: true },
                    pinNumbersVisible: { type: "boolean", default: true },
                    pins: {
                      type: "array",
                      description: "可选起始引脚；坐标 mil、Y 向下",
                      items: {
                        type: "object",
                        properties: {
                          number: { type: "string" },
                          name: { type: "string" },
                          x: { type: "number" },
                          y: { type: "number" },
                          side: { type: "string", enum: ["left", "right", "up", "down"] },
                          length: { type: "number" },
                          type: { type: "integer" },
                        },
                      },
                    },
                  },
                },
                examples: {
                  to_lib: {
                    summary: "写入 HQSchLib",
                    value: {
                      libPath: "samples/libs/Demo.HQSchLib",
                      name: "DEMO_R",
                      refdes: "R",
                      pins: [
                        { number: "1", name: "~", x: -20, y: 0, side: "left" },
                        { number: "2", name: "~", x: 20, y: 0, side: "right" },
                      ],
                    },
                  },
                  to_cache: {
                    summary: "写入会话 cache",
                    value: { session: "SID", name: "DEMO_U", refdes: "U" },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已创建" },
            "400": { description: "参数无效" },
            "409": { description: "同名已存在" },
          },
        },
      },
      "/api/sch/lib/symbol": {
        post: {
          tags: ["sch"],
          summary: "新建连接符号",
          description:
            "对齐 yuanlitu `onNewSymbol`：`kind`=global|power|ground|offpage|port|titleblock。" +
            "写 cache 时 SSE `sch.lib.symbol`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: {
                    session: { type: "string" },
                    libPath: { type: "string" },
                    name: { type: "string", example: "VCC_DEMO" },
                    kind: {
                      type: "string",
                      enum: ["global", "power", "ground", "offpage", "port", "titleblock"],
                      default: "global",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已创建" },
            "400": { description: "参数无效" },
            "409": { description: "同名已存在" },
          },
        },
      },
      "/api/sch/scene": {
        get: {
          tags: ["sch"],
          summary: "HQSch Scene（gzip JSON，fmt=sch-dto-1）",
          description:
            "仅支持 version-4 明文 S-expression `.HQSch`。优先 `session=`；也可用 `path=`。" +
            "返回 SchPageDto 风格多页文档（mil，Y 向下）。子集：导线/页标注/part+nview/global|port|offpage。",
          parameters: [
            {
              name: "session",
              in: "query",
              schema: { type: "string" },
              description: "会话 id（优先）",
            },
            {
              name: "path",
              in: "query",
              schema: { type: "string" },
              description: ".HQSch 绝对路径",
              example: sampleSch,
            },
            {
              name: "theme",
              in: "query",
              schema: { type: "string", enum: ["light", "dark"] },
              description: "投影配色（对齐 SchDtoBuild dark）",
              example: "light",
            },
          ],
          responses: {
            "200": {
              description: "gzip application/json",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      fmt: { type: "string", example: "sch-dto-1" },
                      version: { type: "number" },
                      path: { type: "string" },
                      theme: { type: "string", enum: ["light", "dark"] },
                      pageCount: { type: "integer" },
                      pages: { type: "array", items: { type: "object" } },
                    },
                  },
                },
              },
            },
            "400": { description: "缺少 session/path 或非 .hqsch" },
            "404": { description: "文件不存在" },
            "500": { description: "解析/投影失败" },
          },
        },
      },
      "/api/pcb/step": {
        get: {
          tags: ["pcb"],
          summary: "按 def 取 STEP 二进制",
          parameters: [
            {
              name: "def",
              in: "query",
              required: true,
              schema: { type: "string" },
              example: "Footprint:R_0805",
            },
            {
              name: "session",
              in: "query",
              schema: { type: "string" },
            },
            {
              name: "path",
              in: "query",
              schema: { type: "string" },
              example: sample,
            },
          ],
          responses: {
            "200": {
              description: "octet-stream",
              content: {
                "application/octet-stream": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "404": { description: "未找到" },
          },
        },
      },
      "/api/pcb/events": {
        get: {
          tags: ["pcb"],
          summary: "SSE 事件流",
          parameters: [
            {
              name: "session",
              in: "query",
              schema: { type: "string" },
              description: "绑定会话 SSE；缺省为全局 hub",
            },
            {
              name: "patch", in: "query", schema: { type: "string", enum: ["1"] },
              description: "与 session 同用以接收带 base、revision 的增量场景。版本不连续时重新获取场景。",
            },
          ],
          responses: {
            "200": {
              description: "text/event-stream",
              content: {
                "text/event-stream": { schema: { type: "string" } },
              },
            },
          },
        },
      },
      "/api/sch/events": {
        get: {
          tags: ["sch"],
          summary: "SCH SSE 事件流",
          description:
            "与 `/api/pcb/events` 同源（按 session 绑定 hub）。" +
            "HQSch 编辑（如 `POST /api/sch/wire`）后广播 `scene.reload`；schview 监听并重新拉取 `/api/sch/scene`。",
          parameters: [
            {
              name: "session",
              in: "query",
              schema: { type: "string" },
              description: "会话 id（schview 必填）",
            },
          ],
          responses: {
            "200": {
              description: "text/event-stream（hello / heartbeat / scene.reload / session.closed）",
              content: {
                "text/event-stream": { schema: { type: "string" } },
              },
            },
          },
        },
      },
      "/api/sch/notify": {
        post: {
          tags: ["sch"],
          summary: "推送 SCH scene.reload",
          description:
            "手动通知浏览器刷新原理图预览（与 `/api/pcb/notify` 同源 hub）。",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    reload: {
                      type: "string",
                      description: "reason，缺省走 render.patch",
                      example: "sch.external",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已广播" },
          },
        },
      },
      "/api/pcb/drc/run": {
        post: {
          tags: ["pcb"],
          summary: "执行 DRC（统一 33 规则 AI 路由 + 兼容 V5 Settings 模式）",
          description:
            "对 .hqpcbx 会话执行 DRC，不修改工程。" +
            "支持 AI 路由请求：{ rules: string[] | 'all' | 'settings', scope?: { netPattern?, netNames?, netIds?, layer?, layers?, layerNames?, refDesPattern?, bbox? }, params?: { [ruleId]: { minMm?, maxMm?, angles? } }, highlight?: boolean }，临时参数不写回用户设置。" +
            "rules='settings' 只执行当前 Lite 会话启用项，未保存设置时使用 Lite 默认开关。它不代表 AD 原始规则。全关时未执行，passed=false。" +
            "rules='all' 强制执行全部 33 项，ID 数组只执行所列规则。两者均不受会话开关限制。" +
            "selection 返回 mode、source 及设置模式下的 disabled。" +
            "遇到无法解码的铜区精度数据，precision.code 为 copper.precision_codec_required，precision.pours 按 id 列出 roles 和 ruleIds。相关规则 partial=true，整体 summary.complete 和 summary.passed 均为 false。跳过这些铜面的几何检查以及关联网络的连通性判断，其余检查继续。" +
            "丝印、阻焊和钢网间距检查未给 minMm 时 clearance.source 为 contactOnly，仅判断接触。" +
            "传 { action: 'catalog' }（或 GET ?action=catalog）返回 33 条规则目录、参数定义及 settings.enabled、disabled 和 source。" +
            "继续兼容旧版 { settings, save, highlight } 调用（save=false 时仅本次生效）。",
          parameters: [{ name: "session", in: "query", required: true, schema: { type: "string" } }],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    action: { type: "string", enum: ["catalog", "run", "update"] },
                    rules: { oneOf: [
                      { type: "string", enum: ["settings", "all"] },
                      { type: "array", minItems: 1, items: { type: "string" }, description: "规则 ID 见 catalog" },
                    ] },
                    scope: { type: "object", description: "按网络、层、位号或范围筛选" },
                    params: { type: "object", additionalProperties: { type: "object" }, description: "按规则 ID 提供临时参数，长度单位为 mm" },
                    limit: { type: "integer", minimum: 1, maximum: 20000, default: 1000 },
                    highlight: { type: "boolean" },
                  },
                },
                examples: {
                  catalog: { value: { action: "catalog" } },
                  enabled: { value: { rules: "settings" } },
                  selected: { value: { rules: ["differentNet"], params: { differentNet: { minMm: 0.2 } } } },
                  all: { value: { rules: "all" } },
                },
              },
            },
          },
          responses: { "200": { description: "ok=true，返回 rows、summary/results 与可选 highlightId" } },
        },
      },
      "/api/pcb/gerber": {
        get: {
          tags: ["pcb"],
          summary: "导出 Gerber zip（GET）",
          description:
            "工程表几何 → libgerbv → RS-274X/Drill zip。传绝对路径 `out` 时服务端直接写盘并返回 JSON；" +
            "不传 `out` 则返回 application/zip 附件。" +
            "可选 `vendor=kicad|altium|allegro|auto`（缺省 kicad；`auto` 按工程启发式选套）。",
          parameters: [
            {
              name: "session",
              in: "query",
              schema: { type: "string" },
            },
            {
              name: "path",
              in: "query",
              schema: { type: "string" },
              example: sample,
            },
            {
              name: "out",
              in: "query",
              schema: { type: "string" },
              description: "落盘绝对路径（.zip）；有则写文件并返回 JSON",
              example: "/tmp/board.gerbers.zip",
            },
            {
              name: "vendor",
              in: "query",
              schema: {
                type: "string",
                enum: ["kicad", "altium", "allegro", "auto"],
              },
              description:
                "Gerber 导出参数集；别名 exportVendor。缺省 kicad；auto 按 padstack/pour origin 推断。",
              example: "auto",
            },
          ],
          responses: {
            "200": {
              description: "有 out → JSON；无 out → zip 二进制",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      path: { type: "string" },
                      bytes: { type: "integer" },
                      fileCount: { type: "integer" },
                      vendor: { type: "string" },
                    },
                  },
                },
                "application/zip": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "400": { description: "缺参数 / 无效路径" },
            "500": { description: "导出失败" },
          },
        },
        post: {
          tags: ["pcb"],
          operationId: "export_gerber_post",
          summary: "导出 Gerber ZIP 或生成 PCB 下单工艺包",
          description:
            "普通导出可传 session 或 path。指定 out 写盘并返回 JSON，否则返回 ZIP 和 X-PCB-Gerber-Vendor 响应头。\n\n" +
            "下单工艺包请传当前 PCB 会话的 session 与 orderPackage，不传 out。preview 获取工艺和生产文件清单，open 额外返回文件内容。" +
            "两种模式均在本地执行，不上传或创建订单。",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  oneOf: [
                    { title: "普通导出", not: { required: ["orderPackage"] } },
                    { title: "下单工艺包", required: ["session", "orderPackage"], not: { required: ["out"] } },
                  ],
                  properties: {
                    session: { type: "string", description: "当前板的 PCB Lite 会话 ID" },
                    orderPackage: {
                      type: "string", enum: ["preview", "open"],
                      description: "下单工艺包模式需当前板会话，不能指定 out。省略此字段时走普通 Gerber 导出。",
                    },
                    path: { type: "string", example: sample },
                    out: {
                      type: "string",
                      description: "落盘绝对路径（.zip）",
                      example: "/tmp/board.gerbers.zip",
                    },
                    vendor: {
                      type: "string",
                      enum: ["kicad", "altium", "allegro", "auto"],
                      description: "导出参数集；亦接受 exportVendor / gerberVendor",
                      example: "auto",
                    },
                  },
                },
                examples: {
                  preview: {
                    summary: "下单预览，替换为实际 PCB 会话 ID",
                    value: { session: "SID", orderPackage: "preview" },
                  },
                  open: {
                    summary: "生成含文件内容的工艺包，仅在本地返回",
                    value: { session: "SID", orderPackage: "open" },
                  },
                  by_path: {
                    summary: "按样例板路径并写盘",
                    value: {
                      path: sample,
                      out: "/tmp/board.gerbers.zip",
                    },
                  },
                  allegro_auto: {
                    summary: "Allegro 工程自动选套",
                    value: {
                      path: sample,
                      vendor: "auto",
                      out: "/tmp/board.gerbers.zip",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "工艺包或写盘导出返回 JSON，普通下载返回 ZIP",
              content: {
                "application/json": {
                  schema: {
                    oneOf: [
                      { $ref: "#/components/schemas/PcbOrderPackage" },
                      {
                        title: "普通 Gerber 写盘结果", type: "object", required: ["ok", "path", "bytes"],
                        properties: {
                          ok: { type: "boolean", enum: [true] }, path: { type: "string" }, bytes: { type: "integer" },
                          fileCount: { type: "integer" }, fileNames: { type: "array", items: { type: "string" } },
                          vendor: { type: "string" }, board: { type: "string" }, session: { type: "string" },
                        },
                      },
                    ],
                  },
                  examples: {
                    preview: { summary: "工艺预览节选，摘要为示意值", value: orderPreviewExample },
                    open: {
                      summary: "含 Base64 的工艺包节选，仅演示结构",
                      value: { ...orderPreviewExample, files: [{ name: "Drill.drl", bytes: 4, data: "TTQ4Cg==" }] },
                    },
                    saved: {
                      summary: "普通 ZIP 写盘",
                      value: { ok: true, path: "/tmp/board.gerbers.zip", bytes: 8192 },
                    },
                  },
                },
                "application/zip": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "400": gerberError("板会话、输入文件或输出路径解析失败", "missing path= or session="),
            "500": gerberError("工艺包无板会话、与 out 同传、板框或叠层异常、孔型不支持，或导出失败", "下单只支持当前板会话"),
          },
        },
      },
      "/api/pcb/png": {
        get: {
          tags: ["pcb"],
          summary: "导出 PNG（GET）",
          description:
            "工程 → libgerbv → PNG。传绝对路径 `out` 时服务端写盘并返回 JSON；否则返回 image/png。" +
            "选层用 **layer**（`layer_stack.layer_name`，否则 `logical_layer_name`），不用 layer_id。" +
            "支持 scale（放大倍率，默认 10：相对 800px 画布放大 10 倍）、dpi、区域（mm）、layer / layers。",
          parameters: [
            { name: "session", in: "query", schema: { type: "string" } },
            {
              name: "path",
              in: "query",
              schema: { type: "string" },
              example: sample,
            },
            {
              name: "out",
              in: "query",
              schema: { type: "string" },
              description: "落盘绝对路径（.png）",
              example: "/tmp/board.png",
            },
            {
              name: "scale",
              in: "query",
              schema: { type: "number", default: 10 },
              description:
                "放大倍率，默认 10（未设 dpi/width 时 width≈800×scale）",
              example: 10,
            },
            {
              name: "dpi",
              in: "query",
              schema: { type: "number" },
              description: "显式 DPI；若设置则覆盖 scale",
              example: 1500,
            },
            {
              name: "layer",
              in: "query",
              schema: { type: "string" },
              description: "单层名，如 Conductor1 / Top",
              example: "Conductor1",
            },
            {
              name: "layers",
              in: "query",
              schema: { type: "string" },
              description: "逗号分隔多层名",
              example: "Conductor1,Silkscreen Top",
            },
            {
              name: "background",
              in: "query",
              schema: { type: "string" },
              example: "#0b132b",
            },
            {
              name: "regionX",
              in: "query",
              schema: { type: "number" },
              description: "裁剪区左下 x（mm）",
            },
            { name: "regionY", in: "query", schema: { type: "number" } },
            { name: "regionWidth", in: "query", schema: { type: "number" } },
            { name: "regionHeight", in: "query", schema: { type: "number" } },
          ],
          responses: {
            "200": {
              description: "有 out → JSON；无 out → PNG 二进制",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      path: { type: "string" },
                      bytes: { type: "integer" },
                      layers: {
                        type: "array",
                        items: { type: "string" },
                      },
                    },
                  },
                },
                "image/png": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "400": { description: "缺参数 / 无效路径" },
            "500": { description: "导出失败" },
          },
        },
        post: {
          tags: ["pcb"],
          summary: "导出 PNG（POST）",
          description:
            "同 GET；body 用 `layer` / `layers[].layer` 选层（非 layer_id）。" +
            "有 `out` 时服务端写盘。区域为 mm。",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    path: { type: "string", example: sample },
                    out: {
                      type: "string",
                      description: "落盘绝对路径（.png）",
                      example: "/tmp/multi.png",
                    },
                    scale: {
                      type: "number",
                      default: 10,
                      description:
                        "放大倍率，默认 10；未设 dpi/width 时 width≈800×scale（约放大 10 倍）",
                      example: 10,
                    },
                    dpi: {
                      type: "number",
                      description: "显式 DPI（覆盖 scale）",
                      example: 1500,
                    },
                    width: { type: "integer" },
                    height: { type: "integer" },
                    padding: { type: "integer", example: 16 },
                    background: { type: "string", example: "#0b132b" },
                    region: {
                      type: "object",
                      description: "mm；minX..maxY 或 x,y,width,height",
                      properties: {
                        minX: { type: "number" },
                        minY: { type: "number" },
                        maxX: { type: "number" },
                        maxY: { type: "number" },
                        x: { type: "number" },
                        y: { type: "number" },
                        width: { type: "number" },
                        height: { type: "number" },
                      },
                    },
                    layer: {
                      type: "string",
                      description: "单层名快捷字段",
                      example: "Conductor1",
                    },
                    layers: {
                      type: "array",
                      description:
                        "层列表：对象 `{layer,color,zIndex}` 或层名字符串",
                      items: {
                        oneOf: [
                          {
                            type: "string",
                            example: "Conductor1",
                          },
                          {
                            type: "object",
                            properties: {
                              layer: {
                                type: "string",
                                example: "Conductor1",
                                description:
                                  "层名（layer_stack.layer_name 或 logical_layer_name）",
                              },
                              kind: {
                                type: "string",
                                enum: [
                                  "copper",
                                  "silk",
                                  "outline",
                                  "mask",
                                  "other",
                                ],
                              },
                              color: { type: "string", example: "#d4b21a" },
                              zIndex: { type: "integer", example: 10 },
                            },
                            required: ["layer"],
                          },
                        ],
                      },
                    },
                  },
                },
                examples: {
                  multi: {
                    summary: "多层写盘（按 layer 名，scale=10）",
                    value: {
                      path: sample,
                      out: "/tmp/multi.png",
                      scale: 10,
                      background: "#0b132b",
                      region: { x: 0, y: -40, width: 60, height: 40 },
                      layers: [
                        {
                          layer: "Conductor1",
                          color: "#d4b21a",
                          zIndex: 5,
                        },
                        {
                          layer: "Silkscreen Top",
                          color: "#f5f5f5",
                          zIndex: 20,
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "有 out → JSON；无 out → PNG",
              content: {
                "application/json": { schema: { type: "object" } },
                "image/png": {
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            "400": { description: "缺参数 / 无效路径" },
            "500": { description: "导出失败" },
          },
        },
      },
      ...boardObjectPaths,
      ...specctraPaths,
      ...copperPaths,
      "/api/pcb/track": {
        post: {
          tags: ["pcb"],
          summary: "增加走线（.hqpcbx）",
          description:
            "在会话板文件中追加一条 trace_path + 若干 trace_segment（45° 角锁）。" +
            "多段折线传 `points:[[x,y],...]`（≥2 点）；单段仍可用 x1,y1,x2,y2。单位 mm。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    points: {
                      type: "array",
                      description: "折线顶点 mm，长度≥2；优先于 x1..y2",
                      items: {
                        type: "array",
                        items: { type: "number" },
                        minItems: 2,
                        maxItems: 2,
                      },
                    },
                    x1: { type: "number" },
                    y1: { type: "number" },
                    x2: { type: "number" },
                    y2: { type: "number" },
                    width: { type: "number", example: 0.25 },
                    layer: { type: "integer", example: 0 },
                    net: { type: "string", example: "GND" },
                    netId: { oneOf: [{ type: "string" }, { type: "integer" }], example: 1 },
                    vias: {
                      type: "array",
                      description: "随该走线同事务写入的同网络过孔列表；任一失败整笔回滚",
                      items: {
                        type: "object",
                        required: ["x", "y"],
                        properties: {
                          x: { type: "number" },
                          y: { type: "number" },
                          padstackId: { type: "string" },
                          padstack: { type: "string" },
                          netId: { oneOf: [{ type: "string" }, { type: "integer" }] },
                          net: { type: "string" },
                        },
                      },
                    },
                  },
                },
                examples: {
                  sample_polyline: {
                    summary: "多段折线（H+45°+V）",
                    value: {
                      session: "demo",
                      points: [
                        [5, -5],
                        [20, -5],
                        [28, -13],
                        [28, -25],
                      ],
                      width: 0.25,
                      layer: 0,
                      net: "GND",
                      netId: 1,
                    },
                  },
                  sample_h_line: {
                    summary: "单段水平走线",
                    value: {
                      session: "demo",
                      x1: 5,
                      y1: -5,
                      x2: 25,
                      y2: -5,
                      width: 0.25,
                      layer: 0,
                      net: "GND",
                      netId: 1,
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已追加并写盘" },
            "400": { description: "参数、角度、网络或过孔参数无效" },
            "403": { description: "会话只读、DesignReadOnly 或非 .hqpcbx 文件" },
            "404": { description: "未知会话或板文件" },
            "409": { description: "板内状态冲突" },
            "500": { description: "内部或文件 I/O 错误" },
          },
        },
      },
      "/api/pcb/create": {
        post: {
          tags: ["pcb"],
          summary: "新建 .hqpcbx 工程",
          description:
            "写出工程文本并按 orm/generated/HQPCBLite_Table_Initialization.sql 建表、导入、建立 RTree。" +
            "默认文件名 hqpcb_demo.hqpcbx，默认目录为用户目录下的 hqpcbprojects。" +
            "会话指向该文件，之后 POST /api/pcb/save 写回同一文件。" +
            "网表和封装路径可以暂不存在，文件在但还不是 .vnt 时也只记录路径。" +
            "同名工程已存在且 overwrite 不为 true 时沿用该文件，并按本次路径加载。" +
            "readonly 默认 false，响应和 session.readonly 都是 false，viewUrl 带 readonly=0。只有明确传 true 才只读。" +
            "成功 message 为「新建工程文件成功」。",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    name: { type: "string", default: "hqpcb_demo.hqpcbx", description: "工程文件名，须以 .hqpcbx 结尾" },
                    directory: { type: "string", description: "存储目录。默认 <用户目录>/hqpcbprojects。亦接受 dir" },
                    path: { type: "string", description: "完整 .hqpcbx 路径；若不是该后缀则当作存储目录" },
                    layerCount: { type: "integer", minimum: 2, maximum: 999, default: 2, description: "铜层数" },
                    unit: { type: "string", enum: ["mm", "mil", "inch", "micron", "cm"], default: "mm" },
                    netlist: { type: "string", description: "HQPCB .vnt 路径。文件不存在或还不是 .vnt 时只记录，已是 .vnt 时导入" },
                    stackComponents: { type: "boolean", default: true, description: "导入后是否把器件堆在同一点" },
                    footprintLibraries: {
                      type: "array",
                      description: "封装库。字符串，或 { path, enable }。目录不存在时只记录",
                      items: {
                        oneOf: [
                          { type: "string" },
                          {
                            type: "object",
                            properties: {
                              path: { type: "string" },
                              enable: { type: "boolean", default: true },
                            },
                            required: ["path"],
                          },
                        ],
                      },
                    },
                    overwrite: { type: "boolean", default: false, description: "默认 false：同名工程已存在时沿用并加载本次路径。true 时整文件重写" },
                    readonly: { type: "boolean", default: false, description: "会话是否只读。默认 false，可写" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已创建或沿用已有工程。path 为工程文件，session.board 与 path 相同。readonly 默认 false。netlistLoaded 表示网表是否已导入" },
            "400": { description: "层数、单位或文件名不合法" },
            "405": { description: "仅 POST" },
          },
        },
      },
      "/api/pcb/library/categories": {
        get: {
          tags: ["pcb"],
          operationId: "list_library_categories",
          summary: "查询芯灵在线器件库分类树",
          description:
            "代理芯灵 Open API 获取器件类目树（cateId/cateName/cateDisplayName/parentId/level），可用于 /api/pcb/library/search 的 cateId 过滤。",
          responses: {
            "200": {
              description: "分类树列表",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean", enum: [true] },
                      count: { type: "integer" },
                      categories: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            cateId: { type: "integer" },
                            cateName: { type: "string" },
                            cateDisplayName: { type: "string" },
                            parentId: { type: "integer" },
                            level: { type: "integer" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            "405": { description: "仅 GET" },
            "503": { description: "芯灵 Open API 不可用或请求超时" },
          },
        },
      },
      "/api/pcb/library/search": {
        get: {
          tags: ["pcb"],
          operationId: "search_library_parts",
          summary: "分页检索芯灵在线器件与封装（GET）",
          description:
            "按关键词（desc）与可选分类/分页参数检索芯灵在线元器件库。返回的 strHtml、mpn、manufacturerId 可继续传给 /api/pcb/library/detail 或 POST /api/pcb/components。",
          parameters: [
            { name: "desc", in: "query", required: true, schema: { type: "string" }, example: "STM32F103C8T6", description: "检索关键词/型号（必填）" },
            { name: "cateId", in: "query", schema: { type: "integer" }, description: "分类 ID（来自 /api/pcb/library/categories）" },
            { name: "pageNum", in: "query", schema: { type: "integer", minimum: 1, default: 1 }, description: "页码（>=1）" },
            { name: "pageSize", in: "query", schema: { type: "integer", minimum: 1, maximum: 50, default: 10 }, description: "每页条数（1–50，默认 10）" },
          ],
          responses: {
            "200": {
              description: "分页器件检索结果",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean", enum: [true] },
                      total: { type: "integer" },
                      pages: { type: "integer" },
                      pageNum: { type: "integer" },
                      pageSize: { type: "integer" },
                      records: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            mpn: { type: "string" },
                            value: { type: "string" },
                            manufacturer: { type: "string" },
                            manufacturerId: { type: "string" },
                            category: { type: "string" },
                            categoryId: { type: "string" },
                            package: { type: "string" },
                            description: { type: "string" },
                            image: { type: "string" },
                            sku: { type: "string" },
                            datasheet: { type: "string" },
                            footprintFileUrl: { type: "string" },
                            footprintName: { type: "string" },
                            strHtml: { type: "string" },
                            attrs: { type: "array", items: { type: "object" } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            "400": { description: "缺少必填 desc 参数" },
            "405": { description: "仅 GET/POST" },
            "503": { description: "芯灵 Open API 不可用或请求超时" },
          },
        },
        post: {
          tags: ["pcb"],
          operationId: "search_library_parts_post",
          summary: "分页检索芯灵在线器件与封装（POST）",
          description:
            "同 GET /api/pcb/library/search，支持额外传入品牌筛选数组 mfgList。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["desc"],
                  properties: {
                    desc: { type: "string", description: "检索关键词/型号（必填）" },
                    cateId: { type: "integer", description: "分类 ID" },
                    pageNum: { type: "integer", minimum: 1, default: 1, description: "页码（>=1）" },
                    pageSize: { type: "integer", minimum: 1, maximum: 50, default: 10, description: "每页条数（1–50，默认 10）" },
                    mfgList: { type: "array", items: { type: "string" }, description: "可选品牌/制造商名称过滤列表" },
                  },
                },
                example: { desc: "STM32F103C8T6", pageNum: 1, pageSize: 10 },
              },
            },
          },
          responses: {
            "200": { description: "分页器件检索结果（含 total/pages/pageNum/pageSize/records）" },
            "400": { description: "缺少必填 desc 参数" },
            "405": { description: "仅 GET/POST" },
            "503": { description: "芯灵 Open API 不可用或请求超时" },
          },
        },
      },
      "/api/pcb/library/detail": {
        get: {
          tags: ["pcb"],
          operationId: "get_library_part_detail",
          summary: "查询芯灵器件详情与 CAD/3D STEP 资产链接（GET）",
          description:
            "支持三种查询方式（三选一）：① strHtml（推荐，由 search 返回）；② manufacturer_id（或 manufacturerId）+ mpn；③ mfgMpnCode。返回标准化的 part.cad（含 footprintUrl / symbolUrl / stepUrl）。",
          parameters: [
            { name: "strHtml", in: "query", schema: { type: "string" }, example: "810198295", description: "器件详情标识（推荐，三选一）" },
            { name: "manufacturer_id", in: "query", schema: { type: "string" }, description: "制造商 ID（须与 mpn 配对）" },
            { name: "manufacturerId", in: "query", schema: { type: "string" }, description: "manufacturer_id 的驼峰别名" },
            { name: "mpn", in: "query", schema: { type: "string" }, description: "制造商料号（须与 manufacturer_id 配对）" },
            { name: "mfgMpnCode", in: "query", schema: { type: "string" }, description: "厂商料号组合编码（三选一）" },
          ],
          responses: {
            "200": {
              description: "器件详情及标准化 CAD 资源链接",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean", enum: [true] },
                      part: {
                        type: "object",
                        properties: {
                          leaderPartId: { type: "string" },
                          mfgId: { type: "string" },
                          mfg: { type: "string" },
                          mpn: { type: "string" },
                          description: { type: "string" },
                          datasheet: { type: "string" },
                          image: { type: "string" },
                          lifecycle: { type: "string" },
                          strHtml: { type: "string" },
                          cad: {
                            type: "object",
                            properties: {
                              footprintUrl: { type: "string" },
                              footprintName: { type: "string" },
                              symbolUrl: { type: "string" },
                              symbolName: { type: "string" },
                              stepUrl: { type: "string" },
                              stepName: { type: "string" },
                            },
                          },
                          cadUrlList: { type: "array", items: { type: "object" } },
                        },
                      },
                    },
                  },
                },
              },
            },
            "400": { description: "未提供 strHtml、mfgMpnCode 或 (manufacturer_id + mpn)" },
            "404": { description: "未找到对应器件详情" },
            "405": { description: "仅 GET/POST" },
            "503": { description: "芯灵 Open API 不可用或请求超时" },
          },
        },
        post: {
          tags: ["pcb"],
          operationId: "get_library_part_detail_post",
          summary: "查询芯灵器件详情与 CAD/3D STEP 资产链接（POST）",
          description:
            "同 GET /api/pcb/library/detail，使用 JSON 请求体提交查询参数。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    strHtml: { type: "string", description: "器件详情标识（推荐，三选一）" },
                    manufacturer_id: { type: "string", description: "制造商 ID（须与 mpn 配对）" },
                    manufacturerId: { type: "string", description: "manufacturer_id 的驼峰别名" },
                    mpn: { type: "string", description: "制造商料号（须与 manufacturer_id 配对）" },
                    mfgMpnCode: { type: "string", description: "厂商料号组合编码（三选一）" },
                  },
                },
                example: { strHtml: "810198295" },
              },
            },
          },
          responses: {
            "200": { description: "器件详情及标准化 CAD 资源链接（part.cad）" },
            "400": { description: "未提供 strHtml、mfgMpnCode 或 (manufacturer_id + mpn)" },
            "404": { description: "未找到对应器件详情" },
            "405": { description: "仅 GET/POST" },
            "503": { description: "芯灵 Open API 不可用或请求超时" },
          },
        },
      },
      "/api/pcb/load": {
        post: {
          tags: ["pcb"],
          summary: "加载网表和封装",
          description:
            "按工程中已记录的路径，或本次提交的 netlist / footprintLibraries，加载已经存在的网表和封装。" +
            "路径还不存在，或文件还不是 .vnt 时，只更新记录，不清除已导入的数据。结果写回同一 .hqpcbx 并重建 RTree。" +
            "加载到数据时 message 为「已加载工程数据」；路径仍不可用时为「路径尚未就绪，未加载网表或封装。」。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string", description: "新建或打开后的会话。与 path 二选一" },
                    path: { type: "string", description: "工程 .hqpcbx 绝对路径（亦接受 board）" },
                    netlist: { type: "string", description: "新的 HQPCB .vnt 路径。省略则沿用工程里记录的路径。还不是 .vnt 时只记录" },
                    stackComponents: { type: "boolean", description: "本次导入是否把器件堆在同一点" },
                    footprintLibraries: {
                      type: "array",
                      description: "新的封装库列表。省略则沿用工程里记录的库",
                      items: {
                        oneOf: [
                          { type: "string" },
                          {
                            type: "object",
                            properties: {
                              path: { type: "string" },
                              enable: { type: "boolean", default: true },
                            },
                            required: ["path"],
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已写回同一工程文件。libraries 标出每个库是否存在、是否已扫描" },
            "400": { description: "没有会话或路径，或工程文件打不开" },
            "405": { description: "仅 POST" },
          },
        },
      },
      "/api/pcb/open": {
        post: {
          tags: ["pcb"],
          summary: "打开 .hqpcbx 工程文本",
          description:
            "校验工程完整性。不完整时 message 为「工程数据损坏，不能打开。」。" +
            "完整时按 project_meta.dict_version 执行 orm/generated/HQPCBLite_Table_Initialization.sql，" +
            "导入工程表并建立 RTree。成功 message 为「打开工程文件成功」，否则「打开工程文件失败。」。" +
            "readonly 默认 false，响应和 session.readonly 都是 false，viewUrl 带 readonly=0。只有明确传 true 才只读。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    path: { type: "string", description: "绝对路径 .hqpcbx（亦接受 board）" },
                    board: { type: "string" },
                    name: { type: "string", description: "上传文件名，与 text 一起使用" },
                    text: { type: "string", description: ".hqpcbx 全文" },
                    readonly: { type: "boolean", default: false, description: "会话是否只读。默认 false，可写" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "message 为打开结果；成功时含 session.viewUrl，readonly 默认 false" },
            "400": { description: "请求体不是 JSON" },
            "405": { description: "仅 POST" },
          },
        },
      },
      "/api/pcb/import/altium": {
        post: {
          tags: ["pcb"],
          summary: "导入 Altium 二进制 PcbDoc → hqpcbx 并打开会话",
          description:
            "独立解析 OLE/CFB `.PcbDoc`（对齐 V5 BuiltinAltiumImport 扫描写库语义），写出 `.hqpcbx`，创建会话并返回 session（含 viewUrl）。不调用 V5 CLI。ASCII PcbDoc 暂不支持。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["pcbdoc", "hqpcbx"],
                  properties: {
                    pcbdoc: {
                      type: "string",
                      description: "绝对路径 .PcbDoc（亦接受 pcb / altium / source）",
                    },
                    hqpcbx: {
                      type: "string",
                      description: "输出绝对路径 .hqpcbx（亦接受 board / path / output）",
                    },
                    overwrite: { type: "boolean", default: true },
                    readonly: { type: "boolean", default: false },
                    id: { type: "string", description: "可选固定会话 id" },
                    sessionId: { type: "string" },
                  },
                },
                examples: {
                  import_ad001: {
                    summary: "导入 AD001",
                    value: {
                      pcbdoc:
                        "/abs/temp-samples/Altium_400plus/AD001/Board.PcbDoc",
                      hqpcbx: "/abs/out/AD001.hqpcbx",
                      overwrite: true,
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "已转换并创建会话",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      session: sessionSchema,
                      stats: { type: "object", additionalProperties: true },
                    },
                  },
                },
              },
            },
            "400": { description: "路径或解析失败" },
            "503": { description: "sessions disabled" },
          },
        },
      },
      "/api/pcb/import/allegro": {
        post: {
          tags: ["pcb"],
          summary: "导入 Allegro .brd → hqpcbx 并打开会话",
          description:
            "独立解析 Allegro `.brd`（Native16：层、网络、焊盘含 FreePoly、走线含 ETCH LINE、过孔），写出 `.hqpcbx` 并创建会话。不调用 HQPCB_CLI。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["brd", "hqpcbx"],
                  properties: {
                    brd: {
                      type: "string",
                      description: "绝对路径 .brd（亦接受 allegro / source / pcb）",
                    },
                    hqpcbx: {
                      type: "string",
                      description: "输出绝对路径 .hqpcbx（亦接受 board / path / output）",
                    },
                    overwrite: { type: "boolean", default: true },
                    readonly: { type: "boolean", default: false },
                    id: { type: "string" },
                    sessionId: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "已转换并创建会话" },
            "400": { description: "路径或解析失败" },
            "503": { description: "sessions disabled" },
          },
        },
      },
      "/api/pcb/import/kicad": {
        post: {
          tags: ["pcb"],
          summary: "导入 KiCad PCB → hqpcbx 并打开会话",
          description:
            "独立解析 `.kicad_pcb`（同目录 `.kicad_pro` 自动合并），写出 `.hqpcbx`，创建会话并返回 session（含 viewUrl）。不调用 V5 CLI。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["kicad", "hqpcbx"],
                  properties: {
                    kicad: {
                      type: "string",
                      description: "绝对路径 .kicad_pcb（亦接受 kicad_pcb / source）",
                    },
                    hqpcbx: {
                      type: "string",
                      description: "输出绝对路径 .hqpcbx（亦接受 board / path / output）",
                    },
                    overwrite: { type: "boolean", default: true },
                    readonly: { type: "boolean", default: false },
                    id: { type: "string", description: "可选固定会话 id" },
                    sessionId: { type: "string" },
                  },
                },
                examples: {
                  import_sample: {
                    summary: "导入样例板",
                    value: {
                      kicad: "/abs/Samples/Boards/src/01_tracks_vias.kicad_pcb",
                      hqpcbx: "/abs/out/01_tracks_vias.hqpcbx",
                      overwrite: true,
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "已转换并创建会话",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      session: sessionSchema,
                      stats: { type: "object", additionalProperties: true },
                    },
                  },
                },
              },
            },
            "400": { description: "路径或解析失败" },
            "503": { description: "sessions disabled" },
          },
        },
      },
      "/api/sch/save": {
        post: {
          tags: ["sch"],
          summary: "保存 / 另存 HQSch",
          description:
            "显式保存当前会话的 `.HQSch`。编辑只更新内存，关闭前按需保存；无 `path` 时保存到当前路径，" +
            "有 `path` 时另存并切换会话板路径。亦支持 `/api/session/{id}/save`（kind=sch）。" +
            "`exportOnly` 只返回全文；`returnText` 成功响应带全文。",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session"],
                  properties: {
                    session: { type: "string" },
                    path: {
                      type: "string",
                      description: "另存绝对路径 .HQSch；省略则保存到会话当前路径",
                    },
                    returnText: {
                      type: "boolean",
                      description: "为 true 时成功响应带 .HQSch 全文",
                    },
                    exportOnly: {
                      type: "boolean",
                      description: "为 true 时只返回全文，不写盘",
                    },
                  },
                },
                examples: {
                  save_current: {
                    summary: "保存到当前路径",
                    value: { session: "SID" },
                  },
                  save_as: {
                    summary: "另存并切换会话",
                    value: {
                      session: "SID",
                      path: "/abs/out/copy.HQSch",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已保存。returnText 或 exportOnly 时含 text" },
            "400": { description: "失败" },
            "403": {
              description:
                "源文件只读。含 readonly、message、suggestedName、text，不覆盖源文件",
            },
            "409": { description: "会话状态冲突" },
          },
        },
      },
      "/api/sch/new": {
        post: {
          tags: ["sch"],
          summary: "新建空白 HQSch 并打开会话",
          description:
            "写出 version-4 空白 `.HQSch`（默认 SCHEMATIC1 / PAGE1，纸张 B），创建会话并返回 `session`（含 viewUrl）。" +
            "亦接受别名 `POST /api/sch/create`。对齐 yuanlitu「新建原理图 / NewDesign」。",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    path: {
                      type: "string",
                      description: "输出绝对路径 .HQSch（亦接受 hqsch / board / output）；省略则写入临时目录",
                    },
                    hqsch: { type: "string" },
                    board: { type: "string" },
                    output: { type: "string" },
                    name: {
                      type: "string",
                      description: "未给 path 时的文件名，默认 untitled.HQSch",
                    },
                    overwrite: {
                      type: "boolean",
                      default: false,
                      description: "已存在时是否覆盖（默认 false）",
                    },
                    schematic: {
                      type: "string",
                      default: "SCHEMATIC1",
                      description: "原理图名",
                    },
                    page: { type: "string", default: "PAGE1", description: "页名" },
                    paper: {
                      type: "string",
                      default: "B",
                      description: "页框：A–E（英制）或 A4–A0（公制）",
                    },
                    readonly: { type: "boolean", default: false },
                    id: { type: "string", description: "可选固定会话 id" },
                    sessionId: { type: "string" },
                  },
                },
                examples: {
                  new_b: {
                    summary: "新建空白 B 页原理图",
                    value: {
                      path: "/abs/out/untitled.HQSch",
                      paper: "B",
                      overwrite: true,
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "已写出 .HQSch 并打开会话",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      hqsch: { type: "string" },
                      schematic: { type: "string" },
                      page: { type: "string" },
                      paper: { type: "string" },
                      bytes: { type: "integer" },
                      session: sessionSchema,
                    },
                  },
                },
              },
            },
            "400": { description: "路径或参数失败" },
            "503": { description: "sessions disabled" },
          },
        },
      },
      "/api/sch/import/kicad": {
        post: {
          tags: ["sch"],
          summary: "导入 KiCad 原理图 → hqsch",
          description:
            "解析 `.kicad_sch` 及 Sheetfile 子页，写出 version-4 `.hqsch`。导线按端点合并后，用层次端口、离页、电源/全局标签、网络标签的优先级写回每段 wire 的 nm。不调用 V5 CLI。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["kicad", "hqsch"],
                  properties: {
                    kicad: {
                      type: "string",
                      description: "绝对路径 .kicad_sch（亦接受 kicad_sch / source）",
                    },
                    hqsch: {
                      type: "string",
                      description: "输出绝对路径 .hqsch（亦接受 output / path）",
                    },
                    overwrite: { type: "boolean", default: true },
                  },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "已写出 .hqsch",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      hqsch: { type: "string" },
                      stats: { type: "object", additionalProperties: true },
                    },
                  },
                },
              },
            },
            "400": { description: "路径或解析失败" },
          },
        },
      },
      "/api/sch/import/altium": {
        post: {
          tags: ["sch"],
          summary: "导入 Altium 原理图（.SchDoc / .PrjPcb）→ hqsch",
          description:
            "解析 Altium Designer `.SchDoc`（二进制 OLE/CFB 或 ASCII）或 `.PrjPcb` 工程，递归加载层次子页（含 `Managed/Sheets/<GUID>/`），写出 version-4 `.hqsch`。导入元件、导线、总线、连接符和层次图块，显示 Signal Harness 和图框。默认创建 schview 会话。传 `session:false` 只转换。缺页和跳过的图片见 `stats`。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                example: { schdoc: "/abs/Project.PrjPcb", hqsch: "/abs/out/Project.HQSch", overwrite: false },
                schema: {
                  type: "object",
                  allOf: [
                    { anyOf: ["schdoc", "prjpcb", "altium", "source"].map((key) => ({ required: [key] })) },
                    { anyOf: ["hqsch", "output", "path"].map((key) => ({ required: [key] })) },
                  ],
                  properties: {
                    schdoc: {
                      type: "string",
                      description: "服务端 `.SchDoc` 或 `.PrjPcb` 路径",
                    },
                    prjpcb: { type: "string", description: "输入路径，`schdoc` 的别名" },
                    altium: { type: "string", description: "输入路径，`schdoc` 的别名" },
                    source: { type: "string", description: "输入路径，`schdoc` 的别名" },
                    hqsch: {
                      type: "string",
                      description: "服务端 `.hqsch` 输出路径",
                    },
                    output: { type: "string", description: "输出路径，`hqsch` 的别名" },
                    path: { type: "string", description: "输出路径，`hqsch` 的别名" },
                    overwrite: { type: "boolean", default: true },
                    session: {
                      type: "boolean",
                      default: true,
                      description: "是否创建 schview 会话",
                    },
                    readonly: { type: "boolean" },
                    id: { type: "string", description: "可选会话 ID" },
                    sessionId: { type: "string", description: "会话 ID，`id` 的别名" },
                  },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "已写出 .hqsch（并按需创建会话）",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      hqsch: { type: "string" },
                      stats: {
                        type: "object",
                        description:
                          "schematics / pages / parts / wires / buses / namedNets / skippedImages / missingSheets / notes",
                        additionalProperties: true,
                      },
                      session: { type: "object", additionalProperties: true },
                    },
                  },
                },
              },
            },
            "400": { description: "路径或解析失败" },
            "405": { description: "仅支持 POST" },
          },
        },
      },
      "/api/sch/lib/import/kicad": {
        post: {
          tags: ["sch"],
          summary: "导入 KiCad 符号库 → HQSchLib",
          description:
            "解析 `.kicad_sym` 整库。普通符号写成一个 package，多 unit 放在同一 package 的 cell（`名称-1`、`名称-2`），unit 0 的图形和电源脚复制到每个 cell。power 符号写成 global。管脚号和 Value / Part Reference 按符号外框偏移，对齐 HQ 自己的库转换。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["kicad", "hqschlib"],
                  properties: {
                    kicad: {
                      type: "string",
                      description: "绝对路径 .kicad_sym（亦接受 kicad_sym / source）",
                    },
                    hqschlib: {
                      type: "string",
                      description: "输出绝对路径 .HQSchLib（亦接受 output / path）",
                    },
                    overwrite: { type: "boolean", default: true },
                  },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "已写出 .HQSchLib",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      hqschlib: { type: "string" },
                      stats: { type: "object", additionalProperties: true },
                    },
                  },
                },
              },
            },
            "400": { description: "路径或解析失败" },
          },
        },
      },
      "/api/pcb/save": {
        post: {
          tags: ["pcb"],
          summary: "保存工程（.hqpcbx）",
          description:
            "将当前工程写入 .hqpcbx。给出 directory 和 name 即可保存；目录不存在时会创建。name 可不带 .hqpcbx 后缀。" +
            "session 省略或为试调用占位值 string 时使用当前工程。没有打开的工程时返回「没有打开的工程，不能保存。」。" +
            "写回原文件时 message 为「已保存 文件名」，写到新文件时为「已另存为 文件名」。" +
            "同一路径覆盖源文件；源文件只读时不覆盖，并提示可以另存为 *_另存.hqpcbx。exportOnly 只返回全文、不写盘。path 仍可传完整文件路径。returnText 为 true 时响应带全文。",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string", description: "要保存的工程。省略，或试调用占位值 string，都使用当前工程。没有打开的工程时失败" },
                    directory: { type: "string", description: "保存目录。亦接受 dir。与 name 一起使用", example: "C:/hqpcbprojects" },
                    name: { type: "string", description: "工程文件名。不以 .hqpcbx 结尾时自动补上", example: "hqpcb_demo.hqpcbx" },
                    path: { type: "string", description: "完整 .hqpcbx 路径，或与 name 配合时的保存目录" },
                    returnText: { type: "boolean", description: "为 true 时成功响应带 .hqpcbx 全文" },
                    exportOnly: { type: "boolean", description: "为 true 时只返回全文，不写盘、不丢弃未保存编辑" },
                  },
                  example: {
                    directory: "C:/hqpcbprojects",
                    name: "hqpcb_demo.hqpcbx",
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已保存。message 为「已保存 文件名」或「已另存为 文件名」。returnText 或 exportOnly 时含 text" },
            "400": { description: "没有打开的工程，或文件名不合法" },
            "403": { description: "源文件只读。含 readonly、message、suggestedName、text，不覆盖源文件" },
            "409": { description: "磁盘原件已改动，或另存目标存在未保存编辑" },
          },
        },
      },
      "/api/pcb/notify": {
        post: {
          tags: ["pcb"],
          summary: "推送 scene.reload / patch",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    reload: { type: "string", example: "manual" },
                  },
                },
                examples: {
                  reload_all_basics: {
                    summary: "触发 reload",
                    value: { reload: "manual" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "已广播" },
          },
        },
      },
      "/api/pcb/shutdown": {
        post: {
          tags: ["pcb"],
          summary: "关闭 lite 进程",
          responses: {
            "200": { description: "即将停止" },
          },
        },
      },
      "/api/plugins": {
        get: {
          tags: ["plugins"],
          summary: "插件清单",
          responses: {
            "200": {
              description: "插件列表",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      plugins: { type: "array", items: { type: "object" } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/api/plugins/{id}/{file}": {
        get: {
          tags: ["plugins"],
          summary: "插件静态文件",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
            {
              name: "file",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "文件内容" },
            "404": { description: "不存在" },
          },
        },
      },
      "/api/plugin/host": {
        post: {
          tags: ["host"],
          summary: "兑现 Guest host op（本机独立）",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["op"],
                  properties: {
                    op: {
                      type: "string",
                      description: "如 project_path / execute_cmdlet",
                    },
                    args: { type: "object" },
                  },
                },
                examples: {
                  ping: {
                    summary: "ping",
                    value: { op: "execute_cmdlet", args: { line: "ping" } },
                  },
                  project_path_sample: {
                    summary: "project_path → 04_all_basics",
                    value: { op: "project_path", args: { path: sample } },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "结果",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      result: { type: "string" },
                      error: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/api/plugin/host/pull": {
        get: {
          tags: ["host"],
          summary: "拉取挂起的 host 任务（可选桥）",
          parameters: [
            {
              name: "wait",
              in: "query",
              schema: { type: "integer", maximum: 25000 },
            },
          ],
          responses: {
            "200": { description: "任务或 empty" },
          },
        },
      },
      "/api/plugin/host/reply": {
        post: {
          tags: ["host"],
          summary: "回复 host 任务",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    ok: { type: "boolean" },
                    result: { type: "string" },
                    error: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "是否完成" },
          },
        },
      },
      "/openapi.json": {
        get: {
          tags: ["docs"],
          summary: "本 OpenAPI 文档",
          responses: {
            "200": {
              description: "OpenAPI 3 JSON",
              content: {
                "application/json": { schema: { type: "object" } },
              },
            },
          },
        },
      },
      "/swagger": {
        get: {
          tags: ["docs"],
          summary: "Swagger UI 页面",
          responses: {
            "200": {
              description: "HTML",
              content: {
                "text/html": { schema: { type: "string" } },
              },
            },
          },
        },
      },
      "/pcbview": {
        get: {
          tags: ["meta"],
          summary: "lite 自有 PCB 查看器",
          description:
            "可用样例板 path 直接打开（或先 POST /api/session 再用 session=）。前端位于 lite/web / pcbview。",
          parameters: [
            {
              name: "session",
              in: "query",
              schema: { type: "string" },
            },
            {
              name: "path",
              in: "query",
              schema: { type: "string" },
              example: sample,
            },
            {
              name: "readonly",
              in: "query",
              schema: { type: "string", enum: ["0", "1"] },
              example: "0",
            },
          ],
          responses: {
            "200": { description: "HTML" },
          },
        },
      },
      "/schview": {
        get: {
          tags: ["sch"],
          summary: "lite HQSch 查看器",
          description:
            "Canvas 预览 SchPageDto。可用 `path=` 直开 `samples/music.HQSch`，或先 POST /api/session。",
          parameters: [
            {
              name: "session",
              in: "query",
              schema: { type: "string" },
            },
            {
              name: "path",
              in: "query",
              schema: { type: "string" },
              example: sampleSch,
            },
            {
              name: "readonly",
              in: "query",
              schema: { type: "string", enum: ["0", "1"] },
              example: "1",
            },
          ],
          responses: {
            "200": { description: "HTML" },
          },
        },
      },
    },
    "x-sample-board": sample,
    "x-sample-sch": sampleSch,
  };
}

export { buildOpenApi, sampleBoardPath, sampleSchPath };
