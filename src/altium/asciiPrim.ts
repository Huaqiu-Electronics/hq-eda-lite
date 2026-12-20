/**
 * ASCII `.PcbDoc` 几何原语（对齐 V5 AltiumAsciiPrim.cpp）。
 * 裸数字长度默认 mil（≠ binary Board6 属性的 parseLenMm 裸数字=mm）。
 */

import { altiumCopperIndex, altiumLayerFromName, fillPtsFromVxProps } from "./primScan.js";
import {
  applyRoundShape,
  type AltiumArc,
  type AltiumFill,
  type AltiumLine,
  type AltiumPad,
  type AltiumPoly,
  type AltiumPt,
  type AltiumRegion,
  type AltiumSeg,
  type AltiumVia,
} from "./types.js";
import { auToMm, auToMmDia, auToMmFlash, auToMmFromOrigin, auToMmRaw, auToMmTrack, type AltiumOriginQuant, type PropMap } from "./util.js";

const LEN_RE =
  /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-zA-Z]*)\s*$/;

export type AsciiTrackRaw = {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  x1Au: number;
  y1Au: number;
  x2Au: number;
  y2Au: number;
  widthMm: number;
  altiumLayer: number;
  netName: string;
  keepout: boolean;
  /** SOLDERMASKEXPANSIONMODE：0=None 1=Rule 2=Manual。 */
  solderMaskExpMode: number;
};

/** mil → 四舍五入 AU → `auToMm`（与二进制 Tracks6 对齐，抑 9.8425mil→0.2499995）。 */
function milToMmAu(mil: number): number {
  if (!Number.isFinite(mil) || mil === 0) return 0;
  return auToMm(Math.round(mil * 10000));
}

/** 焊盘/过孔中心：AU 后裸→mm，对齐二进制 `auToMmFlash`（勿 snapGerberMm）。 */
function asciiLenMmFlash(text: string): number {
  return auToMmFlash(asciiLenAu(text));
}

/** ASCII 长度 → AU；无单位按 mil。 */
export function asciiLenAu(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  const m = LEN_RE.exec(t);
  if (!m) return 0;
  const v = Number.parseFloat(m[1]!);
  if (!Number.isFinite(v) || v === 0) return 0;
  const u = (m[2] ?? "").toLowerCase();
  if (!u) return Math.round(v * 10000);
  if (u === "mm") return Math.round((v / 0.0254) * 10000);
  if (u === "mil" || u === "mils") return Math.round(v * 10000);
  if (u === "in" || u === "inch" || u === "inches") return Math.round(v * 1000 * 10000);
  return Math.round(v * 10000);
}

/**
 * ASCII `REMOVEDPADS=SerializeLayerHash…,16777218=1,…`
 * → `unusedMidRemoved[copperIdx]`（copperIdx = layer−1；1=Top→0）。
 */
export function parseRemovedPadsUm(rem: string): boolean[] | undefined {
  if (!rem.includes("1677721") && !rem.includes("CustomLayerHash")) return undefined;
  const um = new Array<boolean>(32).fill(false);
  let any = false;
  for (const m of rem.matchAll(/(\d{5,})=1/g)) {
    const id = Number.parseInt(m[1]!, 10);
    const layer = id >= 0x01000000 ? id - 0x01000000 : id;
    const copperIdx = layer - 1;
    if (copperIdx >= 0 && copperIdx < um.length) {
      um[copperIdx] = true;
      any = true;
    }
  }
  return any ? um : undefined;
}

/** 过孔铜盘直径：AU 量化后按 5 位小数（不吸附 1e-4）。 */
function asciiLenMmDia(text: string): number {
  return auToMmDia(asciiLenAu(text));
}

/** 无单位 → mil；显式 mm/mil/in。mil/裸数字经 AU 量化。 */
export function asciiLenMm(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  const m = LEN_RE.exec(t);
  if (!m) return 0;
  const v = Number.parseFloat(m[1]!);
  const u = (m[2] ?? "").toLowerCase();
  if (!u) return milToMmAu(v);
  if (u === "mm") return auToMm(Math.round((v / 0.0254) * 10000));
  if (u === "mil" || u === "mils") return milToMmAu(v);
  if (u === "in" || u === "inch" || u === "inches") return milToMmAu(v * 1000);
  return milToMmAu(v);
}

export function asciiBool(text: string): boolean {
  const t = text.trim().toUpperCase();
  return t === "TRUE" || t === "1" || t === "YES";
}

export function asciiNetName(netNames: string[], netToken: string): string {
  let t = netToken.trim();
  while (t.endsWith("\r") || t.endsWith("\n")) t = t.slice(0, -1);
  t = t.trim();
  if (!t || t.toLowerCase() === "none") return "";
  const idx = Number.parseInt(t, 10);
  if (!Number.isNaN(idx) && String(idx) === t) {
    if (idx < 0 || idx >= netNames.length) return "";
    return netNames[idx] ?? "";
  }
  return t;
}

export function asciiSaveIndex(props: PropMap, fallback: number): number {
  const raw = (props.get("INDEXFORSAVE") ?? "").trim();
  if (!raw) return Math.max(0, fallback);
  const idx = Number.parseInt(raw, 10);
  if (!Number.isFinite(idx) || idx < 0) return Math.max(0, fallback);
  return idx;
}

export function asciiCopperNeed(
  fallback: number,
  maxMidIdx: number,
  hasBottom: boolean,
): number {
  let need = Math.max(2, fallback);
  if (maxMidIdx >= 0) {
    need = Math.max(need, maxMidIdx + 1 + (hasBottom ? 1 : 0));
  } else if (hasBottom) {
    need = Math.max(need, 2);
  }
  return need;
}

export function noteCopperLayer(
  altiumLayer: number,
  state: { maxMidIdx: number; hasBottom: boolean },
): void {
  if (altiumLayer === 1) {
    state.maxMidIdx = Math.max(state.maxMidIdx, 0);
    return;
  }
  if (altiumLayer === 32) {
    state.hasBottom = true;
    return;
  }
  if (altiumLayer >= 2 && altiumLayer <= 31) {
    state.maxMidIdx = Math.max(state.maxMidIdx, altiumLayer - 1);
  }
}

function asciiCoordMm(props: PropMap, key: string): number {
  const direct = props.get(key) ?? "";
  if (direct.trim()) return asciiLenMm(direct);
  return asciiLenMm(props.get(`LOCATION.${key}`) ?? "");
}

function asciiCoordMmFlash(props: PropMap, key: string): number {
  const direct = props.get(key) ?? "";
  if (direct.trim()) return asciiLenMmFlash(direct);
  return asciiLenMmFlash(props.get(`LOCATION.${key}`) ?? "");
}

function asciiPadAxisMm(
  props: PropMap,
  primary: string,
  fallA: string,
  fallB: string,
  fallC: string,
): number {
  const primaryMm = asciiLenMm(props.get(primary) ?? "");
  if (primaryMm > 0) return primaryMm;
  const a = asciiLenMm(props.get(fallA) ?? "");
  if (a > 0) return a;
  const b = asciiLenMm(props.get(fallB) ?? "");
  if (b > 0) return b;
  return asciiLenMm(props.get(fallC) ?? "");
}

function emptyPad(): AltiumPad {
  return {
    name: "",
    xMm: 0,
    yMm: 0,
    sizeXMm: 0,
    sizeYMm: 0,
    sizeTopXMm: 0,
    sizeTopYMm: 0,
    sizeMidXMm: 0,
    sizeMidYMm: 0,
    sizeBotXMm: 0,
    sizeBotYMm: 0,
    drillMm: 0,
    slotLenMm: 0,
    slotRect: false,
    slotAngleDeg: 0,
    holeOffsetXMm: 0,
    holeOffsetYMm: 0,
    angleDeg: 0,
    solderExpMm: -1,
    solderFromRule: true,
    solderExpBotMm: -1,
    solderBotFromCuse: false,
    solderFromHoleEdge: false,
    pasteExpMm: -1,
    pasteFromRule: true,
    altiumLayer: 1,
    compIndex: -1,
    netName: "",
    thruHole: false,
    plated: true,
    tentSolder: false,
    tentSolderBot: false,
    isCircle: false,
    isOval: false,
    cornerRMm: 0,
    shapeTop: 2,
    shapeMid: 2,
    shapeBot: 2,
    holeOnlyPad: false,
    removeUnusedPadShapes: false,
  };
}

export function commitAsciiTrack(
  props: PropMap,
  netNames: string[],
  tracks: AsciiTrackRaw[],
  state: { maxMidIdx: number; hasBottom: boolean },
): boolean {
  const layer = altiumLayerFromName(props.get("LAYER") ?? "");
  if (layer <= 0) return false;
  let widthMm = asciiLenMm(props.get("WIDTH") ?? "");
  if (widthMm <= 0) widthMm = 0.15;
  const maskModeTok = (props.get("SOLDERMASKEXPANSIONMODE") ?? "None")
    .trim()
    .toLowerCase();
  const solderMaskExpMode =
    maskModeTok === "manual" ? 2 : maskModeTok === "rule" ? 1 : 0;
  const x1 = props.get("X1") ?? "";
  const y1 = props.get("Y1") ?? "";
  const x2 = props.get("X2") ?? "";
  const y2 = props.get("Y2") ?? "";
  tracks.push({
    x1Mm: asciiLenMm(x1),
    y1Mm: asciiLenMm(y1),
    x2Mm: asciiLenMm(x2),
    y2Mm: asciiLenMm(y2),
    x1Au: asciiLenAu(x1),
    y1Au: asciiLenAu(y1),
    x2Au: asciiLenAu(x2),
    y2Au: asciiLenAu(y2),
    widthMm,
    altiumLayer: layer,
    netName: asciiNetName(netNames, props.get("NET") ?? ""),
    keepout: asciiBool(props.get("KEEPOUT") ?? "") || layer === 56,
    solderMaskExpMode,
  });
  noteCopperLayer(layer, state);
  return true;
}

export function flushAsciiTracks(
  tracks: AsciiTrackRaw[],
  copperCount: number,
  segs: AltiumSeg[],
  lines: AltiumLine[],
  stackCopper?: readonly { altiumIndex: number }[] | null,
  origin?: AltiumOriginQuant | null,
): void {
  for (const track of tracks) {
    const cu = track.keepout
      ? -1
      : altiumCopperIndex(track.altiumLayer, copperCount, stackCopper);
    if (cu >= 0) {
      const x1Mm = origin ? auToMmFromOrigin(track.x1Au, origin.xAu, origin.xMm) : auToMmTrack(track.x1Au);
      const y1Mm = origin ? auToMmFromOrigin(track.y1Au, origin.yAu, origin.yMm) : auToMmTrack(track.y1Au);
      const x2Mm = origin ? auToMmFromOrigin(track.x2Au, origin.xAu, origin.xMm) : auToMmTrack(track.x2Au);
      const y2Mm = origin ? auToMmFromOrigin(track.y2Au, origin.yAu, origin.yMm) : auToMmTrack(track.y2Au);
      segs.push({
        x1Mm,
        y1Mm,
        x2Mm,
        y2Mm,
        widthMm: track.widthMm,
        layerIndex: cu,
        netName: track.netName,
        keepout: false,
        solderMaskExpMode: track.solderMaskExpMode,
      });
    } else {
      lines.push({
        x1Mm: track.x1Mm,
        y1Mm: track.y1Mm,
        x2Mm: track.x2Mm,
        y2Mm: track.y2Mm,
        widthMm: track.widthMm,
        altiumLayer: track.altiumLayer,
        keepout: track.keepout,
      });
    }
  }
}

export function commitAsciiPad(
  props: PropMap,
  netNames: string[],
  pads: AltiumPad[],
  state: { maxMidIdx: number; hasBottom: boolean },
): boolean {
  const pad = emptyPad();
  pad.name = (props.get("NAME") ?? "").trim();
  pad.xMm = asciiCoordMmFlash(props, "X");
  pad.yMm = asciiCoordMmFlash(props, "Y");
  // 分层尺寸：键存在且为 0 → 该层无铜（AD063 MIDXSIZE=0mil）；
  // 键整层缺省 → 回退 XSIZE/YSIZE（AD025 通孔仅 TOP*，ASCII 省略 MID/BOT）。
  // （AD001 排针：仅 XSIZE + TOPYSIZE/MIDYSIZE/BOTYSIZE，无 TOPXSIZE）。
  const hasTop = props.has("TOPXSIZE") || props.has("TOPYSIZE");
  const hasMid = props.has("MIDXSIZE") || props.has("MIDYSIZE");
  const hasBot = props.has("BOTXSIZE") || props.has("BOTYSIZE");
  pad.sizeXMm = asciiPadAxisMm(
    props,
    "XSIZE",
    "TOPXSIZE",
    "BOTXSIZE",
    "MIDXSIZE",
  );
  pad.sizeYMm = asciiPadAxisMm(
    props,
    "YSIZE",
    "TOPYSIZE",
    "BOTYSIZE",
    "MIDYSIZE",
  );
  const layerAxis = (
    key: string,
    layerPresent: boolean,
    fallbackMm: number,
  ): number => {
    if (!layerPresent) return fallbackMm;
    if (props.has(key)) return asciiLenMm(props.get(key) ?? "");
    return fallbackMm;
  };
  pad.sizeTopXMm = layerAxis("TOPXSIZE", hasTop, pad.sizeXMm);
  pad.sizeTopYMm = layerAxis("TOPYSIZE", hasTop, pad.sizeYMm || pad.sizeXMm);
  pad.sizeMidXMm = layerAxis("MIDXSIZE", hasMid, pad.sizeXMm);
  pad.sizeMidYMm = layerAxis("MIDYSIZE", hasMid, pad.sizeYMm || pad.sizeXMm);
  // MID2XSIZE… 覆盖对应 Mid；缺键回退 MIDXSIZE（AD058 安装孔 Mid2/3=4mm）。
  {
    const xs: number[] = [];
    const ys: number[] = [];
    xs[1] = pad.sizeMidXMm;
    ys[1] = pad.sizeMidYMm;
    let any = false;
    for (let n = 2; n <= 30; n++) {
      const xk = `MID${n}XSIZE`;
      const yk = `MID${n}YSIZE`;
      if (!props.has(xk) && !props.has(yk)) continue;
      xs[n] = props.has(xk) ? asciiLenMm(props.get(xk) ?? "") : pad.sizeMidXMm;
      ys[n] = props.has(yk)
        ? asciiLenMm(props.get(yk) ?? "")
        : xs[n]! > 1e-9
          ? xs[n]!
          : pad.sizeMidYMm;
      any = true;
    }
    if (any) {
      pad.sizeMidXByLayer = xs;
      pad.sizeMidYByLayer = ys;
    }
  }
  pad.sizeBotXMm = layerAxis("BOTXSIZE", hasBot, pad.sizeXMm);
  pad.sizeBotYMm = layerAxis("BOTYSIZE", hasBot, pad.sizeYMm || pad.sizeXMm);
  pad.drillMm = asciiLenMm(props.get("HOLESIZE") ?? "");
  pad.angleDeg = Number.parseFloat((props.get("ROTATION") ?? "").trim() || "0");
  {
    const holeRot = Number.parseFloat((props.get("HOLEROTATION") ?? "").trim() || "0");
    pad.slotAngleDeg = Number.isFinite(holeRot) ? holeRot : 0;
  }
  const layerName = props.get("LAYER") ?? "";
  pad.altiumLayer = altiumLayerFromName(layerName);
  if (pad.altiumLayer <= 0) return false;
  if (pad.sizeXMm <= 0 && pad.sizeYMm <= 0) {
    const holeWidthMm = asciiLenMm(props.get("HOLEWIDTH") ?? "");
    if (pad.drillMm > 1e-6) {
      pad.holeOnlyPad = true;
      pad.sizeXMm = pad.drillMm;
      pad.sizeYMm = pad.drillMm;
    } else if (holeWidthMm > 1e-6) {
      // 方孔可只写 HOLEWIDTH、HOLESIZE=0（AD100 0.65mm）。
      pad.holeOnlyPad = true;
      pad.sizeXMm = holeWidthMm;
      pad.sizeYMm = holeWidthMm;
    } else {
      return false;
    }
  }
  if (pad.sizeXMm <= 0) pad.sizeXMm = pad.sizeYMm;
  if (pad.sizeYMm <= 0) pad.sizeYMm = pad.sizeXMm;
  if (!pad.name) pad.name = `P${pads.length + 1}`;

  // SHAPE 为各层默认；TOPSHAPE/MIDSHAPE/BOTSHAPE 覆盖（AD001 插针 Top/Bot=RECT Mid=ROUND）。
  // V6.6：TOPLAYERSHAPE/BOTTOMLAYERSHAPE + TOPLAYERCRPCT（AD046 ROUNDEDRECTANGLE）。
  const asciiShapeCode = (raw: string): number | null => {
    const s = raw.trim().toUpperCase();
    if (!s) return null;
    if (s === "ROUND" || s === "CIRCLE") return 1;
    // 圆角矩形按 ROUND + cornerPct 走 smdRoundRect（等边也 RR，非 C）。
    if (s === "ROUNDEDRECTANGLE" || s === "ROUNDEDRECT") return 1;
    if (s === "RECTANGLE" || s === "RECT") return 2;
    if (s === "OCTAGONAL" || s === "OCTAGON") return 3;
    return null;
  };
  const isRoundedRectName = (raw: string): boolean =>
    /ROUNDEDRECT/i.test(raw.trim());
  const parseCrPct = (raw: string): number => {
    const v = Number.parseFloat(raw.trim());
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const baseShape = asciiShapeCode(props.get("SHAPE") ?? "") ?? 2;
  pad.shapeTop =
    asciiShapeCode(props.get("TOPSHAPE") ?? "") ??
    asciiShapeCode(props.get("TOPLAYERSHAPE") ?? "") ??
    baseShape;
  pad.shapeMid = asciiShapeCode(props.get("MIDSHAPE") ?? "") ?? baseShape;
  pad.shapeBot =
    asciiShapeCode(props.get("BOTSHAPE") ?? "") ??
    asciiShapeCode(props.get("BOTTOMLAYERSHAPE") ?? "") ??
    asciiShapeCode(props.get("BOTLAYERSHAPE") ?? "") ??
    baseShape;
  const topCr =
    parseCrPct(props.get("TOPLAYERCRPCT") ?? "") ||
    parseCrPct(props.get("CRPCT") ?? "");
  const botCr =
    parseCrPct(props.get("BOTTOMLAYERCRPCT") ?? "") ||
    parseCrPct(props.get("BOTLAYERCRPCT") ?? "") ||
    topCr;
  if (topCr > 0) pad.cornerPct = topCr;
  else if (botCr > 0) pad.cornerPct = botCr;
  const roundedName =
    isRoundedRectName(props.get("SHAPE") ?? "") ||
    isRoundedRectName(props.get("TOPLAYERSHAPE") ?? "") ||
    isRoundedRectName(props.get("BOTTOMLAYERSHAPE") ?? "") ||
    isRoundedRectName(props.get("BOTLAYERSHAPE") ?? "") ||
    isRoundedRectName(props.get("TOPSHAPE") ?? "") ||
    isRoundedRectName(props.get("BOTSHAPE") ?? "");
  if (roundedName) {
    // cornerPct 已够 useSmdRoundRect（等边 ROUNDEDRECTANGLE≠圆）。
    // 勿借 removeUnusedPadShapes 开 _ru1：无 REMOVEDPADS 时启发会误删 mid（AD043 ascii In*）。
    if (pad.cornerPct <= 0) pad.cornerPct = 50;
  }
  if (pad.shapeTop === 1 || pad.shapeBot === 1 || roundedName) applyRoundShape(pad);

  // 无分层键时：
  // - 通孔/MULTILAYER：Top=Mid=Bot=XSIZE（write 不继承；AD003 ascii 曾只留 Top→In*/B 千级）。
  // - 单层 SMD：按正式 LAYER 只填该铜层（AD046 NetTie MID1 勿闪 Top）。
  // 有 TOPXSIZE=0 + MIDXSIZE>0：Top 保持 0（该层无铜）。
  if (!hasTop && !hasMid && !hasBot) {
    const layerU = layerName.trim().toUpperCase();
    const multi = layerU.includes("MULTI");
    const holeMm = asciiLenMm(props.get("HOLESIZE") ?? "");
    const thruLike = multi || holeMm > 1e-9;
    pad.sizeTopXMm = 0;
    pad.sizeTopYMm = 0;
    pad.sizeMidXMm = 0;
    pad.sizeMidYMm = 0;
    pad.sizeBotXMm = 0;
    pad.sizeBotYMm = 0;
    if (thruLike) {
      pad.sizeTopXMm = pad.sizeXMm;
      pad.sizeTopYMm = pad.sizeYMm;
      pad.sizeMidXMm = pad.sizeXMm;
      pad.sizeMidYMm = pad.sizeYMm;
      pad.sizeBotXMm = pad.sizeXMm;
      pad.sizeBotYMm = pad.sizeYMm;
    } else if (pad.altiumLayer === 32) {
      pad.sizeBotXMm = pad.sizeXMm;
      pad.sizeBotYMm = pad.sizeYMm;
    } else if (pad.altiumLayer >= 2 && pad.altiumLayer <= 31) {
      pad.sizeMidXMm = pad.sizeXMm;
      pad.sizeMidYMm = pad.sizeYMm;
    } else {
      pad.sizeTopXMm = pad.sizeXMm;
      pad.sizeTopYMm = pad.sizeYMm;
    }
  }

  // REMOVEDPADS=SerializeLayerHash…,16777218=1,16777219=1 → unusedMidRemoved[copperIdx]
  {
    const um = parseRemovedPadsUm(props.get("REMOVEDPADS") ?? "");
    if (um) {
      pad.removeUnusedPadShapes = true;
      pad.unusedMidRemoved = um;
    }
  }

  pad.thruHole =
    pad.drillMm > 1e-9 || layerName.trim().toUpperCase().includes("MULTI");
  if (pad.thruHole && pad.altiumLayer !== 74) pad.altiumLayer = 74;
  // 正式字段 PLATED（缺省 TRUE）；FALSE → NPTH，供 PadIsPlated 平面规则。
  {
    const raw = (props.get("PLATED") ?? "TRUE").trim().toUpperCase();
    pad.plated = raw !== "FALSE" && raw !== "0" && raw !== "NO";
  }
  // 无 APAD6 的通孔勿默认 _ru1：金标仍保留未连线 mid（AD001 P10.18 / In1）。
  // 有 REMOVEDPADS 时已在上方置 removeUnused + unusedMidRemoved。
  noteCopperLayer(altiumLayerFromName(layerName), state);

  const comp = (props.get("COMPONENT") ?? "").trim();
  if (comp) {
    const idx = Number.parseInt(comp, 10);
    // COMPONENT = INDEXFORSAVE（与二进制 Pads6 下标一致），勿再 -1。
    pad.compIndex = Number.isFinite(idx) && idx >= 0 ? idx : -1;
  }
  pad.netName = asciiNetName(netNames, props.get("NET") ?? "");
  // 勿 mid≪top 强置 unusedMidRemoved（AD024 金标仍闪 mid；双写 via 另案剔除）。

  // 孔/铜相对焊盘偏移：PADXOFFSET0/PADYOFFSET0（层 0=Top；AD001 SW3 ±5.9055mil）。
  // 二进制来自 APAD6；ASCII 无 APAD 时靠这两键。
  {
    const ox = asciiLenMmFlash(props.get("PADXOFFSET0") ?? "");
    const oy = asciiLenMmFlash(props.get("PADYOFFSET0") ?? "");
    if (Math.abs(ox) > 1e-9 || Math.abs(oy) > 1e-9) {
      pad.holeOffsetXMm = ox;
      pad.holeOffsetYMm = oy;
    }
  }

  // CSEV/CPEV：1=Rule，2=Manual（对齐二进制 Pads6 mode@102/@101）。
  // ASCII 常写 SOLDERMASKEXPANSION_MANUAL=0mil，真值在 CSE（AD001：1.9685/2.9528/4mil）。
  // CUSE+CSB：底阻焊独立外扩（可负；与顶 CSE 分离，见 mars AsciiImportAdapter）。
  {
    const modeMan =
      (props.get("SOLDERMASKEXPANSIONMODE") ?? "").trim().toLowerCase() ===
      "manual";
    const csev = Number.parseInt((props.get("CSEV") ?? "").trim() || "0", 10);
    if (csev === 2 || modeMan) {
      const man = asciiLenMm(props.get("SOLDERMASKEXPANSION_MANUAL") ?? "");
      const cse = asciiLenMm(props.get("CSE") ?? "");
      pad.solderExpMm = Math.abs(man) > 1e-9 ? man : cse;
      pad.solderFromRule = false;
    } else if (csev === 1 || props.has("CSE")) {
      // 跟规则缓存 CSE（与 Pads6 mode=1 man@90 同口径）。
      pad.solderExpMm = asciiLenMm(props.get("CSE") ?? "");
      pad.solderFromRule = true;
    }
    const cuse = (props.get("CUSE") ?? "").trim().toLowerCase();
    if (cuse === "true" || cuse === "1") {
      pad.solderBotFromCuse = true;
      pad.solderExpBotMm = asciiLenMm(props.get("CSB") ?? "");
    }
    if (asciiBool(props.get("SOLDERMASKEXPANSIONFROMHOLEEDGE") ?? "")) {
      pad.solderFromHoleEdge = true;
    }
  }
  {
    const modeMan =
      (props.get("PASTEMASKEXPANSIONMODE") ?? "").trim().toLowerCase() ===
      "manual";
    const cpev = Number.parseInt((props.get("CPEV") ?? "").trim() || "0", 10);
    if (cpev === 2 || modeMan) {
      const man = asciiLenMm(props.get("PASTEMASKEXPANSION_MANUAL") ?? "");
      const cpe = asciiLenMm(props.get("CPE") ?? "");
      pad.pasteExpMm = Math.abs(man) > 1e-9 ? man : cpe;
      pad.pasteFromRule = false;
    }
    // PASTEMASKENABLED=FALSE：该盘不出锡膏（AD005 FD 基准点）。二进制 Pads6 以
    // 手动外扩 ≈ −2540mm 表达同一语义，这里映射到同一编码。
    const pasteEnTok = (props.get("PASTEMASKENABLED") ?? "").trim();
    if (pasteEnTok !== "" && !asciiBool(pasteEnTok)) {
      pad.pasteExpMm = -2540;
      pad.pasteFromRule = false;
    }
  }
  {
    // HOLETYPE 1=方/矩形孔（金标平面 R），2=长圆槽（金标 O）。
    // SMD 上 HOLETYPE=1 且 HOLESIZE=HOLEWIDTH=0 是缺省残留，不当成孔。
    const holeType = Number.parseInt((props.get("HOLETYPE") ?? "").trim() || "0", 10);
    const holeWidthMm = asciiLenMm(props.get("HOLEWIDTH") ?? "");
    if (holeType === 2 && holeWidthMm > 1e-9) {
      pad.slotLenMm = holeWidthMm;
      pad.slotRect = false;
    } else if (holeType === 1 && (holeWidthMm > 1e-9 || pad.drillMm > 1e-9)) {
      pad.slotRect = true;
      pad.slotLenMm = holeWidthMm > 1e-9 ? holeWidthMm : pad.drillMm;
      if (!(pad.drillMm > 1e-9) && pad.slotLenMm > 1e-9) pad.drillMm = pad.slotLenMm;
    }
    if (pad.slotLenMm > 1e-9) {
      pad.thruHole = true;
      if (pad.altiumLayer !== 74) pad.altiumLayer = 74;
      if (!(pad.sizeXMm > 1e-9) && !(pad.sizeYMm > 1e-9)) {
        pad.holeOnlyPad = true;
        pad.sizeXMm = pad.slotLenMm;
        pad.sizeYMm = pad.drillMm > 1e-9 ? pad.drillMm : pad.slotLenMm;
        pad.sizeTopXMm = pad.sizeXMm;
        pad.sizeTopYMm = pad.sizeYMm;
      } else if (pad.holeOnlyPad) {
        pad.sizeXMm = pad.slotLenMm;
        pad.sizeYMm = pad.drillMm > 1e-9 ? pad.drillMm : pad.slotLenMm;
        pad.sizeTopXMm = pad.sizeXMm;
        pad.sizeTopYMm = pad.sizeYMm;
      }
    }
  }
  // TENTING / TENTINGTOP / TENTINGBOTTOM（二进制 body[1] bit5=双侧、bit6=仅底）。
  {
    const tentAll = asciiBool(props.get("TENTING") ?? "");
    const tentTop = asciiBool(props.get("TENTINGTOP") ?? "");
    const tentBot = asciiBool(props.get("TENTINGBOTTOM") ?? "");
    if (tentBot) pad.tentSolderBot = true;
    // 仅顶：暂并入 tentSolder（写端顶面跳过）；未分面的 TENTING=双侧。
    if (tentTop || (tentAll && !tentTop && !tentBot)) pad.tentSolder = true;
  }
  pads.push(pad);
  return true;
}

export function commitAsciiVia(
  props: PropMap,
  netNames: string[],
  vias: AltiumVia[],
): boolean {
  const via: AltiumVia = {
    xMm: asciiCoordMmFlash(props, "X"),
    yMm: asciiCoordMmFlash(props, "Y"),
    sizeMm: asciiLenMmDia(props.get("DIAMETER") ?? ""),
    drillMm: asciiLenMm(props.get("HOLESIZE") ?? ""),
    netName: asciiNetName(netNames, props.get("NET") ?? ""),
    tentTop: false,
    tentBot: false,
  };
  if (via.sizeMm <= 0) via.sizeMm = Math.max(via.drillMm * 1.6, 0.45);
  if (via.drillMm <= 0) via.drillMm = Math.max(via.sizeMm * 0.4, 0.2);
  // TENTINGTOP/BOTTOM 优先（与二进制 flags1 bit5/6 分面一致）；仅当两侧键皆无时 TENTING 双侧。
  {
    const tentAll = asciiBool(props.get("TENTING") ?? "");
    const hasTop = props.has("TENTINGTOP");
    const hasBot = props.has("TENTINGBOTTOM");
    if (hasTop || hasBot) {
      via.tentTop = asciiBool(props.get("TENTINGTOP") ?? "");
      via.tentBot = asciiBool(props.get("TENTINGBOTTOM") ?? "");
    } else {
      via.tentTop = tentAll;
      via.tentBot = tentAll;
    }
  }
  // Via REMOVEDPADS（与 Pad 同口径；AD046 In* 金标少闪 ~2212×C0.4）。
  {
    const um = parseRemovedPadsUm(props.get("REMOVEDPADS") ?? "");
    if (um) via.unusedMidRemoved = um;
  }
  // 盲埋：STARTLAYER/ENDLAYER（AD025/098/099 uVia 1-2 / 5-6、Blind 2-5）。
  {
    const startL = altiumLayerFromName(props.get("STARTLAYER") ?? "");
    const endL = altiumLayerFromName(props.get("ENDLAYER") ?? "");
    if (startL > 0) via.startAltiumLayer = startL;
    if (endL > 0) via.endAltiumLayer = endL;
  }
  // 正式 CPL：已连接平面位掩码（AD082 InP2 CPL=1 的 GND via 金标仍开窗）。
  if (props.has("CPL")) {
    const cpl = Number(props.get("CPL"));
    if (Number.isFinite(cpl) && cpl >= 0) via.planeCpl = cpl | 0;
  }
  // 分层盘径：TOP/MID{n}/BOTTOM SIZE（0mil → 孔径；缺省键 → DIAMETER）。
  {
    const hasTop = props.has("TOPLAYERSIZE");
    const hasBot = props.has("BOTTOMLAYERSIZE");
    let hasMid = false;
    for (let i = 1; i <= 32; i++) {
      if (props.has(`MIDLAYER${i}SIZE`)) {
        hasMid = true;
        break;
      }
    }
    if (hasTop || hasBot || hasMid) {
      // layerSizeMm[0]=Top，[1..]=MIDLAYER1…；Bot 用 sizeBotMm，write 按铜层数并入末位。
      // NaN = 键缺省 → 继承 sizeMm；0 = 0mil → drillMm。
      const slots: number[] = [
        hasTop ? asciiLenMmDia(props.get("TOPLAYERSIZE") ?? "") : Number.NaN,
      ];
      for (let i = 1; i <= 30; i++) {
        const raw = props.get(`MIDLAYER${i}SIZE`);
        slots.push(raw == null ? Number.NaN : asciiLenMmDia(raw));
      }
      via.layerSizeMm = slots;
      if (hasBot) via.sizeBotMm = asciiLenMmDia(props.get("BOTTOMLAYERSIZE") ?? "");
    }
  }
  // Via CSEV/Manual：与 Pad 同口径。ASCII 常写 *_MANUAL=0mil，真值在 CSE（AD044
  // 底开窗 C0.35/C0.44 = DIAMETER+2×CSE；曾误用板规 1.9685mil → C0.45/C0.50）。
  {
    const modeMan =
      (props.get("SOLDERMASKEXPANSIONMODE") ?? "").trim().toLowerCase() ===
      "manual";
    const csev = Number.parseInt((props.get("CSEV") ?? "").trim() || "0", 10);
    if (csev === 2 || modeMan) {
      const man = asciiLenMm(props.get("SOLDERMASKEXPANSION_MANUAL") ?? "");
      const cse = asciiLenMm(props.get("CSE") ?? "");
      via.solderExpMm = Math.abs(man) > 1e-9 ? man : cse;
      via.solderFromRule = false;
    } else if (csev === 1) {
      via.solderFromRule = true;
    }
  }
  if (asciiBool(props.get("SOLDERMASKEXPANSIONFROMHOLEEDGE") ?? "")) {
    via.solderFromHoleEdge = true;
  }
  vias.push(via);
  return true;
}

export function commitAsciiArc(
  props: PropMap,
  netNames: string[],
  arcs: AltiumArc[],
): boolean {
  const layer = altiumLayerFromName(props.get("LAYER") ?? "");
  if (layer <= 0) return false;
  const radiusMm = asciiLenMm(props.get("RADIUS") ?? "");
  if (radiusMm <= 0) return false;
  let widthMm = asciiLenMm(props.get("WIDTH") ?? "");
  if (widthMm <= 0) widthMm = 0.15;
  const startDeg = Number.parseFloat(
    (props.get("STARTANGLE") ?? "").trim() || "0",
  );
  const endDeg = Number.parseFloat((props.get("ENDANGLE") ?? "").trim() || "0");
  // 逆时针跨度（同 V5 altiumArcCcwSpanDeg）：359.74→0.256 是 0.5° 短弧，非整圆。
  const span = (((endDeg - startDeg) % 360) + 360) % 360;
  const maskModeTok = (props.get("SOLDERMASKEXPANSIONMODE") ?? "None")
    .trim()
    .toLowerCase();
  const solderMaskExpMode =
    maskModeTok === "manual" ? 2 : maskModeTok === "rule" ? 1 : 0;
  arcs.push({
    cxMm: asciiCoordMm(props, "X"),
    cyMm: asciiCoordMm(props, "Y"),
    radiusMm,
    startDeg,
    endDeg,
    widthMm,
    altiumLayer: layer,
    netName: asciiNetName(netNames, props.get("NET") ?? ""),
    fullCircle: span < 1e-6 || span >= 360 - 1e-6,
    keepout: asciiBool(props.get("KEEPOUT") ?? "") || layer === 56,
    solderMaskExpMode,
  });
  return true;
}

export function commitAsciiFill(
  props: PropMap,
  netNames: string[],
  fills: AltiumFill[],
): boolean {
  const layer = altiumLayerFromName(props.get("LAYER") ?? "");
  if (layer <= 0) return false;
  const maskModeTok = (props.get("SOLDERMASKEXPANSIONMODE") ?? "None")
    .trim()
    .toLowerCase();
  const solderMaskExpMode =
    maskModeTok === "manual" ? 2 : maskModeTok === "rule" ? 1 : 0;
  const fill: AltiumFill = {
    x1Mm: asciiLenMm(props.get("X1") ?? ""),
    y1Mm: asciiLenMm(props.get("Y1") ?? ""),
    x2Mm: asciiLenMm(props.get("X2") ?? ""),
    y2Mm: asciiLenMm(props.get("Y2") ?? ""),
    angleDeg: Number.parseFloat((props.get("ROTATION") ?? "").trim() || "0"),
    altiumLayer: layer,
    keepout: asciiBool(props.get("KEEPOUT") ?? ""),
    netName: asciiNetName(netNames, props.get("NET") ?? ""),
    solderMaskExpMode,
  };
  if (solderMaskExpMode === 2 && props.has("SOLDERMASKEXPANSION_MANUAL")) {
    fill.solderMaskExpMm = asciiLenMm(props.get("SOLDERMASKEXPANSION_MANUAL") ?? "");
  }
  fills.push(fill);
  return true;
}

export function commitAsciiPolygon(
  props: PropMap,
  netNames: string[],
  polys: AltiumPoly[],
  state: { maxMidIdx: number; hasBottom: boolean },
): boolean {
  // 始终占位：Region POLYGON= 是 Polygon 记录序，跳过会挂错岛（同二进制 Polygons6）。
  const empty: AltiumPoly = {
    name: "",
    netName: "",
    altiumLayer: 1,
    pts: [],
    holes: [],
    islands: [],
  };
  if (asciiBool(props.get("KEEPOUT") ?? "") || asciiBool(props.get("SHELVED") ?? "")) {
    polys.push(empty);
    return false;
  }
  const layer = altiumLayerFromName(props.get("LAYER") ?? "");
  if (layer <= 0) {
    polys.push(empty);
    return false;
  }
  const pts: AltiumPt[] = [];
  fillPtsFromVxProps(props, asciiLenMm, pts);
  if (pts.length < 3) {
    polys.push(empty);
    return false;
  }
  const poly: AltiumPoly = {
    name: (props.get("NAME") ?? "").trim(),
    netName: asciiNetName(netNames, props.get("NET") ?? ""),
    altiumLayer: layer,
    pts,
    holes: [],
    islands: [],
  };
  noteCopperLayer(layer, state);
  polys.push(poly);
  return true;
}

/** 避让岛主环：`MVXn`/`MVYn` 为二进制同款 AU（/10000→mil）。 */
function fillPtsFromMvxProps(props: PropMap, pts: AltiumPt[]): void {
  for (let i = 0; i < 65536; i++) {
    const xKey = `MVX${i}`;
    if (!props.has(xKey)) break;
    pts.push({
      xMm: auToMmRaw(Number.parseFloat((props.get(xKey) ?? "").trim() || "0")),
      yMm: auToMmRaw(Number.parseFloat((props.get(`MVY${i}`) ?? "").trim() || "0")),
      isArc: false,
      cxMm: 0,
      cyMm: 0,
      radiusMm: 0,
      clockwise: false,
    });
  }
}

/** 避让岛孔：`HnVXm`/`HnVYm`（AU）。 */
function fillHolesFromHnVxProps(props: PropMap, holes: AltiumPt[][]): void {
  for (let h = 0; h < 4096; h++) {
    const x0 = `H${h}VX0`;
    if (!props.has(x0)) break;
    const hole: AltiumPt[] = [];
    for (let i = 0; i < 65536; i++) {
      const xKey = `H${h}VX${i}`;
      if (!props.has(xKey)) break;
      hole.push({
        xMm: auToMmRaw(Number.parseFloat((props.get(xKey) ?? "").trim() || "0")),
        yMm: auToMmRaw(
          Number.parseFloat((props.get(`H${h}VY${i}`) ?? "").trim() || "0"),
        ),
        isArc: false,
        cxMm: 0,
        cyMm: 0,
        radiusMm: 0,
        clockwise: false,
      });
    }
    if (hole.length >= 3) holes.push(hole);
  }
}

export function commitAsciiRegion(
  props: PropMap,
  netNames: string[],
  regions: AltiumRegion[],
  state: { maxMidIdx: number; hasBottom: boolean },
  /** 已提交焊盘：`PADINDEX` → `pads[i].compIndex`（AD005 键孔 Region 无 COMPONENT）。 */
  pads?: AltiumPad[],
): boolean {
  const boardCutout = asciiBool(props.get("ISBOARDCUTOUT") ?? "");
  const keepout = asciiBool(props.get("KEEPOUT") ?? "");
  const v7 = props.get("V7_LAYER") ?? "";
  let altiumLayer = altiumLayerFromName(
    v7.trim() ? v7 : (props.get("LAYER") ?? ""),
  );
  if (altiumLayer <= 0) {
    altiumLayer = altiumLayerFromName(props.get("LAYER") ?? "");
  }
  if (altiumLayer <= 0 && !boardCutout) return false;
  const pts: AltiumPt[] = [];
  fillPtsFromVxProps(props, asciiLenMm, pts);
  if (pts.length < 3) {
    fillPtsFromMvxProps(props, pts);
  }
  if (pts.length < 3) {
    for (let i = 0; props.has(`LOCATION.X${i}`) || props.has(`X${i}`); i++) {
      const xKey = `LOCATION.X${i}`;
      pts.push({
        xMm: asciiLenMm(
          props.has(xKey) ? (props.get(xKey) ?? "") : (props.get(`X${i}`) ?? ""),
        ),
        yMm: asciiLenMm(
          props.get(`LOCATION.Y${i}`) ?? props.get(`Y${i}`) ?? "",
        ),
        isArc: false,
        cxMm: 0,
        cyMm: 0,
        radiusMm: 0,
        clockwise: false,
      });
    }
  }
  if (pts.length < 3) return false;
  const holes: AltiumPt[][] = [];
  fillHolesFromHnVxProps(props, holes);
  // 与二进制 Regions6 头字段一致：父 Polygon 下标来自 POLYGON=，非 SUBPOLYINDEX。
  let polyIndex = -1;
  const polyTok = (props.get("POLYGON") ?? "").trim();
  if (polyTok && polyTok !== "-1") {
    const pidx = Number.parseInt(polyTok, 10);
    if (Number.isFinite(pidx) && pidx >= 0) polyIndex = pidx;
  }
  // COMPONENT= 优先；PADINDEX 先记下标（Region 常夹在 Pads 流中，提交时 pads 未齐）。
  let compIndex = -1;
  const compTok = (props.get("COMPONENT") ?? "").trim();
  if (compTok && compTok !== "-1") {
    const cidx = Number.parseInt(compTok, 10);
    if (Number.isFinite(cidx) && cidx >= 0) compIndex = cidx;
  }
  let padIndex: number | undefined;
  const padTok = (props.get("PADINDEX") ?? "").trim();
  if (padTok && padTok !== "-1") {
    const pidx = Number.parseInt(padTok, 10);
    if (Number.isFinite(pidx) && pidx >= 0) padIndex = pidx;
  }
  if (compIndex < 0 && padIndex != null && pads && padIndex < pads.length) {
    const pci = pads[padIndex]!.compIndex;
    if (pci >= 0) compIndex = pci;
  }
  const maskModeTok = (props.get("SOLDERMASKEXPANSIONMODE") ?? "None")
    .trim()
    .toLowerCase();
  const solderMaskExpMode =
    maskModeTok === "manual" ? 2 : maskModeTok === "rule" ? 1 : 0;
  const pasteModeTok = (props.get("PASTEMASKEXPANSIONMODE") ?? "")
    .trim()
    .toLowerCase();
  const region: AltiumRegion = {
    name: (props.get("NAME") ?? "").trim(),
    kind: Number.parseInt((props.get("KIND") ?? "0").trim() || "0", 10),
    altiumLayer,
    netName: asciiNetName(netNames, props.get("NET") ?? ""),
    boardCutout,
    keepout,
    polyIndex,
    compIndex,
    padIndex,
    solderMaskExpMode,
    arcResolutionMm: props.has("ARCRESOLUTION")
      ? asciiLenMm(props.get("ARCRESOLUTION") ?? "")
      : 0.0127,
    pts,
    holes,
  };
  if (solderMaskExpMode === 2 && props.has("SOLDERMASKEXPANSION_MANUAL")) {
    region.solderMaskExpMm = asciiLenMm(props.get("SOLDERMASKEXPANSION_MANUAL") ?? "");
  }
  if (pasteModeTok) {
    region.pasteMaskExpMode =
      pasteModeTok === "manual" ? 2 : pasteModeTok === "rule" ? 1 : 0;
    if (region.pasteMaskExpMode === 2 && props.has("PASTEMASKEXPANSION_MANUAL")) {
      region.pasteMaskExpMm = asciiLenMm(props.get("PASTEMASKEXPANSION_MANUAL") ?? "");
    }
  }
  regions.push(region);
  noteCopperLayer(altiumLayer, state);
  return true;
}

/** Pads 流结束后：PADINDEX → pads[i].compIndex（AD005 键孔 ASCII 阻焊）。 */
export function resolveAsciiRegionCompFromPads(
  regions: AltiumRegion[],
  pads: AltiumPad[],
): void {
  if (!regions.length || !pads.length) return;
  for (const r of regions) {
    if ((r.compIndex ?? -1) >= 0) continue;
    const pidx = r.padIndex;
    if (pidx == null || pidx < 0 || pidx >= pads.length) continue;
    const pci = pads[pidx]!.compIndex;
    if (pci >= 0) r.compIndex = pci;
  }
}

/** Board VX 弧 → 折线弦（对齐二进制 ShapeBased 外框；避免 isArc 走切线弦分叉）。 */
function flattenVxArcsToChords(pts: AltiumPt[], stepsPer90 = 8): AltiumPt[] {
  const out: AltiumPt[] = [];
  const push = (xMm: number, yMm: number) => {
    if (out.length) {
      const last = out[out.length - 1]!;
      if (Math.hypot(last.xMm - xMm, last.yMm - yMm) < 1e-5) return;
    }
    out.push({
      xMm,
      yMm,
      isArc: false,
      cxMm: 0,
      cyMm: 0,
      radiusMm: 0,
      clockwise: false,
    });
  };
  for (const p of pts) {
    if (p.isArc && p.radiusMm > 1e-9 && out.length) {
      const prev = out[out.length - 1]!;
      let a0 = Math.atan2(prev.yMm - p.cyMm, prev.xMm - p.cxMm);
      let a1 = Math.atan2(p.yMm - p.cyMm, p.xMm - p.cxMm);
      let span = a1 - a0;
      if (p.clockwise) {
        while (span > 1e-12) span -= 2 * Math.PI;
        while (span > -1e-12) span -= 2 * Math.PI;
        if (span > -1e-12) span = -2 * Math.PI;
      } else {
        while (span < -1e-12) span += 2 * Math.PI;
        while (span < 1e-12) span += 2 * Math.PI;
        if (span < 1e-12) span = 2 * Math.PI;
      }
      const steps = Math.max(
        2,
        Math.round((Math.abs(span) / (Math.PI / 2)) * stepsPer90),
      );
      for (let s = 1; s <= steps; s++) {
        const ang = a0 + (span * s) / steps;
        push(
          p.cxMm + p.radiusMm * Math.cos(ang),
          p.cyMm + p.radiusMm * Math.sin(ang),
        );
      }
      continue;
    }
    push(p.xMm, p.yMm);
  }
  return out;
}

/** Board 属性 KIND/VX/VY 序列 → 板框切割（ASCII 常无外框 Region）。 */
export function boardOutlineFromProps(boardProps: PropMap): AltiumRegion | null {
  const raw: AltiumPt[] = [];
  fillPtsFromVxProps(boardProps, asciiLenMm, raw);
  const pts = flattenVxArcsToChords(raw);
  if (pts.length < 3) return null;
  return {
    name: "BoardOutline",
    kind: 0,
    altiumLayer: 0,
    netName: "",
    boardCutout: true,
    keepout: false,
    polyIndex: -1,
    pts,
    holes: [],
  };
}

/** ASCII 记录键：字母数字与 `.` `_`（LOCATION.X / V9_STACK_LAYER1_NAME）。 */
function isAsciiPropKeyChar(c: string): boolean {
  const code = c.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    c === "_" ||
    c === "."
  );
}

/**
 * 下一字段起点：`|KEY=`。TEXT 值可含 `|`（AD077 `20 | 10 V/V`），
 * 不能把值内每个 `|` 当分隔，否则 WIDTH 丢失、笔宽 0。
 */
function findNextAsciiPropSep(body: string, from: number): number {
  const n = body.length;
  for (let k = from; k < n; k++) {
    if (body[k] !== "|") continue;
    let p = k + 1;
    if (p >= n || !isAsciiPropKeyChar(body[p]!)) continue;
    while (p < n && isAsciiPropKeyChar(body[p]!)) p++;
    if (p < n && body[p] === "=") return k;
  }
  return n;
}

export function parseAsciiProps(body: string): PropMap {
  const props: PropMap = new Map();
  let i = 0;
  const n = body.length;
  while (i < n) {
    while (i < n && (body[i] === "|" || body[i] === "\r" || body[i] === "\n")) {
      i++;
    }
    if (i >= n) break;
    const next = findNextAsciiPropSep(body, i);
    const eq = body.indexOf("=", i);
    if (eq < 0 || eq >= next) {
      i = next;
      continue;
    }
    const key = body.slice(i, eq).trim();
    // 值可含 TEXT 多行 \r\n 与 `|`；字段边界是下一 `|KEY=`。
    // 若值内遇换行就截断会丢 WIDTH 等后续键（AD001 RGB → 笔宽 0）。
    const val = body.slice(eq + 1, next);
    if (key) props.set(key.toUpperCase(), val);
    i = next;
  }
  return props;
}

export function asciiWantType(type: string): boolean {
  switch (type.toLowerCase()) {
    case "board":
    case "net":
    case "component":
    case "track":
    case "pad":
    case "via":
    case "arc":
    case "fill":
    case "polygon":
    case "region":
    case "text":
    case "dxprule":
    case "rule":
    case "class":
    case "differentialpair":
    case "componentbody":
    case "model":
      return true;
    default:
      return false;
  }
}
