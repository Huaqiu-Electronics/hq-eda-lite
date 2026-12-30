/**
 * @file drcCatalog.js
 * @brief 新版 DRC 统一规则目录（33 项）、AI 路由请求校验与作用域匹配、V5 Settings 映射。
 */

"use strict";

const { boardError } = require("../../board/boardEdit");
const { compileSpacing } = require("./adSpacing");
const { Names, ruleOn, subRuleOn, initDefault } = require("./DrcSettingsService");

const spacing = ["minMm"];
const range = ["minMm", "maxMm"];
function rule(group, name, description, parameters = []) {
  return { group, name, description, parameters };
}

/** 稳定规则 ID 是唯一的调度键；自然语言标签永远不直接成为代码或 SQL。 */
const catalog = {
  differentNet: rule("conductor", "Different net", "异网导体净距，优先 AD/差分对间隙及工程间距矩阵", spacing),
  sameNet: rule("conductor", "Same net", "同网过孔重叠、热焊盘与铺铜避让（排除辐条）", spacing),
  unconnectedNet: rule("conductor", "Unconnected net", "同网引脚分属多个导电连通分量"),
  isolatedCopper: rule("conductor", "Isolated copper", "未直接或间接连接引脚的实际铺铜孤岛"),
  routeKeepin: rule("conductor", "Route keepin", "走线、过孔和铺铜超出允许布线区", spacing),
  routeKeepout: rule("conductor", "Route keepout", "走线、过孔和铺铜侵入禁布区", spacing),
  trackWidth: rule("conductor", "Track width", "按网络和层检查最小/最大线宽", range),
  trackLength: rule("conductor", "Track length", "按网络检查总蚀刻长度，不含传播延迟", range),
  antenna: rule("conductor", "Antenna", "未接到引脚的走线和过孔"),
  padstack: rule("conductor", "Padstack-Padstack", "焊盘栈间距，按工程栈名配对", spacing),
  viaOnSmdPin: rule("conductor", "Via on SMD pin", "盘中孔许可、盲孔、完整包含与居中要求"),
  singleNodeNet: rule("conductor", "Single node net", "网表中仅一个引脚的网络"),
  missingSolder: rule("nonConductor", "Missing solder", "外层引脚缺少同面阻焊开窗"),
  solderSolder: rule("nonConductor", "Solder-Solder", "同面阻焊间距", spacing),
  solderSilkscreen: rule("nonConductor", "Solder-Silkscreen", "阻焊与同面丝印间距", spacing),
  solderAnnularRing: rule("nonConductor", "Solder annular ring", "阻焊内缘至孔外缘最小环宽", spacing),
  missingPaste: rule("nonConductor", "Missing paste", "表贴引脚缺少同面钢网开窗"),
  pastePaste: rule("nonConductor", "Paste-Paste", "同面钢网间距", spacing),
  pasteSilkscreen: rule("nonConductor", "Paste-Silkscreen", "钢网与同面丝印间距", spacing),
  pasteAnnularRing: rule("nonConductor", "Paste annular ring", "钢网内缘至孔外缘最小环宽", spacing),
  missingRefDes: rule("nonConductor", "Missing Ref-Des symbol", "已放置器件缺少同面位号丝印"),
  silkscreenSilkscreen: rule("nonConductor", "Silkscreen-Silkscreen", "同面丝印间距", spacing),
  refDesCrossing: rule("nonConductor", "Ref-Des crossing", "同面位号丝印包围框交叉"),
  boardOutline: rule("nonConductor", "Board outline", "导体和孔到板框的边距与越界", spacing),
  cutout: rule("nonConductor", "Cutout", "导体和孔到板内开窗的间距", spacing),
  hole: rule("nonConductor", "Hole", "孔与孔、孔与非自身导体的间距（支持圆孔与槽孔）", spacing),
  cavity: rule("nonConductor", "Cavity", "导体和孔到腔体的间距", spacing),
  componentArea: rule("component", "Component area", "同面器件外形间距", spacing),
  componentHeight: rule("component", "Component height", "进入限高区间距范围后分别检查 From 和 To", spacing),
  componentKeepout: rule("component", "Component keepout", "器件侵入禁布区", spacing),
  componentKeepin: rule("component", "Component keepin", "器件超出布局区", spacing),
  componentBoard: rule("component", "Component board", "器件与板框间距", spacing),
  componentAngle: rule("component", "Component angle", "器件角度不在允许列表，默认 0/90/180/270 度", ["angles"]),
};

const ruleIds = Object.keys(catalog);
const drcCatalog = ruleIds.map((id) => ({ id, ...catalog[id] }));

function invalid(message) {
  throw boardError(400, "DRC: " + message);
}

function fields(input, allowed) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    invalid("expected JSON object");
  }
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) invalid("unknown field: " + key);
  }
  return input;
}

function numbers(input, length) {
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > 360 ||
    (length && input.length !== length) ||
    !input.every(Number.isFinite)
  ) {
    invalid("expected finite numeric array");
  }
  return input;
}

function globToRegExp(pattern) {
  const escaped = String(pattern)
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp("^" + escaped + "$", "i");
}

function asPatternArray(value, fieldName) {
  if (value === undefined) return [];
  const arr = Array.isArray(value) ? value : [value];
  if (!arr.length || !arr.every((v) => typeof v === "string" && v.trim().length > 0)) {
    invalid(fieldName + " must be a non-empty string or string array");
  }
  return arr.map((v) => v.trim());
}

/**
 * 编译 scope 对象，供 drcReport / drcElectrical 做配对后过滤（避免提前剪掉对端网络）。
 */
function compileScope(rawScope, legacy = {}) {
  const s = rawScope === undefined ? {} : fields(rawScope, [
    "netPattern",
    "netNames",
    "netIds",
    "layer",
    "layers",
    "layerNames",
    "refDesPattern",
    "bbox",
  ]);
  const netPatterns = asPatternArray(s.netPattern, "scope.netPattern").map(globToRegExp);
  const netNames = new Set(asPatternArray(s.netNames, "scope.netNames").map((n) => n.toLowerCase()));
  const netIds = new Set();
  if (legacy.netId != null) netIds.add(String(legacy.netId));
  if (s.netIds !== undefined) {
    if (!Array.isArray(s.netIds) || !s.netIds.length) invalid("scope.netIds must be a non-empty array");
    for (const v of s.netIds) {
      const str = String(v).trim();
      if (!/^\d+$/.test(str)) invalid("scope.netIds entries must be non-negative integers");
      netIds.add(str);
    }
  }
  const layers = new Set();
  if (legacy.layer !== undefined) layers.add(legacy.layer);
  if (s.layer !== undefined) {
    if (!Number.isSafeInteger(s.layer) || s.layer < 0) invalid("scope.layer must be a non-negative integer");
    layers.add(s.layer);
  }
  if (s.layers !== undefined) {
    if (!Array.isArray(s.layers) || !s.layers.length || !s.layers.every((v) => Number.isSafeInteger(v) && v >= 0)) {
      invalid("scope.layers must be non-negative integers");
    }
    for (const v of s.layers) layers.add(v);
  }
  const layerNames = new Set(asPatternArray(s.layerNames, "scope.layerNames").map((n) => n.toLowerCase()));
  const refDesPatterns = asPatternArray(s.refDesPattern, "scope.refDesPattern").map(globToRegExp);
  let bbox = legacy.bbox;
  if (s.bbox !== undefined) {
    bbox = numbers(s.bbox, 4);
    if (bbox[0] > bbox[2] || bbox[1] > bbox[3]) invalid("invalid scope.bbox");
  }
  const hasNetFilter = netPatterns.length > 0 || netNames.size > 0 || netIds.size > 0;
  const hasLayerFilter = layers.size > 0 || layerNames.size > 0;
  const hasRefFilter = refDesPatterns.length > 0;
  return {
    netPatterns,
    netNames,
    netIds,
    layers,
    layerNames,
    refDesPatterns,
    bbox,
    hasNetFilter,
    hasLayerFilter,
    hasRefFilter,
    active: hasNetFilter || hasLayerFilter || hasRefFilter || !!bbox,
  };
}

function settingsSelection(context = {}) {
  const enabled = rulesFromSettings(context.drcSettings ?? initDefault());
  return {
    mode: "settings",
    source: context.settingsSource ?? (context.drcSettings ? "provided" : "liteDefaults"),
    enabled,
    disabled: ruleIds.filter(id => !enabled.includes(id)),
  };
}

/** 查询目录时直接展示当前开关，调用方不必执行检查来推测配置。 */
function describeDrc(context = {}) {
  return { ok: true, rules: drcCatalog, settings: settingsSelection(context) };
}

// settings 使用 Lite 的会话开关。不能从缺失的导入信息推断原始 CAD 的开关。
function parseDrc(input, context = {}) {
  const req = fields(input, [
    "action",
    "rules",
    "scope",
    "params",
    "levels",
    "limit",
    "bbox",
    "layer",
    "netId",
    "reviewed",
    "changedIds",
    "highlight",
    "adRules",
  ]);
  if (req.action === "catalog") {
    fields(req, ["action"]);
    return "catalog";
  }
  if (req.action !== undefined && req.action !== "run" && req.action !== "update") {
    invalid("unknown action");
  }
  const useSettings = req.rules === "settings";
  const selection = useSettings ? settingsSelection(context)
    : { mode: req.rules === "all" ? "all" : "explicit", source: "request" };
  const ids = useSettings ? selection.enabled : req.rules === "all" ? ruleIds : req.rules;
  if (!Array.isArray(ids) || (!ids.length && !useSettings)) {
    invalid("rules must be a non-empty array of IDs, 'settings' or 'all'");
  }
  for (const id of ids) {
    if (!ruleIds.includes(id)) invalid("unknown rule ID: " + JSON.stringify(id));
  }
  const rules = [...new Set(ids)];
  const rawParams = fields(req.params === undefined ? {} : req.params, rules);
  const params = {};
  if (req.adRules !== undefined && !Array.isArray(req.adRules)) invalid("adRules must be an array");
  let adRules = req.adRules;
  for (const id of rules) {
    if (!Object.hasOwn(rawParams, id)) continue;
    const allowed = id === "differentNet"
      ? [...catalog[id].parameters, "adRules"]
      : catalog[id].parameters;
    const p = fields(rawParams[id], allowed);
    for (const v of [p.minMm, p.maxMm]) {
      if (v !== undefined && (!Number.isFinite(v) || !Number.isSafeInteger(Math.round(v * 1e6)) || v < 0)) {
        invalid(id + " requires non-negative mm within database range");
      }
    }
    if (p.minMm > p.maxMm) invalid(id + " minMm > maxMm");
    if (p.angles !== undefined) numbers(p.angles);
    if (p.adRules !== undefined) {
      if (!Array.isArray(p.adRules)) invalid(id + ".adRules must be an array");
      adRules = p.adRules;
    }
    const clean = { ...p };
    delete clean.adRules;
    params[id] = clean;
  }
  const settings = useSettings ? context.drcSettings : undefined;
  const levels = req.levels === undefined
    ? [settings?.m_nMediumLevel ?? 5, settings?.m_nHighLevel ?? 10].sort((a, b) => a - b)
    : numbers(req.levels, 2);
  if (levels[0] < 0 || levels[0] > levels[1]) invalid("levels must be ascending percentages");
  const limit = req.limit === undefined ? 1000 : req.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20000) invalid("limit must be 1..20000");
  const bbox = req.bbox === undefined ? undefined : numbers(req.bbox, 4);
  if (bbox && (bbox[0] > bbox[2] || bbox[1] > bbox[3])) invalid("invalid bbox");
  const layer = req.layer;
  if (layer !== undefined && (!Number.isSafeInteger(layer) || layer < 0)) invalid("invalid layer");
  const netId = req.netId;
  if (netId !== undefined && (typeof netId !== "string" || !/^\d+$/.test(netId))) invalid("invalid netId");
  const scope = compileScope(req.scope, { netId, layer, bbox });
  const reviewed = new Map();
  if (req.reviewed !== undefined) {
    if (req.action !== "update" || !Array.isArray(req.reviewed)) invalid("reviewed requires update");
    for (const item of req.reviewed) {
      const { id, status } = fields(item, ["id", "status"]);
      if (typeof id !== "string" || !id || (status !== "Approved" && status !== "Ignore")) {
        invalid("invalid review");
      }
      reviewed.set(id, status);
    }
  }
  let changedIds;
  if (req.changedIds !== undefined) {
    if (!Array.isArray(req.changedIds) || !req.changedIds.every((v) => typeof v === "string" && v.length > 0)) {
      invalid("changedIds must be non-empty strings");
    }
    changedIds = new Set(req.changedIds);
  }
  if (req.highlight !== undefined && typeof req.highlight !== "boolean") {
    invalid("highlight must be a boolean");
  }
  const adSpacing = adRules ? compileSpacing(adRules) : undefined;
  return {
    action: req.action || "run",
    selection,
    rules,
    params,
    scope,
    levels,
    limit,
    bbox: scope.bbox,
    layer: scope.layers.size === 1 ? [...scope.layers][0] : layer,
    netId: scope.netIds.size === 1 ? [...scope.netIds][0] : netId,
    reviewed,
    changedIds,
    adSpacing,
    highlight: req.highlight === true,
  };
}

/** 将 V5 DrcSettingsService JSON 映射到统一规则 ID 列表。 */
function rulesFromSettings(drcSettings) {
  const out = [];
  const pushIf = (on, id) => {
    if (on) out.push(id);
  };
  pushIf(ruleOn(drcSettings, Names.DiffNet), "differentNet");
  pushIf(ruleOn(drcSettings, Names.SameNet), "sameNet");
  pushIf(ruleOn(drcSettings, Names.UnconNet), "unconnectedNet");
  pushIf(ruleOn(drcSettings, Names.SingleNodeNet), "singleNodeNet");
  pushIf(ruleOn(drcSettings, Names.IsoCopper), "isolatedCopper");
  pushIf(ruleOn(drcSettings, Names.ComArea), "componentArea");
  pushIf(ruleOn(drcSettings, Names.ComHeight), "componentHeight");
  pushIf(ruleOn(drcSettings, Names.ComKeepout), "componentKeepout");
  pushIf(ruleOn(drcSettings, Names.ComKeepin), "componentKeepin");
  pushIf(ruleOn(drcSettings, Names.ComBoard), "componentBoard");
  pushIf(ruleOn(drcSettings, Names.ComAngle), "componentAngle");
  pushIf(ruleOn(drcSettings, Names.RouteKeepin), "routeKeepin");
  pushIf(ruleOn(drcSettings, Names.RouteKeepout), "routeKeepout");
  pushIf(ruleOn(drcSettings, Names.BoardOutline), "boardOutline");
  pushIf(ruleOn(drcSettings, Names.BoardCutout), "cutout");
  pushIf(ruleOn(drcSettings, Names.Cavity), "cavity");
  pushIf(ruleOn(drcSettings, Names.Hole), "hole");
  pushIf(ruleOn(drcSettings, Names.TrackWidth), "trackWidth");
  pushIf(ruleOn(drcSettings, Names.TrackLength), "trackLength");
  pushIf(ruleOn(drcSettings, Names.Antenna), "antenna");
  pushIf(ruleOn(drcSettings, Names.PadPad), "padstack");
  pushIf(ruleOn(drcSettings, Names.ViaOnPin), "viaOnSmdPin");
  pushIf(subRuleOn(drcSettings, Names.Silksceen, Names.SilkMiss), "missingRefDes");
  pushIf(subRuleOn(drcSettings, Names.Silksceen, Names.SilkCross), "refDesCrossing");
  pushIf(subRuleOn(drcSettings, Names.Silksceen, Names.SilkSilk), "silkscreenSilkscreen");
  pushIf(subRuleOn(drcSettings, Names.Solder, Names.SolderMiss), "missingSolder");
  pushIf(subRuleOn(drcSettings, Names.Solder, Names.SolderSolder), "solderSolder");
  pushIf(subRuleOn(drcSettings, Names.Solder, Names.SolderSilk), "solderSilkscreen");
  pushIf(subRuleOn(drcSettings, Names.Solder, Names.SolderAnnular), "solderAnnularRing");
  pushIf(subRuleOn(drcSettings, Names.Paste, Names.PasteMiss), "missingPaste");
  pushIf(subRuleOn(drcSettings, Names.Paste, Names.PastePaste), "pastePaste");
  pushIf(subRuleOn(drcSettings, Names.Paste, Names.PasteSilk), "pasteSilkscreen");
  pushIf(subRuleOn(drcSettings, Names.Paste, Names.PasteAnnular), "pasteAnnularRing");
  return [...new Set(out)];
}

module.exports = {
  catalog,
  ruleIds,
  drcCatalog,
  describeDrc,
  parseDrc,
  compileScope,
  rulesFromSettings,
};
