"use strict";

const { runDrc, executeDrc, drcCatalog, parseDrc } = require("./drcEngine");
const { rulesFromSettings } = require("./drcCatalog");
const { initDefault, checksFromSettings, levelSettings, Names } = require("./DrcSettingsService");
const { levelText } = require("./drcCommon");

const legacyNames = {
  differentNet: Names.DiffNet, sameNet: Names.SameNet, isolatedCopper: Names.IsoCopper,
  routeKeepout: Names.RouteKeepout, routeKeepin: Names.RouteKeepin, hole: Names.Hole,
  boardCutout: Names.BoardCutout, cavity: Names.Cavity,
};
const ruleOf = key => key === "boardCutout" ? "cutout" : key;
const rowTypes = new Map(Object.entries(legacyNames).map(([key, name]) => [ruleOf(key), name]));

/** Settings 和显式请求共用执行器。旧调用保留展示名称、等级和未截断的编辑反馈。 */
function runDrcAll(db, options = {}) {
  const { onBoard, onGeometry, drcSettings = initDefault(), settings, checks: overrides, fallbackMm, ...request } = options;
  if (["action", "rules", "scope", "params"].some(key => request[key] !== undefined)) {
    return runDrc(db, request, { onBoard, drcSettings: options.drcSettings });
  }
  const checks = { ...checksFromSettings(drcSettings), ...overrides };
  const selected = new Set(rulesFromSettings(drcSettings));
  for (const key of Object.keys(legacyNames)) {
    if (checks[key]) selected.add(ruleOf(key));
    else selected.delete(ruleOf(key));
  }
  const bands = { ...levelSettings(drcSettings), ...settings };
  const levels = [bands.mediumLevel, bands.highLevel].sort((a, b) => a - b);
  const summary = {};
  for (const name of Object.values(legacyNames)) summary[name] = { count: 0, elapsedMs: 0, enabled: false };
  let result;
  if (selected.size) {
    const plan = parseDrc({ rules: [...selected], levels });
    // 编辑反馈消费所有明细。显式 AI 请求仍遵守 parseDrc 的分页上限。
    plan.limit = Infinity;
    if (Number.isFinite(fallbackMm) && fallbackMm > 0) plan.fallbackMm = fallbackMm;
    result = executeDrc(db, plan, {
      onBoard(board, rows) {
        if (onBoard) onBoard(board, rows);
        else if (onGeometry) {
          const items = board.conductors.map(a => ({
            objectId: a.id, objectType: a.kind, layerFrom: Math.min(...a.layers),
            layerTo: Math.max(...a.layers), netId: a.net, netName: board.names.get(a.net) || "", shape: a.shape,
          }));
          onGeometry(items, rows);
        }
      },
    });
    if (result.precision) {
      summary.complete = false;
      summary.passed = false;
      summary.partial = true;
    }
    for (const r of result.results) {
      summary[rowTypes.get(r.id) ?? r.id] = { count: r.count, elapsedMs: r.elapsedMs, enabled: true, ...(r.partial ? { partial: true } : {}) };
    }
    for (const row of result.rows) {
      if (!rowTypes.has(row.ruleId)) continue;
      row.type = rowTypes.get(row.ruleId);
      row.level = levelText(bands, Number(row.actualValue), Number(row.ruleValue));
    }
  } else {
    if (onGeometry) onGeometry([], []);
    result = { ok: true, type: "DRC", rows: [], results: [], warnings: [], conductors: 0, truncated: false, elapsedMs: 0 };
  }
  return { ...result, summary, checks, enabledCount: selected.size };
}

module.exports = { runDrcAll, runDrc, executeDrc, drcCatalog, parseDrc };
