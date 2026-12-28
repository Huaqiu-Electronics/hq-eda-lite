/** Specctra 接口同时用于 Swagger、发布包和 Python 客户端。 */
const session = { type: "string", minLength: 1, description: "PCB 会话 ID" };
const path = { type: "string", description: "服务端 .hqpcbx 或 .hqpcb 工程路径" };
const out = { type: "string", description: "服务端 .dsn 输出路径，省略时直接下载" };
const json = (schema: object) => ({ "application/json": { schema } });
const errors = {
  "400": { description: "参数、板框、器件、SES 几何或导体层无效" },
  "404": { description: "会话或文件不存在" },
};
const dsn = {
  tags: ["pcb"], summary: "导出 Specctra DSN",
  description: "用 session 导出当前草稿或用 path 导出磁盘工程。按 PCB_V5 的双面模型导出板框、已放置器件、引脚和网络，不含已有布线。别名 /api/pcb/export/dsn。",
  responses: {
    "200": { description: "UTF-8 DSN 文件，指定 out 时返回写盘结果", content: {
      "text/plain": { schema: { type: "string" } },
      ...json({ type: "object", required: ["ok", "path", "bytes", "board"], properties: {
        ok: { type: "boolean" }, path: out, bytes: { type: "integer" }, board: path, session,
      } }),
    } },
    ...errors,
  },
};
const count = { type: "integer", minimum: 0 };
const file = { type: "string", description: "服务端 .ses 文件路径" };

// POST 支持 URL 中的会话，保持和走线编辑接口相同的调用方式。
export const specctraPaths = {
  "/api/pcb/dsn": {
    get: { ...dsn, operationId: "export_dsn",
      parameters: Object.entries({ session, path, out }).map(([name, schema]) => ({ name, in: "query", schema })) },
    post: { ...dsn, operationId: "export_dsn_post",
      requestBody: { content: json({ type: "object", properties: { session, path, out } }) } },
  },
  "/api/pcb/import/ses": {
    post: {
      tags: ["pcb"], operationId: "import_ses", summary: "向 PCB 会话追加 Specctra SES 走线与过孔",
      description: "可编辑 .hqpcbx 会话 ID 放在 JSON 或 query。读取 network_out，忽略 placement，同网端点换层自动补孔。整批可撤销，调用 /api/pcb/save 才落盘。未绑定的网络以 ID 0 写入，见 unboundNets。不会自动执行 DRC。",
      parameters: [{ name: "session", in: "query", schema: session }],
      requestBody: { required: true, content: json({
        type: "object", properties: { session, path: file, ses: file, text: { type: "string", description: "SES 全文" } },
        oneOf: [{ required: ["path"] }, { required: ["ses"] }, { required: ["text"] }],
        example: { session: "<id>", path: "/abs/board.ses" },
      }) },
      responses: {
        "200": { description: "已追加到草稿，viaCount 包含推断的过孔", content: json({
          type: "object", required: ["ok", "session", "board", "wireCount", "segmentCount", "viaCount", "inferredViaCount", "unboundNets"],
          properties: { ok: { type: "boolean" }, session, board: path, wireCount: count, segmentCount: count,
            viaCount: count, inferredViaCount: count, unboundNets: { type: "array", items: { type: "string" } } },
        }) },
        ...errors,
        "403": { description: "会话或工程只读，或不是 .hqpcbx" },
        "409": { description: "工程已切换或过孔定义冲突" },
      },
    },
  },
};
