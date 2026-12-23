/**
 * @file DrcBoardCheck.js
 * @brief Board cutout / Cavity 与导体（含铜皮）间距，对齐 PCB_V5 DrcBoardCheck。
 */

"use strict";

const { DesignRuleService, DesignRuleObjectType } = require("../DesignRuleService");
const { shapeDistance } = require("./drcGeometry");
const {
  DBU_PER_MM,
  DEFAULT_SETTINGS,
  levelText,
  boardSpaceMm,
  ptMm,
  round4,
} = require("./drcCommon");
const { loadCutouts, loadCavities } = require("./drcAreaLoad");
const { loadConductors, capShape } = require("./DrcDiffCheck");
const { loadHoles } = require("./DrcHoleCheck");
const { shapeBox } = require("./drcGeometry");
const { finishItem: finishWithBox } = require("./drcCommon");

const CUTOUT_TYPE = "Board cutout";
const CAVITY_TYPE = "Cavity";

function normalizeRuleType(item) {
  if (item.ruleType === DesignRuleObjectType.eTestVia) return DesignRuleObjectType.eThroughVia;
  if (item.ruleType === DesignRuleObjectType.eTestPin) return DesignRuleObjectType.eThroughPin;
  return item.ruleType;
}

function holeItems(db) {
  return loadHoles(db).map((h) =>
    finishWithBox(
      {
        objectId: h.id,
        objectType: "Hole",
        netId: 0,
        netName: "",
        layerFrom: h.fromLayer,
        layerTo: h.toLayer,
        layerName: "",
        ruleType: DesignRuleObjectType.eHole,
        refDes: "",
        shape: capShape(h.x, h.y, h.x, h.y, h.radius),
      },
      shapeBox,
    ),
  );
}

function checkPair(item, area, spaceMm, settings, rows) {
  if (!Number.isFinite(spaceMm) || spaceMm < 0) return;
  const margin = spaceMm * DBU_PER_MM;
  if (
    item.maxX + margin < area.minX ||
    area.maxX + margin < item.minX ||
    item.maxY + margin < area.minY ||
    area.maxY + margin < item.minY
  ) {
    return;
  }
  const span = Math.max(
    1,
    margin,
    item.maxX - item.minX + item.maxY - item.minY + area.maxX - area.minX + area.maxY - area.minY,
  );
  const gap = shapeDistance(item.shape, area.shape, span);
  if (!gap.ok || !Number.isFinite(gap.d)) return;
  const actualMm = gap.d / DBU_PER_MM;
  if (round4(actualMm) + 1e-9 >= round4(spaceMm)) return;

  const type = area.ruleType === DesignRuleObjectType.eCavity ? CAVITY_TYPE : CUTOUT_TYPE;
  rows.push({
    type,
    object: `${item.objectType}:${item.objectId} / ${area.objectType}:${area.objectId}`,
    netA: item.netName || "",
    netB: "",
    refDesA: item.refDes || "",
    refDesB: "",
    layer: item.layerName || "",
    layerId: item.layerFrom ?? area.layerId ?? null,
    actualValue: actualMm.toFixed(4),
    ruleValue: spaceMm.toFixed(4),
    level: levelText(settings, actualMm, spaceMm),
    coordinate: `${ptMm(gap.ax, gap.ay)}-${ptMm(gap.bx, gap.by)}`,
    status: "Unmodified",
    objectIdA: item.objectId,
    objectIdB: area.objectId,
    objectTypeA: item.objectType,
    objectTypeB: area.objectType,
    pointA: ptMm(gap.ax, gap.ay),
    pointB: ptMm(gap.bx, gap.by),
    ax: gap.ax / DBU_PER_MM,
    ay: gap.ay / DBU_PER_MM,
    bx: gap.bx / DBU_PER_MM,
    by: gap.by / DBU_PER_MM,
  });
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {{ settings?: object, items?: any[], checkCutout?: boolean, checkCavity?: boolean }} [options]
 */
function runDrcBoard(db, options = {}) {
  const started = Date.now();
  const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
  const checkCutout = options.checkCutout !== false;
  const checkCavity = options.checkCavity !== false;
  const designRule = new DesignRuleService(db);

  const areas = [];
  if (checkCutout) areas.push(...loadCutouts(db));
  if (checkCavity) areas.push(...loadCavities(db));

  const base = options.items || loadConductors(db).items;
  const items = base.concat(holeItems(db));
  /** @type {object[]} */
  const rows = [];
  /** @type {Map<string, number|null>} */
  const spaces = new Map();

  for (const area of areas) {
    for (const item of items) {
      const type = normalizeRuleType(item);
      const key = `${area.ruleType}|${type}`;
      if (!spaces.has(key)) {
        spaces.set(key, boardSpaceMm(db, designRule, area.ruleType, type));
      }
      const space = spaces.get(key);
      // 缺规则时跳过该对，避免整板因缺矩阵失败（Lite 与严格 C++ 略宽松）。
      if (space == null) continue;
      checkPair(item, area, space, settings, rows);
    }
  }

  return {
    ok: true,
    type: "Board area",
    rows,
    areas: areas.length,
    objects: items.length,
    elapsedMs: Date.now() - started,
  };
}

function runDrcBoardCutout(db, options = {}) {
  const r = runDrcBoard(db, { ...options, checkCutout: true, checkCavity: false });
  return { ...r, type: CUTOUT_TYPE, rows: r.rows.filter((row) => row.type === CUTOUT_TYPE) };
}

function runDrcCavity(db, options = {}) {
  const r = runDrcBoard(db, { ...options, checkCutout: false, checkCavity: true });
  return { ...r, type: CAVITY_TYPE, rows: r.rows.filter((row) => row.type === CAVITY_TYPE) };
}

module.exports = {
  runDrcBoard,
  runDrcBoardCutout,
  runDrcCavity,
  CUTOUT_TYPE,
  CAVITY_TYPE,
};
