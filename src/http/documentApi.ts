import { buildOpenApi as buildBoardApi } from "./openapi";

/** 运行时 Swagger 和离线客户端都使用完整文档入口，共用 PCB/Sch 的会话结构。 */
export function buildOpenApi(opts: Parameters<typeof buildBoardApi>[0]) {
  const doc = buildBoardApi(opts);
  const paths = doc.paths;
  const create = paths["/api/session"].post;
  // 申请、列表和查询三处复用相同 schema，仅扩展一次类型枚举。
  const session = create.responses["201"].content["application/json"].schema.properties.session;
  session.properties.kind.enum.push("gerber");
  session.properties.board.description += " 或 Gerber 文件、目录、ZIP";
  session.properties.viewUrl.description += "，Gerber → /gerberview";
  create.requestBody.content["application/json"].schema.properties.board.description = session.properties.board.description;
  const sessionHtml = paths["/api/session/{id}/export/html"].post;
  sessionHtml.summary = "导出单一自包含 HTML（PCB、Sch 或 Gerber）";
  sessionHtml.description += "Gerber 会话嵌入独立 SVG 图层，保留图层显隐和缩放功能。";

  const parameters = ["session", "path"].map(name => ({ name, in: "query", schema: { type: "string" } }));
  const tags = ["gerber"];
  const responses = {
    "200": { description: "返回单文件 HTML，指定 out 时返回保存路径和图层数" },
    "400": { description: "输入无可预览图层或目标路径无效" },
    "404": { description: "会话或文件不存在" },
  };
  doc.tags.push({ name: "gerber", description: "只读光绘与钻孔预览" });
  // 独立描述制造文件参数，避免改变已有 PCB 的路径示例或响应。
  const html = { tags, summary: "导出 Gerber 单文件 HTML", responses };
  const properties = {
    session: { type: "string" }, path: { type: "string", description: "Gerber 文件、目录或 ZIP" },
    out: { type: "string" }, title: { type: "string" },
    theme: { type: "string", enum: ["light", "dark"] }, lang: { type: "string", enum: ["zh", "en"] },
  };
  Object.assign(paths, {
    "/api/gerber/preview": {
      get: { tags, summary: "读取光绘与钻孔图层", parameters,
        responses: { ...responses, "200": { description: "SVG 图层、毫米范围和解析提示" } } },
    },
    "/api/gerber/html": {
      get: { ...html, parameters: Object.entries(properties).map(([name, schema]) => ({ name, in: "query", schema })) },
      post: { ...html, requestBody: { content: { "application/json": { schema: { type: "object", properties } } } } },
    },
  });
  return doc;
}
