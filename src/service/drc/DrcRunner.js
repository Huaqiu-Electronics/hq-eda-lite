/**
 * @file DrcRunner.js
 * @brief 按 DRC Settings 启用项聚合执行，对齐 PCB_V5 DrcCheckAsync 调度。
 */

"use strict";

const { loadConductors, runDrcDiffNet, runDrcSameNet } = require("./DrcDiffCheck");
const { runDrcIsoCopper } = require("./DrcIsoCheck");
const { runDrcRouteKeepout, runDrcRouteKeepin } = require("./DrcAreaCheck");
const { runDrcHole } = require("./DrcHoleCheck");
const { runDrcBoardCutout, runDrcCavity } = require("./DrcBoardCheck");
const { DEFAULT_SETTINGS } = require("./drcCommon");
const { beginDrcParallel, endDrcParallel } = require("./drcParallel");
const {
  initDefault,
  checksFromSettings,
  levelSettings,
  Names,
} = require("./DrcSettingsService");

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {{
 *   drcSettings?: object,
 *   settings?: object,
 *   checks?: object,
 *   fallbackMm?: number,
 *   onGeometry?: (items: any[], rows: any[]) => void,
 * }} [options]
 */
function runDrcAll(db, options = {}) {
  const started = Date.now();
  const drcSettings = options.drcSettings || initDefault();
  const checks = {
    ...checksFromSettings(drcSettings),
    ...(options.checks || {}),
  };
  const levels = { ...DEFAULT_SETTINGS, ...levelSettings(drcSettings), ...(options.settings || {}) };
  const shared = { settings: levels, fallbackMm: options.fallbackMm };

  const needConductors =
    checks.isolatedCopper ||
    checks.differentNet ||
    checks.sameNet ||
    checks.routeKeepout ||
    checks.routeKeepin ||
    checks.boardCutout ||
    checks.cavity;

  beginDrcParallel();
  try {
    const items = needConductors ? loadConductors(db).items : [];
    /** @type {object[]} */
    const rows = [];
    /** @type {Record<string, { count: number, elapsedMs: number, enabled: boolean }>} */
    const summary = {};

    const take = (key, enabled, result) => {
      const list = enabled && Array.isArray(result?.rows) ? result.rows : [];
      if (enabled) rows.push(...list);
      summary[key] = {
        count: list.length,
        elapsedMs: result?.elapsedMs || 0,
        enabled: !!enabled,
      };
    };

    take(Names.IsoCopper, checks.isolatedCopper, checks.isolatedCopper ? runDrcIsoCopper(db, { items }) : null);
    take(Names.DiffNet, checks.differentNet, checks.differentNet ? runDrcDiffNet(db, { ...shared, items }) : null);
    take(Names.SameNet, checks.sameNet, checks.sameNet ? runDrcSameNet(db, { ...shared, items }) : null);
    take(Names.RouteKeepout, checks.routeKeepout, checks.routeKeepout ? runDrcRouteKeepout(db, { ...shared, items }) : null);
    take(Names.RouteKeepin, checks.routeKeepin, checks.routeKeepin ? runDrcRouteKeepin(db, { ...shared, items }) : null);
    take(Names.Hole, checks.hole, checks.hole ? runDrcHole(db, shared) : null);
    take(Names.BoardCutout, checks.boardCutout, checks.boardCutout ? runDrcBoardCutout(db, { ...shared, items }) : null);
    take(Names.Cavity, checks.cavity, checks.cavity ? runDrcCavity(db, { ...shared, items }) : null);

    if (options.onGeometry) options.onGeometry(items, rows);
    const enabledCount = Object.values(summary).filter((s) => s.enabled).length;
    return {
      ok: true,
      type: "DRC",
      rows,
      conductors: items.length,
      summary,
      checks,
      enabledCount,
      truncated: false,
      elapsedMs: Date.now() - started,
    };
  } finally {
    endDrcParallel();
  }
}

module.exports = { runDrcAll };
