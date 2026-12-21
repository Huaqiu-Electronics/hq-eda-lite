/** Pads / Arcs / Texts / Polys / layer map (mirrors AltiumPrimScan.cpp). */

import type {
  AltiumArc,
  AltiumPad,
  AltiumPoly,
  AltiumPt,
  AltiumSheet,
  AltiumSmartUnion,
  AltiumText,
} from "./types.js";
import { AltiumFontType, AltiumStrokeFont, applyRoundShape } from "./types.js";
import {
  applyAltiumTextAnchor,
  applyAltiumTextJustAlignOnly,
  normalizeAltiumFontFamily,
  strokeLocalInsetDeltaMm,
} from "./textUtil.js";
import {
  altiumCopperIndex,
  altiumLayerDisplayName,
  altiumPlotLayerName,
  altiumLayerFromName,
  mapAltiumLayerId,
} from "./layers.js";
import {
  auToMm,
  auToMmFlash,
  decodePackedName,
  parseLenMm,
  parseProps,
  rd16,
  rd32,
  rdI32,
  utf16leString,
  type PropMap,
} from "./util.js";

export {
  altiumCopperIndex,
  altiumLayerDisplayName,
  altiumLayerFromName,
  altiumPlotLayerName,
  mapAltiumLayerId,
};

const kRecPad = 2;
const kRecArc = 1;
const kRecText = 5;
const kLayerMulti = 74;
const kNetNone = 0xffff;
const kCompNone = 0xffff;

function readPadName(payload: Buffer): string {
  if (payload.length === 0) return "";
  const n = payload[0]!;
  if (n > 0 && 1 + n <= payload.length) return payload.subarray(1, 1 + n).toString("latin1");
  return payload.toString("latin1");
}

/**
 * Pads6 槽长（mm）。
 * APAD6（≥596B）：holeshape@262 + slot@263（与 hole_offset 布局一致）。
 * holeshape 1=方/矩形孔（金标平面 R），2=长圆槽（金标 O）。
 * 短块：兼容 `00 02 <i32 AU>` 扫描（AD001 P6）。勿对 APAD6 全文扫描——易误读（AD024 安装孔→假 _s42）。
 */
function readPadHoleSlot(
  sub5: Buffer,
  drillMm: number,
): { slotLenMm: number; slotRect: boolean; drillMm: number } {
  const none = { slotLenMm: 0, slotRect: false, drillMm };
  if (sub5.length < 5) return none;
  // 槽长可短于 HOLESIZE（AD013 椭圆孔 HOLEWIDTH=0.838 < drill=1.499）；
  // 仅要求与孔径可区分。禁止过大假值（AD024 全文误读 ~42）。
  const acceptOval = (slot: number): number =>
    slot > 0.05 && (drillMm <= 1e-9 || Math.abs(slot - drillMm) > 0.05) && slot < 50
      ? slot
      : 0;
  const acceptRect = (slot: number): number =>
    slot > 0.05 && slot < 50 ? slot : 0;
  const finishRect = (slot: number) => {
    const side = drillMm > 1e-9 ? drillMm : slot;
    return { slotLenMm: slot, slotRect: true, drillMm: side };
  };
  if (sub5.length >= 596) {
    // APAD6：holeshape@262 + slot@263（KiCad 布局）。部分板 holeshape 不在精确
    // 262（AD013 椭圆槽孔 ASCII HOLETYPE=2/HOLEWIDTH 有值、二进制 @262≠2）；
    // 仅在 250..280 窄窗扫 `00 01/02 <i32>`，禁止全文扫（AD024 安装孔假 _s42）。
    const holeShape = sub5[262] ?? 0;
    const slotAt = auToMm(rdI32(sub5, 263));
    if (holeShape === 1) {
      const slot = acceptRect(slotAt);
      if (slot > 0) return finishRect(slot);
      if (drillMm > 1e-9) return finishRect(drillMm);
      // SMD 缺省 holeshape=1 且无孔：不当成方孔，也不再窄窗误扫。
      return none;
    }
    if (holeShape === 2) {
      const slot = acceptOval(slotAt);
      if (slot > 0) return { slotLenMm: slot, slotRect: false, drillMm };
    }
    for (let i = 251; i <= 279 && i + 4 < sub5.length; i++) {
      if (sub5[i - 1] !== 0) continue;
      if (sub5[i] === 1) {
        const slot = acceptRect(auToMm(rdI32(sub5, i + 1)));
        if (slot > 0) return finishRect(slot);
      }
      if (sub5[i] === 2) {
        const slot = acceptOval(auToMm(rdI32(sub5, i + 1)));
        if (slot > 0) return { slotLenMm: slot, slotRect: false, drillMm };
      }
    }
    return none;
  }
  if (drillMm <= 1e-9) return none;
  for (let i = 1; i + 4 < sub5.length; i++) {
    if (sub5[i - 1] !== 0) continue;
    if (sub5[i] === 1) {
      const slot = acceptRect(auToMm(rdI32(sub5, i + 1)));
      if (slot > 0) return finishRect(slot);
    }
    if (sub5[i] === 2) {
      const slot = acceptOval(auToMm(rdI32(sub5, i + 1)));
      if (slot > 0) return { slotLenMm: slot, slotRect: false, drillMm };
    }
  }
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
export function fillPtsFromVxProps(props: PropMap, toMm: (t: string) => number, pts: AltiumPt[]): void {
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

export function fillAltiumPolyFromProps(props: PropMap, netNames: string[], poly: AltiumPoly): boolean {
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
  poly.name = decodePackedName(props.get("NAME") ?? "").trim();
  const netRaw = (props.get("NET") ?? "").trim();
  if (netRaw && netRaw.toLowerCase() !== "none") {
    const idx = Number.parseInt(netRaw, 10);
    if (!Number.isNaN(idx) && idx >= 0 && idx < netNames.length) poly.netName = netNames[idx]!;
    else poly.netName = netRaw;
  }
  fillPtsFromVxProps(props, parseLenMm, poly.pts);
  return poly.pts.length >= 3;
}

export function parseAltiumPads(data: Buffer, netNames: string[], pads: AltiumPad[], notes: string[] | null): void {
  if (!data.length) return;
  let pos = 0;
  let bad = 0;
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
    const body = subs[4]!;
    if (body.length < 49) {
      bad++;
      continue;
    }
    const topX = auToMm(rdI32(body, 21));
    const topY = auToMm(rdI32(body, 25));
    const midX = body.length >= 37 ? auToMm(rdI32(body, 29)) : 0;
    const midY = body.length >= 41 ? auToMm(rdI32(body, 33)) : 0;
    const botX = body.length >= 45 ? auToMm(rdI32(body, 37)) : 0;
    const botY = body.length >= 45 ? auToMm(rdI32(body, 41)) : 0;
    const pad: AltiumPad = {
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
      solderExpMm: -1,
      solderFromRule: true,
      solderExpBotMm: -1,
      solderBotFromCuse: false,
      solderFromHoleEdge: false,
      pasteExpMm: -1,
      pasteFromRule: true,
      compIndex: -1,
      netName: "",
      thruHole: false,
      // Pads6 body[60]：1=PLATED，0=NPTH（与 ASCII PLATED 对齐；AD098/025/013）。
      plated: body.length > 60 ? body[60]! !== 0 : true,
      tentSolder: (body[1]! & 0x20) !== 0,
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
    // body@86/@90：Paste/Solder 手动外扩（AU）；@101/@102：mode（1=跟规则，2=手动）。
    // AD001：76 盘 maskMode=2×0.05（金标开窗比板规 0.065 小 0.03/边）。
    if (body.length >= 90) {
      const pasteMan = auToMm(rdI32(body, 86));
      const maskMan = auToMm(rdI32(body, 90));
      const pasteMode = body.length > 101 ? body[101]! : 0;
      const maskMode = body.length > 102 ? body[102]! : 0;
      // mode=2 手动（含 0 与正好 −1 mm）。跟规则只看 mode，不再用 −1 当哨兵：
      // AD002 基准点/测试点 paste 手动 −1 mm，垫尺寸 1 mm → 无锡膏。
      if (pasteMode === 2) {
        pad.pasteExpMm = pasteMan;
        pad.pasteFromRule = false;
      } else if (Math.abs(pasteMan) > 1e-9 && pasteMode !== 1) {
        pad.pasteExpMm = pasteMan;
        pad.pasteFromRule = false;
      }
      if (maskMode === 2) {
        pad.solderExpMm = maskMan;
        pad.solderFromRule = false;
      } else if (maskMode === 1) {
        // 跟规则仍缓存 man@90（AD075 二进制 Rules6 无启用 4mil，Pads6 2292 盘为 0.1016）。
        pad.solderExpMm = maskMan;
        pad.solderFromRule = true;
      } else if (Math.abs(maskMan) > 1e-9 && maskMode !== 0) {
        pad.solderExpMm = maskMan;
        pad.solderFromRule = false;
      }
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
        const x = auToMm(rdI32(s5, i * 4));
        const y = auToMm(rdI32(s5, 29 * 4 + i * 4));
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
      pad.sizeXMm = 0.5;
      pad.sizeYMm = 0.5;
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
  maskModesByStreamIdx?: Map<number, number>,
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
    const arc: AltiumArc = {
      polyIndex: rd16(b, 5),
      altiumLayer: b[0]!,
      keepout: b[2] === 2,
      cxMm: auToMm(rdI32(b, 13)),
      cyMm: auToMm(rdI32(b, 17)),
      radiusMm: auToMm(rdI32(b, 21)),
      startDeg: 0,
      endDeg: 0,
      widthMm: auToMm(rdI32(b, 41)),
      netName: "",
      fullCircle: false,
      solderMaskExpMode: maskModesByStreamIdx?.get(streamIdx) ?? 0,
    };
    const net = rd16(b, 3);
    arc.startDeg = b.readDoubleLE(25);
    arc.endDeg = b.readDoubleLE(33);
    if (arc.widthMm <= 0) arc.widthMm = 0.15;
    // 整圆 = 起终角重合（逆时针跨度 ≡ 0 mod 360，含 0→360）。
    // 勿用 |end-start|≥359：359.74→0.256 是 0.5° 短弧（AD016 D_P 圆角）；
    // 2.121→1.909 是 359.79° 开弧（GND 圆环留缺口），也不是整圆。
    const span = (((arc.endDeg - arc.startDeg) % 360) + 360) % 360;
    arc.fullCircle = (span < 1e-6 || span >= 360 - 1e-6) && arc.radiusMm > 0;
    if (net !== kNetNone && net < netNames.length) arc.netName = netNames[net]!;
    if (arc.radiusMm > 0) arcs.push(arc);
    streamIdx++;
    pos += 5 + subLen;
  }
  if (bad > 0 && notes) notes.push(`Arcs6 有 ${bad} 处记录跳过。`);
}

export function parseAltiumWideStrings(data: Buffer): Map<number, string> {
  const table = new Map<number, string>();
  let pos = 0;
  while (pos + 8 <= data.length) {
    const index = rd32(data, pos);
    const length = rd32(data, pos + 4);
    pos += 8;
    if (length <= 2) {
      table.set(index, "");
      continue;
    }
    if (pos + length > data.length) break;
    let text = utf16leString(data, pos, Math.floor(length / 2));
    text = text.replace(/\0/g, "");
    table.set(index, text);
    pos += length;
  }
  return table;
}

function defaultText(): AltiumText {
  return {
    text: "",
    xMm: 0,
    yMm: 0,
    heightMm: 1,
    angleDeg: 0,
    altiumLayer: 33,
    fontFamily: "",
    textAlign: "left",
    textBaseline: "bottom",
    originType: "bottom_left",
    mirrored: false,
    inverted: false,
    invertedRect: false,
    boxWidthMm: 0,
    boxHeightMm: 0,
    isComment: false,
    isDesignator: false,
    compIndex: -1,
    fmt: { fontType: 0, strokeFont: 1, strokeWidthMm: 0, bold: false, italic: false },
    barcode: {
      present: false,
      kind: 0,
      fullWMm: 0,
      fullHMm: 0,
      marginXMm: 0,
      marginYMm: 0,
      minWMm: 0,
      renderMode: 0,
      inverted: false,
      showText: true,
      fontName: "",
    },
  };
}

/**
 * SmartUnions/Data：记录头 `<type> 05 00 00` + `|PROP=…`。
 * UNIONTYPE=3 = Layer Stack Tables（与 UnionNames 一致）。
 */
export function parseAltiumSmartUnions(data: Buffer): AltiumSmartUnion[] {
  const out: AltiumSmartUnion[] = [];
  if (!data.length) return out;
  let i = 0;
  while (i + 4 < data.length) {
    if (
      data[i + 1] === 0x05 &&
      data[i + 2] === 0x00 &&
      data[i + 3] === 0x00 &&
      data[i + 4] === 0x7c
    ) {
      let next = i + 5;
      while (
        next + 4 < data.length &&
        !(
          data[next + 1] === 0x05 &&
          data[next + 2] === 0x00 &&
          data[next + 3] === 0x00 &&
          data[next + 4] === 0x7c
        )
      ) {
        next++;
      }
      if (!(next + 4 < data.length && data[next + 1] === 0x05)) next = data.length;
      const props = parseProps(data.toString("latin1", i + 4, next));
      out.push({
        layer: (props.get("LAYER") ?? "").trim(),
        unionIndex: Number.parseInt(props.get("UNIONINDEX") ?? "0", 10) || 0,
        unionType: Number.parseInt(props.get("UNIONTYPE") ?? "0", 10) || 0,
        x1Mm: parseLenMm(props.get("X1") ?? ""),
        y1Mm: parseLenMm(props.get("Y1") ?? ""),
        x2Mm: parseLenMm(props.get("X2") ?? ""),
        y2Mm: parseLenMm(props.get("Y2") ?? ""),
      });
      i = next;
      continue;
    }
    i++;
  }
  return out;
}

/** Overlay 层叠表 SmartUnion（UNIONTYPE=3）AABB。 */
function layerStackTableUnions(unions: AltiumSmartUnion[] | null | undefined): AltiumSmartUnion[] {
  if (!unions?.length) return [];
  return unions.filter(
    (u) => u.unionType === 3 && /OVERLAY/i.test(u.layer || ""),
  );
}

function textInLayerStackTableUnion(
  xMm: number,
  yMm: number,
  altiumLayer: number,
  unions: AltiumSmartUnion[],
): boolean {
  const want =
    altiumLayer === 33 ? "TOPOVERLAY" : altiumLayer === 34 ? "BOTTOMOVERLAY" : "";
  if (!want) return false;
  for (const u of unions) {
    if ((u.layer || "").toUpperCase() !== want) continue;
    const minX = Math.min(u.x1Mm, u.x2Mm);
    const maxX = Math.max(u.x1Mm, u.x2Mm);
    const minY = Math.min(u.y1Mm, u.y2Mm);
    const maxY = Math.max(u.y1Mm, u.y2Mm);
    if (xMm >= minX - 1e-3 && xMm <= maxX + 1e-3 && yMm >= minY - 1e-3 && yMm <= maxY + 1e-3) {
      return true;
    }
  }
  return false;
}

/**
 * 层叠表字：二进制 Texts6 存 X1（框左），金标落笔 X=X1+WIDTH；Y 已是基线。
 * 正式条件：SmartUnions UNIONTYPE=3 + Texts6 body[1]==8 + 无框。
 * （勿对 f1=12 误命中框内位号；AD003 无此类 Union 故 DUT f1=8 不受影响。）
 */
export function applyAltiumLayerStackTableTextSwX(
  text: AltiumText,
  flags1: number,
  stackUnions: AltiumSmartUnion[],
): void {
  if (!stackUnions.length) return;
  if (flags1 !== 8) return;
  if ((text.boxWidthMm || 0) > 1e-9 || (text.boxHeightMm || 0) > 1e-9) return;
  const sw = text.fmt.strokeWidthMm;
  if (!(sw > 0) || text.fmt.fontType !== AltiumFontType.Stroke) return;
  if (!textInLayerStackTableUnion(text.xMm, text.yMm, text.altiumLayer, stackUnions)) return;
  const rad = (text.angleDeg * Math.PI) / 180;
  text.xMm += sw * Math.cos(rad);
  text.yMm += sw * Math.sin(rad);
}

interface AltiumV9StackRow {
  name: string;
  copperMm: number;
  dielMm: number;
  dielMaterial: string;
  dielConst: number;
}

/** Board6 V9 全层叠（含介质/阻焊/丝印；不含 Paste）。供层叠表按金标重写单元格。 */
function listAltiumV9StackRows(boardProps: PropMap): AltiumV9StackRow[] {
  const byIdx = new Map<number, Map<string, string>>();
  const re = /^V9_STACK_LAYER(\d+)_(.+)$/;
  for (const [key, val] of boardProps) {
    const m = re.exec(key);
    if (!m) continue;
    const idx = Number.parseInt(m[1]!, 10);
    if (!byIdx.has(idx)) byIdx.set(idx, new Map());
    byIdx.get(idx)!.set(m[2]!, val);
  }
  const rows: AltiumV9StackRow[] = [];
  for (const idx of [...byIdx.keys()].sort((a, b) => a - b)) {
    const f = byIdx.get(idx)!;
    const name = (f.get("NAME") ?? "").trim();
    if (!name) continue;
    if (/paste/i.test(name)) continue;
    rows.push({
      name,
      copperMm: parseLenMm(f.get("COPTHICK") ?? ""),
      dielMm: parseLenMm(f.get("DIELHEIGHT") ?? ""),
      dielMaterial: (f.get("DIELMATERIAL") ?? "").trim(),
      dielConst: Number.parseFloat(f.get("DIELCONST") ?? "") || 0,
    });
  }
  return rows;
}

function formatStackThicknessMm(mm: number): string {
  return `${mm.toFixed(3)}mm`;
}

function formatStackDielConst(v: number): string {
  return String(Number(v.toFixed(3)));
}

/**
 * 二进制 Texts6 层叠表是缓存：Layer 列给每一行编号、Material 写 Copper、小数用逗号。
 * 金标 Gerber / ASCII 按 Board6 V9 现表绘制：仅铜层编号、Material=DIELMATERIAL、小数点。
 * 正式条件：SmartUnions UNIONTYPE=3 + Overlay + 无框。按 Name 列对齐 V9_STACK_LAYER*_NAME。
 */
export function rewriteAltiumLayerStackTableFromBoard6(
  texts: AltiumText[],
  boardProps: PropMap,
  smartUnions: AltiumSmartUnion[] | null | undefined,
): void {
  const unions = layerStackTableUnions(smartUnions);
  if (!unions.length || !boardProps.size) return;
  const stackRows = listAltiumV9StackRows(boardProps);
  if (!stackRows.length) return;
  const byName = new Map(stackRows.map((r) => [r.name, r]));
  let copperSeq = 0;
  const copperIndexByName = new Map<string, number>();
  for (const r of stackRows) {
    if (r.copperMm > 0) {
      copperSeq += 1;
      copperIndexByName.set(r.name, copperSeq);
    }
  }

  const tableIdx: number[] = [];
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i]!;
    if (t.altiumLayer !== 33 && t.altiumLayer !== 34) continue;
    if ((t.boxWidthMm || 0) > 1e-9 || (t.boxHeightMm || 0) > 1e-9) continue;
    if (!textInLayerStackTableUnion(t.xMm, t.yMm, t.altiumLayer, unions)) continue;
    tableIdx.push(i);
  }
  if (!tableIdx.length) return;

  const headerY = Math.max(...tableIdx.map((i) => texts[i]!.yMm));
  const header = tableIdx
    .map((i) => texts[i]!)
    .filter((t) => Math.abs(t.yMm - headerY) < 0.2);
  const colX = (label: string): number | null => {
    const hit = header.find((t) => t.text === label);
    return hit ? hit.xMm : null;
  };
  const xLayer = colX("Layer");
  const xName = colX("Name");
  const xMaterial = colX("Material");
  const xThickness = colX("Thickness");
  const xConstant = colX("Constant");
  if (xName == null) return;

  const near = (a: number, b: number | null) => b != null && Math.abs(a - b) < 0.4;
  const drop = new Set<number>();

  const rowYs: number[] = [];
  for (const i of tableIdx) {
    const y = texts[i]!.yMm;
    if (Math.abs(y - headerY) < 0.2) continue;
    if (!rowYs.some((yy) => Math.abs(yy - y) < 0.2)) rowYs.push(y);
  }

  for (const y of rowYs) {
    const row = tableIdx.filter((i) => Math.abs(texts[i]!.yMm - y) < 0.2);
    const nameCell = row
      .map((i) => texts[i]!)
      .find((t) => near(t.xMm, xName) || byName.has(t.text));
    if (!nameCell) continue;
    const layer = byName.get(nameCell.text);
    if (!layer) continue;

    for (const i of row) {
      const t = texts[i]!;
      if (near(t.xMm, xLayer)) {
        const idx = copperIndexByName.get(layer.name);
        if (idx) t.text = String(idx);
        else drop.add(i);
      } else if (near(t.xMm, xMaterial)) {
        if (layer.dielMaterial) t.text = layer.dielMaterial;
        else drop.add(i);
      } else if (near(t.xMm, xThickness)) {
        const mm = layer.copperMm > 0 ? layer.copperMm : layer.dielMm;
        if (mm > 0) t.text = formatStackThicknessMm(mm);
        else drop.add(i);
      } else if (near(t.xMm, xConstant)) {
        if (layer.dielConst > 0) t.text = formatStackDielConst(layer.dielConst);
        else drop.add(i);
      }
    }
  }

  if (!drop.size) return;
  const kept: AltiumText[] = [];
  for (let i = 0; i < texts.length; i++) {
    if (!drop.has(i)) kept.push(texts[i]!);
  }
  texts.length = 0;
  texts.push(...kept);
}

export function parseAltiumTexts(
  data: Buffer,
  wideStrings: Map<number, string>,
  texts: AltiumText[],
  notes: string[] | null,
  smartUnions?: AltiumSmartUnion[] | null,
): void {
  if (!data.length) return;
  const stackUnions = layerStackTableUnions(smartUnions);
  let pos = 0;
  let bad = 0;
  while (pos < data.length) {
    if (pos + 1 > data.length) break;
    const type = data[pos]!;
    pos++;
    if (type !== kRecText) break;
    if (pos + 4 > data.length) {
      bad++;
      break;
    }
    const bodyLen = rd32(data, pos);
    pos += 4;
    if (pos + bodyLen > data.length || bodyLen < 45) {
      bad++;
      break;
    }
    const body = data.subarray(pos, pos + bodyLen);
    pos += bodyLen;
    const text = defaultText();
    text.altiumLayer = body[0]!;
    const flags1 = body.length >= 2 ? body[1]! : 0;
    if (body.length >= 9) {
      const comp = rd16(body, 7);
      text.compIndex = comp === kCompNone ? -1 : comp;
    }
    text.xMm = auToMm(rdI32(body, 13));
    text.yMm = auToMm(rdI32(body, 17));
    const storedXMm = text.xMm;
    const storedYMm = text.yMm;
    text.heightMm = auToMm(rdI32(body, 21));
    if (body.length >= 27) {
      text.fmt.strokeFont = rd16(body, 25);
      if (text.fmt.strokeFont < 1 || text.fmt.strokeFont > 3) text.fmt.strokeFont = AltiumStrokeFont.Default;
    }
    if (body.length >= 35) text.angleDeg = body.readDoubleLE(27);
    if (body.length >= 36) text.mirrored = body[35]! !== 0;
    if (body.length >= 40) text.fmt.strokeWidthMm = auToMm(rdI32(body, 36));
    text.fmt.fontType = AltiumFontType.Stroke;
    text.fontFamily = "";
    if (body.length >= 123) {
      text.isComment = body[40]! !== 0;
      text.isDesignator = body[41]! !== 0;
      text.fmt.fontType = body[43]!;
      text.fmt.bold = body[44]! !== 0;
      text.fmt.italic = body[45]! !== 0;
      if (body.length >= 110) {
        const trimmed = utf16leString(body, 46, 32).trim();
        if (trimmed) text.fontFamily = trimmed;
      }
      text.inverted = body[110]! !== 0;
    }
    normalizeAltiumFontFamily(text);
    let wideIndex = 0xffffffff;
    if (body.length >= 119) wideIndex = rd32(body, 115);
    if (wideIndex !== 0xffffffff && wideStrings.has(wideIndex)) {
      text.text = wideStrings.get(wideIndex)!;
    }
    let justCode = 3;
    let justCodeRaw = 3;
    let justValid = false;
    let boxWidthMm = 0;
    /** 大框 justCode=6：applyAltiumTextAnchor 之后再旋入 (sw,sw) */
    let strokeJc6InsetAfterAnchor = 0;
    /** KiCad ATEXT6 isFrame：真文本框才内缩；INVRECT 墨区不算框（AD076 EEM）。 */
    let isFrame = false;
    if (body.length >= 137) {
      const marginMm = auToMm(rdI32(body, 111));
      text.invertedRect = body[123]! !== 0;
      const boxW = auToMm(rdI32(body, 124));
      const boxH = auToMm(rdI32(body, 128));
      justCode = body[132]!;
      justCodeRaw = justCode;
      boxWidthMm = boxW - 2 * marginMm;
      text.boxWidthMm = boxW;
      text.boxHeightMm = boxH;
      // 反白框金标按外框 INVRECT 对齐（AD049 CAM 2）；margin 不参与 just 锚点。
      if (text.invertedRect) boxWidthMm = boxW;
      // body[230]=Frame：仅正式字节为真才是文本框。bodyLen=230 无该字节
      // （AD034 Titan/003 TTF just=5），boxW/H 是墨区 AABB，勿回退成 Frame。
      if (body.length > 230) {
        isFrame = body[230]! !== 0;
      } else {
        isFrame = false;
      }
      // 非 Frame：Texts6 boxW/H 常是墨区/缓存宽（AD049 Vision），不是锚点框。
      // KiCad HelperSetTextAlignment：仅 isFrame 用 rect；自由字勿按存储宽 just。
      // ASCII MULTILINE↔isFrame 已同样不把 INVRECT 当框（AD046 LimeSDR）。
      if (!isFrame && !text.invertedRect) {
        text.boxWidthMm = 0;
        text.boxHeightMm = 0;
        boxWidthMm = 0;
      }
      if (body.length > 240) justValid = body[240]! !== 0;
      // Stroke 大量记录 justCode=5/6 但 b[240]=0，金标按左下；不能一律信任 justCode。
      // TrueType 真框（isFrame/反白）非默认码才信任 justCode（AD001 SW1）。
      // Stroke 超宽折行框心在 js-gerbv wrap 路径处理（AD046 12V EXT）。
      if (
        !justValid &&
        (isFrame || text.invertedRect) &&
        text.fmt.fontType === AltiumFontType.TrueType &&
        justCode >= 1 &&
        justCode <= 9 &&
        justCode !== 3
      ) {
        justValid = true;
      }
      // Stroke justCode=6：
      // - justValid=0 小框（boxW≤2×H，AD001 脚位「1」）：内缩 (sw,sw) 再按左下。
      // - 其余（含 justValid=1，AD073 OSC Tune）：bottom_center 后再内缩 (sw,sw)。
      //   ASCII 无 justValid，大框 jc6 一律走后支；二进制 jv1 曾漏内缩 → AD073 F Silk~197。
      if (
        justCode === 6 &&
        text.fmt.fontType === AltiumFontType.Stroke &&
        text.fmt.strokeWidthMm > 0
      ) {
        const sw = text.fmt.strokeWidthMm;
        const smallPinBox = (text.boxWidthMm || 0) <= 2 * text.heightMm + 1e-6;
        if (!justValid && smallPinBox) {
          const d = strokeLocalInsetDeltaMm(text.angleDeg, sw, text.mirrored);
          text.xMm += d.dx;
          text.yMm += d.dy;
          justCode = 3;
        } else {
          justValid = true;
          strokeJc6InsetAfterAnchor = sw;
        }
      }
    }
    if (text.invertedRect) text.inverted = true;
    if (body.length >= 230) {
      const kBc = 137;
      // body@137 起是扩展块（含 fontType）；仅 fontType=Barcode 才标 present。
      text.fmt.fontType = body[kBc + 23]!;
      text.barcode.fullWMm = auToMm(rdI32(body, kBc));
      text.barcode.fullHMm = auToMm(rdI32(body, kBc + 4));
      text.barcode.marginXMm = auToMm(rdI32(body, kBc + 8));
      text.barcode.marginYMm = auToMm(rdI32(body, kBc + 12));
      text.barcode.minWMm = auToMm(rdI32(body, kBc + 16));
      text.barcode.kind = body[kBc + 20]!;
      text.barcode.renderMode = body[kBc + 21]!;
      text.barcode.inverted = body[kBc + 22]! !== 0;
      if (body.length >= kBc + 88) {
        text.barcode.fontName = utf16leString(body, kBc + 24, 32).trim();
      }
      text.barcode.present = text.fmt.fontType === AltiumFontType.Barcode;
      if (text.barcode.present && text.barcode.fontName) {
        text.fontFamily = text.barcode.fontName;
      }
      normalizeAltiumFontFamily(text);
    }
    if (pos + 4 <= data.length) {
      const nameLen = rd32(data, pos);
      if (nameLen > 0 && nameLen < 500 && pos + 4 + nameLen <= data.length) {
        const payload = data.subarray(pos + 4, pos + 4 + nameLen);
        pos += 4 + nameLen;
        if (!text.text && payload.length > 0) {
          const n = payload[0]!;
          if (n > 0 && 1 + n <= payload.length) {
            text.text = payload.subarray(1, 1 + n).toString("latin1");
          } else {
            text.text = utf16leString(payload, 0, Math.floor(payload.length / 2)).replace(/\0/g, "");
          }
        }
      }
    }
    text.text = text.text.replace(/\r\n/g, "\n");
    if (text.heightMm <= 0) text.heightMm = 1;
    // Texts6 bodyLen≥252：@244/@248 为 JustificationCenter（ASCII JUSTIFICATIONCENETER*）。
    // 仅真框/反白框采用；无框记录该点可≠X/Y，金标仍按存储点（AD001 P2）。
    let usedJc = false;
    if (body.length >= 252 && (isFrame || text.invertedRect)) {
      const jcX = auToMm(rdI32(body, 244));
      const jcY = auToMm(rdI32(body, 248));
      // JC≠存储点才改锚；JC≡X/Y 时仍走原 just 平移（AD001）。
      if (Math.abs(jcX - storedXMm) > 1e-6 || Math.abs(jcY - storedYMm) > 1e-6) {
        text.xMm = jcX;
        text.yMm = jcY;
        applyAltiumTextJustAlignOnly(text, justCodeRaw);
        usedJc = true;
      }
    }
    if (!usedJc) applyAltiumTextAnchor(text, justCode, justValid, boxWidthMm);
    if (strokeJc6InsetAfterAnchor > 0) {
      const d = strokeLocalInsetDeltaMm(
        text.angleDeg,
        strokeJc6InsetAfterAnchor,
        text.mirrored,
        !usedJc,
      );
      text.xMm += d.dx;
      text.yMm += d.dy;
    }
    // Stroke Default + 正式 Frame 框 + 单行左下：相对 Texts6 点内缩 (sw,sw)
    // （AD057 CDONE）。isFrame=0 时 Texts6 已是落笔（AD076 EEM），勿叠缩。
    // Sans 框标题勿内缩；多行走导出 padBottom。
    // 镜像：local X 取反再旋转（AD043 底丝印）。旋转位号勿内缩（AD076 IC38B）。
    {
      const parts = text.text.split(/\n/);
      while (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
      const singleLine = parts.length <= 1;
      const angNorm = ((text.angleDeg % 360) + 360) % 360;
      const upright = angNorm <= 1e-3 || Math.abs(angNorm - 360) <= 1e-3;
      if (
        singleLine &&
        isFrame &&
        text.fmt.fontType === AltiumFontType.Stroke &&
        text.fmt.strokeFont === AltiumStrokeFont.Default &&
        text.fmt.strokeWidthMm > 0 &&
        ((text.boxWidthMm || 0) > 1e-9 || (text.boxHeightMm || 0) > 1e-9) &&
        text.originType === "bottom_left" &&
        text.textAlign === "left" &&
        (text.textBaseline === "bottom" || text.textBaseline === "baseline") &&
        (upright || !text.isDesignator)
      ) {
        const d = strokeLocalInsetDeltaMm(
          text.angleDeg,
          text.fmt.strokeWidthMm,
          text.mirrored,
        );
        text.xMm += d.dx;
        text.yMm += d.dy;
      }
    }
    applyAltiumLayerStackTableTextSwX(text, flags1, stackUnions);
    if (text.text.trim()) texts.push(text);
  }
  if (bad > 0 && notes) notes.push(`Texts6 有 ${bad} 处记录跳过。`);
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
    sheet.xMm = parseLenMm(boardProps.get("ORIGINX") ?? "");
    sheet.yMm = parseLenMm(boardProps.get("ORIGINY") ?? "");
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