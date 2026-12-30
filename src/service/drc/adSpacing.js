"use strict";

const FUNCS = Object.assign(Object.create(null), {
  innet: "net",
  innetclass: "cls",
  onlayer: "layer",
  innamedpolygon: "poly",
  indifferentialpair: "diffPair",
});

// 对象对按 Lite 导体类型编号（与 src/altium/write/clearances.ts 一致）。
const OBJ_KINDS = ["", "track", "poly", "via", "via", "via", "smdpad", "thpad", "thpad", "via"];
const PREDICATES = Object.assign(Object.create(null), {
  istrack: [1],
  isarc: [1],
  inpolygon: [2],
  isregion: [2],
  isfill: [2],
  ispolygon: [2],
  isvia: [3, 4, 5, 9],
  isthruvia: [3],
  ispad: [6, 7, 8],
  isthrupin: [7],
  issmdpad: [6],
});

const SIMPLE_KINDS = ["poly", "net", "cls", "layer"];
const KIND_WEIGHT = { poly: 1, net: 1, cls: 2, layer: 4 };
const VALID_NET_SCOPES = new Set(["differentnets", "samenetonly", "anynet"]);
const MAX_PAREN_DEPTH = 64;

function norm(s) {
  if (typeof s !== "string" || s.length === 0) return "";
  if (s.charCodeAt(0) <= 32 && s.trim().length === 0) return "";
  return s.toLowerCase();
}

function isIdentStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentChar(c) {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

function tokenize(src) {
  if (typeof src !== "string") return null;
  const tokens = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    const c = src.charCodeAt(i);
    if (c <= 32) {
      i++;
      continue;
    }
    if (c === 40) {
      tokens.push({ t: "(" });
      i++;
      continue;
    }
    if (c === 41) {
      tokens.push({ t: ")" });
      i++;
      continue;
    }
    if (c === 39 || c === 34) {
      const quote = src[i++];
      let out = "";
      let closed = false;
      while (i < len) {
        const ch = src[i];
        if (ch === "\\" && i + 1 < len) {
          const next = src[i + 1];
          if (next === "'" || next === '"' || next === "\\") {
            out += next;
            i += 2;
            continue;
          }
        }
        if (ch === quote) {
          if (src[i + 1] === quote) {
            out += quote;
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        out += ch;
        i++;
      }
      if (!closed) return null;
      tokens.push({ t: "str", v: out });
      continue;
    }
    if (isIdentStart(c)) {
      const start = i++;
      while (i < len && isIdentChar(src.charCodeAt(i))) i++;
      tokens.push({ t: "id", v: src.slice(start, i).toLowerCase() });
      continue;
    }
    return null;
  }

  return tokens.length > 0 ? tokens : null;
}

function makeSimpleScope() {
  return { all: false, empty: false, net: null, cls: null, layer: null, poly: null };
}

function mergeSimple(target, source) {
  if (source.all) {
    target.all = true;
    return target;
  }
  for (let k = 0; k < SIMPLE_KINDS.length; k++) {
    const kind = SIMPLE_KINDS[k];
    const set = source[kind];
    if (!set) continue;
    let dst = target[kind];
    if (!dst) {
      dst = new Set();
      target[kind] = dst;
    }
    for (const v of set) dst.add(v);
  }
  return target;
}

function tryFlattenSimpleOr(node) {
  if (!node) return null;
  if (node.op === "all") return { all: true, empty: false };
  if (node.op === "empty") return { all: false, empty: true, net: null, cls: null, layer: null, poly: null };
  if (node.op === "fn") {
    if (node.kind === "diffPair") return null;
    const s = makeSimpleScope();
    s[node.kind] = new Set([node.val]);
    return s;
  }
  if (node.op === "or") {
    const s = makeSimpleScope();
    for (let i = 0; i < node.items.length; i++) {
      const sub = tryFlattenSimpleOr(node.items[i]);
      if (!sub) return null;
      mergeSimple(s, sub);
    }
    if (s.all) return { all: true, empty: false };
    s.empty = !(s.net || s.cls || s.layer || s.poly);
    return s;
  }
  return null;
}

function parseScope(src) {
  const tokens = tokenize(src);
  if (!tokens) return null;

  let pos = 0;

  function parsePrimary(depth) {
    if (depth > MAX_PAREN_DEPTH || pos >= tokens.length) return null;
    const tok = tokens[pos++];

    if (tok.t === "(") {
      const inner = parseOr(depth + 1);
      if (!inner || pos >= tokens.length || tokens[pos].t !== ")") return null;
      pos++;
      return inner;
    }

    if (tok.t !== "id") return null;

    if (tok.v === "all") return { op: "all" };

    const types = PREDICATES[tok.v];
    if (types) return { op: "obj", types };

    const kind = FUNCS[tok.v];
    if (!kind) return null;

    if (pos + 2 >= tokens.length) return null;
    if (tokens[pos].t !== "(" || tokens[pos + 1].t !== "str" || tokens[pos + 2].t !== ")") {
      return null;
    }
    const val = norm(tokens[pos + 1].v);
    pos += 3;
    if (!val) return { op: "empty" };
    return { op: "fn", kind, val };
  }

  function parseAnd(depth) {
    const first = parsePrimary(depth);
    if (!first) return null;
    if (pos >= tokens.length || tokens[pos].t !== "id" || tokens[pos].v !== "and") {
      return first;
    }
    const items = [first];
    while (pos < tokens.length && tokens[pos].t === "id" && tokens[pos].v === "and") {
      pos++;
      const next = parsePrimary(depth);
      if (!next) return null;
      items.push(next);
    }
    return { op: "and", items };
  }

  function parseOr(depth) {
    const first = parseAnd(depth);
    if (!first) return null;
    if (pos >= tokens.length || tokens[pos].t !== "id" || tokens[pos].v !== "or") {
      return first;
    }
    const items = [first];
    while (pos < tokens.length && tokens[pos].t === "id" && tokens[pos].v === "or") {
      pos++;
      const next = parseAnd(depth);
      if (!next) return null;
      items.push(next);
    }
    return { op: "or", items };
  }

  const ast = parseOr(0);
  if (!ast || pos !== tokens.length) return null;

  const flat = tryFlattenSimpleOr(ast);
  if (flat) return { ...flat, ast: null };
  return { all: false, empty: false, net: null, cls: null, layer: null, poly: null, ast };
}

function makeBuckets() {
  return { net: new Map(), cls: new Map(), layer: new Map(), poly: new Map() };
}

function addCount(freq, scope) {
  for (let k = 0; k < SIMPLE_KINDS.length; k++) {
    const kind = SIMPLE_KINDS[k];
    const set = scope[kind];
    if (!set) continue;
    const map = freq[kind];
    for (const val of set) {
      map.set(val, (map.get(val) || 0) + 1);
    }
  }
}

function scopeCost(freq, scope) {
  let cost = 0;
  for (let k = 0; k < SIMPLE_KINDS.length; k++) {
    const kind = SIMPLE_KINDS[k];
    const set = scope[kind];
    if (!set) continue;
    const map = freq[kind];
    const w = KIND_WEIGHT[kind];
    for (const val of set) {
      cost += (map.get(val) || 0) * w;
    }
  }
  return cost;
}

function layerMatches(target, layer, layers) {
  if (layer && layer === target) return true;
  if (layers) {
    for (let i = 0; i < layers.length; i++) {
      if (norm(layers[i]) === target) return true;
    }
  }
  return false;
}

function evalAst(node, net, layer, layers, poly, cls, diffPair, ruleType) {
  switch (node.op) {
    case "all":
      return true;
    case "empty":
      return false;
    case "fn":
      if (node.kind === "net") return !!net && net === node.val;
      if (node.kind === "poly") return !!poly && poly === node.val;
      if (node.kind === "diffPair") return !!diffPair && diffPair === node.val;
      if (node.kind === "layer") return layerMatches(node.val, layer, layers);
      if (node.kind === "cls") {
        if (!cls) return false;
        for (let i = 0; i < cls.length; i++) {
          if (norm(cls[i]) === node.val) return true;
        }
        return false;
      }
      return false;
    case "obj":
      return ruleType > 0 && node.types.includes(ruleType);
    case "and":
      for (let i = 0; i < node.items.length; i++) {
        if (!evalAst(node.items[i], net, layer, layers, poly, cls, diffPair, ruleType)) return false;
      }
      return true;
    case "or":
      for (let i = 0; i < node.items.length; i++) {
        if (evalAst(node.items[i], net, layer, layers, poly, cls, diffPair, ruleType)) return true;
      }
      return false;
    default:
      return false;
  }
}

function matchesScope(s, net, layer, layers, poly, cls, diffPair, ruleType) {
  if (s.all) return true;
  if (s.ast) return evalAst(s.ast, net, layer, layers, poly, cls, diffPair, ruleType);
  if (net && s.net && s.net.has(net)) return true;
  if (s.layer) {
    if (layer && s.layer.has(layer)) return true;
    if (layers) {
      for (let i = 0; i < layers.length; i++) {
        const l = norm(layers[i]);
        if (l && s.layer.has(l)) return true;
      }
    }
  }
  if (poly && s.poly && s.poly.has(poly)) return true;
  if (cls && s.cls) {
    const target = s.cls;
    for (let i = 0; i < cls.length; i++) {
      const c = norm(cls[i]);
      if (c && target.has(c)) return true;
    }
  }
  return false;
}

function scanBucket(bucket, bestId, oNet, oLayer, oLayers, oPoly, oCls, oDiffPair, oRuleType) {
  if (!bucket) return bestId;
  for (let i = 0; i < bucket.length; i++) {
    const entry = bucket[i];
    if (entry.id >= bestId) break;
    if (matchesScope(entry.other, oNet, oLayer, oLayers, oPoly, oCls, oDiffPair, oRuleType)) {
      return entry.id;
    }
  }
  return bestId;
}

function checkAny(anyIndex, bestId, net, layer, layers, poly, cls) {
  let id;
  if (net && (id = anyIndex.net.get(net)) !== undefined && id < bestId) bestId = id;
  if (bestId === 0) return 0;
  if (anyIndex.layer.size > 0) {
    if (layer && (id = anyIndex.layer.get(layer)) !== undefined && id < bestId) bestId = id;
    if (bestId === 0) return 0;
    if (layers) {
      for (let i = 0; i < layers.length; i++) {
        const l = norm(layers[i]);
        if (l && (id = anyIndex.layer.get(l)) !== undefined && id < bestId) {
          bestId = id;
          if (bestId === 0) return 0;
        }
      }
    }
  }
  if (poly && (id = anyIndex.poly.get(poly)) !== undefined && id < bestId) bestId = id;
  if (bestId === 0) return 0;
  if (cls && anyIndex.cls.size > 0) {
    const clsMap = anyIndex.cls;
    for (let i = 0; i < cls.length; i++) {
      const c = norm(cls[i]);
      if (c && (id = clsMap.get(c)) !== undefined && id < bestId) {
        bestId = id;
        if (bestId === 0) return 0;
      }
    }
  }
  return bestId;
}

function checkPair(
  pairIndex,
  bestId,
  net,
  layer,
  layers,
  poly,
  cls,
  oNet,
  oLayer,
  oLayers,
  oPoly,
  oCls,
  oDiffPair,
  oRuleType,
) {
  if (poly) {
    bestId = scanBucket(pairIndex.poly.get(poly), bestId, oNet, oLayer, oLayers, oPoly, oCls, oDiffPair, oRuleType);
    if (bestId === 0) return 0;
  }
  if (net) {
    bestId = scanBucket(pairIndex.net.get(net), bestId, oNet, oLayer, oLayers, oPoly, oCls, oDiffPair, oRuleType);
    if (bestId === 0) return 0;
  }
  if (cls && pairIndex.cls.size > 0) {
    const clsMap = pairIndex.cls;
    for (let i = 0; i < cls.length; i++) {
      const c = norm(cls[i]);
      if (c) {
        bestId = scanBucket(clsMap.get(c), bestId, oNet, oLayer, oLayers, oPoly, oCls, oDiffPair, oRuleType);
        if (bestId === 0) return 0;
      }
    }
  }
  if (pairIndex.layer.size > 0) {
    if (layer) {
      bestId = scanBucket(pairIndex.layer.get(layer), bestId, oNet, oLayer, oLayers, oPoly, oCls, oDiffPair, oRuleType);
      if (bestId === 0) return 0;
    }
    if (layers) {
      for (let i = 0; i < layers.length; i++) {
        const l = norm(layers[i]);
        if (l) {
          bestId = scanBucket(pairIndex.layer.get(l), bestId, oNet, oLayer, oLayers, oPoly, oCls, oDiffPair, oRuleType);
          if (bestId === 0) return 0;
        }
      }
    }
  }
  return bestId;
}

function buildView(rules) {
  const count = rules.length;
  let allAllId = count;

  for (let id = 0; id < count; id++) {
    const rule = rules[id];
    if (allAllId === count && rule.s1.all && rule.s2.all) {
      allAllId = id;
    }
  }

  const anyIndex = makeBuckets();
  const pairIndex = makeBuckets();
  const freq = makeBuckets();
  const extra = [];
  let hasAny = false;
  let hasPair = false;

  for (let id = 0; id < allAllId; id++) {
    const { s1, s2 } = rules[id];
    if (s1.ast || s2.ast || s1.all || s2.all) continue;
    addCount(freq, s1);
    addCount(freq, s2);
  }

  for (let id = 0; id < allAllId; id++) {
    const { s1, s2 } = rules[id];
    if (s1.ast || s2.ast) {
      extra.push({ id, s1, s2 });
      continue;
    }
    if (s1.all || s2.all) {
      const target = s1.all ? s2 : s1;
      for (let k = 0; k < SIMPLE_KINDS.length; k++) {
        const kind = SIMPLE_KINDS[k];
        const set = target[kind];
        if (!set) continue;
        const map = anyIndex[kind];
        for (const val of set) {
          if (!map.has(val)) map.set(val, id);
        }
        hasAny = true;
      }
      continue;
    }

    const indexed = scopeCost(freq, s1) <= scopeCost(freq, s2) ? s1 : s2;
    const other = indexed === s1 ? s2 : s1;
    const entry = { id, other };

    for (let k = 0; k < SIMPLE_KINDS.length; k++) {
      const kind = SIMPLE_KINDS[k];
      const set = indexed[kind];
      if (!set) continue;
      const map = pairIndex[kind];
      for (const val of set) {
        let bucket = map.get(val);
        if (!bucket) {
          bucket = [];
          map.set(val, bucket);
        }
        bucket.push(entry);
      }
      hasPair = true;
    }
  }

  return { rules, allAllId, anyIndex, pairIndex, extra, hasAny, hasPair };
}

function normalizeObjectClearances(raw) {
  if (raw === undefined || raw === null) return { ok: true, map: null, max: 0 };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false };
  const map = Object.create(null);
  let max = 0;
  let count = 0;
  for (const [rawKey, value] of Object.entries(raw)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return { ok: false };
    const parts = rawKey.split("-");
    if (parts.length !== 2) return { ok: false };
    const key = parts.map((p) => p.trim().toLowerCase()).sort().join("-");
    map[key] = value;
    if (value > max) max = value;
    count++;
  }
  return { ok: true, map: count > 0 ? map : null, max };
}

function resolveRuleGap(rule, aRuleType, bRuleType) {
  if (rule.useMatrix) return undefined;
  if (rule.objectClearances && aRuleType > 0 && bRuleType > 0) {
    const ka = OBJ_KINDS[aRuleType];
    const kb = OBJ_KINDS[bRuleType];
    if (ka && kb) {
      const key = ka <= kb ? ka + "-" + kb : kb + "-" + ka;
      if (Object.hasOwn(rule.objectClearances, key)) return rule.objectClearances[key];
    }
  }
  return rule.gapMm;
}

function compileSpacing(rules) {
  const list = Array.isArray(rules) ? rules : [];
  let unsupported = 0;
  const unsupportedRules = [];
  let maxGap = 0;
  const parsed = [];

  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (
      r &&
      typeof r === "object" &&
      (r.enabled === false ||
        r.enabled === 0 ||
        (typeof r.enabled === "string" && r.enabled.trim().toLowerCase() === "false"))
    ) {
      continue;
    }
    const label = (r && typeof r === "object" && typeof r.name === "string" && r.name.trim())
      ? r.name.trim()
      : "#" + (i + 1);

    if (!r || typeof r !== "object") {
      unsupported++;
      unsupportedRules.push(label);
      continue;
    }

    const netScopeRaw = typeof r.netScope === "string" ? r.netScope.trim().toLowerCase() : "differentnets";
    const netScope = netScopeRaw === "" ? "differentnets" : netScopeRaw;
    if (!VALID_NET_SCOPES.has(netScope)) {
      unsupported++;
      unsupportedRules.push(label);
      continue;
    }

    const oc = normalizeObjectClearances(r.objectClearances);
    if (!oc.ok) {
      unsupported++;
      unsupportedRules.push(label);
      continue;
    }

    const hasGap = typeof r.gapMm === "number" && Number.isFinite(r.gapMm) && r.gapMm >= 0;
    const gapMm = hasGap ? r.gapMm : (r.gapMm == null && oc.map ? undefined : NaN);
    if (gapMm !== undefined && !Number.isFinite(gapMm)) {
      unsupported++;
      unsupportedRules.push(label);
      continue;
    }

    const s1 = parseScope(r.scope1);
    const s2 = parseScope(r.scope2);
    if (!s1 || !s2) {
      unsupported++;
      unsupportedRules.push(label);
      continue;
    }

    if (gapMm !== undefined && gapMm > maxGap) maxGap = gapMm;
    if (oc.max > maxGap) maxGap = oc.max;
    if (s1.empty || s2.empty) continue;

    const priority =
      typeof r.priority === "number" && Number.isFinite(r.priority) ? r.priority : Infinity;
    parsed.push({
      s1,
      s2,
      gapMm,
      objectClearances: oc.map,
      useMatrix: r.useMatrix === true,
      netScope,
      priority,
      order: i,
    });
  }

  parsed.sort((a, b) => a.priority - b.priority || a.order - b.order);

  const diffView = buildView(parsed.filter((r) => r.netScope === "differentnets" || r.netScope === "anynet"));
  const sameView = buildView(parsed.filter((r) => r.netScope === "samenetonly" || r.netScope === "anynet"));

  function match(a, b, opts) {
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return undefined;

    const view = opts?.sameNet === true ? sameView : diffView;
    const count = view.rules.length;
    if (count === 0) return undefined;

    const aRuleType = Number(a.ruleType) || 0;
    const bRuleType = Number(b.ruleType) || 0;

    let bestId = view.allAllId;
    if (bestId === 0) return resolveRuleGap(view.rules[0], aRuleType, bRuleType);
    if (!view.hasAny && !view.hasPair && view.extra.length === 0) {
      return bestId < count ? resolveRuleGap(view.rules[bestId], aRuleType, bRuleType) : undefined;
    }

    const aNet = norm(a.net);
    const aLayer = norm(a.layer);
    const aLayers = Array.isArray(a.layers) && a.layers.length > 0 ? a.layers : null;
    const aPoly = norm(a.polygon);
    const aCls = Array.isArray(a.classes) && a.classes.length > 0 ? a.classes : null;
    const aDiffPair = norm(a.diffPair);

    const bNet = norm(b.net);
    const bLayer = norm(b.layer);
    const bLayers = Array.isArray(b.layers) && b.layers.length > 0 ? b.layers : null;
    const bPoly = norm(b.polygon);
    const bCls = Array.isArray(b.classes) && b.classes.length > 0 ? b.classes : null;
    const bDiffPair = norm(b.diffPair);

    if (view.hasAny) {
      bestId = checkAny(view.anyIndex, bestId, aNet, aLayer, aLayers, aPoly, aCls);
      if (bestId === 0) return resolveRuleGap(view.rules[0], aRuleType, bRuleType);
      bestId = checkAny(view.anyIndex, bestId, bNet, bLayer, bLayers, bPoly, bCls);
      if (bestId === 0) return resolveRuleGap(view.rules[0], aRuleType, bRuleType);
    }

    if (view.hasPair) {
      bestId = checkPair(
        view.pairIndex,
        bestId,
        aNet,
        aLayer,
        aLayers,
        aPoly,
        aCls,
        bNet,
        bLayer,
        bLayers,
        bPoly,
        bCls,
        bDiffPair,
        bRuleType,
      );
      if (bestId === 0) return resolveRuleGap(view.rules[0], aRuleType, bRuleType);
      bestId = checkPair(
        view.pairIndex,
        bestId,
        bNet,
        bLayer,
        bLayers,
        bPoly,
        bCls,
        aNet,
        aLayer,
        aLayers,
        aPoly,
        aCls,
        aDiffPair,
        aRuleType,
      );
      if (bestId === 0) return resolveRuleGap(view.rules[0], aRuleType, bRuleType);
    }

    if (view.extra.length > 0) {
      for (let i = 0; i < view.extra.length; i++) {
        const entry = view.extra[i];
        if (entry.id >= bestId) break;
        const m1 =
          matchesScope(entry.s1, aNet, aLayer, aLayers, aPoly, aCls, aDiffPair, aRuleType) &&
          matchesScope(entry.s2, bNet, bLayer, bLayers, bPoly, bCls, bDiffPair, bRuleType);
        const m2 =
          !m1 &&
          matchesScope(entry.s1, bNet, bLayer, bLayers, bPoly, bCls, bDiffPair, bRuleType) &&
          matchesScope(entry.s2, aNet, aLayer, aLayers, aPoly, aCls, aDiffPair, aRuleType);
        if (m1 || m2) {
          bestId = entry.id;
          break;
        }
      }
    }

    return bestId < count ? resolveRuleGap(view.rules[bestId], aRuleType, bRuleType) : undefined;
  }

  return { maxGap, unsupported, unsupportedRules, match };
}

// 统一展开网络、网类和叠层别名。铺铜和 DRC 都按相同的物理层匹配。
function adMetadata(project) {
  const { conductorLayers } = require("../../board/layerSpan");
  const data = {};
  data.names = new Map();
  data.netClasses = new Map();
  data.diffPairs = new Map();
  data.layers = new Map();
  data.layerAliases = new Map();
  for (const r of project.rows("constraint_net")) {
    const nid = +r.id;
    data.names.set(nid, r.netname);
    const clsRaw = String(r.netclass || "").trim();
    if (clsRaw) {
      data.netClasses.set(
        nid,
        clsRaw.split(/[,;]+/).map((s) => s.trim()).filter(Boolean),
      );
    }
    const dpRaw = String(r.diffpair || "").trim();
    if (dpRaw) data.diffPairs.set(nid, dpRaw);
  }
  for (const r of project.rows("layer")) {
    const lid = +r.layer_id;
    data.layers.set(lid, r.logical_layer_name || r.cad_layer_name);
    const aliases = new Set();
    if (r.logical_layer_name) aliases.add(String(r.logical_layer_name).trim());
    if (r.cad_layer_name) aliases.add(String(r.cad_layer_name).trim());
    if (aliases.size) data.layerAliases.set(lid, aliases);
  }
  data.order = conductorLayers(project).map(Number);
  const stackConductors = project.rows("layer_stack")
    .filter((r) => {
      const t = String(r.layer_type || "").trim().toLowerCase();
      return t === "signal" || t === "plane";
    })
    .sort((a, b) => (+a.ordinal || 0) - (+b.ordinal || 0));
  if (stackConductors.length === data.order.length) {
    for (let i = 0; i < data.order.length; i++) {
      const lid = data.order[i];
      const stackName = String(stackConductors[i].layer_name || "").trim();
      if (!stackName) continue;
      let aliases = data.layerAliases.get(lid);
      if (!aliases) {
        aliases = new Set();
        data.layerAliases.set(lid, aliases);
      }
      aliases.add(stackName);
    }
  }
  return data;
}

function adDescriptor(board, a, layer) {
  const aliases = board.layerAliases?.get(layer);
  return {
    net: board.names.get(a.net) || "",
    layer: board.layers.get(layer) || String(layer ?? ""),
    layers: aliases ? [...aliases] : [],
    polygon: a.polygonName || "",
    classes: board.netClasses.get(a.net) || [],
    diffPair: board.diffPairs?.get(a.net) || "",
    ruleType: a.ruleType || 0,
  };
}

module.exports = { compileSpacing, adMetadata, adDescriptor };
