/**
 * @file DrcSettingsService.js
 * @brief JS 版 DRC 设置，对齐 PCB_V5 DrcSettings / DrcSettingsService。
 *
 * 数据形状与 V5 JSON 一致：
 *   { m_vecConductorsInfos, m_vecNonConductorsInfos, m_nHighLevel, m_nMediumLevel, m_nLowLevel }
 * 每项：{ strName, bEnable, vecSubInfos:[{ strName, type, strValue }] }
 */

"use strict";

/** @brief 与 V5 DrcSpace 常量同名。 */
const Names = Object.freeze({
  DiffNet: "Different net clearance",
  SameNet: "Same net clearance",
  UnconNet: "Unconnected net",
  IsoCopper: "Isolated copper",
  ComArea: "Component area",
  ComHeight: "Component height",
  ComKeepout: "Component keepout",
  ComKeepin: "Component keepin",
  ComBoard: "Component board",
  ComAngle: "Component angle",
  RouteKeepin: "Route keepin",
  RouteKeepout: "Route keepout",
  BoardOutline: "Board outline",
  BoardCutout: "Board cutout",
  Cavity: "Cavity",
  Hole: "Hole",
  TrackWidth: "Track Width",
  TrackLength: "Track length",
  Antenna: "Antenna",
  AntennaVia: "Via",
  AntennaRoute: "Route",
  PadPad: "Padstack-Padstack",
  ViaOnPin: "Via on SMD pin",
  Silksceen: "Silksceen",
  SilkMiss: "Missing Ref-Des Symbol",
  SilkCross: "Ref-Des crossing",
  SilkSilk: "Silkscreen-Silkscreen",
  SilkSolder: "Silksceen solder",
  SilkPaste: "Silksceen paste",
  SilkHole: "Silksceen Hole",
  Solder: "Solder",
  SolderMiss: "Missing Solder",
  SolderSolder: "Solder-Solder",
  SolderSilk: "Solder-Silkscreen",
  SolderAnnular: "Solder Annularring",
  Paste: "Paste",
  PasteMiss: "Missing Paste",
  PastePaste: "Paste-Paste",
  PasteSilk: "Paste-Silkscreen",
  PasteAnnular: "Paste Annularring",
  RefDesPosition: "Ref-Des position",
  SingleNodeNet: "Single node net",
});

/** Lite 已实现、可实际执行的规则名（全部 33 项统一规则覆盖范围）。 */
const IMPLEMENTED = Object.freeze(
  new Set([
    Names.DiffNet,
    Names.SameNet,
    Names.UnconNet,
    Names.SingleNodeNet,
    Names.IsoCopper,
    Names.ComArea,
    Names.ComHeight,
    Names.ComKeepout,
    Names.ComKeepin,
    Names.ComBoard,
    Names.ComAngle,
    Names.RouteKeepin,
    Names.RouteKeepout,
    Names.BoardOutline,
    Names.BoardCutout,
    Names.Cavity,
    Names.Hole,
    Names.TrackWidth,
    Names.TrackLength,
    Names.Antenna,
    Names.PadPad,
    Names.ViaOnPin,
    Names.Silksceen,
    Names.SilkMiss,
    Names.SilkCross,
    Names.SilkSilk,
    Names.Solder,
    Names.SolderMiss,
    Names.SolderSolder,
    Names.SolderSilk,
    Names.SolderAnnular,
    Names.Paste,
    Names.PasteMiss,
    Names.PastePaste,
    Names.PasteSilk,
    Names.PasteAnnular,
  ]),
);

/** 严格布尔解析：仅 true / 1 / "true" / "1"（大小写及首尾空白不敏感）为 true。 */
function parseBool(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    return s === "true" || s === "1";
  }
  return false;
}

/** @param {string} name @param {boolean} enable @param {object[]} [subs] */
function info(name, enable, subs = []) {
  return { strName: name, bEnable: parseBool(enable), vecSubInfos: subs.map((s) => ({ ...s })) };
}

/** @param {string} name @param {string|boolean|number} value */
function subBool(name, value = "false") {
  return { strName: name, type: "bool", strValue: parseBool(value) ? "true" : "false" };
}

/** 与 V5 DrcSettings::initDefault 一致的默认集（仅 DiffNet 默认启用）。 */
function initDefault() {
  return {
    m_nHighLevel: 10,
    m_nMediumLevel: 5,
    m_nLowLevel: 0,
    m_vecConductorsInfos: [
      info(Names.DiffNet, true),
      info(Names.SameNet, false),
      info(Names.UnconNet, false),
      info(Names.SingleNodeNet, false),
      info(Names.IsoCopper, false),
      info(Names.ComArea, false),
      info(Names.ComHeight, false),
      info(Names.ComKeepout, false),
      info(Names.ComKeepin, false),
      info(Names.ComBoard, false),
      info(Names.ComAngle, false),
      info(Names.RouteKeepin, false),
      info(Names.RouteKeepout, false),
      info(Names.BoardOutline, false),
      info(Names.BoardCutout, false),
      info(Names.Cavity, false),
      info(Names.TrackWidth, false),
      info(Names.TrackLength, false),
      info(Names.Antenna, false, [subBool(Names.AntennaVia), subBool(Names.AntennaRoute)]),
      info(Names.ViaOnPin, false),
    ],
    m_vecNonConductorsInfos: [
      info(Names.Silksceen, false, [subBool(Names.SilkMiss), subBool(Names.SilkCross), subBool(Names.SilkSilk)]),
      info(Names.SilkSolder, false),
      info(Names.SilkPaste, false),
      info(Names.SilkHole, false),
      info(Names.Solder, false, [
        subBool(Names.SolderMiss),
        subBool(Names.SolderSolder),
        subBool(Names.SolderSilk),
        subBool(Names.SolderAnnular),
      ]),
      info(Names.Paste, false, [
        subBool(Names.PasteMiss),
        subBool(Names.PastePaste),
        subBool(Names.PasteSilk),
        subBool(Names.PasteAnnular),
      ]),
      info(Names.RouteKeepin, false),
      info(Names.RouteKeepout, false),
      info(Names.Hole, false),
      info(Names.PadPad, false),
      info(Names.RefDesPosition, false),
    ],
  };
}

function cloneSettings(src) {
  return JSON.parse(JSON.stringify(src));
}

function serialize(settings, indent = 4) {
  return JSON.stringify(settings, null, indent);
}

function deserialize(jsonText) {
  if (!jsonText || !String(jsonText).trim()) return null;
  try {
    const obj = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    return obj;
  } catch {
    return null;
  }
}

/**
 * 合并提交快照到默认骨架（对齐 DrcSettingsService::saveRuleJson）。
 * @param {object|string} submitted
 * @returns {{ ok: true, settings: object } | { ok: false, error: string }}
 */
function saveRuleJson(submitted) {
  const parsed = typeof submitted === "string" ? deserialize(submitted) : submitted;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "DRC settings JSON parse failed" };
  }
  const next = initDefault();
  if (Number.isFinite(Number(parsed.m_nHighLevel))) next.m_nHighLevel = Number(parsed.m_nHighLevel);
  if (Number.isFinite(Number(parsed.m_nMediumLevel))) next.m_nMediumLevel = Number(parsed.m_nMediumLevel);
  if (Number.isFinite(Number(parsed.m_nLowLevel))) next.m_nLowLevel = Number(parsed.m_nLowLevel);

  const mergeGroup = (target, source) => {
    if (!Array.isArray(source)) return;
    for (const targetInfo of target) {
      const src = source.find((s) => s && s.strName === targetInfo.strName);
      if (!src) continue;
      targetInfo.bEnable = parseBool(src.bEnable);
      if (!Array.isArray(src.vecSubInfos)) continue;
      for (const targetSub of targetInfo.vecSubInfos) {
        const sub = src.vecSubInfos.find((s) => s && s.strName === targetSub.strName);
        if (!sub) continue;
        targetSub.strValue =
          targetSub.type === "bool"
            ? parseBool(sub.strValue) ? "true" : "false"
            : String(sub.strValue ?? "");
        if (sub.type != null) targetSub.type = sub.type;
      }
    }
  };

  const conductors = Array.isArray(parsed.m_vecConductorsInfos) ? parsed.m_vecConductorsInfos : [];
  const nonConductors = Array.isArray(parsed.m_vecNonConductorsInfos) ? parsed.m_vecNonConductorsInfos : [];
  // 兼容跨组提交的旧/自定义快照：规范组放在最后合并，优先于回退组。
  const movedToCond = nonConductors.filter((i) => i && (i.strName === Names.BoardOutline || i.strName === Names.ComAngle));
  mergeGroup(next.m_vecConductorsInfos, movedToCond);
  mergeGroup(next.m_vecConductorsInfos, conductors);
  // Hole / PadPad 曾在导体组；兼容旧 JSON。
  const movedToNonCond = conductors.filter((i) => i && (i.strName === Names.Hole || i.strName === Names.PadPad));
  mergeGroup(next.m_vecNonConductorsInfos, movedToNonCond);
  mergeGroup(next.m_vecNonConductorsInfos, nonConductors);
  return { ok: true, settings: next };
}

/** 任一组启用即 true（对齐 V5 ruleOn）。 */
function ruleOn(settings, name) {
  const key = String(name);
  const groups = [settings?.m_vecConductorsInfos, settings?.m_vecNonConductorsInfos];
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const infoItem of group) {
      if (infoItem && infoItem.strName === key && parseBool(infoItem.bEnable)) return true;
    }
  }
  return false;
}

function subRuleOn(settings, parent, child) {
  const p = String(parent);
  const c = String(child);
  const groups = [settings?.m_vecConductorsInfos, settings?.m_vecNonConductorsInfos];
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const infoItem of group) {
      if (!infoItem || infoItem.strName !== p || !parseBool(infoItem.bEnable)) continue;
      for (const sub of infoItem.vecSubInfos || []) {
        if (sub && sub.strName === c) return parseBool(sub.strValue);
      }
    }
  }
  return false;
}

/** 从 V5 设置导出 Lite runDrcAll 使用的 checks 开关。 */
function checksFromSettings(settings) {
  return {
    differentNet: ruleOn(settings, Names.DiffNet),
    sameNet: ruleOn(settings, Names.SameNet),
    isolatedCopper: ruleOn(settings, Names.IsoCopper),
    routeKeepout: ruleOn(settings, Names.RouteKeepout),
    routeKeepin: ruleOn(settings, Names.RouteKeepin),
    hole: ruleOn(settings, Names.Hole),
    boardCutout: ruleOn(settings, Names.BoardCutout),
    cavity: ruleOn(settings, Names.Cavity),
  };
}

/** 等级阈值 → DrcDiffCheck 使用的 settings 对象。 */
function levelSettings(settings) {
  return {
    highLevel: Number(settings?.m_nHighLevel) || 10,
    mediumLevel: Number(settings?.m_nMediumLevel) || 5,
    lowLevel: Number(settings?.m_nLowLevel) || 0,
  };
}

/** 显示名微调（对齐 DrcLoader 展示）。 */
function displayLabel(strName) {
  const map = {
    [Names.Silksceen]: "Silkscreen",
    [Names.SilkSolder]: "Silkscreen-solder",
    [Names.SilkPaste]: "Silkscreen-paste",
    [Names.SilkHole]: "Silkscreen-hole",
    [Names.RouteKeepin]: "Route Keepin",
    [Names.RouteKeepout]: "Route Keepout",
  };
  return map[strName] || strName;
}

/**
 * 工作区级设置服务（内存；由 HTTP 会话持有实例）。
 */
class DrcSettingsService {
  constructor() {
    this.resetToDefault();
  }

  settings() {
    return this._settings;
  }

  setSettings(next) {
    this._settings = cloneSettings(next);
    this.source = "session";
  }

  resetToDefault() {
    this._settings = initDefault();
    this.source = "liteDefaults";
  }

  /**
   * @param {object|string} jsonText
   * @returns {{ ok: true } | { ok: false, error: string }}
   */
  saveRuleJson(jsonText) {
    const result = saveRuleJson(jsonText);
    if (!result.ok) return result;
    this._settings = result.settings;
    this.source = "session";
    return { ok: true };
  }

  toJSON() {
    return cloneSettings(this._settings);
  }
}

module.exports = {
  Names,
  IMPLEMENTED,
  initDefault,
  cloneSettings,
  serialize,
  deserialize,
  saveRuleJson,
  parseBool,
  ruleOn,
  subRuleOn,
  checksFromSettings,
  levelSettings,
  displayLabel,
  DrcSettingsService,
};
