/** Regions / Fills / Bodies (mirrors AltiumAreaScan.cpp). */

import type { AltiumBody, AltiumFill, AltiumPoly, AltiumPt, AltiumRegion } from "./types.js";
import { altiumLayerFromName } from "./primScan.js";
import { parseLenMm, parseProps, rd16, rd32, rdI32, type PropMap } from "./util.js";

const kRecRegion = 11;
const kRecFill = 6;
const kRecModel = 12;
const kNetNone = 0xffff;
const kPolyNone = 0xffff;

function auToMmAu(au: number): number {
  return (au / 10000.0) * 0.0254;
}

/**
 * ShapeBased 37-byte vertices: (px,py) is contour order.
 * isRound marks the edge FROM this vertex TO the next as a CW arc
 * (a2 → a1 about cx,cy) — matches Altium Profile G36, not CCW appendAltiumArc.
 */
function readExtendedShapePoints(
  body: Buffer,
  offRef: { off: number },
  count: number,
  pts: AltiumPt[],
): void {
  let pending: { cx: number; cy: number; radius: number } | null = null;
  for (let i = 0; i < count; i++) {
    if (offRef.off + 37 > body.length) break;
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
    // a1/a2 still consumed for stream alignment; geometry uses center + CW to next.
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
    if (pending) {
      pt.isArc = true;
      pt.cxMm = pending.cx;
      pt.cyMm = pending.cy;
      pt.radiusMm = pending.radius;
      pt.clockwise = true;
      pending = null;
    }
    pts.push(pt);
    if (isRound && radius > 1e-6) {
      pending = { cx, cy, radius };
    }
  }
  if (pending && pts.length > 0) {
    const first = pts[0]!;
    if (!first.isArc) {
      first.isArc = true;
      first.cxMm = pending.cx;
      first.cyMm = pending.cy;
      first.radiusMm = pending.radius;
      first.clockwise = true;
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
  region.pts = [];
  region.holes = [];
  region.polyIndex = -1;
  region.compIndex = comp === 0xffff ? -1 : comp;
  region.netName = "";
  const v7 = props.get("V7_LAYER") ?? "";
  region.altiumLayer = altiumLayerFromName(v7);
  if (region.altiumLayer <= 0) region.altiumLayer = layerV6;
  if (net !== kNetNone && net < netNames.length) region.netName = netNames[net]!;

  const num = rd32(body, offRef.off);
  offRef.off += 4;
  if (extended) {
    readExtendedShapePoints(body, offRef, num + 1, region.pts);
  } else {
    for (let i = 0; i < num; i++) {
      if (offRef.off + 16 > body.length) break;
      const x = body.readDoubleLE(offRef.off);
      const y = body.readDoubleLE(offRef.off + 8);
      offRef.off += 16;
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

export function parseAltiumRegions(
  data: Buffer,
  netNames: string[],
  extended: boolean,
  onlyFree: boolean,
  regions: AltiumRegion[],
  notes: string[] | null,
): void {
  if (!data.length) return;
  let pos = 0;
  let bad = 0;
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
      regions.push(region);
    } else bad++;
    pos += 5 + subLen;
  }
  if (bad > 0 && notes) notes.push(`Regions 跳过 ${bad} 条。`);
}

export function parseAltiumFills(data: Buffer, netNames: string[], fills: AltiumFill[], notes: string[] | null): void {
  if (!data.length) return;
  let pos = 0;
  let bad = 0;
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
      pos += 5 + subLen;
      continue;
    }
    const fill: AltiumFill = {
      altiumLayer: b[0]!,
      keepout: b[2] === 2,
      x1Mm: auToMmAu(rdI32(b, 13)),
      y1Mm: auToMmAu(rdI32(b, 17)),
      x2Mm: auToMmAu(rdI32(b, 21)),
      y2Mm: auToMmAu(rdI32(b, 25)),
      angleDeg: b.readDoubleLE(29),
      netName: "",
      compIndex: rd16(b, 7) === 0xffff ? -1 : rd16(b, 7),
    };
    const net = rd16(b, 3);
    if (net !== kNetNone && net < netNames.length) fill.netName = netNames[net]!;
    fills.push(fill);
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
      polys[region.polyIndex]!.islands.push(region);
      attached++;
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
  out.modelName = (props.get("MODEL.NAME") ?? "").trim();
  out.heightMm = bodyLenMm(props.get("OVERALLHEIGHT") ?? "");
  out.standoffMm = bodyLenMm(props.get("STANDOFFHEIGHT") ?? "");
  out.rotXDeg = Number.parseFloat(props.get("MODEL.3D.ROTX") ?? "0");
  out.rotYDeg = Number.parseFloat(props.get("MODEL.3D.ROTY") ?? "0");
  out.rotZDeg = Number.parseFloat(props.get("MODEL.3D.ROTZ") ?? "0");
  out.dzMm = bodyLenMm(props.get("MODEL.3D.DZ") ?? "");
  out.x2dMm = bodyLenMm(props.get("MODEL.2D.X") ?? "");
  out.y2dMm = bodyLenMm(props.get("MODEL.2D.Y") ?? "");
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