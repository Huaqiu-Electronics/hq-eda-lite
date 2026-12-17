const text = { type: "string" };
const number = { type: "number" };
const integer = { type: "integer" };
const bool = { type: "boolean" };

const errorResponseSchema = {
  type: "object",
  required: ["ok", "error"],
  properties: {
    ok: { type: "boolean", enum: [false] },
    error: text,
  },
};

function jsonResponse(description: string, schema: object) {
  return {
    description,
    content: {
      "application/json": { schema },
    },
  };
}

const componentSchema = {
  type: "object",
  required: [
    "id",
    "refdes",
    "symbolDefId",
    "side",
    "package",
    "x",
    "y",
    "angle",
    "mirrored",
    "layer_id",
    "placed",
    "com_def_id",
  ],
  properties: {
    id: { type: "string", description: "十进制字符串 64 位对象 ID" },
    refdes: text,
    symbolDefId: text,
    side: { type: "string", enum: ["top", "bottom"] },
    package: text,
    x: number,
    y: number,
    angle: number,
    mirrored: bool,
    locked: bool,
    layer_id: integer,
    placed: bool,
    com_def_id: text,
  },
};

const componentDeleteSchema = {
  type: "object",
  required: ["id", "refdes", "deleted"],
  properties: {
    id: text,
    refdes: text,
    deleted: { type: "boolean", enum: [true] },
  },
};

const viaSchema = {
  type: "object",
  required: [
    "id",
    "netId",
    "padstackId",
    "name",
    "x",
    "y",
    "fromLayer",
    "toLayer",
    "blindBuried",
    "padDiameter",
    "drillDiameter",
    "fixed",
    "locked",
  ],
  properties: {
    id: { type: "string", description: "十进制字符串 64 位过孔 ID" },
    netId: text,
    padstackId: text,
    name: text,
    x: number,
    y: number,
    fromLayer: integer,
    toLayer: integer,
    blindBuried: bool,
    padDiameter: number,
    drillDiameter: number,
    fixed: bool,
    locked: bool,
  },
};

const viaDeleteSchema = {
  type: "object",
  required: ["id", "deleted"],
  properties: {
    id: text,
    deleted: { type: "boolean", enum: [true] },
  },
};

const boardMetadataResponseSchema = {
  type: "object",
  required: ["ok", "nets", "viaPadstacks", "symbols"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    nets: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "name"],
        properties: { id: text, name: text },
      },
    },
    viaPadstacks: {
      type: "array",
      items: {
        type: "object",
        required: [
          "id",
          "name",
          "fromLayer",
          "toLayer",
          "padDiameter",
          "drillDiameter",
          "blindBuried",
        ],
        properties: {
          id: text,
          name: text,
          fromLayer: integer,
          toLayer: integer,
          padDiameter: number,
          drillDiameter: number,
          blindBuried: bool,
        },
      },
    },
    symbols: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "name", "packageName", "pinCount"],
        properties: {
          id: text,
          name: text,
          packageName: text,
          pinCount: integer,
        },
      },
    },
  },
};

const listComponentsResponseSchema = {
  type: "object",
  required: ["ok", "total", "count", "components"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    total: integer,
    count: integer,
    components: { type: "array", items: componentSchema },
  },
};

const editComponentResponseSchema = {
  type: "object",
  required: ["ok", "session", "component"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    session: text,
    component: { oneOf: [componentSchema, componentDeleteSchema] },
    warnings: {
      type: "array",
      description: "KiCad 转换或封装解析警告；line/column 在文本解析告警时返回。",
      items: {
        type: "object",
        required: ["message"],
        properties: { message: text, line: integer, column: integer },
      },
    },
    libraryPart: {
      type: "object",
      description: "通过 xinling 解析出的器件摘要与 CAD 资源 URL（mpn/value/manufacturer/package/datasheet/strHtml/footprintUrl/stepUrl）。",
    },
    hasStep: {
      type: "boolean",
      description: "使用 xinling 放置时是否已成功烘焙并绑定 3D STEP 模型。",
    },
  },
};

const listViasResponseSchema = {
  type: "object",
  required: ["ok", "total", "count", "vias"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    total: integer,
    count: integer,
    vias: { type: "array", items: viaSchema },
  },
};

const pointTupleSchema = {
  type: "array",
  items: number,
  minItems: 2,
  maxItems: 2,
};

const affectedTrackSchema = {
  type: "object",
  required: ["pathId", "layer", "segmentIds", "addedSegmentIds", "start", "end"],
  properties: {
    pathId: text,
    layer: integer,
    segmentIds: { type: "array", items: text },
    addedSegmentIds: { type: "array", items: text },
    start: pointTupleSchema,
    end: pointTupleSchema,
  },
};

const detachedTrackSchema = {
  type: "object",
  required: ["pathId", "layer", "segmentIds", "endpoint"],
  properties: {
    pathId: text,
    layer: integer,
    segmentIds: { type: "array", items: text },
    endpoint: pointTupleSchema,
  },
};

const editViaResponseSchema = {
  type: "object",
  required: ["ok", "session", "via"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    session: text,
    via: { oneOf: [viaSchema, viaDeleteSchema] },
    affectedTracks: { type: "array", items: affectedTrackSchema },
    detachedTracks: { type: "array", items: detachedTrackSchema },
  },
};

const slideTrackResponseSchema = {
  type: "object",
  required: ["ok", "session", "track"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    session: text,
    track: {
      type: "object",
      required: [
        "pathId",
        "segmentId",
        "layer",
        "segmentIds",
        "points",
        "pushedViaIds",
        "pushedVias",
        "affectedTracks",
      ],
      properties: {
        pathId: text,
        segmentId: text,
        layer: integer,
        segmentIds: { type: "array", items: text },
        points: { type: "array", items: pointTupleSchema },
        pushedViaIds: { type: "array", items: text },
        pushedVias: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "from", "to"],
            properties: {
              id: text,
              from: pointTupleSchema,
              to: pointTupleSchema,
            },
          },
        },
        affectedTracks: { type: "array", items: affectedTrackSchema },
      },
    },
  },
};

const outlineSchema = { type: "array", minItems: 3, maxItems: 1024, items: {
  type: "object", required: ["x", "y"], properties: { x: number, y: number },
} };
const footprintSnapshot = {
  type: "object",
  required: ["ok", "component", "revision", "pins", "padstacks"],
  properties: {
    ok: bool, component: componentSchema, revision: text,
    padstacks: { type: "array", items: { type: "object", properties: {
      id: text, name: text,
      drill: { type: "object", nullable: true, properties: { id: text, diameterMm: number, plated: bool } },
      geometries: { type: "array", items: { type: "object", properties: {
        id: text, layerId: text, use: text, shape: text, widthMm: number, heightMm: number, cornerRadiusMm: number, outline: outlineSchema,
      } } },
    } } },
    pins: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "number", "viaId", "padstackId", "netId", "x", "y", "rotation"],
        properties: {
          id: text, number: text, viaId: { type: "string", nullable: true },
          padstackId: text, netId: text, x: number, y: number, rotation: number,
        },
      },
    },
  },
};

export const footprintSchemas = { ComponentFootprint: footprintSnapshot, FootprintError: errorResponseSchema };
const errorRef = { $ref: "#/components/schemas/FootprintError" };

const footprintResponses = {
  "200": jsonResponse("Target footprint with component-local pin coordinates (mm) and rotation (degrees)", { $ref: "#/components/schemas/ComponentFootprint" }),
  "400": jsonResponse("Invalid request", errorRef),
  "403": jsonResponse("Board or session is read-only", errorRef),
  "404": jsonResponse("Unknown target or session", errorRef),
  "409": jsonResponse("Stale revision, ambiguous pin or connectivity conflict", errorRef),
};

// Line 采用毫米笔画宽度。ID 必须按字符串传递，避免 JS 数字丢失低位。
const lineSession = { name: "session", in: "query", required: true, schema: text };
const lineId = { ...text, pattern: "^[1-9][0-9]*$" };
const lineWidth = { ...number, minimum: 0, exclusiveMinimum: true, description: "线宽（mm），取整后至少 1 DBU" };
const lineFields = { id: lineId, layerId: integer, widthMm: number };
const lineResult = jsonResponse("图形线及实际线宽", { type: "object", properties: {
  ok: bool, line: { type: "object", properties: { ...lineFields, segments: integer } },
} });
const lineErrors = {
  "400": jsonResponse("参数非法", errorResponseSchema),
  "403": jsonResponse("工程或会话不可编辑", errorResponseSchema),
  "404": jsonResponse("找不到会话或目标线", errorResponseSchema),
  "409": jsonResponse("图形锁定、归属冲突或线段无效", errorResponseSchema),
};

export const boardObjectPaths = {
  "/api/pcb/line": {
    get: {
      tags: ["pcb"], operationId: "list_line_figures", summary: "查询板级图形线、线宽及包围盒（mm）",
      parameters: [lineSession, { name: "id", in: "query", schema: lineId },
        { name: "limit", in: "query", schema: { ...integer, minimum: 1 } }],
      responses: { "200": jsonResponse("当前工程草稿中的图形线", { type: "object", properties: {
        ok: bool, lines: { type: "array", items: { type: "object", properties: { ...lineFields, locked: bool,
          boundsMm: { type: "object", properties: { x: number, y: number, width: number, height: number } },
        } } },
      } }), ...lineErrors },
    },
    post: {
      tags: ["pcb"], operationId: "create_line_figure", summary: "按毫米点列创建独立图形线，默认线宽 0.2 mm",
      parameters: [lineSession],
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["layerId", "points"], properties: {
          layerId: integer, width: { ...lineWidth, default: 0.2 },
          points: { type: "array", minItems: 2, maxItems: 65537,
            items: { type: "array", minItems: 2, maxItems: 2, items: number } },
        },
      } } } },
      responses: { "201": lineResult, ...lineErrors },
    },
    patch: {
      tags: ["pcb"], operationId: "update_line_width", summary: "修改未锁定的板级图形线宽，保留原始线段",
      parameters: [lineSession],
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["id", "width"], properties: { id: lineId, width: lineWidth },
      } } } },
      responses: { "200": lineResult, ...lineErrors },
    },
  },
  "/api/pcb/metadata": {
    get: {
      tags: ["pcb"],
      operationId: "get_board_metadata",
      summary: "查询板内网络、合格过孔焊盘栈及封装符号元数据",
      parameters: [
        { name: "session", in: "query", schema: text },
        { name: "path", in: "query", schema: text },
      ],
      responses: {
        "200": jsonResponse("Board nets, qualified via padstacks, and symbol definitions", boardMetadataResponseSchema),
        "400": jsonResponse("Invalid query parameter or unsupported board path", errorResponseSchema),
        "404": jsonResponse("Session or board file not found", errorResponseSchema),
        "500": jsonResponse("Internal or I/O error", errorResponseSchema),
      },
    },
  },
  "/api/pcb/components/footprint": {
    get: {
      tags: ["pcb"], operationId: "get_component_footprint", summary: "读取器件实例的引脚、焊盘栈和分层几何",
      parameters: ["session", "id"].map(name => ({ name, in: "query", required: true, schema: text })),
      responses: footprintResponses,
    },
    post: {
      tags: ["pcb"], operationId: "edit_component_footprint", summary: "按版本原子写回指定实例的封装引脚、焊盘尺寸和轮廓",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["session", "id", "revision"],
        anyOf: [{ required: ["changes"] }, { required: ["padstackChanges"] }],
        properties: {
          session: text, id: text, revision: text,
          pinId: { type: "string", description: "仅将 padstackChanges 应用到此引脚实例；省略时作用于本器件使用该焊盘栈的所有引脚。" },
          padstackChanges: { type: "array", minItems: 1, items: {
            type: "object", required: ["padstackId"], additionalProperties: false,
            properties: {
              padstackId: text,
              geometryId: text,
              widthMm: number,
              heightMm: number,
              cornerRadiusMm: number,
              outline: outlineSchema,
              drillDiameterMm: number,
              plated: bool,
            },
          } },
          changes: { type: "array", minItems: 1, items: {
            type: "object", required: ["id"], additionalProperties: false,
            properties: { id: text, x: number, y: number, rotation: number, number: text, remove: { type: "boolean", enum: [true] } },
          } },
        },
      } } } },
      responses: footprintResponses,
    },
  },
  "/api/pcb/component": {
    patch: {
      tags: ["pcb"], operationId: "patch_component", summary: "移动、翻面或锁定器件",
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", required: ["session"], properties: {
          session: text, id: text, ref: text, locked: bool, angle: number,
          side: { type: "string", enum: ["top", "bottom"] }, x: number, y: number, dx: number, dy: number,
        },
      } } } },
      responses: {
        "200": jsonResponse("Updated component", editComponentResponseSchema),
        "409": jsonResponse("Component locked or connected", errorResponseSchema),
      },
    },
  },
  "/api/pcb/components": {
    get: {
      tags: ["pcb"],
      operationId: "list_components",
      summary: "查询器件实例",
      parameters: [
        { name: "session", in: "query", schema: text },
        { name: "id", in: "query", schema: text },
        { name: "path", in: "query", schema: text },
        { name: "ref", in: "query", schema: text },
        { name: "limit", in: "query", schema: { type: "integer", minimum: 1 } },
      ],
      responses: {
        "200": jsonResponse(
          "Matching board components, decimal string IDs",
          listComponentsResponseSchema,
        ),
        "400": jsonResponse(
          "Invalid query parameter or unsupported board path",
          errorResponseSchema,
        ),
        "404": jsonResponse("Session or board file not found", errorResponseSchema),
        "500": jsonResponse("Internal or I/O error", errorResponseSchema),
      },
    },
    post: {
      tags: ["pcb"],
      operationId: "edit_component",
      summary: "放置、导入新封装、平移、旋转、翻面、取消放置或删除器件",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["session", "action"],
              properties: {
                session: text,
                action: { type: "string", enum: ["place", "move", "unplace", "delete"] },
                locked: bool,
                id: text,
                ref: text,
                x: number,
                y: number,
                dx: number,
                dy: number,
                angle: number,
                side: { type: "string", enum: ["top", "bottom"] },
                detachConnected: bool,
                fpt: text,
                fptXml: text,
                kicadMod: {
                  type: "string",
                  description:
                    "单个 .kicad_mod 的完整文本。用于 place，与 fpt、fptXml、kicadFootprint、footprintUrl、xinling、symbolDefId 互斥。",
                },
                kicadFootprint: {
                  type: "string",
                  description:
                    "本地封装规格：绝对 .fpt/.kicad_mod 路径、KiCad Lib:Name（如 Package_SO:SOIC-8_3.9x4.9mm_P1.27mm）或裸封装名；用于 place，与其它封装源互斥。",
                },
                footprintDirs: {
                  type: "array",
                  items: text,
                  description: "配合 kicadFootprint 使用的额外本地搜索目录列表（可含 .pretty 或 .fpt 目录）。",
                },
                footprintUrl: {
                  type: "string",
                  description:
                    "远程 .kicad_mod 文件 URL（自动缓存到磁盘并宽松转换）；用于 place，与其它封装源互斥。",
                },
                xinling: {
                  oneOf: [
                    { type: "string", description: "直接传 MPN 或关键词字符串" },
                    {
                      type: "object",
                      properties: {
                        strHtml: text,
                        mpn: text,
                        manufacturerId: text,
                        manufacturer_id: text,
                        mfgMpnCode: text,
                        desc: text,
                        package: text,
                        includeStep: {
                          type: "boolean",
                          default: true,
                          description: "是否自动拉取并烘焙 3D STEP 模型（默认 true）",
                        },
                      },
                    },
                  ],
                  description:
                    "通过芯灵 Open API 解析在线封装并可选烘焙 3D STEP；用于 place，与其它封装源互斥。",
                },
                symbolDefId: text,
                value: {
                  type: "string",
                  description: "附加写入 custom_attr_raw 的器件值（如 10uF、STM32F103C8T6）。",
                },
                mpn: {
                  type: "string",
                  description: "附加写入 custom_attr_raw 的制造商料号（MPN）。",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": jsonResponse("Saved to the session board", editComponentResponseSchema),
        "400": jsonResponse("Invalid request payload, unsupported FPT content, or parameter conflict", errorResponseSchema),
        "403": jsonResponse("Read-only session, DesignReadOnly board, or non-.hqpcbx file", errorResponseSchema),
        "404": jsonResponse("Unknown session, board/FPT file, symbol_def, or component", errorResponseSchema),
        "409": jsonResponse(
          "State conflict (duplicate ref, unplaced move, ambiguous target, or locked owned graphic)",
          errorResponseSchema,
        ),
        "500": jsonResponse("Internal or file I/O error", errorResponseSchema),
        "503": jsonResponse("Xinling Open API or remote footprint asset unavailable", errorResponseSchema),
      },
    },
  },
  "/api/pcb/vias": {
    get: {
      tags: ["pcb"],
      operationId: "list_vias",
      summary: "按对象 ID 或网络查询过孔",
      parameters: [
        { name: "session", in: "query", schema: text },
        { name: "id", in: "query", schema: text },
        { name: "path", in: "query", schema: text },
        { name: "netId", in: "query", schema: text },
        { name: "limit", in: "query", schema: { type: "integer", minimum: 1 } },
      ],
      responses: {
        "200": jsonResponse(
          "Matching board vias, decimal string IDs",
          listViasResponseSchema,
        ),
        "400": jsonResponse(
          "Invalid query parameter or unsupported board path",
          errorResponseSchema,
        ),
        "404": jsonResponse("Session or board file not found", errorResponseSchema),
        "500": jsonResponse("Internal or I/O error", errorResponseSchema),
      },
    },
    post: {
      tags: ["pcb"],
      operationId: "edit_via",
      summary: "新增、移动、更新属性或删除独立过孔",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["session", "action"],
              properties: {
                session: text,
                action: { type: "string", enum: ["add", "update", "move", "delete"] },
                drillMm: number,
                padMm: number,
                fromLayer: integer,
                toLayer: integer,
                locked: bool,
                id: text,
                x: number,
                y: number,
                dx: number,
                dy: number,
                netId: text,
                net: text,
                padstackId: text,
                padstack: text,
                rerouteConnected: bool,
                detachConnected: bool,
              },
            },
          },
        },
      },
      responses: {
        "200": jsonResponse("Saved to the session board", editViaResponseSchema),
        "400": jsonResponse(
          "Invalid parameters, net, or padstack selection/ambiguity",
          errorResponseSchema,
        ),
        "403": jsonResponse(
          "Read-only session, DesignReadOnly board, or non-.hqpcbx file",
          errorResponseSchema,
        ),
        "404": jsonResponse("Unknown session, board file, or via", errorResponseSchema),
        "409": jsonResponse(
          "Via is locked, fixed, connected to copper, or has dependent objects",
          errorResponseSchema,
        ),
        "500": jsonResponse("Internal or file I/O error", errorResponseSchema),
      },
    },
  },
  "/api/pcb/vias/stitch": {
    post: {
      tags: ["pcb"],
      operationId: "stitch_vias",
      summary: "在指定区域（多边形/包围盒）按网格或边界阵列批量生成缝合过孔（支持 dryRun 预览）",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["pitchMm"],
              properties: {
                session: text,
                path: text,
                mode: { type: "string", enum: ["grid", "perimeter"] },
                pitchMm: number,
                offsetMm: number,
                maxVias: integer,
                netId: text,
                net: text,
                padstackId: text,
                padstack: text,
                polygon: outlineSchema,
                bounds: {
                  type: "object",
                  required: ["minX", "minY", "maxX", "maxY"],
                  properties: { minX: number, minY: number, maxX: number, maxY: number },
                },
                clearance: number,
                dryRun: bool,
              },
            },
          },
        },
      },
      responses: {
        "200": jsonResponse("Stitched or previewed via array", {
          type: "object",
          required: ["ok", "dryRun", "mode", "netId", "padstackId", "placedCount", "skippedCount", "vias"],
          properties: {
            ok: { type: "boolean", enum: [true] },
            session: text,
            dryRun: bool,
            mode: { type: "string", enum: ["grid", "perimeter"] },
            netId: text,
            padstackId: text,
            placedCount: integer,
            skippedCount: integer,
            vias: {
              type: "array",
              items: {
                anyOf: [
                  viaSchema,
                  {
                    type: "object",
                    required: ["x", "y", "netId", "padstackId"],
                    properties: { x: number, y: number, netId: text, padstackId: text },
                  },
                ],
              },
            },
          },
        }),
        "400": jsonResponse("Invalid stitch geometry, net, padstack, or density limit", errorResponseSchema),
        "403": jsonResponse("Read-only session, DesignReadOnly board, or non-.hqpcbx file", errorResponseSchema),
        "404": jsonResponse("Unknown session or board", errorResponseSchema),
        "500": jsonResponse("Internal error", errorResponseSchema),
      },
    },
  },
  "/api/pcb/track/slide": {
    post: {
      tags: ["pcb"],
      operationId: "slide_track",
      summary: "平移直线段并按选项推挤过孔与修整相关走线（毫米）",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["session", "pathId", "segmentId", "delta"],
              properties: {
                session: text,
                pathId: text,
                segmentId: text,
                delta: number,
                clearance: number,
                shoveVias: bool,
              },
            },
          },
        },
      },
      responses: {
        "200": jsonResponse("Saved to the session board", slideTrackResponseSchema),
        "400": jsonResponse("Invalid slide parameters or distance exceeds segment length", errorResponseSchema),
        "403": jsonResponse("Read-only session, DesignReadOnly board, or non-.hqpcbx file", errorResponseSchema),
        "404": jsonResponse("Unknown session, board file, trace path, or segment", errorResponseSchema),
        "409": jsonResponse("Locked path/via, non-straight segment, insufficient clearance, or obstruction", errorResponseSchema),
        "500": jsonResponse("Internal or file I/O error", errorResponseSchema),
      },
    },
  },
};
