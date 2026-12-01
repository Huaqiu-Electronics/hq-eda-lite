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
    layer_id: integer,
    placed: bool,
    com_def_id: text,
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
    component: componentSchema,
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

export const boardObjectPaths = {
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
      summary: "放置、导入新封装、平移、旋转或翻面器件",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["session", "action"],
              properties: {
                session: text,
                action: { type: "string", enum: ["place", "move"] },
                id: text,
                ref: text,
                x: number,
                y: number,
                dx: number,
                dy: number,
                angle: number,
                side: { type: "string", enum: ["top", "bottom"] },
                fpt: text,
                fptXml: text,
                symbolDefId: text,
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
      summary: "新增、移动或删除独立过孔",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["session", "action"],
              properties: {
                session: text,
                action: { type: "string", enum: ["add", "move", "delete"] },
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
