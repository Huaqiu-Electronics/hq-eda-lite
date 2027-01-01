import { appendTrack, polygonOwner } from "./multiLayer.js";
import { asciiContact } from "./planeContact.js";
/**
 * ASCII `.PcbDoc` 几何原语（对齐 V5 AltiumAsciiPrim.cpp）。
 * 裸数字长度默认 mil（≠ binary Board6 属性的 parseLenMm 裸数字=mm）。
 */

import { altiumCopperIndex, altiumLayerFromName } from "./primScan.js";
import {
  applyRoundShape,
  type AltiumArc,
  type AltiumFill,
  type AltiumLine,
  type AltiumPad,
  type AltiumSeg,
  type AltiumVia,
} from "./types.js";
import { auToMmRaw, altiumPlotMmFromAu, altiumFillBounds, auToMmFromOrigin, auToMmTrack, type AltiumOriginQuant, type PropMap } from "./util.js";

import { asciiBool, asciiLenAu, asciiLenMm, asciiLenMmFlash, asciiLenMmDia,
  asciiNetName, noteCopperLayer, parseRemovedPadsUm } from "./asciiFields.js";
export { asciiLenAu, parseRemovedPadsUm, asciiLenMm, asciiBool, asciiNetName, asciiSaveIndex, asciiCopperNeed, noteCopperLayer } from "./asciiFields.js";
export * from "./asciiRegion.js";

export type AsciiTrackRaw = {
  polyIndex?: number;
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
  solderMaskExpMm?: number;
};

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

function padApertureMm(nativeGrid: boolean, text: string): number {
  return (nativeGrid ? auToMmRaw : altiumPlotMmFromAu)(asciiLenAu(text));
}

// 零铜径仍可通过正外扩产生阻焊开窗。先验证源文本，缺失、坏值及舍入到零的小数均不是显式零。
function explicitZeroPad(layer: number, props: PropMap): boolean {
  if (layer !== 1 && layer !== 32 && layer !== 74) return false;
  const zero = /^\s*[+-]?(?:0+\.?0*|\.0+)(?:e[+-]?\d+)?\s*(?:mm|mils?|in|inch|inches)?\s*$/i;
  if (!zero.test(props.get("XSIZE") ?? "") || !zero.test(props.get("YSIZE") ?? "")) return false;
  // 分层轴覆盖和孔径独立于主尺寸，不能被零主尺寸吞掉。
  return ["HOLESIZE", "TOPXSIZE", "TOPYSIZE", "MIDXSIZE", "MIDYSIZE", "BOTXSIZE", "BOTYSIZE"]
    .every(key => !props.get(key) || zero.test(props.get(key)!));
}

function asciiPadAxisMm(nativeGrid: boolean,
  props: PropMap,
  primary: string,
  fallA: string,
  fallB: string,
  fallC: string,
): number {
  const primaryMm = padApertureMm(nativeGrid, props.get(primary) ?? "");
  if (primaryMm > 0) return primaryMm;
  const a = padApertureMm(nativeGrid, props.get(fallA) ?? "");
  if (a > 0) return a;
  const b = padApertureMm(nativeGrid, props.get(fallB) ?? "");
  if (b > 0) return b;
  // 没有正的分层尺寸时，纯孔仍需主键的有符号尺寸计算阻焊开窗。
  const mid = padApertureMm(nativeGrid, props.get(fallC) ?? "");
  return mid > 0 || primaryMm >= 0 ? mid : primaryMm;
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
    solderExpMm: 0,
    solderFromRule: true,
    solderExpBotMm: -1,
    solderBotFromCuse: false,
    solderFromHoleEdge: false,
    pasteExpMm: 0,
    pasteFromRule: true,
    altiumLayer: 1,
    compIndex: -1,
    netName: "",
    thruHole: false,
    plated: true,
    tentSolderTop: false,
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
  nativeGrid = false,
): boolean {
  const layer = altiumLayerFromName(props.get("LAYER") ?? "");
  if (layer <= 0) return false;
  // 丝印继续使用 X45，铜层按工程设置决定是否保留原始公称宽度。
  const keepout = asciiBool(props.get("KEEPOUT") ?? "") || layer === 56;
  const overlay = (layer === 33 || layer === 34) && !keepout;
  const width = props.get("WIDTH") ?? "";
  const copper = nativeGrid && layer <= 32 && !keepout;
  let widthMm = overlay ? altiumPlotMmFromAu(asciiLenAu(width)) : (copper ? asciiLenMmFlash : asciiLenMm)(width);
  // 源 WIDTH=0 对应样例 Gerber 的零孔径，不能改写成缺省笔宽。
  if (widthMm < 0) widthMm = 0;
  const maskModeTok = (props.get("SOLDERMASKEXPANSIONMODE") ?? "None").trim().toLowerCase();
  const solderMaskExpMode =
    maskModeTok === "manual" ? 2 : maskModeTok === "rule" ? 1 : 0;
  const x1 = props.get("X1") ?? "";
  const y1 = props.get("Y1") ?? "";
  const x2 = props.get("X2") ?? "";
  const y2 = props.get("Y2") ?? "";
  tracks.push({
    polyIndex: polygonOwner(props),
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
    keepout,
    solderMaskExpMode,
    solderMaskExpMm: asciiLenMm(props.get("SOLDERMASKEXPANSION_MANUAL") ?? "0"),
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
    // 非铜层中只有正反丝印 Track 使用同一绘图坐标，其余保留工程坐标。
    const plot = cu >= 0 || track.altiumLayer === 33 || track.altiumLayer === 34;
    // D01 先扣图纸原点，再与 D03 闪点共用相对毫米换算。
    const x1Mm = origin ? auToMmFromOrigin(track.x1Au, origin.xAu, origin.xMm, origin.gridNm) : auToMmTrack(track.x1Au);
    const y1Mm = origin ? auToMmFromOrigin(track.y1Au, origin.yAu, origin.yMm, origin.gridNm) : auToMmTrack(track.y1Au);
    const x2Mm = origin ? auToMmFromOrigin(track.x2Au, origin.xAu, origin.xMm, origin.gridNm) : auToMmTrack(track.x2Au);
    const y2Mm = origin ? auToMmFromOrigin(track.y2Au, origin.yAu, origin.yMm, origin.gridNm) : auToMmTrack(track.y2Au);
    if (cu >= 0 || (track.altiumLayer === 74 && !track.keepout)) {
      appendTrack(segs, {
        polyIndex: track.polyIndex,
        x1Mm,
        y1Mm,
        x2Mm,
        y2Mm,
        widthMm: track.widthMm,
        layerIndex: cu,
        netName: track.netName,
        keepout: false,
        solderMaskExpMode: track.solderMaskExpMode, solderMaskExpMm: track.solderMaskExpMm,
      }, copperCount, stackCopper);
    } else {
      lines.push({
        x1Mm: plot ? x1Mm : track.x1Mm,
        y1Mm: plot ? y1Mm : track.y1Mm,
        x2Mm: plot ? x2Mm : track.x2Mm,
        y2Mm: plot ? y2Mm : track.y2Mm,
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
  nativeGrid = false,
): boolean {
  const pad = emptyPad();
  pad.planeContact = asciiContact(props);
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
    nativeGrid, props,
    "XSIZE",
    "TOPXSIZE",
    "BOTXSIZE",
    "MIDXSIZE",
  );
  pad.sizeYMm = asciiPadAxisMm(
    nativeGrid, props,
    "YSIZE",
    "TOPYSIZE",
    "BOTYSIZE",
    "MIDYSIZE",
  );
  // 只有缺少轴定义才继承另一轴。显式零仍参与阻焊和钢网的单边外扩。
  if (pad.sizeXMm <= 0 && !props.has("XSIZE")) pad.sizeXMm = pad.sizeYMm;
  if (pad.sizeYMm <= 0 && !props.has("YSIZE")) pad.sizeYMm = pad.sizeXMm;
  const layerAxis = (
    key: string,
    layerPresent: boolean,
    fallbackMm: number,
  ): number => {
    if (!layerPresent) return fallbackMm;
    if (props.has(key)) return padApertureMm(nativeGrid, props.get(key) ?? "");
    return fallbackMm;
  };
  pad.sizeTopXMm = layerAxis("TOPXSIZE", hasTop, pad.sizeXMm);
  pad.sizeTopYMm = layerAxis("TOPYSIZE", hasTop, pad.sizeYMm);
  pad.sizeMidXMm = layerAxis("MIDXSIZE", hasMid, pad.sizeXMm);
  pad.sizeMidYMm = layerAxis("MIDYSIZE", hasMid, pad.sizeYMm);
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
      xs[n] = props.has(xk) ? padApertureMm(nativeGrid, props.get(xk) ?? "") : pad.sizeMidXMm;
      ys[n] = props.has(yk)
        ? padApertureMm(nativeGrid, props.get(yk) ?? "")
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
  pad.sizeBotYMm = layerAxis("BOTYSIZE", hasBot, pad.sizeYMm);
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
    if (pad.drillMm > 1e-6) {
      pad.holeOnlyPad = true;
      pad.sizeXMm = pad.drillMm;
      pad.sizeYMm = pad.drillMm;
    } else if (!explicitZeroPad(pad.altiumLayer, props)) {
      return false;
    }
  }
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
  const parseCrPct = (raw: string): number | undefined => {
    const v = Number.parseFloat(raw.trim());
    return Number.isFinite(v) && v >= 0 ? v : undefined;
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
    parseCrPct(props.get("TOPLAYERCRPCT") ?? "") ??
    parseCrPct(props.get("CRPCT") ?? "");
  const botCr =
    parseCrPct(props.get("BOTTOMLAYERCRPCT") ?? "") ??
    parseCrPct(props.get("BOTLAYERCRPCT") ?? "");
  const roundedName =
    isRoundedRectName(props.get("SHAPE") ?? "") ||
    isRoundedRectName(props.get("TOPLAYERSHAPE") ?? "") ||
    isRoundedRectName(props.get("BOTTOMLAYERSHAPE") ?? "") ||
    isRoundedRectName(props.get("BOTLAYERSHAPE") ?? "") ||
    isRoundedRectName(props.get("TOPSHAPE") ?? "") ||
    isRoundedRectName(props.get("BOTSHAPE") ?? "");
  if (props.get("PADMODE")?.trim() === "1") {
    // ROUND 与 ROUNDEDRECTANGLE 的基础编码相同，按各自层声明解释圆角，不能从顶层继承。
    const corner = (face: string, layer: string, pct?: number) =>
      isRoundedRectName(props.get(face) ?? "") || isRoundedRectName(props.get(layer) ?? "")
        ? pct ?? 50 : undefined;
    pad.cornerPct = corner("TOPSHAPE", "TOPLAYERSHAPE", topCr);
    const bottom = props.has("BOTTOMLAYERSHAPE") ? "BOTTOMLAYERSHAPE" : "BOTLAYERSHAPE";
    pad.layerCorners = {
      mid: corner("MIDSHAPE", "MID1LAYERSHAPE", parseCrPct(props.get("MID1LAYERCRPCT") ?? "")),
      bottom: corner("BOTSHAPE", bottom, botCr),
    };
  } else if (roundedName) {
    // 圆角率 0% 是显式值，不能回退为缺省圆角。
    pad.cornerPct = topCr ?? botCr ?? 50;
  } else if ((topCr ?? 0) > 0 || (botCr ?? 0) > 0) {
    pad.cornerPct = (topCr ?? 0) > 0 ? topCr : botCr;
  }
  if (pad.shapeTop === 1 || pad.shapeBot === 1 || roundedName) applyRoundShape(pad);

  // 无分层键时：
  // - 通孔/MULTILAYER：Top=Mid=Bot=XSIZE（write 不继承；AD003 ascii 曾只留 Top→In*/B 千级）。
  // - 单层 SMD：按正式 LAYER 只填该铜层（AD046 NetTie MID1 勿闪 Top）。
  // 有 TOPXSIZE=0 + MIDXSIZE>0：Top 保持 0（该层无铜）。
  // 纯孔的主尺寸已改为钻孔外形，不能用它回填各层。
  if (!hasTop && !hasMid && !hasBot && !pad.holeOnlyPad) {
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
  // 钻孔属性不能将阻焊、锡膏或丝印图元改成全层铜盘。
  if (pad.thruHole && !(pad.altiumLayer >= 33 && pad.altiumLayer <= 38)) pad.altiumLayer = 74;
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
      const manual = props.get("SOLDERMASKEXPANSION_MANUAL") ?? "";
      const cached = props.get("CSE") ?? "";
      const man = asciiLenMm(manual);
      // 分层 SPM 记录会把 CSE 换成保留值。没有顶阻焊条目时，显式手动零
      // 表示按焊盘原尺寸开窗。底面独立的 CSB 和锡膏层都不能提供顶面外扩。
      let manualZero = false;
      if (asciiLenAu(cached) === -999989999 && /^[-+]?0+(?:\.0*)?\s*(?:mil[s]?|mm|in|inch|cm)?$/i.test(manual.trim())) {
        for (let index = 0; ; ++index) {
          const layer = props.get(`SPM${index}.LAYER`)?.trim().toUpperCase();
          if (layer === "TOPSOLDER") break;
          if (!layer) {
            manualZero = index > 0;
            break;
          }
        }
      }
      pad.solderExpMm = man !== 0 || manualZero ? man : asciiLenMm(cached);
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
    } else {
      pad.pasteExpMm = asciiLenMm(props.get("CPE") ?? "");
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
    // HOLESIZE=0 表示无孔；HOLETYPE/HOLEWIDTH 可保留旧值（AD098/100）。
    const holeType = Number.parseInt((props.get("HOLETYPE") ?? "").trim() || "0", 10);
    const holeWidthMm = asciiLenMm(props.get("HOLEWIDTH") ?? "");
    if (pad.drillMm > 1e-9 && holeType === 2 && holeWidthMm > 1e-9) {
      pad.slotLenMm = holeWidthMm;
      pad.slotRect = false;
    } else if (pad.drillMm > 1e-9 && holeType === 1) {
      pad.slotRect = true;
      pad.slotLenMm = holeWidthMm > 1e-9 ? holeWidthMm : pad.drillMm;
    }
    if (pad.slotLenMm > 1e-9) {
      pad.thruHole = true;
      if (pad.altiumLayer !== 74) pad.altiumLayer = 74;
      if (!(pad.sizeXMm > 1e-9) && !(pad.sizeYMm > 1e-9)) {
        pad.holeOnlyPad = true;
        pad.sizeXMm = pad.slotLenMm;
        pad.sizeYMm = pad.drillMm > 1e-9 ? pad.drillMm : pad.slotLenMm;
      } else if (pad.holeOnlyPad) {
        // 槽长只改变显示外形，阻焊基准仍取相应外层。
        pad.sizeXMm = pad.slotLenMm;
        pad.sizeYMm = pad.drillMm > 1e-9 ? pad.drillMm : pad.slotLenMm;
      }
    }
  }
  // 有分面声明时仅按各面解析，旧格式 TENTING 单独出现才同时盖住两面。
  const splitTent = props.has("TENTINGTOP") || props.has("TENTINGBOTTOM");
  pad.tentSolderTop = asciiBool(props.get(splitTent ? "TENTINGTOP" : "TENTING") ?? "");
  pad.tentSolderBot = asciiBool(props.get(splitTent ? "TENTINGBOTTOM" : "TENTING") ?? "");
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
  via.planeContact = asciiContact(props);
  // 孔径与间隙不经毫米制片网格分别舍入，保留原始公称外径。
  via.diameterAu = asciiLenAu(props.get("DIAMETER") ?? "");
  const holeAu = asciiLenAu(props.get("HOLESIZE") ?? ""), gapAu = asciiLenAu(props.get("CPC") ?? "");
  if (holeAu > 0 && gapAu > 0) via.clearDiameterAu = holeAu + 2 * gapAu;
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
    // SIMPLE 不采用缓存的槽径。带模式的槽按 AD 层号保存，叠层完整后再取值。
    const mode = Number(props.get("PADMODE"));
    if (mode !== 0 && (hasTop || hasBot || hasMid)) {
      if (mode === 1 || mode === 2) via.sizeSlotMode = mode;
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
    const modeMan = props.get("SOLDERMASKEXPANSIONMODE")?.trim().toLowerCase() === "manual";
    // 启用独立底面才读取 CSB，不能让底面的零值继承顶面。
    if (asciiBool(props.get("CUSE") ?? "") && props.has("CSB")) via.solderExpBotMm = asciiLenMm(props.get("CSB")!);
    const csev = Number.parseInt((props.get("CSEV") ?? "").trim() || "0", 10);
    if (csev === 2 || modeMan) {
      const man = asciiLenMm(props.get("SOLDERMASKEXPANSION_MANUAL") ?? "");
      const cse = asciiLenMm(props.get("CSE") ?? "");
      via.solderExpMm = Math.abs(man) > 1e-9 ? man : cse;
      via.solderFromRule = false;
    } else {
      via.solderExpMm = asciiLenMm(props.get("CSE") ?? "");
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
  arcs: AltiumArc[], nativeGrid = false,
): boolean {
  const layer = altiumLayerFromName(props.get("LAYER") ?? "");
  if (layer <= 0) return false;
  const startDeg = Number.parseFloat(
    (props.get("STARTANGLE") ?? "").trim() || "0",
  );
  const endDeg = Number.parseFloat((props.get("ENDANGLE") ?? "").trim() || "0");
  // 逆时针跨度（同 V5 altiumArcCcwSpanDeg）：359.74→0.256 是 0.5° 短弧，非整圆。
  const span = (((endDeg - startDeg) % 360) + 360) % 360;
  const maskModeTok = (props.get("SOLDERMASKEXPANSIONMODE") ?? "None").trim().toLowerCase();
  const solderMaskExpMode =
    maskModeTok === "manual" ? 2 : maskModeTok === "rule" ? 1 : 0;
  const fullCircle = span < 1e-6 || span >= 360 - 1e-6;
  const keepout = asciiBool(props.get("KEEPOUT") ?? "") || layer === 56;
  // 同 Arcs6，丝印弧的圆心及半径要保留到写表时统一换算。
  const overlay = (layer === 33 || layer === 34) && !keepout;
  const width = props.get("WIDTH") ?? "";
  const copper = nativeGrid && layer <= 32 && !keepout;
  let widthMm = overlay ? altiumPlotMmFromAu(asciiLenAu(width)) : (copper ? asciiLenMmFlash : asciiLenMm)(width);
  // 源 WIDTH=0 对应样例 Gerber 的零孔径，不能改写成缺省笔宽。
  if (widthMm < 0) widthMm = 0;
  const coord = overlay ? asciiCoordMmFlash : asciiCoordMm;
  const radiusMm = (overlay ? asciiLenMmFlash : asciiLenMm)(props.get("RADIUS") ?? "");
  if (radiusMm <= 0) return false;
  arcs.push({
    cxMm: coord(props, "X"),
    cyMm: coord(props, "Y"),
    radiusMm,
    startDeg,
    endDeg,
    widthMm,
    altiumLayer: layer,
    netName: asciiNetName(netNames, props.get("NET") ?? ""),
    polyIndex: polygonOwner(props), fullCircle, keepout,
    solderMaskExpMode,
    solderMaskExpMm: asciiLenMm(props.get("SOLDERMASKEXPANSION_MANUAL") ?? "0"),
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
  // Fill 的两个制造层分别取模式，Manual 可为零或负值。
  const mode = (s = "") => ({ manual: 2, rule: 1 }[s.trim().toLowerCase()] ?? 0);
  const solderMaskExpMode = mode(props.get("SOLDERMASKEXPANSIONMODE"));
  const pasteMaskExpMode = mode(props.get("PASTEMASKEXPANSIONMODE"));
  const angleDeg = Number.parseFloat((props.get("ROTATION") ?? "").trim() || "0");
  // 与 Fills6 和 V5 一致。零是有效器件下标，空字段不引用首个器件。
  const owner = props.get("COMPONENT")?.trim();
  const component = owner && /^\d+$/.test(owner) ? Number(owner) : -1;
  const fill: AltiumFill = {
    compIndex: Number.isSafeInteger(component) ? component : -1,
    ...altiumFillBounds(
      asciiLenMmFlash(props.get("X1") ?? ""), asciiLenMmFlash(props.get("Y1") ?? ""),
      asciiLenMmFlash(props.get("X2") ?? ""), asciiLenMmFlash(props.get("Y2") ?? ""), angleDeg,
    ),
    angleDeg,
    altiumLayer: layer,
    keepout: asciiBool(props.get("KEEPOUT") ?? ""),
    netName: asciiNetName(netNames, props.get("NET") ?? ""),
    solderMaskExpMode,
  };
  if (solderMaskExpMode === 2 && props.has("SOLDERMASKEXPANSION_MANUAL")) {
    fill.solderMaskExpMm = asciiLenMm(props.get("SOLDERMASKEXPANSION_MANUAL") ?? "");
  }
  fill.pasteMaskExpMode = pasteMaskExpMode;
  if (pasteMaskExpMode === 2) fill.pasteMaskExpMm = asciiLenMm(props.get("PASTEMASKEXPANSION_MANUAL") ?? "0");
  fills.push(fill);
  return true;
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
    // V9 的分区上下文以花括号 GUID 作键的一部分，普通文字仍按原边界读取。
    const stack = body.startsWith("V9_", p);
    while (p < n && (isAsciiPropKeyChar(body[p]!) || (stack && "{}-".includes(body[p]!)))) p++;
    if (p < n && body[p] === "=") return k;
  }
  return n;
}

export function parseAsciiProps(body: string): PropMap {
  const props: PropMap = new Map();
  let i = 0;
  const n = body.length;
  while (i < n) {
    while (i < n && (body[i] === "|" || body[i] === "\r" || body[i] === "\n")) i++;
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
    case "embedded": case "model":
      return true;
    default:
      return false;
  }
}
