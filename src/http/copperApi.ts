/** 多边形铺铜创建与重铺的 OpenAPI 合同；实现复用现有铜区 HTTP 路由。 */
const id = { type: "string", pattern: "^[1-9][0-9]*$", description: "十进制字符串 ID，禁止转成 JS number" };
const session = [{ name: "session", in: "query", required: true,
  description: "POST /api/session 或导入接口返回的可编辑 .hqpcbx 会话 ID", schema: { type: "string", minLength: 1 } }];
const width = { type: "number", minimum: 0, maximum: 2147.483647, description: "最小铜宽，单位 mm；重铺省略时使用各铜区既有设置" };
const corners = {
  minCopperSideMm: { type: "number", minimum: 0, maximum: 94.906265,
    description: "删除过小铜皮的等效正方形边长（mm），先换算为 DBU 再平方，0 关闭，留空保留原值" },
  smooth_mode: { type: "string", enum: ["none", "fillet", "chamfer"], description: "BASE 预平滑，重铺省略时沿用原设置" },
  smooth_radius_mm: { ...width, description: "圆角半径或倒角切距，启用预平滑时必须大于零（mm）" },
  sharp_radius_mm: { ...width, description: "普通铜锐角圆角半径（mm），0 关闭" },
  sharp_radius: { type: "integer", minimum: 0, maximum: 2147483647, description: "锐角半径（DBU），与毫米值二选一" },
};
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (description: string, schema: object) => ({ description, content: { "application/json": { schema } } });
const errors = {
  "400": json("参数无效：缺少会话、轮廓非法、重铺目标为空或多种目标混用", ref("CopperError")),
  "403": json("只读会话、只读工程或非 .hqpcbx 工程", ref("CopperError")),
  "404": json("会话、工程或铜区不存在", ref("CopperError")),
  "409": json("BASE/高优先级 ACTUAL 失效、规则或几何计算失败；批次失败不发布结果", ref("CopperError")),
  "500": json("内部或文件读取错误", ref("CopperError")),
  "503": json("WASM 初始化失败", ref("CopperError")),
};
const result = {
  type: "object", required: ["pourId", "geometryId", "fillState", "report"],
  properties: {
    pourId: id, geometryId: id, sourceRevision: { type: "integer" }, generation: { type: "integer" },
    fillState: { type: "integer", description: "2=Ready（允许结果为空），4=Suppressed" },
    islands: { type: "integer", minimum: 0 }, holes: { type: "integer", minimum: 0 },
    report: { type: "object", additionalProperties: true, description: "计算、精度、热焊盘和孤岛诊断" },
  },
};
const related = { type: "array", items: id, description: "局部重铺同步更新的关联铜区 ID，不含显式目标" };
const single = { allOf: [ref("CopperResult"), { type: "object", required: ["ok"], properties: {
  ok: { type: "boolean", enum: [true] }, completed: { type: "integer", minimum: 1 }, related } }] };
const batch = { type: "object", required: ["ok", "completed", "results"], properties: {
  ok: { type: "boolean", enum: [true] }, completed: { type: "integer", minimum: 1 },
  results: { type: "array", items: ref("CopperResult") }, related,
} };

export const copperSchemas = {
  CopperError: { type: "object", required: ["ok", "error"], properties: {
    ok: { type: "boolean", enum: [false] }, error: { type: "string" },
  } },
  CopperResult: result,
  CopperCreate: {
    type: "object", required: ["outline", "layer", "netId"],
    properties: {
      outline: { type: "array", minItems: 3, maxItems: 256,
        description: "按边界顺序给出简单闭合多边形顶点，单位 mm；自动闭合，末尾不要重复首点。暂不支持孔洞和圆弧。",
        items: { type: "object", required: ["x", "y"], properties: {
          x: { type: "number", minimum: -2147, maximum: 2147 },
          y: { type: "number", minimum: -2147, maximum: 2147 },
        } } },
      layer: { type: "integer", description: "GET create 返回的导电层 id；同层允许创建多个铜区" },
      netId: { type: "string", pattern: "^(0|[1-9][0-9]*)$", description: "GET create 返回的工程网络 ID 字符串；0 表示无网络" },
      minWidthMm: { ...width, maximum: 2147, default: 0.25, description: "最小铜宽，单位 mm，默认 0.25" },
      ...corners,
    },
  },
  CopperRepour: {
    type: "object", description: "pourId、pourIds、scope 三选一，不可混用；不会创建新的铜区。",
    properties: {
      pourId: id,
      pourIds: { type: "array", minItems: 1, uniqueItems: true, items: id },
      scope: { type: "string", enum: ["all"], description: "全部带 BASE 的动态铜区，排除固定铜区和 AD 分割平面，保留其原有 ACTUAL" },
      minWidthMm: width,
      ...corners,
    },
    oneOf: [
      { required: ["pourId"], not: { anyOf: [{ required: ["pourIds"] }, { required: ["scope"] }] } },
      { required: ["pourIds"], not: { anyOf: [{ required: ["pourId"] }, { required: ["scope"] }] } },
      { required: ["scope"], not: { anyOf: [{ required: ["pourId"] }, { required: ["pourIds"] }] } },
    ],
  },
};

const workflow = "仅支持可编辑 .hqpcbx 会话。结果写入共享工程草稿，POST /api/pcb/save 才写入文件，可通过会话 undo 撤销。";
export const copperPaths = {
  "/api/pcb/copper/create": {
    get: {
      tags: ["pcb"], operationId: "get_copper_create_options", summary: "查询多边形铺铜可选层和网络",
      description: "创建前调用本接口，取得实际 layer/netId；occupied=true 仅表示该层已有铜区，仍可继续创建。" + workflow,
      parameters: session,
      responses: { "200": json("可用导电层及网络", { type: "object", required: ["ok", "layers", "nets"], properties: {
        ok: { type: "boolean", enum: [true] },
        layers: { type: "array", items: { type: "object", properties: {
          id: { type: "integer" }, name: { type: "string" }, occupied: { type: "boolean", description: "该层是否已有铜区，仅供参考，不限制创建" },
        } } },
        nets: { type: "array", items: { type: "object", properties: { id, name: { type: "string" } } } },
      } }), ...errors },
    },
    post: {
      tags: ["pcb"], operationId: "create_polygon_copper", summary: "创建多边形铜区并首次铺铜",
      description: "输入 3–256 个 mm 顶点，可用四个顶点创建矩形。先 GET 本接口查询层和网络。同层允许多个铜区；创建时按既有优先级重铺同层全部动态铜区，各区保留自己的铜宽设置，固定铜区保持不变。创建和整层重铺在同一事务内，失败全部回滚，撤销也同时恢复受影响铜区。" + workflow,
      parameters: session,
      requestBody: { required: true, content: { "application/json": { schema: ref("CopperCreate"), example: {
        layer: 0, netId: "0", outline: [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 20 }, { x: 0, y: 20 }], minWidthMm: 0.25,
      } } } },
      responses: { "200": json("铜区创建并完成首次铺铜（尚未保存文件）", single), ...errors },
    },
  },
  "/api/pcb/copper/repour": {
    get: {
      tags: ["pcb"], operationId: "list_copper_repour_targets", summary: "查询可重铺动态铜区",
      description: "列出带 BASE 的动态铜区 ID、名称、层和最小铜宽，固定铜区不返回。" + workflow,
      parameters: session,
      responses: { "200": json("可重铺铜区列表", { type: "object", required: ["ok", "zones"], properties: {
        ok: { type: "boolean", enum: [true] }, zones: { type: "array", items: { type: "object", properties: {
          id, name: { type: "string" }, layer: { type: "string" }, minWidthMm: width,
        } } },
      } }), ...errors },
    },
    post: {
      tags: ["pcb"], operationId: "repour_copper", summary: "重新铺铜：单区、指定批次或全部",
      description: "目标三选一：pourId、pourIds 或 scope=all。ID 必须保留为字符串，先 GET 本接口查询。局部重铺会按优先级联动同层受影响的铜区，参数仅覆盖显式目标。关联区锁定或外部高区 ACTUAL 过期时返回 409。整批成功才发布，失败保留原 ACTUAL。无目标时返回 400。" + workflow,
      parameters: session,
      requestBody: { required: true, content: { "application/json": { schema: ref("CopperRepour"), examples: {
        all: { summary: "重铺全部动态铜区", value: { scope: "all" } },
        single: { summary: "重铺单个铜区（替换为查询所得 ID）", value: { pourId: "5910974510923777" } },
        batch: { summary: "指定批次并覆盖最小铜宽（mm）", value: { pourIds: ["5910974510923777", "5910974510923778"], minWidthMm: 0.25 } },
      } } } },
      responses: { "200": json("单区返回铜区结果；批次/全部返回 results 和 completed（尚未保存文件）", { oneOf: [single, batch] }), ...errors },
    },
  },
};
