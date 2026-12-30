/**
 * @file drcElectrical.js
 * @brief 电气类 DRC 规则执行器（异网/同网间距 + AD 作用域规则、线宽、线长、连通性、孤铜、天线、盘中孔、焊盘栈、单点网络）。
 */

"use strict";

const { adDescriptor } = require("./adSpacing");
const { thermalClearance } = require("./thermalGeometry");
const { readThermalRules, readViaThermalOverrides, resolveThermalOverride } = require("../copper/thermalRules");
const { DesignRuleObjectType: T } = require("../DesignRuleService");
const { MM, group, item, json } = require("./drcBoard");
const { common, insideGap, pairs } = require("./drcReport");
const { shapeDistance } = require("./drcGeometry");
const { capShape } = require("./drcShapes");

function maxGap(board) {
  let max = 0;
  for (const r of board.rows("designrule_space")) max = Math.max(max, +r.space || 0);
  for (const r of board.rows("designrule_diff_track_width")) {
    max = Math.max(max, +r.mingap || 0, +r.defaultgap || 0);
  }
  return max;
}

function warnUnsupportedAd(r, adSpacing, minMm) {
  if (!adSpacing || !(adSpacing.unsupported > 0)) return;
  if (minMm != null && !r.plan.adSpacing) return;
  const names = Array.isArray(adSpacing.unsupportedRules) && adSpacing.unsupportedRules.length
    ? ": " + adSpacing.unsupportedRules.join(", ")
    : "";
  r.warn(`存在 ${adSpacing.unsupported} 条未支持的 AD 间距规则${names}`);
}

function clearance(r) {
  const {
    board: b,
    options: { minMm },
  } = r;
  const same = r.id === "sameNet";
  const adSpacing = r.plan.adSpacing || b.adSpacing;
  warnUnsupportedAd(r, adSpacing, minMm);
  if (same) thermal(r, adSpacing);
  // 与 V5 一致：未分配网络（net=0）在异网检查中仍视为彼此不同的网络。
  const items = same ? b.conductors.filter((a) => a.net > 0 && a.kind === "Via") : b.conductors;
  const diffPairs = b.diffPairs;
  const cache = new Map();
  const fallbackMm = r.plan.fallbackMm > 0 ? r.plan.fallbackMm : 0.2;
  let defaultSpacing;
  const margin = minMm ?? Math.max(maxGap(b), adSpacing ? adSpacing.maxGap : 0, same ? 0 : fallbackMm);
  if (!same && minMm == null && !adSpacing && !b.rows("designrule_space").length && items.length) {
    r.warn(`缺少间距矩阵，使用 ${fallbackMm} mm 回退值`);
  }
  const changed = r.plan.changedIds;
  const touched = (a) => changed.has(a.id) || (a.kind === "Pin" && changed.has(a.owner));
  let candidates = items;
  if (changed) {
    const edited = items.filter(touched);
    if (!edited.length) return;
    const pad = margin * MM;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const a of edited) {
      x0 = Math.min(x0, a.minX);
      y0 = Math.min(y0, a.minY);
      x1 = Math.max(x1, a.maxX + pad);
      y1 = Math.max(y1, a.maxY + pad);
    }
    candidates = items.filter((a) => a.minX <= x1 && a.maxX + pad >= x0 && a.minY <= y1 && a.maxY + pad >= y0);
  }
  const scope = r.plan.scope;
  const filterAfterPair = !!(scope && (scope.hasNetFilter || scope.hasRefFilter));
  for (const [a, c] of pairs(candidates, margin)) {
    if (changed && !touched(a) && !touched(c)) continue;
    // 配对后先按 scope 筛除两端都不命中的组合，保证如 USB* 对所有其他网络的完整检查。
    if (filterAfterPair && !r.matchesNetOrRef(a) && !r.matchesNetOrRef(c)) continue;
    const layer = common(a, c);
    if (layer == null || (a.net !== 0 && a.net === c.net) !== same) continue;

    let min = minMm;
    if (min == null && adSpacing) {
      const matched = adSpacing.match(adDescriptor(b, a, layer), adDescriptor(b, c, layer), { sameNet: same });
      if (matched !== undefined) min = matched;
    }
    if (min == null) {
      const key = [a.ruleType, a.net, c.ruleType, c.net, layer].join("/");
      if (!cache.has(key)) {
        let resolved;
        if (!same && (!a.net || !c.net)) {
          defaultSpacing ??= b.design.getSpacingDefault(b.db);
          resolved = b.design.getSpaceOfRuleLayerObjectTypes(defaultSpacing, layer, a.ruleType, c.ruleType, b.db);
        } else {
          resolved = b.rules.getRuleSpaceOfConductors(a.ruleType, a.net, layer, c.ruleType, c.net, layer, b.db).space;
        }
        if (!same && a.kind === "Track" && c.kind === "Track") {
          const rule = b.rules.getWidthRuleOfNet(a.net, b.db);
          if (rule.isDiff && diffPairs.get(a.net) && diffPairs.get(a.net) === diffPairs.get(c.net)) {
            const row = b
              .rows("designrule_diff_track_width")
              .find((w) => w.widthrulename === rule.ruleName && +w.layer === layer);
            if (+row?.mingap > 0) resolved = +row.mingap;
          }
        }
        if (!(resolved >= 0) || (!same && resolved === 0)) {
          resolved = same ? 0 : fallbackMm;
          if (!same) r.warn(`部分对象缺少间距约束，使用 ${fallbackMm} mm 回退值`);
        }
        cache.set(key, resolved);
      }
      min = cache.get(key);
    }
    if (!same && min === 0) continue;
    r.spacing(a, c, min);
  }
}

function thermal(r, adSpacing) {
  const b = r.board;
  const zones = new Map();
  for (const row of b.rows("copper_pour")) {
    let opts;
    if (row.properties_json) {
      const raw = json(row.properties_json);
      if (raw.version === 1) {
        const cfg = raw.fill_options_json;
        opts = typeof cfg === "string" ? json(cfg) : (cfg || {});
      }
    }
    if (!opts && row.raw_geom_json) {
      const raw = json(row.raw_geom_json);
      const config = raw.fill_options_json ?? raw.fill_options ?? raw;
      opts = typeof config === "string" ? json(config) : config;
    }
    if (!opts) continue;
    try {
      const rules = readThermalRules(opts, opts.pad_connection ?? (opts.thermal_relief ? "thermal" : "solid"));
      if (rules) zones.set(row.id, rules);
    } catch {
      /* 热焊盘规则无效时跳过该铜区 */
    }
  }
  if (!zones.size) return;
  let vias = new Map();
  try {
    vias = readViaThermalOverrides(b.db);
  } catch {
    vias = new Map();
  }
  const defs = new Map(b.rows("symbol_pin_def").map((d) => [d.id, d.raw_pin_obj]));
  const pins = new Map(b.rows("component_pin").map((p) => [p.id, defs.get(p.symbol_pin_def_id)]));
  const pads = group(
    b.conductors.filter((a) => a.frame && a.net),
    (a) => String(a.net),
  );
  const nets = new Map(b.rows("constraint_net").map((n) => [+n.id, n.samenetspace]));
  for (const copper of b.conductors) {
    if (copper.kind !== "Copper" || !zones.has(copper.id)) continue;
    for (const pad of pads.get(String(copper.net)) || []) {
      const layer = common(copper, pad);
      if (layer == null) continue;
      const kind = pad.kind === "Via" ? "via" : pad.ruleType === T.eSmdPin ? "smd" : "through";
      const rule = resolveThermalOverride(
        kind === "via" ? vias.get(pad.id) : pins.get(pad.id),
        zones.get(copper.id)[kind],
        kind,
        kind !== "via",
      );
      if (rule.pattern === "none" || rule.pattern === "full") continue;
      const space = b.design.getSpaceOfRuleLayerObjectTypes(
        nets.get(pad.net) || b.design.getSameSpacing(),
        layer,
        copper.ruleType,
        pad.ruleType,
        b.db,
      );
      let min = r.options.minMm;
      if (min == null && rule.gap == null && adSpacing) {
        const matched = adSpacing.match(adDescriptor(b, copper, layer), adDescriptor(b, pad, layer), { sameNet: true });
        if (matched !== undefined) min = matched;
      }
      if (min == null) {
        min = rule.gap != null ? rule.gap / MM : space;
      }
      if (!(min >= 0)) {
        r.warn("缺少热焊盘间距");
        continue;
      }
      const margin = min * MM;
      if (
        pad.minX > copper.maxX + margin ||
        pad.minY > copper.maxY + margin ||
        copper.minX > pad.maxX + margin ||
        copper.minY > pad.maxY + margin
      ) {
        continue;
      }
      r.checked++;
      const gap = thermalClearance(copper.shape, { ...pad, frame: pad.frame }, rule, margin);
      if (gap.ok && gap.d < margin - 1e-6) {
        r.issue(copper, pad, gap.d / MM, min, "≥", gap, "Thermal");
      }
    }
  }
}

function dimensions(r) {
  const { board: b, options } = r;
  const tracks = b.conductors.filter((a) => a.kind === "Track");
  const test = (a, actual, min, max) => {
    if (!r.matchesItem(a)) return;
    if (options.minMm != null || options.maxMm != null) {
      min = options.minMm;
      max = options.maxMm;
    } else if (!(min > 0 || max > 0)) {
      r.warn("部分对象缺少尺寸约束，可指定 minMm / maxMm");
      return;
    }
    r.checked++;
    if (min != null && actual < min - 1e-10) r.issue(a, undefined, actual, min, "≥", undefined, "Min");
    if ((max > 0 || options.maxMm === 0) && actual > max + 1e-10) {
      r.issue(a, undefined, actual, max, "≤", undefined, "Max");
    }
  };
  if (r.id === "trackLength") {
    const fallback = b.design.getTrackLengthRule();
    for (const net of group(tracks, (a) => (a.net ? String(a.net) : "track:" + a.id)).values()) {
      const rule = b.rules.getRuleLengthOfNet(net[0].net, b.db);
      const a = { ...net[0], layers: [...new Set(net.flatMap((t) => t.layers))] };
      test(
        a,
        net.reduce((sum, t) => sum + t.length, 0),
        rule.minMm > 0 ? rule.minMm : fallback.minMm,
        rule.maxMm > 0 ? rule.maxMm : fallback.maxMm,
      );
    }
    if (b.rows("constraint_net").some((n) => +n.minpropdelay > 0 || +n.maxpropdelay > 0)) {
      r.warn("仅检查蚀刻长度，未计算传播延迟");
    }
    return;
  }
  const cache = new Map();
  for (const a of tracks) {
    const layer = a.layers[0];
    const key = a.net + "/" + layer;
    if (!cache.has(key)) {
      const rule = b.rules.getWidthRuleOfNet(a.net, b.db);
      const row = {};
      if (rule.isDiff) b.design.getDiffTrackWidthOfRuleLayer(rule.ruleName, layer, row, b.db);
      else b.design.getTrackWidthOfRuleLayer(rule.ruleName, layer, row, b.db);
      cache.set(key, row);
    }
    const row = cache.get(key);
    test(a, a.width, +row.minwidth, +row.maxwidth);
  }
}

function singleNode(r) {
  const b = r.board;
  const nets = new Map();
  const netlist = b.rows("netlist");
  const names = new Map([...b.names].map(([id, n]) => [n, id]));
  const add = (net, pin) => {
    if (!net) return;
    if (!nets.has(net)) nets.set(net, new Set());
    nets.get(net).add(pin);
  };
  if (netlist.length) {
    for (const n of netlist) add(n.net_name, n.comp_name + "/" + n.pin_num);
  } else {
    for (const p of b.rows("component_pin")) {
      if (+p.net_id && !+p.is_mechanical) add(b.names.get(+p.net_id), p.id);
    }
  }
  const pins = group(b.rows("component_pin"), (p) => p.net_id);
  for (const [net, members] of nets) {
    r.checked++;
    if (members.size !== 1) continue;
    const id = names.get(net);
    const pin = pins.get(String(id))?.[0];
    const x = +pin?.abs_x_mm || 0;
    const y = +pin?.abs_y_mm || 0;
    const a = item("Net", String(id ?? net), pin ? [+pin.layer_from_id] : [], capShape(x, y, x, y, 0), id);
    if (id == null) {
      a.net = -1 - b.names.size;
      b.names.set(a.net, net);
    }
    if (!pin) r.warn("单点网络缺少可定位的实物引脚");
    r.issue(a, undefined, 1, 2, "≥");
  }
}

/** 连通分量分析：同一铜区的多个独立铜岛保持分离，直到几何接触证明连通。 */
function connectivity(board) {
  const parent = new Map();
  const id = (a) => [a.kind, a.id, a.kind === "Copper" ? a.owner : ""].join("/");
  function root(a) {
    let v = id(a);
    while (parent.has(v)) {
      const p = parent.get(v);
      if (parent.has(p)) parent.set(v, parent.get(p));
      v = p;
    }
    return v;
  }
  // Dropping an undecodable pour can create false islands, antennas and opens.
  // Exclude only those nets from connectivity; other geometric checks still run.
  const byNet = group(board.conductors, (a) => String(a.net));
  for (const pour of board.precisionPours || []) byNet.delete(String(pour.net));
  for (const [net, items] of byNet) {
    if (!+net) continue;
    for (const [a, b] of pairs(items, 0)) {
      if (common(a, b) == null || root(a) === root(b)) continue;
      if (shapeDistance(a.shape, b.shape, 0).d === 0) parent.set(root(a), root(b));
    }
  }
  const pins = group(
    board.conductors.filter((a) => a.kind === "Pin" && a.net > 0),
    root,
  );
  return (r) => {
    for (const [net, items] of byNet) {
      if (r.id === "unconnectedNet") {
        if (!+net) continue;
        const groups = [
          ...group(
            items.filter((a) => a.kind === "Pin"),
            root,
          ).values(),
        ];
        if (groups.length) r.checked++;
        for (const g of groups.slice(1)) r.issue(groups[0][0], g[0]);
      } else {
        for (const a of items) {
          if (r.id === "antenna" ? !["Via", "Track"].includes(a.kind) : a.kind !== "Copper") continue;
          r.checked++;
          if (!pins.has(root(a))) r.issue(a);
        }
      }
    }
  };
}

function padstacks(r) {
  const b = r.board;
  const map = new Map();
  const pair = (a, c) => JSON.stringify([a, c].sort());
  let margin = 0;
  for (const row of b.rows("designrule_via_space")) {
    if (!(+row.clearance >= 0)) continue;
    map.set(pair(row.padstack1, row.padstack2), +row.clearance);
    margin = Math.max(margin, +row.clearance);
  }
  if (!map.size && r.options.minMm == null) {
    r.warn("缺少焊盘栈间距矩阵，可指定 minMm");
    return;
  }
  const pads = b.conductors.filter((a) => a.kind === "Pin" || a.kind === "Via");
  for (const [a, c] of pairs(pads, r.options.minMm ?? margin)) {
    if (common(a, c) == null) continue;
    const min = r.options.minMm ?? map.get(pair(a.stack, c.stack));
    if (min != null) r.spacing(a, c, min);
  }
}

function viaOnSmd(r) {
  const d = r.board.design;
  const allowed = d.isViaOnSmdPinAllowed();
  const blind = d.isViaOnSmdPinBlindViaRequired();
  const full = d.isViaOnSmdPinFullyRequired();
  const centered = d.isViaOnSmdPinCenteredRequired();
  const pads = r.board.conductors.filter((a) => a.kind === "Via" || a.ruleType === T.eSmdPin);
  for (const [a, b] of pairs(pads, 0)) {
    const [v, p] = a.kind === "Via" ? [a, b] : [b, a];
    if (v.kind !== "Via" || p.ruleType !== T.eSmdPin || common(v, p) == null) continue;
    r.checked++;
    const gap = shapeDistance(v.shape, p.shape, 0);
    if (gap.d !== 0) continue;
    const off = Math.abs(v.minX + v.maxX - p.minX - p.maxX) > 1 || Math.abs(v.minY + v.maxY - p.minY - p.maxY) > 1;
    if (
      !allowed ||
      (blind && v.ruleType !== T.eBBVia && v.ruleType !== T.eMicroVia) ||
      (centered && off) ||
      (full && insideGap(v, p).d <= 0)
    ) {
      r.issue(v, p, 0, undefined, "", gap);
    }
  }
}

module.exports = { clearance, dimensions, singleNode, connectivity, padstacks, viaOnSmd };
