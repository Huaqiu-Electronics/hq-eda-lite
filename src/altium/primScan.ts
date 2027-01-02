import type { AltiumMaskExt } from "./areaScan.js";
import { binaryContact } from "./planeContact.js";
/** Pads / Arcs / Texts / Polys / layer map (mirrors AltiumPrimScan.cpp). */

import type {
  AltiumArc,
  AltiumPad,
  AltiumPoly,
  AltiumPt,
  AltiumSheet,
} from "./types.js";
import { applyRoundShape } from "./types.js";
import {
  altiumCopperIndex,
  altiumLayerDisplayName,
  altiumPlotLayerName,
  altiumLayerFromName,
  mapAltiumLayerId,
} from "./layers.js";
import {
  auToMm, auToMmRaw,
  altiumPlotMmFromAu,
  auToMmFlash,
  parseLenAu,
  decodePackedName,
  isTrue,
  parseLenMm,
  parseProps,
  rd16,
  rd32,
  rdI32,
  type PropMap,
} from "./util.js";

import { polygonGrid } from "./polygonGrid.js";
export * from "./textScan.js";

export {
  altiumCopperIndex,
  altiumLayerDisplayName,
  altiumLayerFromName,
  altiumPlotLayerName,
  mapAltiumLayerId,
};

const kRecPad = 2;
const kRecArc = 1;
const kLayerMulti = 74;
const kNetNone = 0xffff;
const kCompNone = 0xffff;

function readPadName(payload: Buffer): string {
  if (payload.length === 0) return "";
  const n = payload[0]!;
  if (n > 0 && 1 + n <= payload.length) return payload.subarray(1, 1 + n).toString("latin1");
  return payload.toString("latin1");
}

/** APAD6 的孔形枚举及宽度紧跟 29 组内层尺寸和形状。无主孔时忽略残留孔形。 */
function readPadHoleSlot(sub5: Buffer, drillMm: number) {
  const none = { slotLenMm: 0, slotRect: false, drillMm };
  if (sub5.length < 267 || !(drillMm > 0)) return none;
  const shape = sub5[262];
  const width = auToMm(rdI32(sub5, 263));
  // 方孔未给独立宽度时两边相等。长圆的两轴允许以任意顺序存放。
  if (shape === 1) return { slotLenMm: width > 0 ? width : drillMm, slotRect: true, drillMm };
  if (shape === 2 && width > 0) return { slotLenMm: width, slotRect: false, drillMm };
  return none;
}

/**
 * Pads6 subs[5]（≥596B）布局对齐 KiCad APAD6_SIZE_AND_SHAPE：
 * inner_size_x/y[29] + shape[29] + pad + holeshape + slot + slotrot
 * + hole_offset_x/y[32] …
 * 取 [0] 作为顶层偏移（AD001 U5/SW3 32 槽同值）。
 */
function readPadHoleOffsetMm(sub5: Buffer): { x: number; y: number } {
  if (sub5.length < 596) return { x: 0, y: 0 };
  const offX0 = 29 * 4 + 29 * 4 + 29 + 1 + 1 + 4 + 8;
  const offY0 = offX0 + 32 * 4;
  if (offY0 + 4 > sub5.length) return { x: 0, y: 0 };
  return { x: auToMmFlash(rdI32(sub5, offX0)), y: auToMmFlash(rdI32(sub5, offY0)) };
}

/** APAD6 slotrot：holeshape@262 + slot@263 之后的 IEEE double（度）。 */
function readPadSlotAngleDeg(sub5: Buffer): number {
  if (sub5.length < 596) return 0;
  const off = 29 * 4 + 29 * 4 + 29 + 1 + 1 + 4;
  if (off + 8 > sub5.length) return 0;
  const deg = sub5.readDoubleLE(off);
  return Number.isFinite(deg) ? deg : 0;
}

export function appendAltiumArc(
  cx: number,
  cy: number,
  radiusMm: number,
  startDeg: number,
  endDeg: number,
  pts: AltiumPt[],
): void {
  if (radiusMm <= 0) return;
  let span = endDeg - startDeg;
  while (span <= 1e-12) span += 360;
  while (span > 360) span -= 360;

  const polar = (deg: number) => {
    const rad = (deg * Math.PI) / 180;
    return { x: cx + radiusMm * Math.cos(rad), y: cy + radiusMm * Math.sin(rad) };
  };

  const pushArc = (a0: number, a1: number) => {
    const p0 = polar(a0);
    const p1 = polar(a1);
    const kEpsMm = 1e-4;
    if (pts.length === 0) {
      pts.push({ xMm: p0.x, yMm: p0.y, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false });
    } else {
      const last = pts[pts.length - 1]!;
      if (Math.hypot(last.xMm - p0.x, last.yMm - p0.y) > kEpsMm) {
        pts.push({ xMm: p0.x, yMm: p0.y, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false });
      }
    }
    pts.push({
      xMm: p1.x,
      yMm: p1.y,
      isArc: true,
      cxMm: cx,
      cyMm: cy,
      radiusMm,
      clockwise: false,
    });
  };

  if (span >= 359) {
    for (let i = 0; i < 3; i++) {
      pushArc(startDeg + 120 * i, startDeg + 120 * (i + 1));
    }
    return;
  }
  pushArc(startDeg, startDeg + span);
}

/**
 * VX 弧：与 V5 `AltiumVxRing` 同口径——SA/EA 定义逆时针几何区间（可 >180°）；
 * 轮廓入口靠近 EA 则反向遍历（clockwise=true）。
 * AD070 安装孔旁 Region SA=30°/EA=330° → 300° 内凹（禁叉积劣弧外凸）。
 */
export function fillPtsFromVxProps(
  props: PropMap, toMm: (t: string) => number, pts: AltiumPt[], boardOutline = false,
): void {
  const kJoinMm = 1e-4;
  const dist = (a: { xMm: number; yMm: number }, b: { xMm: number; yMm: number }) =>
    Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm);
  const polar = (cx: number, cy: number, r: number, deg: number) => {
    const rad = (deg * Math.PI) / 180;
    return { xMm: cx + r * Math.cos(rad), yMm: cy + r * Math.sin(rad) };
  };

  let pending: { cxMm: number; cyMm: number; radiusMm: number } | null = null;

  // 顶点按 VX0,VX1,… 连续编号，缺号即结束。勿截在 4096：AD026 TOPOVERLAY Region 正式 4222 点。
  for (let i = 0; props.has(`VX${i}`); i++) {
    const vxKey = `VX${i}`;
    const kind = Number.parseInt(props.get(`KIND${i}`) ?? "0", 10);
    const xMm = toMm(props.get(vxKey) ?? "");
    const yMm = toMm(props.get(`VY${i}`) ?? "");
    const vertex = { xMm, yMm };

    // 无 SA/EA 的挂起弧：下一顶点为终点（旧 ShapeBased 路径）。
    if (pending) {
      const prev = pts[pts.length - 1]!;
      const a0 = Math.atan2(prev.yMm - pending.cyMm, prev.xMm - pending.cxMm);
      const a1 = Math.atan2(yMm - pending.cyMm, xMm - pending.cxMm);
      let deltaCc = a1 - a0;
      while (deltaCc <= 0) deltaCc += Math.PI * 2;
      const clockwise =
        Math.abs(deltaCc - Math.PI) <= 1e-9 || deltaCc > Math.PI + 1e-12;
      pts.push({
        xMm,
        yMm,
        isArc: true,
        cxMm: pending.cxMm,
        cyMm: pending.cyMm,
        radiusMm: pending.radiusMm,
        clockwise,
      });
      pending = null;
      if (kind === 0) continue;
    }

    if (kind === 0) {
      if (
        pts.length === 0 ||
        !pts[pts.length - 1]!.isArc ||
        dist(pts[pts.length - 1]!, vertex) > kJoinMm
      ) {
        pts.push({
          xMm,
          yMm,
          isArc: false,
          cxMm: 0,
          cyMm: 0,
          radiusMm: 0,
          clockwise: false,
        });
      }
      continue;
    }

    const radiusMm = toMm(props.get(`R${i}`) ?? "");
    if (radiusMm <= 1e-9) continue;
    const cxMm = toMm(props.get(`CX${i}`) ?? "");
    const cyMm = toMm(props.get(`CY${i}`) ?? "");
    const sa = Number.parseFloat(props.get(`SA${i}`) ?? "NaN");
    const ea = Number.parseFloat(props.get(`EA${i}`) ?? "NaN");

    if (!Number.isFinite(sa) || !Number.isFinite(ea)) {
      // 无角：入口点入列，弧属性挂到下一顶点。
      if (pts.length === 0 || dist(pts[pts.length - 1]!, vertex) > kJoinMm) {
        pts.push({
          xMm: vertex.xMm,
          yMm: vertex.yMm,
          isArc: false,
          cxMm: 0,
          cyMm: 0,
          radiusMm: 0,
          clockwise: false,
        });
      }
      pending = { cxMm, cyMm, radiusMm };
      continue;
    }

    // SA/EA 逆时针区间（AltiumVxRing）。
    let span = (ea - sa) % 360;
    if (span < 0) span += 360;
    const full = span === 0;
    const start = polar(cxMm, cyMm, radiusMm, sa);
    const end = polar(cxMm, cyMm, radiusMm, ea);
    const reverse = !full && dist(vertex, end) < dist(vertex, start);
    // 板框显式自环使用源顶点，角度仅决定行进方向。比较原字段，不把小缺口或隐式闭合当作整圆。
    if (boardOutline && !full && props.get(vxKey) && props.get(`VY${i}`) &&
        props.get(vxKey) === props.get(`VX${i + 1}`) &&
        props.get(`VY${i}`) === props.get(`VY${i + 1}`)) {
      const prev = pts[pts.length - 1];
      if (!prev || prev.xMm !== xMm || prev.yMm !== yMm) {
        pts.push({ xMm, yMm, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false });
      }
      pts.push({ xMm, yMm, isArc: true, cxMm, cyMm, radiusMm, clockwise: reverse,
        entryDeg: reverse ? ea : sa, sweepDeg: reverse ? -360 : 360 });
      continue;
    }
    const entry = reverse ? end : start;
    if (pts.length === 0 || dist(pts[pts.length - 1]!, entry) > kJoinMm) {
      pts.push({
        xMm: entry.xMm,
        yMm: entry.yMm,
        isArc: false,
        cxMm: 0,
        cyMm: 0,
        radiusMm: 0,
        clockwise: false,
      });
    }
    const pieces = full ? 3 : 1;
    // 弧的另一端是拓扑上的下一顶点（末顶点回绕到 VX0）；SA/EA 在 ASCII 中仅 3 位小数，
    // 极角还原端点有 ~1e-4 mm 误差，落在吸附容差内时以下一顶点坐标为准（对齐 V5 AltiumVxRing）。
    const nk = props.has(`VX${i + 1}`) ? i + 1 : 0;
    const nextVertex = { xMm: toMm(props.get(`VX${nk}`) ?? ""), yMm: toMm(props.get(`VY${nk}`) ?? "") };
    for (let p = 1; p <= pieces; p++) {
      let arrival = full
        ? p === pieces
          ? start
          : polar(cxMm, cyMm, radiusMm, sa + 120 * p)
        : reverse
          ? start
          : end;
      if (!full && dist(arrival, nextVertex) <= 5e-4) arrival = nextVertex;
      pts.push({
        xMm: arrival.xMm,
        yMm: arrival.yMm,
        isArc: true,
        cxMm,
        cyMm,
        radiusMm,
        clockwise: reverse,
        // 板框尺寸取弧内极值，不能仅连接吸附后的接缝。与 AltiumVxRing 使用同一有向区间。
        entryDeg: full ? sa + 120 * (p - 1) : (reverse ? ea : sa),
        sweepDeg: full ? 120 : (reverse ? -span : span),
      });
    }
  }

  // 末顶点无 SA/EA 弧闭合到首点。
  if (pending && pts.length && !pts[0]!.isArc) {
    const prev = pts[pts.length - 1]!;
    const first = pts[0]!;
    const a0 = Math.atan2(prev.yMm - pending.cyMm, prev.xMm - pending.cxMm);
    const a1 = Math.atan2(first.yMm - pending.cyMm, first.xMm - pending.cxMm);
    let deltaCc = a1 - a0;
    while (deltaCc <= 0) deltaCc += Math.PI * 2;
    pts[0] = {
      ...first,
      isArc: true,
      cxMm: pending.cxMm,
      cyMm: pending.cyMm,
      radiusMm: pending.radiusMm,
      clockwise:
        Math.abs(deltaCc - Math.PI) <= 1e-9 || deltaCc > Math.PI + 1e-12,
    };
  }
}

export function altiumPourIndex(props: PropMap): number | undefined {
  const raw = props.get("POURINDEX")?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const order = Number(raw);
  return Number.isSafeInteger(order) ? order : undefined;
}

/** 显式单位按规则数值直接换算，避免 Gerber 坐标吸附改变阈值。 */
export function altiumNeckWidthMm(props: PropMap, enabled = isTrue(props.get("REMOVENECKS") ?? ""),
  defaultUnit: "mm" | "mil" = "mm"): number | undefined {
  if (!enabled) return undefined;
  const text = props.get("NECKWIDTHTHRESHOLD")?.trim();
  const match = text?.match(/^([+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(mm|cm|mils?|in|inch|inches)?$/i);
  if (!match) return undefined;
  const unit = match[2]?.toLowerCase() ?? defaultUnit;
  const factor = unit === "mm" ? 1 : unit === "cm" ? 10 : unit.startsWith("mil") ? 0.0254 : 25.4;
  const dbu = Math.round(Number(match[1]) * factor * 1_000_000);
  return dbu > 0 && dbu <= 0x7fffffff ? dbu / 1_000_000 : undefined;
}

/** 二进制和 ASCII Polygon 的 AREATHRESHOLD 都以平方 AU 保存，1 AU = 2.54 nm。 */
export function altiumMinPolygonArea(props: PropMap, enabled = isTrue(props.get("REMOVEISLANDSBYAREA") ?? "")) {
  if (!enabled) return undefined;
  const raw = props.get("AREATHRESHOLD")?.trim();
  if (!raw || !/^\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) return undefined;
  const area = Math.round(Number(raw) * 2.54 ** 2);
  return Number.isSafeInteger(area) && area > 0 ? area : undefined;
}

/** 斜向和正交网格由实际线弧成像，未铺丝印不能直接使用设计外框填充。 */
export function hatchedOverlay(props: PropMap, layer: number): boolean {
  if ((layer !== 33 && layer !== 34) || props.get("POURINDEX")?.trim() !== "-1") return false;
  return /^(45|90)degree$/i.test(props.get("HATCHSTYLE")?.trim() ?? "");
}

/** 未铺且已失效的阻焊边界仍占据原记录下标，实际区域稍后由该下标关联。 */
export function invalidMaskBase(props: PropMap, layer: number): boolean {
  return (layer === 37 || layer === 38) && props.get("POURINDEX")?.trim() === "-1" &&
    props.get("COPPERINVALIDATE")?.trim().toUpperCase() === "TRUE";
}

export function fillAltiumPolyFromProps(props: PropMap, netNames: string[], poly: AltiumPoly): boolean {
  poly.invalidMaskBase = false;
  poly.pourIndex = altiumPourIndex(props);
  poly.neckWidthMm = altiumNeckWidthMm(props);
  poly.minPolygonArea = altiumMinPolygonArea(props);
  poly.removeDead = isTrue(props.get("REMOVEDEAD") ?? "");
  poly.name = "";
  poly.netName = "";
  poly.altiumLayer = 1;
  poly.pts = [];
  poly.holes = [];
  poly.islands = [];
  if ((props.get("KEEPOUT") ?? "").toUpperCase() === "TRUE") return false;
  if ((props.get("SHELVED") ?? "").toUpperCase() === "TRUE") return false;
  const layer = altiumLayerFromName(props.get("LAYER") ?? "");
  if (layer <= 0) return false;
  poly.altiumLayer = layer;
  poly.invalidMaskBase = invalidMaskBase(props, layer);
  poly.hatchedOverlay = hatchedOverlay(props, layer);
  poly.name = decodePackedName(props.get("NAME") ?? "").trim();
  const netRaw = (props.get("NET") ?? "").trim();
  if (netRaw && netRaw.toLowerCase() !== "none") {
    const idx = Number.parseInt(netRaw, 10);
    if (!Number.isNaN(idx) && idx >= 0 && idx < netNames.length) poly.netName = netNames[idx]!;
    else poly.netName = netRaw;
  }
  const grid = polygonGrid(props);
  if (grid) poly.pts = grid;
  else fillPtsFromVxProps(props, parseLenMm, poly.pts);
  return poly.pts.length >= 3;
}

export function parseAltiumPads(data: Buffer, netNames: string[], pads: AltiumPad[], notes: string[] | null,
  nativeGrid = false, customMasks?: Map<number, Set<number>>): void {
  // 工程声明了相对英制制片时，光圈保持源长度到 DBU，避免先过 X45。
  const axis = nativeGrid ? auToMmRaw : altiumPlotMmFromAu;
  if (!data.length) return;
  let pos = 0;
  let bad = 0;
  let streamIndex = 0;
  while (pos < data.length) {
    if (pos + 1 > data.length) break;
    const type = data[pos]!;
    pos++;
    if (type !== kRecPad) {
      bad++;
      break;
    }
    const subs: Buffer[] = [];
    let ok = true;
    for (let si = 0; si < 6; si++) {
      if (pos + 4 > data.length) {
        ok = false;
        break;
      }
      const len = rd32(data, pos);
      pos += 4;
      if (pos + len > data.length) {
        ok = false;
        break;
      }
      subs.push(data.subarray(pos, pos + len));
      pos += len;
    }
    if (!ok) {
      bad++;
      break;
    }
    // 短记录仍占 Pads6 的流序号，不能用已写入的焊盘数索引。
    const customMaskLayers = customMasks?.get(streamIndex++);
    const body = subs[4]!;
    if (body.length < 49) {
      bad++;
      continue;
    }
    const topX = axis(rdI32(body, 21));
    const topY = axis(rdI32(body, 25));
    const midX = body.length >= 37 ? axis(rdI32(body, 29)) : 0;
    const midY = body.length >= 41 ? axis(rdI32(body, 33)) : 0;
    const botX = body.length >= 45 ? axis(rdI32(body, 37)) : 0;
    const botY = body.length >= 45 ? axis(rdI32(body, 41)) : 0;
    const pad: AltiumPad = {
      // 扩展孔形有效时将长圆 X 尺寸交给热槽换算。普通钻孔尺寸仍按原路径写入。
      planeContact: binaryContact(body, 67, subs[5]!.length >= 267 && subs[5]![262] === 2
        ? rdI32(subs[5]!, 263) : 0),
      name: readPadName(subs[0]!).trim(),
      altiumLayer: body[0]!,
      xMm: auToMmFlash(rdI32(body, 13)),
      yMm: auToMmFlash(rdI32(body, 17)),
      sizeXMm: topX,
      sizeYMm: topY,
      sizeTopXMm: topX,
      sizeTopYMm: topY,
      sizeMidXMm: midX,
      sizeMidYMm: midY,
      sizeBotXMm: botX,
      sizeBotYMm: botY,
      drillMm: auToMm(rdI32(body, 45)),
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
      compIndex: -1,
      netName: "",
      thruHole: false,
      // Pads6 body[60]：1=PLATED，0=NPTH（与 ASCII PLATED 对齐；AD098/025/013）。
      plated: body.length > 60 ? body[60]! !== 0 : true,
      tentSolderTop: (body[1]! & 0x20) !== 0,
      tentSolderBot: (body[1]! & 0x40) !== 0,
      isCircle: false,
      isOval: false,
      cornerRMm: 0,
      shapeTop: body.length >= 50 ? body[49]! : 2,
      shapeMid: body.length >= 51 ? body[50]! : body.length >= 50 ? body[49]! : 2,
      shapeBot: body.length >= 52 ? body[51]! : body.length >= 50 ? body[49]! : 2,
      holeOnlyPad: false,
      // subs[5] 短/空 → 无 APAD6 扩展块，不启用 Remove Unused（见类型注释）。
      removeUnusedPadShapes: (subs[5]?.length ?? 0) >= 596,
    };
    const net = rd16(body, 3);
    const comp = rd16(body, 7);
    if (body.length >= 60) pad.angleDeg = body.readDoubleLE(52);
    // CPE/CSE 独立检查四字节长度。仅模式 2 为手动，跟规则也保留对象值。
    if (body.length >= 90) {
      pad.pasteExpMm = auToMm(rdI32(body, 86));
      pad.pasteFromRule = body[101] !== 2;
      // Pads6 手动模式下，字节 185 的位 3、4 分别是通孔顶、底锡膏许可。
      if (!pad.pasteFromRule && body.length > 185) {
        pad.thPasteTop = !!(body[185]! & 0x08);
        pad.thPasteBot = !!(body[185]! & 0x10);
      }
    }
    if (body.length >= 94) {
      pad.solderExpMm = auToMm(rdI32(body, 90));
      pad.solderFromRule = body[102] !== 2;
    }
    // CUSE@120 + CSB@121：底阻焊独立外扩（可负；AD008 圆盘 −0.5 / 椭圆 −0.8）。
    if (body.length >= 125 && body[120]! !== 0) {
      pad.solderBotFromCuse = true;
      pad.solderExpBotMm = auToMm(rdI32(body, 121));
    }
    // body[125]：SOLDERMASKEXPANSIONFROMHOLEEDGE（AD014/016，阻焊基径=孔径）。
    if (body.length > 125 && body[125]! !== 0) {
      pad.solderFromHoleEdge = true;
    }
    pad.compIndex = comp === kCompNone ? -1 : comp;
    if (net !== kNetNone && net < netNames.length) pad.netName = netNames[net]!;
    {
      const holeSlot = readPadHoleSlot(subs[5]!, pad.drillMm);
      pad.slotLenMm = holeSlot.slotLenMm;
      pad.slotRect = holeSlot.slotRect;
      pad.drillMm = holeSlot.drillMm;
    }
    pad.thruHole =
      pad.altiumLayer === kLayerMulti || pad.drillMm > 1e-6 || pad.slotLenMm > 1e-9;
    pad.slotAngleDeg = readPadSlotAngleDeg(subs[5]!);
    const holeOff = readPadHoleOffsetMm(subs[5]!);
    pad.holeOffsetXMm = holeOff.x;
    pad.holeOffsetYMm = holeOff.y;
    // APAD6：alt_shape[32]@532、cornerradius[32]@564（KiCad APAD6_SIZE_AND_SHAPE）。
    const s5 = subs[5]!;
    if (s5.length >= 596 && s5[532] === 9) pad.cornerPct = s5[564];
    // 三段式焊盘的公共内层取 Mid1，底层固定取槽 31。仅 alt_shape=9 才读取对应的圆角率。
    if (body[62] === 1 && s5.length >= 596) {
      const pct = (slot: number) => s5[532 + slot] === 9 ? s5[564 + slot] : undefined;
      pad.layerCorners = { mid: pct(1), bottom: pct(31) };
    }
    if (pad.removeUnusedPadShapes && s5.length >= 628) {
      pad.unusedMidRemoved = Array.from(s5.subarray(596, 628), (v) => v !== 0);
    }
    // APAD6 inner_size[0]=Mid2（KiCad In2）；Mid1 仍用 Pads6 midsize。
    if (s5.length >= 232) {
      const xs: number[] = [];
      const ys: number[] = [];
      xs[1] = pad.sizeMidXMm;
      ys[1] = pad.sizeMidYMm;
      let any = false;
      for (let i = 0; i < 29; i++) {
        const x = axis(rdI32(s5, i * 4));
        const y = axis(rdI32(s5, 29 * 4 + i * 4));
        xs[i + 2] = x;
        ys[i + 2] = y;
        if (Math.abs(x - pad.sizeMidXMm) > 1e-9 || Math.abs(y - pad.sizeMidYMm) > 1e-9) {
          any = true;
        }
      }
      if (any) {
        pad.sizeMidXByLayer = xs;
        pad.sizeMidYByLayer = ys;
      }
    }
    // 勿对 mid≪top 空网通孔强置 unusedMidRemoved：金标 In* 仍闪 mid
    //（AD024 安装孔 D158=C3.81）；In* 大面积来自 Pads6/Vias6 双写 via。

    const hasTop = topX > 1e-9 || topY > 1e-9;
    const hasMid = midX > 1e-9 || midY > 1e-9;
    const hasBot = botX > 1e-9 || botY > 1e-9;
    // 主尺寸：top > mid > bot；全 0 则按孔/槽补齐（仅阻焊）。
    if (hasTop) {
      pad.sizeXMm = topX > 1e-9 ? topX : topY;
      pad.sizeYMm = topY > 1e-9 ? topY : topX;
    } else if (hasMid) {
      pad.sizeXMm = midX > 1e-9 ? midX : midY;
      pad.sizeYMm = midY > 1e-9 ? midY : midX;
    } else if (hasBot) {
      pad.sizeXMm = botX > 1e-9 ? botX : botY;
      pad.sizeYMm = botY > 1e-9 ? botY : botX;
    } else if (pad.drillMm > 1e-6) {
      pad.holeOnlyPad = true;
      if (pad.slotLenMm > 1e-9) {
        // 槽孔：长轴=HOLEWIDTH，短轴=HOLESIZE；配合 Pads6 angle 对齐金标 O（AD001 P6）。
        pad.sizeXMm = pad.slotLenMm;
        pad.sizeYMm = pad.drillMm;
      } else {
        pad.sizeXMm = pad.drillMm;
        pad.sizeYMm = pad.drillMm;
      }
    } else {
      // 零铜径无孔焊盘没有可替代的主尺寸，阻焊窗仍按分层基准外扩。
      pad.sizeXMm = 0;
      pad.sizeYMm = 0;
    }
    if (pad.sizeYMm <= 0) pad.sizeYMm = pad.sizeXMm;
    if (pad.sizeXMm <= 0) pad.sizeXMm = pad.sizeYMm;
    // SMD 单层：正式 body[0]=LAYER 决定铜层。Pads6 常把 XSIZE 镜像进 top/mid/bot，
    // 但 LAYER=MID1 盘不得闪 Top（AD046 NetTie → F.Cu/Paste +3.3）。
    if (!pad.thruHole) {
      if (pad.altiumLayer >= 2 && pad.altiumLayer <= 31) {
        if (!(pad.sizeMidXMm > 1e-9 || pad.sizeMidYMm > 1e-9)) {
          pad.sizeMidXMm = pad.sizeXMm;
          pad.sizeMidYMm = pad.sizeYMm;
        }
        pad.sizeTopXMm = 0;
        pad.sizeTopYMm = 0;
        pad.sizeBotXMm = 0;
        pad.sizeBotYMm = 0;
      } else if (pad.altiumLayer === 32) {
        if (!(pad.sizeBotXMm > 1e-9 || pad.sizeBotYMm > 1e-9)) {
          pad.sizeBotXMm = pad.sizeXMm;
          pad.sizeBotYMm = pad.sizeYMm;
        }
        pad.sizeTopXMm = 0;
        pad.sizeTopYMm = 0;
        pad.sizeMidXMm = 0;
        pad.sizeMidYMm = 0;
      }
    }
    // 主外形跟 Top shape；Mid/Bot 在 write 时按层单独套用（金标 In* 常 ROUND、Top/Bot 矩形）。
    if (pad.shapeTop === 1) applyRoundShape(pad);
    if (!pad.name) pad.name = `P${pads.length + 1}`;
    if (customMaskLayers) pad.customMaskLayers = customMaskLayers;
    pads.push(pad);
  }
  if (bad > 0 && notes) notes.push(`Pads6 有 ${bad} 处记录未完整解析。`);
}

export function parseAltiumArcs(
  data: Buffer,
  netNames: string[],
  arcs: AltiumArc[],
  notes: string[] | null,
  /** Arcs6 流序号 → solderMaskExpMode（ExtendedPrimitive TYPE=Mask）。 */
  maskByStreamIdx?: ReadonlyMap<number, AltiumMaskExt>,
  nativeGrid = false,
): void {
  if (!data.length) return;
  let pos = 0;
  let bad = 0;
  let streamIdx = 0;
  while (pos + 5 <= data.length) {
    const type = data[pos]!;
    const subLen = rd32(data, pos + 1);
    if (subLen === 0 || pos + 5 + subLen > data.length) break;
    if (type !== kRecArc) {
      pos += 5 + subLen;
      continue;
    }
    const b = data.subarray(pos + 5, pos + 5 + subLen);
    if (b.length < 45) {
      bad++;
      streamIdx++;
      pos += 5 + subLen;
      continue;
    }
    // 丝印开弧和整圆的笔宽与 Track 共用 X45 光圈网格，禁布仍沿用普通长度。
    const overlay = (b[0] === 33 || b[0] === 34) && b[2] !== 2;
    const copper = nativeGrid && b[0]! >= 1 && b[0]! <= 32 && b[2] !== 2;
    const arc: AltiumArc = {
      polyIndex: rd16(b, 3) === kNetNone ? rd16(b, 5) : undefined,
      altiumLayer: b[0]!,
      keepout: b[2] === 2,
      cxMm: 0, cyMm: 0, radiusMm: 0,
      startDeg: 0,
      endDeg: 0,
      widthMm: (overlay ? altiumPlotMmFromAu : copper ? auToMmRaw : auToMm)(rdI32(b, 41)),
      netName: "",
      fullCircle: false,
      solderMaskExpMode: maskByStreamIdx?.get(streamIdx)?.mode ?? 0,
      solderMaskExpMm: maskByStreamIdx?.get(streamIdx)?.maskMm ?? 0,
      // 同一流下标同时携带两种制造声明，不能由阻焊模式决定钢网。
      pasteMaskExpMode: maskByStreamIdx?.get(streamIdx)?.pasteMode ?? 0,
      pasteMaskExpMm: maskByStreamIdx?.get(streamIdx)?.pasteMm ?? 0,
    };
    const net = rd16(b, 3);
    arc.startDeg = b.readDoubleLE(25);
    arc.endDeg = b.readDoubleLE(33);
    // 源 WIDTH=0 对应样例 Gerber 的零孔径，不能改写成缺省笔宽。
    if (arc.widthMm < 0) arc.widthMm = 0;
    // 整圆 = 起终角重合（逆时针跨度 ≡ 0 mod 360，含 0→360）。
    // 勿用 |end-start|≥359：359.74→0.256 是 0.5° 短弧（AD016 D_P 圆角）；
    // 2.121→1.909 是 359.79° 开弧（GND 圆环留缺口），也不是整圆。
    const span = (((arc.endDeg - arc.startDeg) % 360) + 360) % 360;
    arc.fullCircle = span < 1e-6 || span >= 360 - 1e-6;
    // 先保留丝印弧的原始 AU 精度，避免起点被两次取整。
    const length = overlay ? auToMmFlash : auToMm;
    arc.cxMm = length(rdI32(b, 13));
    arc.cyMm = length(rdI32(b, 17));
    arc.radiusMm = length(rdI32(b, 21));
    if (net !== kNetNone && net < netNames.length) arc.netName = netNames[net]!;
    if (arc.radiusMm > 0) arcs.push(arc);
    streamIdx++;
    pos += 5 + subLen;
  }
  if (bad > 0 && notes) notes.push(`Arcs6 有 ${bad} 处记录跳过。`);
}

export function parseAltiumPolys(data: Buffer, netNames: string[], polys: AltiumPoly[], notes: string[] | null): void {
  if (!data.length) return;
  let pos = 0;
  let skipped = 0;
  while (pos + 4 <= data.length) {
    const len = rd32(data, pos);
    if (len === 0 || pos + 4 + len > data.length) break;
    let payload = data.subarray(pos + 4, pos + 4 + len);
    pos += 4 + len;
    const z = payload.indexOf(0);
    if (z >= 0) payload = payload.subarray(0, z);
    const props = parseProps(payload.toString("latin1"));
    const poly: AltiumPoly = { name: "", netName: "", altiumLayer: 1, pts: [], holes: [], islands: [] };
    // 必须按 Polygons6 槽位占位：Regions 的 polyIndex 是流下标，跳过压缩会导致岛挂错父
    // （AD007：Mid1 岛挂到 Mid2，In1/In2 大面积 file1_only）。
    if (!fillAltiumPolyFromProps(props, netNames, poly)) {
      skipped++;
      poly.pts = [];
      poly.holes = [];
      poly.islands = [];
    }
    polys.push(poly);
  }
  if (skipped > 0 && notes) notes.push(`Polygons6 占位跳过 ${skipped} 条（非铜层/禁区/顶点不足；保留下标）。`);
}

export function fillAltiumSheet(boardProps: PropMap, sheet: AltiumSheet): void {
  sheet.xMm = 0;
  sheet.yMm = 0;
  sheet.widthMm = 0;
  sheet.heightMm = 0;
  sheet.valid = false;
  delete sheet.originAu;
  const x = parseLenMm(boardProps.get("SHEETX") ?? "");
  const y = parseLenMm(boardProps.get("SHEETY") ?? "");
  const w = parseLenMm(boardProps.get("SHEETWIDTH") ?? "");
  const h = parseLenMm(boardProps.get("SHEETHEIGHT") ?? "");
  if (w > 1e-3 && h > 1e-3) {
    sheet.xMm = x;
    sheet.yMm = y;
    sheet.widthMm = w;
    sheet.heightMm = h;
    sheet.valid = true;
  }
  // Board6 ORIGINX/Y = 设计绝对原点；Altium GerberX2 多为「板坐标 − ORIGIN」。
  // SHEET* 常是空白图纸框（如 1000mil），与金标原点无关（AD001 ORIGIN≡板框；AD004 否）。
  if (boardProps.has("ORIGINX") && boardProps.has("ORIGINY")) {
    // 保留源原点到铜岛写入结束。缺少 ORIGIN 时不能用板框左下角代替。
    const x = parseLenAu(boardProps.get("ORIGINX") ?? "");
    const y = parseLenAu(boardProps.get("ORIGINY") ?? "");
    sheet.originAu = { x, y };
    sheet.xMm = altiumPlotMmFromAu(x);
    sheet.yMm = altiumPlotMmFromAu(y);
    if (!(w > 1e-3 && h > 1e-3)) sheet.valid = true;
  }
}

/**
 * Board / V9 叠构 `PULLBACKDISTANCE` → Internal Plane 负片板边开窗。
 * 二进制常见 `V9_STACK_LAYER{n}_PULLBACKDISTANCE`；ASCII 多为裸 `PULLBACKDISTANCE`。
 */
export function fillAltiumPlanePullback(
  boardProps: PropMap,
  board: { planePullbackMm: number },
): void {
  let pb = parseLenMm(boardProps.get("PULLBACKDISTANCE") ?? "");
  if (!(pb > 1e-9)) {
    for (const [key, val] of boardProps) {
      const up = key.toUpperCase();
      if (up === "PULLBACKDISTANCE" || up.endsWith("_PULLBACKDISTANCE")) {
        pb = parseLenMm(val);
        if (pb > 1e-9) break;
      }
    }
  }
  if (pb > 1e-9) board.planePullbackMm = pb;
}

/**
 * Board `PLANE{n}NETNAME` → stack.copper[].netName（Internal Plane 39–54，n=1…16）。
 * 正式字段；用于 PlaneConnect=Direct 时同网省略负片开窗（非名启发）。
 */
export function fillAltiumPlaneNets(
  boardProps: PropMap,
  stack: { copper: { altiumIndex: number; netName?: string }[] },
): void {
  // PLANE{n}NETNAME 按 LAYER 槽号映射：n = altiumIndex − 38（Internal Plane slot 39…54）。
  // 实心单网面（AD009/013/058/074）据此取单网；分割平面写 (No Net)/(Multiple Nets)，
  // 其真实网由各 PLANE 槽上的 Polygon/Fill 原语的 NET 承载（见 split-plane 处理）。
  for (let n = 1; n <= 16; n++) {
    const raw = (
      boardProps.get(`PLANE${n}NETNAME`) ??
      boardProps.get(`plane${n}netname`) ??
      ""
    ).trim();
    if (!raw) continue;
    const altiumIndex = 38 + n;
    for (const cu of stack.copper) {
      if (cu.altiumIndex === altiumIndex) {
        cu.netName = raw;
        break;
      }
    }
  }
}
