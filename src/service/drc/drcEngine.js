/**
 * @file drcEngine.js
 * @brief 新版 DRC 统一执行入口：聚合 33 条规则调度、AI 路由参数校验、结构化输出与高亮回调。
 */

"use strict";

const { Board } = require("./drcBoard");
const { drcCatalog, parseDrc, describeDrc } = require("./drcCatalog");
const { Report, RuleLimitError } = require("./drcReport");
const electrical = require("./drcElectrical");
const physical = require("./drcPhysical");

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {ReturnType<typeof parseDrc>} plan
 * @param {{ onBoard?: (board: Board, rows: object[]) => void }} [options]
 */
function executeDrc(db, plan, options) {
  const started = Date.now();
  // 关闭全部开关时不加载工程几何，也不能把空结果当成通过。
  if (!plan.rules.length) {
    return {
      ok: true, type: "DRC", selection: plan.selection, results: [], rows: [], conductors: 0,
      warnings: ["当前 Lite 设置未启用任何 DRC 规则，未执行检查"],
      partial: false, truncated: false, elapsedMs: Date.now() - started,
      summary: { errors: 0, minErrors: 0, errorsLowerBound: false, ignored: 0, returned: 0,
        partial: false, truncated: false, complete: false, passed: false },
    };
  }
  const board = new Board(db, plan.rules);
  let graph;
  const connected = (report) => (graph ??= electrical.connectivity(board))(report);
  const handlers = {
    differentNet: electrical.clearance,
    sameNet: electrical.clearance,
    unconnectedNet: connected,
    isolatedCopper: connected,
    antenna: connected,
    singleNodeNet: electrical.singleNode,
    trackWidth: electrical.dimensions,
    trackLength: electrical.dimensions,
    routeKeepin: physical.areas,
    routeKeepout: physical.areas,
    viaOnSmdPin: electrical.viaOnSmd,
    padstack: electrical.padstacks,
    boardOutline: physical.areas,
    cutout: physical.areas,
    cavity: physical.areas,
    hole: physical.holes,
    componentHeight: physical.areas,
    componentKeepin: physical.areas,
    componentKeepout: physical.areas,
    componentArea: physical.components,
    componentBoard: physical.areas,
    componentAngle: physical.componentAngle,
    solderSolder: physical.films,
    solderSilkscreen: physical.films,
    missingSolder: physical.films,
    solderAnnularRing: physical.films,
    pastePaste: physical.films,
    pasteSilkscreen: physical.films,
    missingPaste: physical.films,
    pasteAnnularRing: physical.films,
    refDesCrossing: physical.films,
    silkscreenSilkscreen: physical.films,
    missingRefDes: physical.films,
  };
  const rows = [];
  const warnings = [...board.warnings];
  const scope = plan.scope;
  if (scope?.hasNetFilter) {
    const matches = (id, name) => scope.netIds.has(String(id)) ||
      scope.netNames.has(String(name || "").toLowerCase()) ||
      (!!name && scope.netPatterns.some(pattern => pattern.test(name)));
    const found = [...board.names].some(([id, name]) => matches(id, name)) ||
      board.conductors.some(item => matches(item.net, board.names.get(item.net)));
    if (!found) warnings.push("未找到指定网络");
  }
  if (scope?.hasLayerFilter) {
    const filter = new Report(board, plan, plan.rules[0]);
    if (![...board.layers.keys()].some(id => filter.matchesLayerId(id))) warnings.push("未找到指定层");
  }
  if (scope?.hasRefFilter) {
    const matches = ref => !!ref && scope.refDesPatterns.some(pattern => pattern.test(ref));
    const found = board.rows("component_instance").some(c => +c.placed_flag && matches(c.refdes)) ||
      [board.components, board.conductors, board.holes, board.silk, board.openings]
        .some(items => items.some(item => matches(item.ref)));
    if (!found) warnings.push("未找到匹配的器件位号");
  }
  let errors = 0;
  let ignored = 0;
  let partial = false;
  const results = plan.rules.map((id) => {
    const ruleStart = Date.now();
    const report = new Report(board, plan, id);
    try {
      handlers[id](report);
    } catch (err) {
      if (err instanceof RuleLimitError) {
        report.partial = true;
        report.truncated = true;
        report.warn(err.message);
      } else {
        throw err;
      }
    }
    for (const reason of report.problems) warnings.push(id + ": " + reason);
    const remaining = Math.max(0, plan.limit - rows.length);
    const added = Math.min(remaining, report.rows.length);
    for (let i = 0; i < added; i++) rows.push(report.rows[i]);
    const count = report.seen.size + report.unlisted - report.ignored;
    const ruleTruncated = report.truncated || added < count;
    if (report.partial) partial = true;
    errors += count;
    ignored += report.ignored;
    return {
      id,
      count,
      minCount: count,
      countLowerBound: report.partial,
      ignored: report.ignored,
      checked: report.checked,
      ...(report.clearance ? { clearance: report.clearance } : {}),
      partial: report.partial,
      truncated: ruleTruncated,
      elapsedMs: Date.now() - ruleStart,
      warnings: [...report.problems],
    };
  });
  const truncated = partial || rows.length < errors;
  if (typeof options?.onBoard === "function") options.onBoard(board, rows);
  return {
    ok: true,
    type: "DRC",
    rows,
    selection: plan.selection,
    conductors: board.conductors.length,
    results,
    warnings,
    partial,
    truncated,
    summary: {
      errors,
      minErrors: errors,
      errorsLowerBound: partial,
      ignored,
      returned: rows.length,
      partial,
      truncated,
      complete: !warnings.length && !partial,
      passed: !errors && !warnings.length && !partial,
    },
    elapsedMs: Date.now() - started,
  };
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {object} input
 * @param {{ drcSettings?: object, settingsSource?: string, onBoard?: (board: Board, rows: object[]) => void }} [options]
 */
function runDrc(db, input, options) {
  const plan = parseDrc(input, options);
  return plan === "catalog" ? describeDrc(options) : executeDrc(db, plan, options);
}

module.exports = { runDrc, executeDrc, drcCatalog, parseDrc };
