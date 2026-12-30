"use strict";

const { selectActualCopper } = require("../../board/copper/storedGeometry");
const { boardError } = require("../../board/boardEdit");
const { hasColumn, hasTable } = require("./drcCommon");

const PRECISION_CODE = "copper.precision_codec_required";
const copperRules = new Set([
  "differentNet", "sameNet", "unconnectedNet", "antenna", "isolatedCopper",
  "routeKeepin", "routeKeepout", "boardOutline", "cutout", "hole", "cavity",
]);

// Keep the shared ACTUAL selection policy. Ask SQLite only for presence, never
// materialize precision payloads (including zero-length, non-NULL blobs).
function copperSlots(db) {
  const cols = new Set(db.prepare('PRAGMA table_info("copper_pour_geometry")').all()
    .map(c => c.name.toLowerCase()));
  const projection = ["id", "pour_id", "geom_role", "source_rev", "generation", "fill_state", "diagnostic"]
    .filter(k => cols.has(k)).map(k => '"' + k + '"');
  if (cols.has("precision_data")) projection.push('("precision_data" IS NOT NULL) AS "precise"');
  if (!projection.length) return { actual: new Map(), precision: new Map() };
  const query = db.prepare('SELECT ' + projection.join(", ") + ' FROM "copper_pour_geometry"');
  query.setReadBigInts(true);
  const rows = query.all().map(raw => Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [key, value == null ? "" : String(value)]),
  ));
  const { actual } = selectActualCopper(rows);
  const precision = new Map();
  for (const row of rows) {
    if (row.precise === "1" && row.geom_role?.toUpperCase() === "BASE") {
      precision.set(row.pour_id, ["BASE"]);
    }
  }
  for (const [id, row] of actual) {
    if (row.precise === "1") precision.set(id, [...(precision.get(id) || []), "ACTUAL"]);
  }
  return { actual, precision };
}

// Legacy standalone checks cannot represent partial coverage. Fail explicitly
// instead of returning a clean legacy result from ordinary contour segments.
function requireReadableCopper(db) {
  if (!hasTable(db, "copper_pour") || !hasColumn(db, "copper_pour_geometry", "precision_data") ||
      !db.prepare("SELECT 1 FROM copper_pour_geometry WHERE precision_data IS NOT NULL LIMIT 1").get()) return;
  const { precision } = copperSlots(db);
  if (!precision.size) return;
  for (const row of db.prepare("SELECT CAST(id AS TEXT) AS id FROM copper_pour").iterate()) {
    if (precision.has(row.id)) throw boardError(409, PRECISION_CODE + ": " + row.id);
  }
}

module.exports = { copperSlots, copperRules, PRECISION_CODE, requireReadableCopper };
