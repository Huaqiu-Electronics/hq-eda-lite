/**
 * @file DrcBoardCheck.js
 * @brief Board cutout / Cavity 与导体（含铜皮）间距，对齐 PCB_V5 DrcBoardCheck。
 */

"use strict";

const { requireReadableCopper } = require("./drcCopper");

const { DesignRuleService, DesignRuleObjectType } = require("../DesignRuleService");
const {
  DBU_PER_MM,
  DEFAULT_SETTINGS,
  levelText,
  boardSpaceMm,
  ptMm,
} = require("./drcCommon");
const { loadCutouts, loadCavities } = require("./drcAreaLoad");
const { loadConductors, capShape } = require("./DrcDiffCheck");
const { loadHoles } = require("./DrcHoleCheck");
const { shapeBox } = require("./drcGeometry");
const { finishItem: finishWithBox } = require("./drcCommon");
const { buildRTree, queryNeighbors } = require("./drcRtree");
const { runParallelJobs } = require("./drcParallel");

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

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {{ settings?: object, items?: any[], checkCutout?: boolean, checkCavity?: boolean }} [options]
 */
function runDrcBoard(db, options = {}) {
  if (options.items) requireReadableCopper(db);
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
  const tree = buildRTree(areas);
  const jobs = [];
  let maxMargin = 0;
  const ruleTypes = new Set(items.map((item) => normalizeRuleType(item)));
  for (const area of areas) {
    for (const type of ruleTypes) {
      const key = `${area.ruleType}|${type}`;
      if (!spaces.has(key)) spaces.set(key, boardSpaceMm(db, designRule, area.ruleType, type));
      const space = spaces.get(key);
      if (space != null && space > maxMargin) maxMargin = space;
    }
  }
  const maxMarginDbu = maxMargin * DBU_PER_MM;
  const seen = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    for (const j of queryNeighbors(tree, item, maxMarginDbu)) {
      const pair = `${i}:${j}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      const area = areas[j];
      const type = normalizeRuleType(item);
      const space = spaces.get(`${area.ruleType}|${type}`);
      // 缺规则时跳过该对，避免整板因缺矩阵失败（Lite 与严格 C++ 略宽松）。
      if (space == null || !Number.isFinite(space) || space < 0) continue;
      const margin = space * DBU_PER_MM;
      if (
        item.maxX + margin < area.minX ||
        area.maxX + margin < item.minX ||
        item.maxY + margin < area.minY ||
        area.maxY + margin < item.minY
      ) {
        continue;
      }
      const span = Math.max(
        1,
        margin,
        item.maxX - item.minX + item.maxY - item.minY + area.maxX - area.minX + area.maxY - area.minY,
      );
      jobs.push({ i, j, spaceMm: space, span });
    }
  }
  const hits = runParallelJobs("board", items, areas, jobs, options);
  for (const hit of hits) {
    const item = items[hit.i];
    const area = areas[hit.j];
    const gap = hit.gap;
    rows.push({
      type: area.ruleType === DesignRuleObjectType.eCavity ? CAVITY_TYPE : CUTOUT_TYPE,
      object: `${item.objectType}:${item.objectId} / ${area.objectType}:${area.objectId}`,
      netA: item.netName || "",
      netB: "",
      refDesA: item.refDes || "",
      refDesB: "",
      layer: item.layerName || "",
      layerId: item.layerFrom ?? area.layerId ?? null,
      actualValue: hit.actualMm.toFixed(4),
      ruleValue: hit.spaceMm.toFixed(4),
      level: levelText(settings, hit.actualMm, hit.spaceMm),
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
