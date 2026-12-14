import type { DatabaseSync } from "node:sqlite";
import { RTreeDAO, createRTreeRow, type RTreeRow } from "../../orm/RTreeJS";
import { parseControl2 } from "../geometry/bezier";
import { TableId } from "../kicad/write/ids";
import { hasEllipticParams, parseNetIdFromJson } from "./trackGeometry";

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const INDEXED_TABLES = [
  "via",
  "component_pin",
  "component_instance",
  "trace_segment",
  "copper_pour",
  "graphic_path",
  "graphic_path_segment",
  "graphic_label",
  "area_figure",
  "area_figure_segment",
  "line_figure",
  "line_figure_segment",
] as const;

type IndexedTableName = (typeof INDEXED_TABLES)[number];

const TABLE_TYPE_BY_NAME: Record<IndexedTableName, number> = {
  via: TableId.Via,
  component_pin: TableId.ComponentPin,
  component_instance: TableId.ComponentInstance,
  trace_segment: TableId.TraceSegment,
  copper_pour: TableId.CopperPour,
  graphic_path: TableId.GraphicPath,
  graphic_path_segment: TableId.GraphicPathSegment,
  graphic_label: TableId.GraphicLabel,
  area_figure: TableId.AreaFigure,
  area_figure_segment: TableId.AreaFigureSegment,
  line_figure: TableId.LineFigure,
  line_figure_segment: TableId.LineFigureSegment,
};

const DEFAULT_PIN_HALF_EXTENT_DBU = Math.hypot(250_000, 250_000);

type SqlRecord = Record<string, unknown>;

type SpatialEntry = {
  table: IndexedTableName;
  objectId: string;
  row: RTreeRow;
};

type TableComputation = {
  indexed: SpatialEntry[];
  unboundedIds: Set<string>;
};

function num(value: unknown, fallback = 0): number {
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (value == null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function safeMetaInt(value: unknown, fallback = 0): number {
  if (typeof value === "bigint") {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      return fallback;
    }
    return Number(value);
  }
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : fallback;
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return safeMetaInt(BigInt(value.trim()), fallback);
  }
  return fallback;
}

function idStr(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "bigint") return value.toString();
  return String(value).trim();
}

function finiteBox(minx: number, maxx: number, miny: number, maxy: number) {
  const x0 = Number.isFinite(minx) ? minx : 0;
  const x1 = Number.isFinite(maxx) ? maxx : x0;
  const y0 = Number.isFinite(miny) ? miny : 0;
  const y1 = Number.isFinite(maxy) ? maxy : y0;
  return {
    minx: Math.min(x0, x1),
    maxx: Math.max(x0, x1),
    miny: Math.min(y0, y1),
    maxy: Math.max(y0, y1),
  };
}

function entryKey(table: string, objectId: string): string {
  return `${table}\0${objectId}`;
}

function rowEqual(a: RTreeRow, b: RTreeRow): boolean {
  return (
    a.id === b.id &&
    a.minx === b.minx &&
    a.maxx === b.maxx &&
    a.miny === b.miny &&
    a.maxy === b.maxy &&
    a.layer === b.layer &&
    a.net === b.net &&
    a.type === b.type &&
    a.parent === b.parent &&
    a.shapetype === b.shapetype
  );
}

/**
 * Maintains SQLite RTree (`hq_eda_objects_rtree`) and safe integer key mapping (`_rtree_map`)
 * alongside a `SqliteBoard` connection so 64-bit object IDs (> Number.MAX_SAFE_INTEGER) are indexed cleanly.
 */
export class BoardSpatialIndex {
  private readonly dao: RTreeDAO;
  private nextRtreeId = 1;
  private readonly rtreeToEntry = new Map<number, SpatialEntry>();
  private readonly entryToRtree = new Map<string, number>();
  private readonly tableEntries = new Map<IndexedTableName, Map<string, SpatialEntry>>();
  private readonly unboundedByType = new Map<number, Set<string>>();

  constructor(private readonly db: DatabaseSync) {
    this.dao = new RTreeDAO(db);
    this.build();
  }

  tableExists(): boolean {
    return this.dao.tableExists();
  }

  count(): number {
    return this.tableExists() ? this.dao.count() : 0;
  }

  idsForTable(tableName: string): Set<string> {
    const map = this.tableEntries.get(tableName as IndexedTableName);
    return map ? new Set(map.keys()) : new Set();
  }

  queryBox(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    types?: readonly number[],
  ): Set<string> {
    const out = new Set<string>();
    const loX = Math.min(minX, maxX);
    const hiX = Math.max(minX, maxX);
    const loY = Math.min(minY, maxY);
    const hiY = Math.max(minY, maxY);
    const mag = Math.max(Math.abs(loX), Math.abs(hiX), Math.abs(loY), Math.abs(hiY));
    const pad = Math.max(2000, mag * 1e-6);
    const typeFilter = types?.length ? new Set(types) : null;

    if (this.dao.tableExists()) {
      const hits = this.dao.selectIntersecting({
        boxMinx: loX - pad,
        boxMaxx: hiX + pad,
        boxMiny: loY - pad,
        boxMaxy: hiY + pad,
        ...(types?.length === 1 ? { type: types[0] } : {}),
      });
      for (const hit of hits) {
        const entry = this.rtreeToEntry.get(hit.id);
        if (!entry) continue;
        if (typeFilter && !typeFilter.has(entry.row.type)) continue;
        out.add(entry.objectId);
      }
    }

    for (const [typeId, ids] of this.unboundedByType) {
      if (typeFilter && !typeFilter.has(typeId)) continue;
      for (const id of ids) out.add(id);
    }
    return out;
  }

  build(): void {
    this.ensureMapTable();
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM _rtree_map");
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
      throw error;
    }

    this.nextRtreeId = 1;
    this.rtreeToEntry.clear();
    this.entryToRtree.clear();
    this.tableEntries.clear();
    this.unboundedByType.clear();

    const tables = this.knownTables();
    const shared = this.loadSharedContext(tables);
    const allRows: RTreeRow[] = [];
    const mapPairs: Array<{ rtreeId: number; table: IndexedTableName; objectId: string }> = [];

    for (const table of INDEXED_TABLES) {
      const computed = this.computeTable(table, tables, shared);
      const map = new Map<string, SpatialEntry>();
      this.tableEntries.set(table, map);
      const typeId = TABLE_TYPE_BY_NAME[table];
      if (computed.unboundedIds.size) {
        this.unboundedByType.set(typeId, computed.unboundedIds);
      }
      for (const entry of computed.indexed) {
        const rtreeId = this.nextRtreeId++;
        entry.row.id = rtreeId;
        this.rtreeToEntry.set(rtreeId, entry);
        this.entryToRtree.set(entryKey(table, entry.objectId), rtreeId);
        map.set(entry.objectId, entry);
        allRows.push(entry.row);
        mapPairs.push({ rtreeId, table, objectId: entry.objectId });
      }
    }

    if (mapPairs.length) {
      this.db.exec("BEGIN");
      try {
        const stmt = this.db.prepare(
          "INSERT INTO _rtree_map (rtree_id, table_name, object_id) VALUES (?, ?, ?)",
        );
        for (const p of mapPairs) stmt.run(p.rtreeId, p.table, p.objectId);
        this.db.exec("COMMIT");
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* ignore rollback failure */
        }
        throw error;
      }
    }

    if (this.dao.tableExists()) this.dao.dropTable();
    this.dao.createTable();
    if (allRows.length) this.dao.batchInsert(allRows);
  }

  /** Must run OUTSIDE any open SQLite transaction because RTreeDAO opens its own transactions. */
  syncTables(changedTables: ReadonlySet<string>): void {
    if (!changedTables.size) return;
    const affected = this.expandAffectedTables(changedTables);
    if (!affected.size) return;

    this.ensureMapTable();
    const tables = this.knownTables();
    const shared = this.loadSharedContext(tables);
    const upserts: RTreeRow[] = [];
    const deleteIds: number[] = [];
    const mapDeletes: number[] = [];
    const mapInserts: Array<{ rtreeId: number; table: IndexedTableName; objectId: string }> = [];

    for (const table of affected) {
      const prevMap = this.tableEntries.get(table) ?? new Map<string, SpatialEntry>();
      const computed = this.computeTable(table, tables, shared);
      const nextMap = new Map<string, SpatialEntry>();
      const typeId = TABLE_TYPE_BY_NAME[table];

      if (computed.unboundedIds.size) {
        this.unboundedByType.set(typeId, computed.unboundedIds);
      } else {
        this.unboundedByType.delete(typeId);
      }

      for (const nextEntry of computed.indexed) {
        const prevEntry = prevMap.get(nextEntry.objectId);
        const key = entryKey(table, nextEntry.objectId);
        const rtreeId = prevEntry?.row.id ?? this.nextRtreeId++;
        nextEntry.row.id = rtreeId;
        nextMap.set(nextEntry.objectId, nextEntry);
        if (!prevEntry) {
          this.rtreeToEntry.set(rtreeId, nextEntry);
          this.entryToRtree.set(key, rtreeId);
          mapInserts.push({ rtreeId, table, objectId: nextEntry.objectId });
          upserts.push(nextEntry.row);
        } else if (!rowEqual(prevEntry.row, nextEntry.row)) {
          this.rtreeToEntry.set(rtreeId, nextEntry);
          upserts.push(nextEntry.row);
        }
      }

      for (const [objId, prevEntry] of prevMap) {
        if (nextMap.has(objId)) continue;
        const rtreeId = prevEntry.row.id;
        this.rtreeToEntry.delete(rtreeId);
        this.entryToRtree.delete(entryKey(table, objId));
        deleteIds.push(rtreeId);
        mapDeletes.push(rtreeId);
      }

      this.tableEntries.set(table, nextMap);
    }

    if (mapDeletes.length || mapInserts.length) {
      this.db.exec("BEGIN");
      try {
        if (mapDeletes.length) {
          const delStmt = this.db.prepare("DELETE FROM _rtree_map WHERE rtree_id = ?");
          for (const id of mapDeletes) delStmt.run(id);
        }
        if (mapInserts.length) {
          const insStmt = this.db.prepare(
            "INSERT INTO _rtree_map (rtree_id, table_name, object_id) VALUES (?, ?, ?)",
          );
          for (const p of mapInserts) insStmt.run(p.rtreeId, p.table, p.objectId);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* ignore rollback failure */
        }
        throw error;
      }
    }

    if (!upserts.length && !deleteIds.length) return;

    const totalRemaining = this.rtreeToEntry.size;
    if (totalRemaining === 0) {
      if (this.dao.tableExists()) {
        this.dao.dropTable();
        this.dao.createTable();
      }
      return;
    }

    if (!this.dao.tableExists() || this.dao.count() === 0) {
      if (upserts.length) this.dao.batchInsert(upserts);
      return;
    }

    this.dao.batchUpsertAndDelete(upserts, deleteIds);
  }

  private ensureMapTable(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS _rtree_map (" +
        "rtree_id INTEGER PRIMARY KEY, " +
        "table_name TEXT NOT NULL, " +
        "object_id TEXT NOT NULL, " +
        "UNIQUE(table_name, object_id))",
    );
  }

  private expandAffectedTables(changed: ReadonlySet<string>): Set<IndexedTableName> {
    const out = new Set<IndexedTableName>();
    const indexedSet = new Set<string>(INDEXED_TABLES);
    for (const name of changed) {
      if (indexedSet.has(name)) out.add(name as IndexedTableName);
    }
    if (changed.has("pad_geometry") || changed.has("drill_geometry") || changed.has("padstack_def")) {
      out.add("via");
      out.add("component_pin");
    }
    if (changed.has("symbol_pin_def") || changed.has("pad_geometry_contour") ||
        changed.has("pad_geometry_contour_segment")) {
      out.add("component_pin");
    }
    if (changed.has("trace_path")) {
      out.add("trace_segment");
    }
    if (changed.has("object_node")) {
      out.add("via");
      out.add("component_pin");
      out.add("trace_segment");
    }
    return out;
  }

  private knownTables(): Set<string> {
    const rows = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    return new Set(rows.map((r) => String(r.name)));
  }

  private selectAll(tables: Set<string>, tableName: string): SqlRecord[] {
    if (!tables.has(tableName) || !IDENT.test(tableName)) return [];
    const stmt = this.db.prepare(`SELECT * FROM "${tableName}"`);
    stmt.setReadBigInts(true);
    return stmt.all() as SqlRecord[];
  }

  private loadSharedContext(tables: Set<string>) {
    const nodes = this.selectAll(tables, "object_node");
    const objByNode = new Map<string, string>();
    const parentNodeByObj = new Map<string, string>();
    for (const n of nodes) {
      const nid = idStr(n.id);
      const oid = idStr(n.object_id);
      if (nid && oid) objByNode.set(nid, oid);
      if (oid && !parentNodeByObj.has(oid)) {
        parentNodeByObj.set(oid, idStr(n.parent_node_id));
      }
    }
    const parentObjOf = new Map<string, string>();
    for (const [oid, pNodeId] of parentNodeByObj) {
      const pObj = objByNode.get(pNodeId);
      if (pObj) parentObjOf.set(oid, pObj);
    }

    const viaStackRadius = new Map<string, number>();
    const pinStackExtent = new Map<string, number>();
    // A polygon need not be centered on the pin. The bounding-box diagonal
    // alone can miss via contacts near an off-center vertex.
    const contourPads = new Map(this.selectAll(tables, "pad_geometry_contour")
      .map(c => [idStr(c.id), idStr(c.pad_geometry_id)]));
    const polygonRadius = new Map<string, number>();
    for (const seg of this.selectAll(tables, "pad_geometry_contour_segment")) {
      const padId = contourPads.get(idStr(seg.contour_id));
      if (!padId) continue;
      polygonRadius.set(padId, Math.max(polygonRadius.get(padId) ?? 0,
        Math.hypot(num(seg.x1), num(seg.y1)), Math.hypot(num(seg.x2), num(seg.y2))));
    }
    for (const g of this.selectAll(tables, "pad_geometry")) {
      const stackId = parentObjOf.get(idStr(g.id));
      if (!stackId || num(g.pad_use_type) !== 1 || idStr(g.layer_id) === "-1") continue;

      const w = num(g.width_mm) || num(g.diameter_mm);
      const h = num(g.height_mm) || num(g.diameter_mm);
      const dMax = Math.max(num(g.diameter_mm), w, h);
      const prevViaR = viaStackRadius.get(stackId) ?? 0;
      if (dMax / 2 > prevViaR) viaStackRadius.set(stackId, dMax / 2);

      const offR = Math.hypot(num(g.offset_x_mm), num(g.offset_y_mm));
      let geomR = Math.max(Math.hypot(w / 2, h / 2), polygonRadius.get(idStr(g.id)) ?? 0);
      const rawJson = typeof g.raw_geom_json === "string" ? g.raw_geom_json : "";
      if (rawJson && (rawJson.includes("outline") || rawJson.includes("pts"))) {
        try {
          const obj = JSON.parse(rawJson) as {
            outline?: Array<{ x?: unknown; y?: unknown }>;
            pts?: Array<[unknown, unknown]>;
          };
          if (Array.isArray(obj.outline)) {
            for (const pt of obj.outline) {
              geomR = Math.max(geomR, Math.hypot(num(pt?.x), num(pt?.y)));
            }
          }
          if (Array.isArray(obj.pts)) {
            for (const pt of obj.pts) {
              if (Array.isArray(pt) && pt.length >= 2) {
                geomR = Math.max(geomR, Math.hypot(num(pt[0]) * 1e6, num(pt[1]) * 1e6));
              }
            }
          }
        } catch {
          /* ignore malformed json */
        }
      }
      const totalPinR = geomR + offR;
      const prevPinR = pinStackExtent.get(stackId) ?? 0;
      if (totalPinR > prevPinR) pinStackExtent.set(stackId, totalPinR);
    }

    for (const d of this.selectAll(tables, "drill_geometry")) {
      const stackId = parentObjOf.get(idStr(d.id));
      if (!stackId) continue;
      const drillR = Math.max(0, num(d.diameter_mm) / 2);
      if (drillR > (viaStackRadius.get(stackId) ?? 0)) viaStackRadius.set(stackId, drillR);
      if (drillR > (pinStackExtent.get(stackId) ?? 0)) pinStackExtent.set(stackId, drillR);
    }

    const pinDefMap = new Map<string, { padstackId: string; fallbackRadius: number }>();
    for (const def of this.selectAll(tables, "symbol_pin_def")) {
      const defId = idStr(def.id);
      if (!defId) continue;
      let fallbackRadius = DEFAULT_PIN_HALF_EXTENT_DBU;
      const raw = typeof def.raw_pin_obj === "string" ? def.raw_pin_obj : "";
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { widthMm?: unknown; heightMm?: unknown };
          const rw = (num(parsed.widthMm) || 0.5) * 1e6;
          const rh = (num(parsed.heightMm) || num(parsed.widthMm) || 0.5) * 1e6;
          fallbackRadius = Math.hypot(rw / 2, rh / 2);
        } catch {
          /* keep default fallback */
        }
      }
      pinDefMap.set(defId, {
        padstackId: idStr(def.padstack_def_id),
        fallbackRadius,
      });
    }

    const routesById = new Map<string, SqlRecord>();
    for (const route of this.selectAll(tables, "trace_path")) {
      const rid = idStr(route.id);
      if (rid) routesById.set(rid, route);
    }

    return {
      parentNodeByObj,
      parentObjOf,
      viaStackRadius,
      pinStackExtent,
      pinDefMap,
      routesById,
    };
  }

  private computeTable(
    table: IndexedTableName,
    tables: Set<string>,
    shared: ReturnType<BoardSpatialIndex["loadSharedContext"]>,
  ): TableComputation {
    const indexed: SpatialEntry[] = [];
    const unboundedIds = new Set<string>();
    const typeId = TABLE_TYPE_BY_NAME[table];
    const seen = new Set<string>();

    for (const row of this.selectAll(tables, table)) {
      const objectId = idStr(row.id);
      if (!objectId || seen.has(objectId)) continue;
      seen.add(objectId);
      const parent = safeMetaInt(shared.parentNodeByObj.get(objectId));

      if (table === "via") {
        const vx = num(row.x_mm);
        const vy = num(row.y_mm);
        const stackR = shared.viaStackRadius.get(idStr(row.padstackdef_id)) ?? 0;
        const hasBbox = num(row.bbox_max_x) > num(row.bbox_min_x) && num(row.bbox_max_y) > num(row.bbox_min_y);
        const box = finiteBox(
          Math.min(hasBbox ? num(row.bbox_min_x) : vx, vx - stackR),
          Math.max(hasBbox ? num(row.bbox_max_x) : vx, vx + stackR),
          Math.min(hasBbox ? num(row.bbox_min_y) : vy, vy - stackR),
          Math.max(hasBbox ? num(row.bbox_max_y) : vy, vy + stackR),
        );
        indexed.push({
          table,
          objectId,
          row: createRTreeRow({
            id: 0,
            ...box,
            layer: safeMetaInt(row.layer_from_id),
            net: safeMetaInt(row.net_id),
            type: typeId,
            parent,
            shapetype: 0,
          }),
        });
        continue;
      }

      if (table === "component_pin") {
        const px = num(row.abs_x_mm);
        const py = num(row.abs_y_mm);
        const defInfo = shared.pinDefMap.get(idStr(row.symbol_pin_def_id));
        const r =
          (defInfo?.padstackId ? shared.pinStackExtent.get(defInfo.padstackId) : undefined) ??
          defInfo?.fallbackRadius ??
          DEFAULT_PIN_HALF_EXTENT_DBU;
        const box = finiteBox(px - r, px + r, py - r, py + r);
        indexed.push({
          table,
          objectId,
          row: createRTreeRow({
            id: 0,
            ...box,
            layer: safeMetaInt(row.layer_from_id),
            net: safeMetaInt(row.net_id),
            type: typeId,
            parent,
            shapetype: 0,
          }),
        });
        continue;
      }

      if (table === "component_instance") {
        const x = num(row.x_mm);
        const y = num(row.y_mm);
        indexed.push({
          table,
          objectId,
          row: createRTreeRow({
            id: 0,
            ...finiteBox(x, x, y, y),
            layer: safeMetaInt(row.layer_id),
            net: 0,
            type: typeId,
            parent,
            shapetype: 0,
          }),
        });
        continue;
      }

      if (table === "trace_segment") {
        const routeId = shared.parentObjOf.get(objectId);
        const route = routeId ? shared.routesById.get(routeId) : undefined;
        const st = num(row.segment_type, 1);
        const rawJson = typeof row.raw_geom_json === "string" ? row.raw_geom_json : undefined;
        if (st !== 0 && st !== 1 && st !== 2 && st !== 4 && st !== 5 && !(st === 3 && !hasEllipticParams(rawJson))) {
          unboundedIds.add(objectId);
          continue;
        }
        const x1 = num(row.x1_mm);
        const y1 = num(row.y1_mm);
        const x2 = num(row.x2_mm);
        const y2 = num(row.y2_mm);
        const cx = num(row.cx_mm);
        const cy = num(row.cy_mm);
        const width = Math.max(num(row.width_mm), num(route?.width_mm));
        const pad = Math.max(0, width / 2);
        let minx = Math.min(x1, x2);
        let maxx = Math.max(x1, x2);
        let miny = Math.min(y1, y2);
        let maxy = Math.max(y1, y2);
        if (st === 2 || st === 3) {
          const arcR = Math.max(Math.abs(num(row.radius_mm)), Math.hypot(x1 - cx, y1 - cy), Math.hypot(x2 - cx, y2 - cy));
          minx = Math.min(minx, cx - arcR);
          maxx = Math.max(maxx, cx + arcR);
          miny = Math.min(miny, cy - arcR);
          maxy = Math.max(maxy, cy + arcR);
        } else if (st === 4 || st === 5) {
          minx = Math.min(minx, cx);
          maxx = Math.max(maxx, cx);
          miny = Math.min(miny, cy);
          maxy = Math.max(maxy, cy);
          if (st === 5) {
            const c2 = parseControl2(rawJson);
            if (c2) {
              minx = Math.min(minx, c2.c2x);
              maxx = Math.max(maxx, c2.c2x);
              miny = Math.min(miny, c2.c2y);
              maxy = Math.max(maxy, c2.c2y);
            }
          }
        }
        const net = safeMetaInt(route?.net_id) || safeMetaInt(parseNetIdFromJson(rawJson));
        const layer = row.layer_id != null && idStr(row.layer_id) !== "" ? safeMetaInt(row.layer_id) : safeMetaInt(route?.layer_id);
        indexed.push({
          table,
          objectId,
          row: createRTreeRow({
            id: 0,
            ...finiteBox(minx - pad, maxx + pad, miny - pad, maxy + pad),
            layer,
            net,
            type: typeId,
            parent,
            shapetype: Math.trunc(st),
          }),
        });
        continue;
      }

      if (table === "copper_pour") {
        const minx = num(row.min_x);
        const miny = num(row.min_y);
        const maxx = num(row.max_x);
        const maxy = num(row.max_y);
        if (!(maxx > minx && maxy > miny)) {
          unboundedIds.add(objectId);
          continue;
        }
        const rawJson = typeof row.raw_geom_json === "string" ? row.raw_geom_json : undefined;
        const net = safeMetaInt(row.net_id) || safeMetaInt(parseNetIdFromJson(rawJson));
        indexed.push({
          table,
          objectId,
          row: createRTreeRow({
            id: 0,
            ...finiteBox(minx, maxx, miny, maxy),
            layer: safeMetaInt(row.layer_id),
            net,
            type: typeId,
            parent,
            shapetype: safeMetaInt(row.geometry_type),
          }),
        });
        continue;
      }

      if (table === "graphic_label") {
        const w = num(row.box_width_mm);
        const h = num(row.box_height_mm);
        const bx = w || h ? num(row.box_left_mm) : num(row.origin_x_mm);
        const by = w || h ? num(row.box_bottom_mm) : num(row.origin_y_mm);
        indexed.push({
          table,
          objectId,
          row: createRTreeRow({
            id: 0,
            ...finiteBox(bx, bx + w, by, by + h),
            layer: safeMetaInt(row.layer_id),
            net: 0,
            type: typeId,
            parent,
            shapetype: 0,
          }),
        });
        continue;
      }

      if (table === "graphic_path_segment" || table === "area_figure_segment" || table === "line_figure_segment") {
        const x1Col = table === "area_figure_segment" ? "x1" : "x1_mm";
        const y1Col = table === "area_figure_segment" ? "y1" : "y1_mm";
        const x2Col = table === "area_figure_segment" ? "x2" : "x2_mm";
        const y2Col = table === "area_figure_segment" ? "y2" : "y2_mm";
        const cxCol = table === "area_figure_segment" ? "cx" : "cx_mm";
        const cyCol = table === "area_figure_segment" ? "cy" : "cy_mm";
        const rCol = table === "area_figure_segment" ? "radius" : "radius_mm";
        const pad = table === "graphic_path_segment" ? Math.max(0, num(row.line_width_mm) / 2) : 0;
        const x1 = num(row[x1Col]);
        const y1 = num(row[y1Col]);
        const x2 = num(row[x2Col]);
        const y2 = num(row[y2Col]);
        const cx = num(row[cxCol]);
        const cy = num(row[cyCol]);
        const r = Math.abs(num(row[rCol]));
        let minx = Math.min(x1, x2);
        let maxx = Math.max(x1, x2);
        let miny = Math.min(y1, y2);
        let maxy = Math.max(y1, y2);
        if (r > 0) {
          minx = Math.min(minx, cx - r);
          maxx = Math.max(maxx, cx + r);
          miny = Math.min(miny, cy - r);
          maxy = Math.max(maxy, cy + r);
        }
        indexed.push({
          table,
          objectId,
          row: createRTreeRow({
            id: 0,
            ...finiteBox(minx - pad, maxx + pad, miny - pad, maxy + pad),
            layer: 0,
            net: 0,
            type: typeId,
            parent,
            shapetype: safeMetaInt(row.segment_type),
          }),
        });
        continue;
      }

      // graphic_path, area_figure, line_figure
      const ox = num(row.origin_x_mm);
      const oy = num(row.origin_y_mm);
      const w = num(row.width_mm) || num(row.diameter_mm);
      const h = num(row.height_mm) || num(row.diameter_mm);
      indexed.push({
        table,
        objectId,
        row: createRTreeRow({
          id: 0,
          ...finiteBox(ox, ox + w, oy, oy + h),
          layer: safeMetaInt(row.layer_id),
          net: 0,
          type: typeId,
          parent,
          shapetype: safeMetaInt(row.geometry_type),
        }),
      });
    }

    return { indexed, unboundedIds };
  }
}
