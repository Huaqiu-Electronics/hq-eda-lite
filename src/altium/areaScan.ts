/** Regions / Fills / Bodies (mirrors AltiumAreaScan.cpp). */

import { bindRegionAngles } from "./types.js";
import type { AltiumBody, AltiumFill, AltiumPoly, AltiumPt, AltiumRegion } from "./types.js";
import { altiumLayerFromName } from "./primScan.js";
import {
  altiumFillBounds,
  auToMm,
  parseLenMm,
  parseProps,
  rd16,
  rd32,
  rdI32,
  type PropMap,
} from "./util.js";

const kRecRegion = 11;
const kRecFill = 6;
const kRecModel = 12;
const kNetNone = 0xffff;
const kPolyNone = 0xffff;

function auToMmAu(au: number): number {
  return (au / 10000.0) * 0.0254;
}

/**
 * 劣弧对应的数学 CW（与 export/geomSample.clockwiseForMinorArc 同式）。
 * ShapeBased 顶点 a1/a2（度）对 AD008 铜区缺口与端点轴承一致且为短弧；
 * 若一律写 clockwise=true，优弧会把邻近大孔 clearance 盘填成实心铜（AD008 F.Cu ~18）。
 * 恰半圆（|δ|=π）劣/优等长：默认 CW，对齐 ASCII primScan 与金标 G02
 * （AD005 MP 键孔；若落 CCW 则 G03 错半圆 → Cu/Mask ~87）。
 */
function clockwiseForMinorArc(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
): boolean {
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const a1 = Math.atan2(y2 - cy, x2 - cx);
  let deltaCc = a1 - a0;
  while (deltaCc <= 0) deltaCc += Math.PI * 2;
  // deltaCc ∈ (0, 2π]；恰半圆信 CW（与 primScan cross≈0 → cw 一致）
  if (Math.abs(deltaCc - Math.PI) <= 1e-9) return true;
  return deltaCc > Math.PI + 1e-12;
}

/**
 * ShapeBased 37-byte vertices: (px,py) 轮廓序；isRound = 本顶点→下一为弧。
 * 自由铜区：a1/a2（度）= ASCII SA/EA，逆时针几何区间（可 >180°，AltiumVxRing）；
 * BoardRegions 切割区亦信 SA/EA；ISBOARDCUTOUT 只标类型，不改弧向（AD056）。
 */
function readExtendedShapePoints(
  body: Buffer,
  offRef: { off: number },
  count: number,
  pts: AltiumPt[],
): void {
  let pending: {
    cx: number;
    cy: number;
    radius: number;
    sa: number;
    ea: number;
    hasAngles: boolean;
  } | null = null;
  const dist = (x0: number, y0: number, x1: number, y1: number) =>
    Math.hypot(x0 - x1, y0 - y1);
  for (let i = 0; i < count; i++) {
    if (offRef.off + 37 > body.length) break;
    // 出发点记录的 isRound 描述下一条边，不能覆盖当前到达弧。
    const isRound = body[offRef.off]! !== 0;
    offRef.off++;
    const px = auToMmAu(rdI32(body, offRef.off));
    const py = auToMmAu(rdI32(body, offRef.off + 4));
    offRef.off += 8;
    const cx = auToMmAu(rdI32(body, offRef.off));
    const cy = auToMmAu(rdI32(body, offRef.off + 4));
    offRef.off += 8;
    const radius = auToMmAu(rdI32(body, offRef.off));
    offRef.off += 4;
    // 完整的双精度角区间保留到制造轮廓计算，不能先转到绘图网格。
    const a1 = body.readDoubleLE(offRef.off);
    const a2 = body.readDoubleLE(offRef.off + 8);
    offRef.off += 16;

    const pt: AltiumPt = {
      xMm: px,
      yMm: py,
      isArc: false,
      cxMm: 0,
      cyMm: 0,
      radiusMm: 0,
      clockwise: false,
    };
    // 有向角度和共享端点分别保存，端点只决定接缝位置。
    if (pending) {
      const prev = pts[pts.length - 1]!;
      pt.isArc = true;
      pt.cxMm = pending.cx;
      pt.cyMm = pending.cy;
      pt.radiusMm = pending.radius;
      if (pending.hasAngles) {
        const r = pending.radius;
        const sx = pending.cx + r * Math.cos((pending.sa * Math.PI) / 180);
        const sy = pending.cy + r * Math.sin((pending.sa * Math.PI) / 180);
        const ex = pending.cx + r * Math.cos((pending.ea * Math.PI) / 180);
        const ey = pending.cy + r * Math.sin((pending.ea * Math.PI) / 180);
        pt.clockwise =
          dist(prev.xMm, prev.yMm, ex, ey) < dist(prev.xMm, prev.yMm, sx, sy);
        // 角度绑定必须发生在弧向确定后，反向遍历时入口为 EA。
        bindRegionAngles(pt, pending.sa, pending.ea);
      } else {
        pt.clockwise = clockwiseForMinorArc(
          prev.xMm,
          prev.yMm,
          px,
          py,
          pending.cx,
          pending.cy,
        );
      }
      pending = null;
    }
    // 先消费到达弧，再登记出发弧，可连续处理相邻圆角。
    pts.push(pt);
    if (isRound && radius > 1e-6) {
      pending = {
        cx,
        cy,
        radius,
        sa: a1,
        ea: a2,
        hasAngles: Number.isFinite(a1) && Number.isFinite(a2),
      };
    }
  }
  // 没有重复闭点时，将最后一段参数挂到环首。
  if (pending && pts.length > 0) {
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (!first.isArc) {
      first.isArc = true;
      first.cxMm = pending.cx;
      first.cyMm = pending.cy;
      first.radiusMm = pending.radius;
      if (pending.hasAngles) {
        const r = pending.radius;
        const sx = pending.cx + r * Math.cos((pending.sa * Math.PI) / 180);
        const sy = pending.cy + r * Math.sin((pending.sa * Math.PI) / 180);
        const ex = pending.cx + r * Math.cos((pending.ea * Math.PI) / 180);
        const ey = pending.cy + r * Math.sin((pending.ea * Math.PI) / 180);
        first.clockwise =
          dist(last.xMm, last.yMm, ex, ey) < dist(last.xMm, last.yMm, sx, sy);
        // 隐式闭合弧沿用相同的分段精度。
        bindRegionAngles(first, pending.sa, pending.ea);
      } else {
        first.clockwise = clockwiseForMinorArc(
          last.xMm,
          last.yMm,
          first.xMm,
          first.yMm,
          pending.cx,
          pending.cy,
        );
      }
    }
  }
}

function readPropsAt(body: Buffer, offRef: { off: number }): PropMap {
  const off = offRef.off;
  if (off + 4 > body.length) return new Map();
  const len = rd32(body, off);
  offRef.off = off + 4;
  if (len === 0 || offRef.off + len > body.length) return new Map();
  let payload = body.subarray(offRef.off, offRef.off + len);
  offRef.off += len;
  const z = payload.indexOf(0);
  if (z >= 0) payload = payload.subarray(0, z);
  return parseProps(payload.toString("latin1"));
}

function decodeBodyName(raw: string): string {
  if (!raw.includes(",")) return raw;
  const bytes: number[] = [];
  for (const part of raw.split(",")) {
    const v = Number.parseInt(part.trim(), 10);
    if (!Number.isFinite(v) || v < 0 || v > 255) return raw;
    bytes.push(v);
  }
  return Buffer.from(bytes).toString("latin1");
}

function bodyLenMm(text: string): number {
  return parseLenMm(text);
}

function parseOneRegion(
  body: Buffer,
  netNames: string[],
  extended: boolean,
  onlyFree: boolean,
  region: AltiumRegion,
): boolean {
  if (body.length < 18) return false;
  const offRef = { off: 0 };
  const layerV6 = body[offRef.off]!;
  offRef.off++;
  offRef.off++; // flags1
  const flags2 = body[offRef.off]!;
  offRef.off++;
  const net = rd16(body, offRef.off);
  offRef.off += 2;
  const polygon = rd16(body, offRef.off);
  offRef.off += 2;
  const comp = rd16(body, offRef.off);
  offRef.off += 2;
  offRef.off += 5;
  const holeCount = rd16(body, offRef.off);
  offRef.off += 2;
  offRef.off += 2;

  if (onlyFree && polygon !== kPolyNone) return false;

  const props = readPropsAt(body, offRef);
  if (props.size === 0 || offRef.off + 4 > body.length) return false;

  region.name = (props.get("NAME") ?? "").trim();
  region.kind = Number.parseInt(props.get("KIND") ?? "0", 10);
  region.boardCutout = (props.get("ISBOARDCUTOUT") ?? "").toUpperCase() === "TRUE";
  region.keepout = flags2 === 2;
  region.arcResolutionMm = props.has("ARCRESOLUTION")
    ? parseLenMm(props.get("ARCRESOLUTION") ?? "")
    : 0.0127;
  region.pts = [];
  region.holes = [];
  region.polyIndex = -1;
  region.compIndex = comp === 0xffff ? -1 : comp;
  // 两种 Region 流共用一基 PADINDEX。零表示无所属焊盘。
  const padIndex = Number(props.get("PADINDEX"));
  if (Number.isSafeInteger(padIndex) && padIndex > 0) region.padIndex = padIndex - 1;
  region.netName = "";
  // 缺字段的自定义区域允许继承所属 Pad 的 CSE；显式 None 禁止继承。
  if (props.has("SOLDERMASKEXPANSIONMODE") || region.padIndex == null) {
    const mode = (props.get("SOLDERMASKEXPANSIONMODE") ?? "None").trim().toLowerCase();
    region.solderMaskExpMode =
      mode === "manual" ? 2 : mode === "rule" ? 1 : 0;
  }
  const v7 = props.get("V7_LAYER") ?? "";
  region.altiumLayer = altiumLayerFromName(v7);
  if (region.altiumLayer <= 0) region.altiumLayer = layerV6;
  if (net !== kNetNone && net < netNames.length) region.netName = netNames[net]!;

  // 扩展环多存一个闭合顶点，普通环直接按记录数读取。
  const num = rd32(body, offRef.off);
  offRef.off += 4;
  if (extended) {
    // BoardRegions/Regions6 均以记录的 SA/EA 定弧向；切割区标志不改变圆角方向。
    readExtendedShapePoints(body, offRef, num + 1, region.pts);
  } else {
    for (let i = 0; i < num; i++) {
      if (offRef.off + 16 > body.length) break;
      const x = body.readDoubleLE(offRef.off);
      const y = body.readDoubleLE(offRef.off + 8);
      offRef.off += 16;
      // 双精度点列已经离散，无需再次应用弧分辨率。
      region.pts.push({ xMm: auToMmAu(x), yMm: auToMmAu(y), isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false });
    }
  }

  for (let h = 0; h < holeCount; h++) {
    if (offRef.off + 4 > body.length) break;
    const hn = rd32(body, offRef.off);
    offRef.off += 4;
    const hole: AltiumPt[] = [];
    for (let i = 0; i < hn; i++) {
      if (offRef.off + 16 > body.length) break;
      const x = body.readDoubleLE(offRef.off);
      const y = body.readDoubleLE(offRef.off + 8);
      offRef.off += 16;
      hole.push({ xMm: auToMmAu(x), yMm: auToMmAu(y), isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false });
    }
    if (hole.length >= 3) region.holes.push(hole);
  }

  if (polygon !== kPolyNone) region.polyIndex = polygon;
  return region.pts.length >= 3 || region.holes.length > 0;
}

/**
 * `ExtendedPrimitiveInformation/Data`：`PRIMITIVEOBJECTID=Region|Fill|Track|Arc` + `TYPE=Mask`
 * → 流内序号 → SOLDERMASKEXPANSIONMODE
 * （Region：AD046；Fill：AD071；Track/Arc Rule：AD059 外层铜开阻焊窗）。
 */
export function parseExtendedMaskModes(
  data: Buffer,
  objectId: "Region" | "Fill" | "Track" | "Arc",
): Map<number, number> {
  const out = new Map<number, number>();
  for (const [idx, info] of parseExtendedMaskInfo(data, objectId)) {
    out.set(idx, info.mode);
  }
  return out;
}

/** ExtendedPrimitive TYPE=Mask 的正式模式与 Manual 外扩值。 */
export type AltiumMaskExt = {
  hasMode?: boolean;
  mode: number;
  maskMm: number | null;
  pasteMode: number | null;
  pasteMm: number | null;
};

function maskModeFromTok(tok: string): number {
  const mode = tok.trim().toLowerCase();
  return mode === "manual" ? 2 : mode === "rule" ? 1 : 0;
}

/**
 * `ExtendedPrimitiveInformation/Data`：Region|Fill TYPE=Mask
 * → 流内序号 → 模式 + Manual 外扩（含锡膏模式；AD099 Fill −39.3701mil / Region Paste=None）。
 */
export function parseExtendedMaskInfo(
  data: Buffer,
  objectId: "Region" | "Fill" | "Track" | "Arc",
): Map<number, AltiumMaskExt> {
  const out = new Map<number, AltiumMaskExt>();
  if (!data.length) return out;
  const idRe = new RegExp(`PRIMITIVEOBJECTID=${objectId}`, "i");
  let pos = 0;
  while (pos + 4 <= data.length) {
    const len = rd32(data, pos);
    if (len <= 0 || len > 100_000 || pos + 4 + len > data.length) {
      pos++;
      continue;
    }
    const payload = data.subarray(pos + 4, pos + 4 + len);
    pos += 4 + len;
    const rawText =
      payload.length >= 2 && payload[1] === 0
        ? payload.toString("utf16le")
        : payload.toString("latin1");
    // 记录尾常带 \\0；末字段 Rule\\0 若不剥掉会被误判成 None（AD054 Paste=Rule）。
    const text = rawText.replace(/\0/g, "");
    if (!idRe.test(text)) continue;
    const props = parseProps(text.startsWith("|") ? text : `|${text}`);
    if ((props.get("TYPE") ?? "").trim().toLowerCase() !== "mask") continue;
    const idx = Number.parseInt(props.get("PRIMITIVEINDEX") ?? "-1", 10);
    if (!Number.isFinite(idx) || idx < 0) continue;
    const mode = maskModeFromTok(props.get("SOLDERMASKEXPANSIONMODE") ?? "None");
    const maskTok = (props.get("SOLDERMASKEXPANSION_MANUAL") ?? "").trim();
    const pasteTok = (props.get("PASTEMASKEXPANSIONMODE") ?? "").trim();
    const pasteManTok = (props.get("PASTEMASKEXPANSION_MANUAL") ?? "").trim();
    out.set(idx, {
      hasMode: props.has("SOLDERMASKEXPANSIONMODE"),
      mode,
      maskMm: mode === 2 && maskTok ? parseLenMm(maskTok) : null,
      pasteMode: pasteTok ? maskModeFromTok(pasteTok) : null,
      pasteMm:
        pasteTok && maskModeFromTok(pasteTok) === 2 && pasteManTok
          ? parseLenMm(pasteManTok)
          : null,
    });
  }
  return out;
}

/** @deprecated 用 parseExtendedMaskModes(data, "Region") */
export function parseExtendedRegionMaskModes(data: Buffer): Map<number, number> {
  return parseExtendedMaskModes(data, "Region");
}

export function parseAltiumRegions(
  data: Buffer,
  netNames: string[],
  extended: boolean,
  onlyFree: boolean,
  regions: AltiumRegion[],
  notes: string[] | null,
  /** ShapeBased type=11 序号 → Mask 正式字段（ExtendedPrimitive TYPE=Mask）。 */
  maskInfoByStreamIdx?: Map<number, AltiumMaskExt>,
): void {
  if (!data.length) return;
  let pos = 0;
  let bad = 0;
  let streamIdx = 0;
  while (pos + 5 <= data.length) {
    const type = data[pos]!;
    const subLen = rd32(data, pos + 1);
    if (subLen === 0 || pos + 5 + subLen > data.length) break;
    if (type !== kRecRegion) {
      pos += 5 + subLen;
      continue;
    }
    const region: AltiumRegion = {
      name: "",
      netName: "",
      altiumLayer: 1,
      kind: 0,
      polyIndex: -1,
      boardCutout: false,
      keepout: false,
      pts: [],
      holes: [],
    };
    if (parseOneRegion(data.subarray(pos + 5, pos + 5 + subLen), netNames, extended, onlyFree, region)) {
      const ext = maskInfoByStreamIdx?.get(streamIdx);
      if (ext && ext.hasMode !== false) region.solderMaskExpMode = ext.mode;
      if (ext?.maskMm != null) region.solderMaskExpMm = ext.maskMm;
      if (ext?.pasteMode != null) region.pasteMaskExpMode = ext.pasteMode;
      if (ext?.pasteMm != null) region.pasteMaskExpMm = ext.pasteMm;
      regions.push(region);
    } else bad++;
    streamIdx++;
    pos += 5 + subLen;
  }
  if (bad > 0 && notes) notes.push(`Regions 跳过 ${bad} 条。`);
}

export function parseAltiumFills(
  data: Buffer,
  netNames: string[],
  fills: AltiumFill[],
  notes: string[] | null,
  /** Fills6 流序号 → Mask 正式字段（ExtendedPrimitive TYPE=Mask）。 */
  maskInfoByStreamIdx?: Map<number, AltiumMaskExt>,
): void {
  if (!data.length) return;
  let pos = 0;
  let bad = 0;
  let streamIdx = 0;
  while (pos + 5 <= data.length) {
    const type = data[pos]!;
    const subLen = rd32(data, pos + 1);
    if (subLen === 0 || pos + 5 + subLen > data.length) break;
    if (type !== kRecFill) {
      pos += 5 + subLen;
      continue;
    }
    const b = data.subarray(pos + 5, pos + 5 + subLen);
    if (b.length < 37) {
      bad++;
      streamIdx++;
      pos += 5 + subLen;
      continue;
    }
    const angleDeg = b.readDoubleLE(29);
    const fill: AltiumFill = {
      altiumLayer: b[0]!,
      keepout: b[2] === 2,
      ...altiumFillBounds(
        auToMmAu(rdI32(b, 13)), auToMmAu(rdI32(b, 17)),
        auToMmAu(rdI32(b, 21)), auToMmAu(rdI32(b, 25)), angleDeg,
      ),
      angleDeg,
      netName: "",
      compIndex: rd16(b, 7) === 0xffff ? -1 : rd16(b, 7),
    };
    const net = rd16(b, 3);
    if (net !== kNetNone && net < netNames.length) fill.netName = netNames[net]!;
    const ext = maskInfoByStreamIdx?.get(streamIdx);
    if (ext != null && ext.mode > 0) fill.solderMaskExpMode = ext.mode;
    else fill.solderMaskExpMode = 0;
    if (ext?.maskMm != null) fill.solderMaskExpMm = ext.maskMm;
    // 同一 Fill 的阻焊和锡膏模式互相独立。
    if (ext?.pasteMode != null) fill.pasteMaskExpMode = ext.pasteMode;
    if (ext?.pasteMm != null) fill.pasteMaskExpMm = ext.pasteMm;
    fills.push(fill);
    streamIdx++;
    pos += 5 + subLen;
  }
  if (bad > 0 && notes) notes.push(`Fills6 跳过 ${bad} 条。`);
}

export function attachAltiumPolyIslands(
  data: Buffer,
  extended: boolean,
  polys: AltiumPoly[],
  notes: string[] | null,
): void {
  if (polys.length === 0 || !data.length) return;
  let pos = 0;
  let attached = 0;
  while (pos + 5 <= data.length) {
    const type = data[pos]!;
    const subLen = rd32(data, pos + 1);
    if (subLen === 0 || pos + 5 + subLen > data.length) break;
    if (type !== kRecRegion) {
      pos += 5 + subLen;
      continue;
    }
    const region: AltiumRegion = {
      name: "",
      netName: "",
      altiumLayer: 1,
      kind: 0,
      polyIndex: -1,
      boardCutout: false,
      keepout: false,
      pts: [],
      holes: [],
    };
    if (
      parseOneRegion(data.subarray(pos + 5, pos + 5 + subLen), [], extended, false, region) &&
      region.polyIndex >= 0 &&
      region.polyIndex < polys.length &&
      region.kind === 0 &&
      !region.keepout &&
      !region.boardCutout &&
      region.pts.length >= 3
    ) {
      const parent = polys[region.polyIndex]!;
      // 父 Polygon 槽可能是占位（pts<3）；异层岛不挂，避免铜画错层。
      if (parent.pts.length >= 3 && region.altiumLayer === parent.altiumLayer) {
        parent.islands.push(region);
        attached++;
      }
    }
    pos += 5 + subLen;
  }
  if (attached > 0 && notes) notes.push(`从 Regions 合并避让后铜岛 ${attached} 处。`);
}

function parseOneBody(body: Buffer, extended: boolean, out: AltiumBody): boolean {
  if (body.length < 18) return false;
  const offRef = { off: 0 };
  const layerV6 = body[offRef.off]!;
  offRef.off++;
  offRef.off += 2;
  offRef.off += 2;
  offRef.off += 2;
  const component = rd16(body, offRef.off);
  offRef.off += 2;
  offRef.off += 5;
  offRef.off += 2;
  offRef.off += 2;

  const props = readPropsAt(body, offRef);
  if (props.size === 0 || offRef.off + 4 > body.length) return false;

  out.name = (props.get("NAME") ?? "").trim();
  if (!out.name || out.name === " ") out.name = decodeBodyName(props.get("IDENTIFIER") ?? "").trim();
  const v7 = props.get("V7_LAYER") ?? "";
  out.altiumLayer = altiumLayerFromName(v7);
  if (out.altiumLayer <= 0) out.altiumLayer = layerV6;
  out.compIndex = component !== kPolyNone ? component : -1;
  let mid = (props.get("MODELID") ?? "").trim();
  if (mid.startsWith("{") && mid.endsWith("}")) mid = mid.slice(1, -1);
  out.modelId = mid.toUpperCase();
  // 外链丢失或类型不明时不能把 STEP 投影当作独立外壳。
  const type = props.get("MODEL.MODELTYPE")?.trim();
  out.isExtrusion = type === "0";
  if (type === "2") {
    out.cylinderRadiusMm = bodyLenMm(props.get("MODEL.CYLINDER.RADIUS") ?? "");
    out.cylinderHeightMm = bodyLenMm(props.get("MODEL.CYLINDER.HEIGHT") ?? "");
  }
  out.modelName = (props.get("MODEL.NAME") ?? "").trim();
  out.heightMm = bodyLenMm(props.get("OVERALLHEIGHT") ?? "");
  out.standoffMm = bodyLenMm(props.get("STANDOFFHEIGHT") ?? "");
  out.rotXDeg = Number.parseFloat(props.get("MODEL.3D.ROTX") ?? "0");
  out.rotYDeg = Number.parseFloat(props.get("MODEL.3D.ROTY") ?? "0");
  out.rotZDeg = Number.parseFloat(props.get("MODEL.3D.ROTZ") ?? "0");
  out.dzMm = bodyLenMm(props.get("MODEL.3D.DZ") ?? "");
  out.x2dMm = bodyLenMm(props.get("MODEL.2D.X") ?? "");
  out.y2dMm = bodyLenMm(props.get("MODEL.2D.Y") ?? "");
  // 仅处理明确给出的投影面，旧文件的空属性不等同于顶面。
  const projection = props.get("BODYPROJECTION")?.trim();
  if (projection === "0" || projection === "1") out.projection = Number(projection);
  out.rot2dDeg = Number.parseFloat(props.get("MODEL.2D.ROTATION") ?? "0");
  out.pts = [];

  const num = rd32(body, offRef.off);
  offRef.off += 4;
  if (extended) {
    readExtendedShapePoints(body, offRef, num + 1, out.pts);
  } else {
    for (let i = 0; i < num; i++) {
      if (offRef.off + 16 > body.length) break;
      const x = body.readDoubleLE(offRef.off);
      const y = body.readDoubleLE(offRef.off + 8);
      offRef.off += 16;
      out.pts.push({ xMm: auToMmAu(x), yMm: auToMmAu(y), isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false });
    }
  }
  return out.pts.length >= 3;
}

export function parseAltiumBodies(data: Buffer, extended: boolean, bodies: AltiumBody[], notes: string[] | null): void {
  if (!data.length) return;
  let pos = 0;
  let bad = 0;
  while (pos + 5 <= data.length) {
    const type = data[pos]!;
    const subLen = rd32(data, pos + 1);
    if (subLen === 0 || pos + 5 + subLen > data.length) break;
    if (type !== kRecModel) {
      pos += 5 + subLen;
      continue;
    }
    const body: AltiumBody = {
      name: "",
      altiumLayer: 57,
      compIndex: -1,
      pts: [],
      modelId: "",
      modelName: "",
      heightMm: 0,
      standoffMm: 0,
      rotXDeg: 0,
      rotYDeg: 0,
      rotZDeg: 0,
      dzMm: 0,
      x2dMm: 0,
      y2dMm: 0,
      rot2dDeg: 0,
    };
    if (parseOneBody(data.subarray(pos + 5, pos + 5 + subLen), extended, body)) bodies.push(body);
    else bad++;
    pos += 5 + subLen;
  }
  if (bad > 0 && notes) notes.push(`ComponentBodies 跳过 ${bad} 条。`);
}