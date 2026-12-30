/** Rules6 (mirrors AltiumRuleScan.cpp). */

import type { AltiumRule } from "./types.js";
import { auToMm, parseLenMm, parseProps, propGet, rd32, type PropMap } from "./util.js";

const KEPT = new Set([
  "CLEARANCE",
  "WIDTH",
  "ROUTINGVIAS",
  "DIFFPAIRSROUTING",
  "HOLETOHOLECLEARANCE",
  "BOARDOUTLINECLEARANCE",
  "SOLDERMASKEXPANSION",
  "PASTEMASKEXPANSION",
  "PLANECLEARANCE",
  "POLYGONCONNECT",
  "PLANECONNECT",
  "HOLESIZE",
  "MATCHEDLENGTHS",
]);

function firstLen(props: PropMap, keys: string[]): number {
  for (const key of keys) {
    const v = propGet(props, key);
    if (v) return parseLenMm(v);
  }
  return 0;
}

function isScopeAll(scope: string): boolean {
  return scope.trim().toLowerCase() === "all";
}

function asciiScope1(props: PropMap): string {
  let scope = propGet(props, "SCOPE1EXPRESSION").trim();
  if (scope) return scope;
  const kind = propGet(props, "SCOPE1_0_KIND").trim();
  const value = propGet(props, "SCOPE1_0_VALUE").trim();
  if (kind.toLowerCase() === "board" || value.toLowerCase() === "board" || value.toLowerCase() === "all") {
    return "All";
  }
  return value;
}

export function fillAltiumRuleFromProps(props: PropMap, rule: AltiumRule): boolean {
  if (props.size === 0) return false;
  const kindRaw = propGet(props, "RULEKIND").trim();
  if (!KEPT.has(kindRaw.toUpperCase())) return false;

  rule.name = propGet(props, "NAME").trim();
  rule.kind = kindRaw;
  rule.priority = Number.parseInt(propGet(props, "PRIORITY", "1"), 10);
  rule.enabled = propGet(props, "ENABLED", "TRUE").toUpperCase() !== "FALSE";
  // 禁用规则默认丢弃；阻焊/锡膏扩边保留（AD075「from CAM settings」ENABLED=FALSE 仍有 EXPANSION=2mil，金标跟此值）。
  const kindUpEarly = kindRaw.toUpperCase();
  if (
    !rule.enabled &&
    kindUpEarly !== "SOLDERMASKEXPANSION" &&
    kindUpEarly !== "PASTEMASKEXPANSION"
  ) {
    return false;
  }
  rule.scope1 = asciiScope1(props);
  rule.scope2 = propGet(props, "SCOPE2EXPRESSION").trim();
  if (!rule.scope2) {
    const kind2 = propGet(props, "SCOPE2_0_KIND").trim();
    const value2 = propGet(props, "SCOPE2_0_VALUE").trim();
    rule.scope2 = kind2.toLowerCase() === "board" || value2.toLowerCase() === "board" ? "All" : value2;
  }
  rule.scopeAll = isScopeAll(rule.scope1);
  rule.style = "";
  rule.gapMm = 0;
  rule.widthMm = 0;
  rule.minWidthMm = 0;
  rule.maxWidthMm = -1;
  rule.drillMm = 0;

  const kindUp = kindRaw.toUpperCase();
  if (kindUp === "CLEARANCE") {
    rule.netScope = propGet(props, "NETSCOPE", "DifferentNets").trim().toLowerCase();
    rule.objectClearances = {};
    for (const entry of propGet(props, "OBJECTCLEARANCES").split(";")) {
      const pair = /^ClearanceObj_(\w+)-ClearanceObj_(\w+):(\d+)$/i.exec(entry.trim());
      if (!pair || Number(pair[3]) > 0x7fffffff) continue;
      const key = [pair[1]!.toLowerCase(), pair[2]!.toLowerCase()].sort().join("-");
      rule.objectClearances[key] = auToMm(Number(pair[3]));
    }
  }
  if (
    kindUp === "CLEARANCE" ||
    kindUp === "HOLETOHOLECLEARANCE" ||
    kindUp === "BOARDOUTLINECLEARANCE"
  ) {
    rule.gapMm = firstLen(props, ["GAP", "GENERICCLEARANCE"]);
  } else if (kindUp === "WIDTH") {
    rule.widthMm = firstLen(props, ["PREFEREDWIDTH", "PREFERREDWIDTH", "TOPLAYER_PREFWIDTH", "WIDTH"]);
    rule.minWidthMm = firstLen(props, ["MINLIMIT", "MINWIDTH"]);
    rule.maxWidthMm = firstLen(props, ["MAXLIMIT", "MAXWIDTH"]);
    if (rule.maxWidthMm <= 0) rule.maxWidthMm = -1;
    if (rule.minWidthMm <= 0) rule.minWidthMm = rule.widthMm;
    if (rule.widthMm <= 0) rule.widthMm = rule.minWidthMm;
  } else if (kindUp === "ROUTINGVIAS") {
    rule.widthMm = firstLen(props, ["WIDTH", "MINWIDTH"]);
    rule.minWidthMm = firstLen(props, ["MINWIDTH"]);
    rule.maxWidthMm = firstLen(props, ["MAXWIDTH"]);
    if (rule.maxWidthMm <= 0) rule.maxWidthMm = -1;
    rule.drillMm = firstLen(props, ["HOLEWIDTH", "MINHOLEWIDTH"]);
  } else if (kindUp === "DIFFPAIRSROUTING") {
    rule.gapMm = firstLen(props, [
      "MOSTFREQGAP",
      "GAP",
      "MINLIMIT",
      "TOPLAYER_PREFGAP",
      "MIDLAYER1_PREFGAP",
      "BOTTOMLAYER_PREFGAP",
    ]);
    rule.widthMm = firstLen(props, [
      "TOPLAYER_PREFWIDTH",
      "MIDLAYER1_PREFWIDTH",
      "BOTTOMLAYER_PREFWIDTH",
      "WIDTH",
      "MINWIDTH",
      "PREFEREDWIDTH",
      "PREFERREDWIDTH",
    ]);
    rule.minWidthMm = firstLen(props, [
      "TOPLAYER_MINWIDTH",
      "MIDLAYER1_MINWIDTH",
      "BOTTOMLAYER_MINWIDTH",
      "MINWIDTH",
      "MINLIMIT",
    ]);
    if (rule.minWidthMm <= 0) rule.minWidthMm = rule.widthMm;
    if (rule.widthMm <= 0) rule.widthMm = rule.minWidthMm;
  } else if (kindUp === "SOLDERMASKEXPANSION" || kindUp === "PASTEMASKEXPANSION") {
    rule.gapMm = firstLen(props, ["EXPANSION"]);
    if (kindUp === "PASTEMASKEXPANSION") {
      const percent = Number(propGet(props, "PERCENT"));
      if (Number.isFinite(percent)) rule.pastePercent = percent;
    }
    if (kindUp === "SOLDERMASKEXPANSION") {
      const fromHole = propGet(props, "SOLDERMASKFROMHOLE").trim().toUpperCase();
      rule.solderFromHole = fromHole === "TRUE" || fromHole === "1";
    }
  } else if (kindUp === "PLANECLEARANCE") {
    rule.gapMm = firstLen(props, ["CLEARANCE", "GAP"]);
  } else if (kindUp === "POLYGONCONNECT") {
    rule.style = propGet(props, "CONNECTSTYLE").trim();
    rule.gapMm = firstLen(props, ["AIRGAPWIDTH"]);
    rule.widthMm = firstLen(props, ["RELIEFCONDUCTORWIDTH"]);
    rule.minWidthMm = Number.parseFloat(propGet(props, "RELIEFENTRIES", "0"));
  } else if (kindUp === "PLANECONNECT") {
    // 正式 PLANECONNECTSTYLE=Direct|Relief|…；不写热焊盘宏，仅 Direct+单网时同网免开窗。
    // 二进制常只存 PAD./VIA. 分流（AD019）；ASCII 常只存总项 PLANECONNECTSTYLE。
    rule.style = (
      propGet(props, "PLANECONNECTSTYLE") || propGet(props, "CONNECTSTYLE")
    ).trim();
    rule.stylePad = propGet(props, "PAD.PLANECONNECTSTYLE").trim();
    rule.styleVia = propGet(props, "VIA.PLANECONNECTSTYLE").trim();
    if (!rule.stylePad && rule.style) rule.stylePad = rule.style;
    if (!rule.styleVia && rule.style) rule.styleVia = rule.style;
    rule.gapMm = firstLen(props, ["RELIEFAIRGAP", "AIRGAPWIDTH"]);
    rule.widthMm = firstLen(props, ["RELIEFCONDUCTORWIDTH"]);
    rule.minWidthMm = Number.parseFloat(propGet(props, "RELIEFENTRIES", "0"));
    const reliefExp = firstLen(props, ["RELIEFEXPANSION"]);
    // PAD./VIA. 前缀 Relief 几何（AD013/074：All 规则分流存 pad/via 各自参数）。
    rule.padReliefAirgapMm = firstLen(props, ["PAD.RELIEFAIRGAP"]) || rule.gapMm;
    rule.padReliefConductorMm = firstLen(props, ["PAD.RELIEFCONDUCTORWIDTH"]) || rule.widthMm;
    rule.padReliefEntries =
      Number.parseFloat(propGet(props, "PAD.RELIEFENTRIES", "0")) || rule.minWidthMm;
    rule.padReliefExpansionMm =
      firstLen(props, ["PAD.RELIEFEXPANSION"]) || reliefExp;
    rule.viaReliefAirgapMm = firstLen(props, ["VIA.RELIEFAIRGAP"]) || rule.gapMm;
    rule.viaReliefConductorMm = firstLen(props, ["VIA.RELIEFCONDUCTORWIDTH"]) || rule.widthMm;
    rule.viaReliefEntries =
      Number.parseFloat(propGet(props, "VIA.RELIEFENTRIES", "0")) || rule.minWidthMm;
    rule.viaReliefExpansionMm =
      firstLen(props, ["VIA.RELIEFEXPANSION"]) || reliefExp;
  } else if (kindUp === "HOLESIZE") {
    rule.minWidthMm = firstLen(props, ["MINLIMIT"]);
    rule.maxWidthMm = firstLen(props, ["MAXLIMIT"]);
    if (rule.maxWidthMm <= 0) rule.maxWidthMm = -1;
    rule.widthMm = rule.minWidthMm;
  } else if (kindUp === "MATCHEDLENGTHS") {
    rule.gapMm = firstLen(props, ["TOLERANCE", "GAP"]);
  }
  return true;
}

export function parseAltiumRules(data: Buffer, rules: AltiumRule[], notes: string[] | null): void {
  if (!data.length) return;
  let pos = 0;
  let skipped = 0;
  while (pos + 6 <= data.length) {
    pos += 2;
    if (pos + 4 > data.length) break;
    const len = rd32(data, pos);
    pos += 4;
    if (len === 0 || pos + len > data.length) break;
    let payload = data.subarray(pos, pos + len);
    pos += len;
    const z = payload.indexOf(0);
    if (z >= 0) payload = payload.subarray(0, z);
    const props = parseProps(payload.toString("latin1"));
    if (props.size === 0) {
      skipped++;
      continue;
    }
    const rule: AltiumRule = {
      name: "",
      kind: "",
      style: "",
      scope1: "",
      scope2: "",
      priority: 1,
      enabled: true,
      scopeAll: false,
      gapMm: 0,
      widthMm: 0,
      minWidthMm: 0,
      maxWidthMm: -1,
      drillMm: 0,
    };
    if (fillAltiumRuleFromProps(props, rule)) rules.push(rule);
  }
  if (notes) {
    if (rules.length > 0) notes.push(`Rules6 收录规则 ${rules.length} 条。`);
    if (skipped > 0) notes.push(`Rules6 跳过空记录 ${skipped} 条。`);
  }
}
