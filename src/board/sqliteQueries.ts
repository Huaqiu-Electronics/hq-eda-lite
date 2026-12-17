import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { boardError, type BoardEdit, type Row } from "./boardEdit";
import { listBoardMetadata } from "./boardMetadata";
import { computeFootprintRevision } from "./componentFootprint";
import { componentPadstacks } from "./componentPadstacks";
import { footprintViaId } from "./footprintVias";
import { componentView, viaView } from "./objectViews";

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function quote(name: string): string {
  if (!IDENT.test(name)) throw boardError(400, "invalid table name: " + name);
  return `"${name}"`;
}

function fromSqlValue(value: unknown): string {
  if (value instanceof Uint8Array) {
    return "\\b" + Buffer.from(value).toString("base64") + " ";
  }
  return value == null ? "" : String(value);
}

function normalizeRow(raw: Record<string, unknown>): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(raw)) out[k] = fromSqlValue(v);
  return out;
}

function hasSqlTable(db: DatabaseSync, table: string): boolean {
  const stmt = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  return Boolean(stmt.get(table));
}

function sqlRows(db: DatabaseSync, sql: string, params: SQLInputValue[] = []): Row[] {
  const stmt = db.prepare(sql);
  stmt.setReadBigInts(true);
  return (stmt.all(...params) as Record<string, unknown>[]).map(normalizeRow);
}

function sqlIdParam(id: string): SQLInputValue {
  if (/^[+-]?\d+$/.test(id)) {
    const n = BigInt(id);
    if (BigInt.asIntN(64, n) === n) return n;
  }
  return id;
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

/** 仅列出工程根节点下的图形线。保留 64 位字符串 ID，通过包围盒区分同层同宽的线。 */
export function queryLineFiguresSql(db: DatabaseSync, id: string | null, limit: number) {
  if (id !== null && !/^[1-9]\d*$/.test(id)) throw boardError(400, "invalid line id");
  if (!hasSqlTable(db, "line_figure") || !hasSqlTable(db, "object_node")) return [];
  const rows = sqlRows(db, `
    SELECT f.id, f.layer_id, f.line_width_mm, f.is_locked,
           f.origin_x_mm, f.origin_y_mm, f.width_mm, f.height_mm
    FROM line_figure f JOIN object_node n ON n.object_id = f.id
    WHERE n.parent_node_id = 0 AND ${id ? "f.id = ?" : "1"}
    ORDER BY f.id LIMIT ?`, [...(id ? [sqlIdParam(id)] : []), Number.isFinite(limit) ? limit : -1]);
  return rows.map(row => ({
    id: String(row.id), layerId: Number(row.layer_id), widthMm: Number(row.line_width_mm) / 1e6,
    locked: Number(row.is_locked) !== 0,
    boundsMm: { x: Number(row.origin_x_mm) / 1e6, y: Number(row.origin_y_mm) / 1e6,
      width: Number(row.width_mm) / 1e6, height: Number(row.height_mm) / 1e6 },
  }));
}

export function queryViasSql(
  db: DatabaseSync,
  opts: { id?: string | null; netId?: string | null; limit: number },
) {
  if (!hasSqlTable(db, "via")) {
    return { total: 0, count: 0, vias: [] };
  }
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  if (opts.id) {
    where.push(`(id = ? OR CAST(id AS TEXT) = ?)`);
    params.push(sqlIdParam(opts.id), opts.id);
  }
  if (opts.netId) {
    where.push(`(net_id = ? OR CAST(net_id AS TEXT) = ?)`);
    params.push(sqlIdParam(opts.netId), opts.netId);
  }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";

  let total: number;
  let rows: Row[];
  if (Number.isFinite(opts.limit)) {
    const countStmt = db.prepare(`SELECT COUNT(*) AS n FROM "via"${whereSql}`);
    countStmt.setReadBigInts(true);
    const countRow = countStmt.get(...params) as { n?: number | bigint } | undefined;
    total = Number(countRow?.n ?? 0);
    rows = sqlRows(
      db,
      `SELECT * FROM "via"${whereSql} ORDER BY rowid LIMIT ?`,
      [...params, Math.trunc(opts.limit)],
    );
  } else {
    rows = sqlRows(db, `SELECT * FROM "via"${whereSql} ORDER BY rowid`, params);
    total = rows.length;
  }

  const drills = new Map<string, number>();
  const stackIds = [...new Set(rows.map((r) => r.padstackdef_id).filter(Boolean))];
  if (stackIds.length && hasSqlTable(db, "object_node") && hasSqlTable(db, "drill_geometry")) {
    const drillParams = stackIds.map(sqlIdParam);
    const drillRows = sqlRows(
      db,
      `SELECT p.object_id AS stack_id, d.diameter_mm AS diameter_mm
       FROM "drill_geometry" d
       JOIN "object_node" c ON c.object_id = d.id
       JOIN "object_node" p ON p.id = c.parent_node_id
       WHERE p.object_id IN (${placeholders(drillParams.length)})`,
      drillParams,
    );
    for (const r of drillRows) {
      const dia = Number(r.diameter_mm);
      if (r.stack_id && Number.isFinite(dia) && dia > 0) {
        drills.set(r.stack_id, dia / 1e6);
      }
    }
  }

  return {
    total,
    count: rows.length,
    vias: rows.map((r) => viaView(r, drills.get(r.padstackdef_id))),
  };
}

export function queryComponentsSql(
  db: DatabaseSync,
  opts: { id?: string | null; ref?: string | null; limit: number },
) {
  if (!hasSqlTable(db, "component_instance")) {
    return { total: 0, count: 0, components: [] };
  }
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  if (opts.id) {
    where.push(`(id = ? OR CAST(id AS TEXT) = ?)`);
    params.push(sqlIdParam(opts.id), opts.id);
  }
  if (opts.ref) {
    const lower = opts.ref.toLowerCase();
    where.push(`lower(substr(refdes, 1, ?)) = ?`);
    params.push(lower.length, lower);
  }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";

  let total: number;
  let rows: Row[];
  if (Number.isFinite(opts.limit)) {
    const countStmt = db.prepare(`SELECT COUNT(*) AS n FROM "component_instance"${whereSql}`);
    countStmt.setReadBigInts(true);
    const countRow = countStmt.get(...params) as { n?: number | bigint } | undefined;
    total = Number(countRow?.n ?? 0);
    rows = sqlRows(
      db,
      `SELECT * FROM "component_instance"${whereSql} ORDER BY rowid LIMIT ?`,
      [...params, Math.trunc(opts.limit)],
    );
  } else {
    rows = sqlRows(
      db,
      `SELECT * FROM "component_instance"${whereSql} ORDER BY rowid`,
      params,
    );
    total = rows.length;
  }

  return {
    total,
    count: rows.length,
    components: rows.map(componentView),
  };
}

export function queryBoardMetadataSql(db: DatabaseSync) {
  const needed = [
    "constraint_net",
    "symbol_def",
    "symbol_pin_def",
    "padstack_def",
    "pad_geometry",
    "drill_geometry",
    "object_node",
    "layer",
    "via",
    "designrule_via",
    "designrule_bb_via",
  ] as const;
  const cache = new Map<string, Row[]>();
  const rows = (name: string): Row[] => {
    if (!cache.has(name)) {
      cache.set(name, hasSqlTable(db, name) ? sqlRows(db, `SELECT * FROM ${quote(name)}`) : []);
    }
    return cache.get(name)!;
  };
  for (const t of needed) rows(t);
  return listBoardMetadata({ rows });
}

function descendantIdsSql(db: DatabaseSync, rootObjectId: string): string[] {
  if (!hasSqlTable(db, "object_node")) return [];
  const rootParam = sqlIdParam(rootObjectId);
  const hits = sqlRows(
    db,
    `WITH RECURSIVE tree(id, object_id) AS (
       SELECT id, object_id FROM "object_node" WHERE object_id = ?
       UNION
       SELECT n.id, n.object_id FROM "object_node" n JOIN tree t ON n.parent_node_id = t.id
     )
     SELECT object_id FROM tree WHERE object_id <> ?`,
    [rootParam, rootParam],
  );
  return hits.map((r) => r.object_id).filter(Boolean);
}

function poseLocal(part: Row, pin: Row) {
  const radians = (Number(part.angle_deg) * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const sign = Number(part.is_mirrored) ? -1 : 1;
  const dx = Number(pin.abs_x_mm) - Number(part.x_mm);
  const dy = Number(pin.abs_y_mm) - Number(part.y_mm);
  return {
    x: Math.round(sign * (dx * cos + dy * sin)) / 1e6,
    y: Math.round(dy * cos - dx * sin) / 1e6,
  };
}

export function readComponentFootprintSql(db: DatabaseSync, id: unknown, session: string) {
  if (typeof id !== "string" || !/^\d+$/.test(id)) {
    throw boardError(400, "expected component id as a decimal string");
  }
  if (!hasSqlTable(db, "component_instance") || !hasSqlTable(db, "symbol_def")) {
    throw boardError(404, "component not found: " + id);
  }
  const part = sqlRows(db, `SELECT * FROM "component_instance" WHERE id = ?`, [sqlIdParam(id)])[0];
  if (!part) throw boardError(404, "component not found: " + id);

  const symbol = sqlRows(db, `SELECT * FROM "symbol_def" WHERE id = ?`, [sqlIdParam(part.symbol_def_id)])[0];
  if (!symbol) throw boardError(409, "component footprint definition is missing");

  const defIdList = descendantIdsSql(db, symbol.id);
  const definitions = new Set(defIdList);
  const ownedIdList = descendantIdsSql(db, part.id);

  const rawPins =
    ownedIdList.length && hasSqlTable(db, "component_pin")
      ? sqlRows(
          db,
          `SELECT * FROM "component_pin" WHERE id IN (${placeholders(ownedIdList.length)}) ORDER BY rowid`,
          ownedIdList.map(sqlIdParam),
        )
      : [];
  const rawDefs =
    defIdList.length && hasSqlTable(db, "symbol_pin_def")
      ? sqlRows(
          db,
          `SELECT * FROM "symbol_pin_def" WHERE id IN (${placeholders(defIdList.length)})`,
          defIdList.map(sqlIdParam),
        )
      : [];
  const defById = new Map(rawDefs.map((d) => [d.id, d]));

  const pins = rawPins.map((pin) => {
    const def = defById.get(pin.symbol_pin_def_id);
    if (!def || !definitions.has(def.id)) {
      throw boardError(409, "component pin has no matching owned definition");
    }
    return { pin, def };
  });
  if (new Set(pins.map((p) => p.def.id)).size !== pins.length || rawDefs.length !== pins.length) {
    throw boardError(409, "footprint definition and instance pins do not correspond one-to-one");
  }

  const stackIds = [...new Set(pins.map((p) => p.def.padstack_def_id).filter(Boolean))];
  const stackRows =
    stackIds.length && hasSqlTable(db, "padstack_def")
      ? sqlRows(
          db,
          `SELECT * FROM "padstack_def" WHERE id IN (${placeholders(stackIds.length)})`,
          stackIds.map(sqlIdParam),
        )
      : [];
  const stackById = new Map(stackRows.map((s) => [s.id, s]));
  const childrenByStack = new Map<string, Set<string>>();
  for (const sid of stackIds) {
    childrenByStack.set(sid, new Set(descendantIdsSql(db, sid)));
  }
  const allGeomIds = [...new Set([...childrenByStack.values()].flatMap((set) => [...set]))];
  const padRows =
    allGeomIds.length && hasSqlTable(db, "pad_geometry")
      ? sqlRows(
          db,
          `SELECT * FROM "pad_geometry" WHERE id IN (${placeholders(allGeomIds.length)}) ORDER BY rowid`,
          allGeomIds.map(sqlIdParam),
        )
      : [];
  const drillRows =
    allGeomIds.length && hasSqlTable(db, "drill_geometry")
      ? sqlRows(
          db,
          `SELECT * FROM "drill_geometry" WHERE id IN (${placeholders(allGeomIds.length)}) ORDER BY rowid`,
          allGeomIds.map(sqlIdParam),
        )
      : [];
  const padById = new Map(padRows.map((p) => [p.id, p]));
  const drillById = new Map(drillRows.map((d) => [d.id, d]));

  const contours = padRows.length && hasSqlTable(db, "pad_geometry_contour")
    ? sqlRows(db, `SELECT * FROM pad_geometry_contour WHERE pad_geometry_id IN (${placeholders(padRows.length)})`,
        padRows.map(p => sqlIdParam(p.id))) : [];
  const segments = contours.length && hasSqlTable(db, "pad_geometry_contour_segment")
    ? sqlRows(db, `SELECT * FROM pad_geometry_contour_segment WHERE contour_id IN (${placeholders(contours.length)})`,
        contours.map(c => sqlIdParam(c.id))) : [];
  const padstackBoardView = {
    rows(name: string) {
      if (name === "pad_geometry_contour") return contours;
      if (name === "pad_geometry_contour_segment") return segments;
      return [];
    },
    table(name: string) {
      return {
        lookup(_col: "id" | "object_id" | "parent_node_id", val: string) {
          if (name === "padstack_def") {
            const s = stackById.get(val);
            return s ? [s] : [];
          }
          if (name === "pad_geometry") {
            const p = padById.get(val);
            return p ? [p] : [];
          }
          if (name === "drill_geometry") {
            const d = drillById.get(val);
            return d ? [d] : [];
          }
          return [];
        },
      };
    },
    children(stackId: string) {
      return childrenByStack.get(stackId) ?? new Set<string>();
    },
  } as unknown as BoardEdit;

  const padstacks = componentPadstacks(
    padstackBoardView,
    pins.map((p) => p.def),
  );
  const component = componentView(part);
  const pinViews = pins.map(({ pin, def }) => ({
    id: pin.id,
    number: def.pin_number,
    viaId: footprintViaId(def) ?? null,
    padstackId: def.padstack_def_id,
    netId: pin.net_id,
    ...poseLocal(part, pin),
    rotation: Number(def.rotation_deg),
  }));

  const revision = computeFootprintRevision(session, {
    component,
    symbol: {
      id: symbol.id,
      footprint_name: symbol.footprint_name || "",
      package_name: symbol.package_name || "",
      definition_key: symbol.definition_key || "",
      raw_definition: symbol.raw_definition || "",
    },
    padstacks,
    pins: pinViews,
  });

  return { component, revision, padstacks, pins: pinViews };
}
