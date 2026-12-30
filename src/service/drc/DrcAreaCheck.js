/**
 * @file DrcAreaCheck.js
 * @brief Route keepout / Route keepin（含铜皮），对齐 PCB_V5 DrcAreaEval。
 *
 * Route keepout：铜皮/走线/过孔材料侵入禁布区（相切允许）。Keepout 只检查自身作用层。
 * Route keepin：导体须落在允许区内，且与边界净距满足 Keepin↔对象板级间距。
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
const { loadKeepins, loadKeepouts, keepoutBlocks, keepoutAppliesTo, isRouteKeepin } = require("./drcAreaLoad");
const { loadConductors } = require("./DrcDiffCheck");
const { buildRTree, queryNeighbors } = require("./drcRtree");
const { runParallelJobs } = require("./drcParallel");

const KEEPOUT_TYPE = "Route keepout";
const KEEPIN_TYPE = "Route keepin";

function routeObjects(items) {
  return items.filter(
    (it) =>
      it.objectType === "Track" ||
      it.objectType === "Copper" ||
      String(it.objectType).includes("Via") ||
      String(it.objectType).includes("Pin"),
  );
}

function keepinRuleType(item) {
  if (item.objectType === "Copper") return DesignRuleObjectType.eCopper;
  if (item.objectType === "Track") return DesignRuleObjectType.eTrack;
  if (item.objectType === "SMD Pin") return DesignRuleObjectType.eSmdPin;
  if (item.objectType === "Through Pin" || item.objectType === "Test Pin") return DesignRuleObjectType.eThroughPin;
  if (item.objectType === "BB Via") return DesignRuleObjectType.eBBVia;
  if (item.objectType === "Micro Via") return DesignRuleObjectType.eMicroVia;
  if (String(item.objectType).includes("Via")) return DesignRuleObjectType.eThroughVia;
  return DesignRuleObjectType.eTrack;
}

function appendRow(rows, type, item, area, actual, rule, settings, gap) {
  const ax = gap?.ax ?? (item.minX + item.maxX) / 2;
  const ay = gap?.ay ?? (item.minY + item.maxY) / 2;
  const bx = gap?.bx ?? ax;
  const by = gap?.by ?? ay;
  const actualMm = typeof actual === "number" ? actual : null;
  const ruleMm = typeof rule === "number" ? rule : null;
  rows.push({
    type,
    object: `${item.objectType}:${item.objectId} / ${area.objectType}:${area.objectId}`,
    netA: item.netName || "",
    netB: "",
    refDesA: item.refDes || "",
    refDesB: "",
    layer: item.layerName || area.layerName || "",
    layerId: item.layerFrom ?? area.layerId ?? null,
    actualValue: actualMm != null ? actualMm.toFixed(4) : String(actual),
    ruleValue: ruleMm != null ? ruleMm.toFixed(4) : String(rule),
    level: actualMm != null && ruleMm != null ? levelText(settings, actualMm, ruleMm) : "High",
    coordinate: `${ptMm(ax, ay)}-${ptMm(bx, by)}`,
    status: "Unmodified",
    objectIdA: item.objectId,
    objectIdB: area.objectId,
    objectTypeA: item.objectType,
    objectTypeB: area.objectType,
    pointA: ptMm(ax, ay),
    pointB: ptMm(bx, by),
    ax: ax / DBU_PER_MM,
    ay: ay / DBU_PER_MM,
    bx: bx / DBU_PER_MM,
    by: by / DBU_PER_MM,
  });
}

function runKeepout(items, areas, rows, settings, options) {
  if (!areas.length || !items.length) return;
  const tree = buildRTree(areas);
  const seen = new Set();
  const jobs = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    // 侵入判定只关心包络框相交；相切允许，扩 0 即可覆盖接触。
    for (const j of queryNeighbors(tree, item, 0)) {
      const key = `${i}:${j}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const area = areas[j];
      if (!keepoutAppliesTo(item, area)) continue;
      if (!keepoutBlocks(item.objectType, area)) continue;
      jobs.push({ i, j });
    }
  }
  const hits = runParallelJobs("keepout", items, areas, jobs, options);
  for (const hit of hits) {
    appendRow(
      rows,
      KEEPOUT_TYPE,
      items[hit.i],
      areas[hit.j],
      "enters keepout",
      "outside keepout; touching allowed (Track/Via/Copper)",
      settings,
      null,
    );
  }
}

function runKeepin(db, designRule, items, areas, rows, settings, options) {
  if (!areas.length) return;
  // 优先 Route Keepin 层；没有则用全部 Keepin。
  const routeAreas = areas.filter(isRouteKeepin);
  const targets = routeAreas.length ? routeAreas : areas;
  const tree = buildRTree(targets);
  const jobs = [];
  const itemMeta = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const ruleMm = boardSpaceMm(db, designRule, DesignRuleObjectType.eKeepin, keepinRuleType(item));
    const space = ruleMm != null && ruleMm >= 0 ? ruleMm : 0;
    const spaceDbu = space * DBU_PER_MM;
    itemMeta[i] = { space, spaceDbu };
    const seen = new Set();
    // 完全落在 keepin 内时，对象框必与区域框相交；再向外扩规则间距覆盖贴边。
    for (const j of queryNeighbors(tree, item, spaceDbu)) {
      if (seen.has(j)) continue;
      seen.add(j);
      jobs.push({ i, j, spaceDbu });
    }
  }

  const hits = runParallelJobs("keepin", items, targets, jobs, options);
  const byItem = new Map();
  for (const hit of hits) {
    if (!byItem.has(hit.i)) byItem.set(hit.i, []);
    byItem.get(hit.i).push(hit);
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const { space, spaceDbu } = itemMeta[i];
    const candidates = byItem.get(i) || [];
    let matched = candidates.length > 0 || targets.length > 0;
    let contained = false;
    let hitArea = targets[0];
    let bestGap = null;
    if (!targets.length) continue;

    for (const cand of candidates) {
      matched = true;
      hitArea = targets[cand.j];
      if (!cand.inside) continue;
      contained = true;
      if (space <= 0) {
        bestGap = { ok: true, d: Infinity };
        break;
      }
      const gap = cand.gap;
      if (!gap || !gap.ok) continue;
      if (gap.d + 1e-9 >= spaceDbu) {
        hitArea = targets[cand.j];
        bestGap = gap;
        break;
      }
      if (!bestGap || gap.d < bestGap.d) {
        hitArea = targets[cand.j];
        bestGap = gap;
      }
    }

    if (!matched) continue;
    if (contained && bestGap && (space <= 0 || bestGap.d + 1e-9 >= spaceDbu)) continue;

    if (!contained) {
      appendRow(rows, KEEPIN_TYPE, item, hitArea, "extends outside keepin", `inside keepin >= ${space.toFixed(4)}`, settings, null);
    } else {
      const actualMm = bestGap ? bestGap.d / DBU_PER_MM : 0;
      appendRow(rows, KEEPIN_TYPE, item, hitArea, actualMm, space, settings, bestGap);
    }
  }
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {{ settings?: object, items?: any[], checkKeepout?: boolean, checkKeepin?: boolean }} [options]
 */
function runDrcArea(db, options = {}) {
  if (options.items) requireReadableCopper(db);
  const started = Date.now();
  const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
  const checkKeepout = options.checkKeepout !== false;
  const checkKeepin = options.checkKeepin !== false;
  const items = routeObjects(options.items || loadConductors(db).items);
  const designRule = new DesignRuleService(db);
  /** @type {object[]} */
  const rows = [];

  if (checkKeepout) runKeepout(items, loadKeepouts(db), rows, settings, options);
  if (checkKeepin) runKeepin(db, designRule, items, loadKeepins(db), rows, settings, options);

  return {
    ok: true,
    type: "Route area",
    rows,
    conductors: items.length,
    elapsedMs: Date.now() - started,
  };
}

function runDrcRouteKeepout(db, options = {}) {
  const r = runDrcArea(db, { ...options, checkKeepout: true, checkKeepin: false });
  return { ...r, type: KEEPOUT_TYPE, rows: r.rows.filter((row) => row.type === KEEPOUT_TYPE) };
}

function runDrcRouteKeepin(db, options = {}) {
  const r = runDrcArea(db, { ...options, checkKeepout: false, checkKeepin: true });
  return { ...r, type: KEEPIN_TYPE, rows: r.rows.filter((row) => row.type === KEEPIN_TYPE) };
}

module.exports = {
  runDrcArea,
  runDrcRouteKeepout,
  runDrcRouteKeepin,
  KEEPOUT_TYPE,
  KEEPIN_TYPE,
};
