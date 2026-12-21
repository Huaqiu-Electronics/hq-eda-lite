/** loadAltiumBoard orchestration (mirrors AltiumPcbScan.cpp). */

import fs from "node:fs";
import path from "node:path";
import {
  attachAltiumPolyIslands,
  parseAltiumBodies,
  parseAltiumFills,
  parseAltiumRegions,
  parseExtendedMaskInfo,
  parseExtendedMaskModes,
} from "./areaScan.js";
import { loadAltiumAsciiBoard } from "./asciiScan.js";
import { boardOutlineFromProps } from "./asciiPrim.js";
import { AltiumCfb, isOleCompoundFile } from "./cfb.js";
import { parseAltiumClasses, parseAltiumPairs } from "./classScan.js";
import { parseAltiumDims } from "./dimScan.js";
import { parseAltiumModels } from "./modelScan.js";
import { parseAltiumEmbeddedFonts } from "./fontScan.js";
import {
  altiumCopperIndex,
  altiumLayerDisplayName,
  altiumPlotLayerName,
  fillAltiumSheet,
  fillAltiumPlanePullback,
  fillAltiumPlaneNets,
  mapAltiumLayerId,
  parseAltiumArcs,
  parseAltiumPads,
  parseAltiumPolys,
  parseAltiumTexts,
  parseAltiumSmartUnions,
  parseAltiumWideStrings,
  rewriteAltiumLayerStackTableFromBoard6,
} from "./primScan.js";
import { parseAltiumRules } from "./ruleScan.js";
import { parseAltiumStack } from "./stackScan.js";
import { applyPhysicalDesignators, expandAltiumSpecialText, loadAltiumProjectParams } from "./textUtil.js";
import type { AltiumBoard, AltiumComp, AltiumLine, AltiumSeg, AltiumVia } from "./types.js";
import { emptyAltiumBoard } from "./types.js";
import {
  alignAltiumPadCenters, altiumOriginQuant,
  auToMm,
  auToMmDia,
  auToMmFlash,
  auToMmFromOrigin,
  auToMmTrack,
  parseLenMm,
  propGet,
  quantizeFlashXyAltiumF32,
  readPropRecords,
  rd16,
  rd32,
  rdI32,
  type PropMap,
} from "./util.js";

const kRecTrack = 4;
const kRecVia = 3;
const kLayerTop = 1;
const kLayerBot = 32;
const kNetNone = 0xffff;

export function isAltiumAsciiPcbDoc(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, "r");
    const head = Buffer.alloc(512);
    const n = fs.readSync(fd, head, 0, 512, 0);
    fs.closeSync(fd);
    const s = head.subarray(0, n).toString("latin1");
    return s.includes("|RECORD=Board") || s.startsWith("|RECORD=");
  } catch {
    return false;
  }
}

export function isAltiumPcbDoc(filePath: string): boolean {
  if (isAltiumAsciiPcbDoc(filePath)) return true;
  if (!isOleCompoundFile(filePath)) return false;
  const cfb = new AltiumCfb();
  try {
    cfb.open(filePath);
  } catch {
    return false;
  }
  if (cfb.stream("Board6/Data").length > 0) return true;
  for (const n of cfb.streamNames()) {
    const u = n.toUpperCase();
    if (u.includes("BOARD6") || u.includes("NETS6")) return true;
  }
  return false;
}

function inferCopperCount(boardProps: PropMap): number {
  let signal = 0;
  for (const [key, val] of boardProps) {
    if (!key.startsWith("V9_STACK_LAYER") || !key.endsWith("_NAME")) continue;
    const name = val.toLowerCase();
    if (
      name.includes("dielectric") ||
      name.includes("overlay") ||
      name.includes("solder") ||
      name.includes("paste") ||
      name.includes("drill") ||
      name.includes("mech")
    ) {
      continue;
    }
    // 含 Internal Plane（名含 plane）；权威层数仍以 parseAltiumStack / LAYER*NEXT 为准。
    if (
      name.includes("top layer") ||
      name.includes("bottom layer") ||
      name.includes("mid layer") ||
      name.includes("mid-layer") ||
      name.includes("signal") ||
      name.includes("plane") ||
      name.includes("ground")
    ) {
      signal++;
    }
  }
  return Math.max(2, signal > 0 ? signal : 2);
}

function copperFromTracks(data: Buffer, fallback: number): number {
  let maxIdx = -1;
  let hasBot = false;
  let pos = 0;
  while (pos + 5 <= data.length) {
    const type = data[pos]!;
    const subLen = rd32(data, pos + 1);
    if (subLen === 0 || pos + 5 + subLen > data.length) break;
    if (type === kRecTrack && subLen >= 1) {
      const layer = data[pos + 5]!;
      if (layer === kLayerTop) maxIdx = Math.max(maxIdx, 0);
      else if (layer === kLayerBot) hasBot = true;
      else if (layer >= 2 && layer <= 31) maxIdx = Math.max(maxIdx, layer - 1);
    }
    pos += 5 + subLen;
  }
  let need = Math.max(2, fallback);
  if (maxIdx >= 0) need = Math.max(need, maxIdx + 1 + (hasBot ? 1 : 0));
  else if (hasBot) need = Math.max(need, 2);
  return need;
}

function parseTracks(
  data: Buffer,
  netNames: string[],
  copperCount: number,
  segs: AltiumSeg[],
  lines: AltiumLine[],
  notes: string[] | null,
  stackCopper?: readonly { altiumIndex: number }[] | null,
  /** Tracks6 流序号 → solderMaskExpMode（ExtendedPrimitive TYPE=Mask）。 */
  maskModesByStreamIdx?: Map<number, number>,
  origin?: { xAu: number; yAu: number; xMm: number; yMm: number } | null,
): void {
  if (!data.length) return;
  let pos = 0;
  let skipped = 0;
  let streamIdx = 0;
  while (pos + 5 <= data.length) {
    const type = data[pos]!;
    const subLen = rd32(data, pos + 1);
    if (subLen === 0 || pos + 5 + subLen > data.length) break;
    if (type !== kRecTrack) {
      pos += 5 + subLen;
      continue;
    }
    const b = data.subarray(pos + 5, pos + 5 + subLen);
    if (b.length < 33) {
      streamIdx++;
      pos += 5 + subLen;
      continue;
    }
    const layer = b[0]!;
    const net = rd16(b, 3);
    const x1Au = rdI32(b, 13);
    const y1Au = rdI32(b, 17);
    const x2Au = rdI32(b, 21);
    const y2Au = rdI32(b, 25);
    let widthMm = auToMm(rdI32(b, 29));
    if (widthMm <= 0) widthMm = 0.15;
    const maskMode = maskModesByStreamIdx?.get(streamIdx) ?? 0;
    const cu = altiumCopperIndex(layer, copperCount, stackCopper);
    const copperTrack = cu >= 0;
    const x1Mm =
      copperTrack && origin
        ? auToMmFromOrigin(x1Au, origin.xAu, origin.xMm)
        : copperTrack
          ? auToMmTrack(x1Au)
          : auToMm(x1Au);
    const y1Mm =
      copperTrack && origin
        ? auToMmFromOrigin(y1Au, origin.yAu, origin.yMm)
        : copperTrack
          ? auToMmTrack(y1Au)
          : auToMm(y1Au);
    const x2Mm =
      copperTrack && origin
        ? auToMmFromOrigin(x2Au, origin.xAu, origin.xMm)
        : copperTrack
          ? auToMmTrack(x2Au)
          : auToMm(x2Au);
    const y2Mm =
      copperTrack && origin
        ? auToMmFromOrigin(y2Au, origin.yAu, origin.yMm)
        : copperTrack
          ? auToMmTrack(y2Au)
          : auToMm(y2Au);
    if (cu >= 0) {
      const seg: AltiumSeg = {
        polyIndex: rd16(b, 5),
        x1Mm,
        y1Mm,
        x2Mm,
        y2Mm,
        widthMm,
        layerIndex: cu,
        netName: net !== kNetNone && net < netNames.length ? netNames[net]! : "",
        keepout: b[2] === 2,
        solderMaskExpMode: maskMode,
      };
      segs.push(seg);
    } else {
      if (mapAltiumLayerId(layer, copperCount, stackCopper) === null) {
        skipped++;
      } else {
        lines.push({
          x1Mm,
          y1Mm,
          x2Mm,
          y2Mm,
          widthMm,
          altiumLayer: layer,
          keepout: false,
        });
      }
    }
    streamIdx++;
    pos += 5 + subLen;
  }
  if (skipped > 0 && notes) notes.push(`跳过不可映射层走线 ${skipped} 条。`);
}

/**
 * Vias6 分层盘径：`body[74]` PADMODE，`body[75+4*slot]` 直径 AU。
 * SIMPLE 不写 `layerSizeMm`；0mil → drillMm。
 */
function applyViaBinaryLayerSizes(
  b: Buffer,
  via: AltiumVia,
  stackCu: readonly { altiumIndex: number }[],
  copperCount: number,
): void {
  if (b.length <= 74) return;
  const mode = b[74]!;
  if (mode !== 1 && mode !== 2) return;
  if (b.length < 75 + 32 * 4) return;
  const raw: number[] = [];
  for (let i = 0; i < 32; i++) raw.push(auToMmDia(rdI32(b, 75 + 4 * i)));
  const n = stackCu.length >= 2 ? stackCu.length : Math.max(copperCount, 2);
  const sizes: number[] = [];
  let differ = false;
  for (let phys = 0; phys < n; phys++) {
    const altium =
      stackCu.length >= 2
        ? stackCu[phys]!.altiumIndex
        : phys === 0
          ? 1
          : phys === n - 1
            ? 32
            : phys + 1;
    let slot = -1;
    if (mode === 1) {
      if (altium === 1) slot = 0;
      else if (altium === 32) slot = 31;
      else if (altium >= 2 && altium <= 31) slot = 1;
    } else if (altium >= 1 && altium <= 32) {
      slot = altium - 1;
    }
    let v = via.sizeMm;
    if (slot >= 0) {
      const rawV = raw[slot]!;
      v = rawV > 1e-9 ? rawV : via.drillMm;
    }
    sizes.push(v);
    if (Math.abs(v - via.sizeMm) > 1e-9) differ = true;
  }
  if (differ) via.layerSizeMm = sizes;
}

function parseVias(
  data: Buffer,
  netNames: string[],
  vias: AltiumBoard["vias"],
  stackCu: readonly { altiumIndex: number }[],
  copperCount: number,
): void {
  if (!data.length) return;
  let pos = 0;
  while (pos + 5 <= data.length) {
    const type = data[pos]!;
    const subLen = rd32(data, pos + 1);
    if (subLen === 0 || pos + 5 + subLen > data.length) break;
    if (type !== kRecVia) {
      pos += 5 + subLen;
      continue;
    }
    const b = data.subarray(pos + 5, pos + 5 + subLen);
    if (b.length < 31) {
      pos += 5 + subLen;
      continue;
    }
    const net = rd16(b, 3);
    // flags1 @1: bit5 tent top, bit6 tent bottom (KiCad AVIA6 / Altium Vias6).
    const flags1 = b[1] ?? 0;
    const via: AltiumVia = {
      xMm: auToMmFlash(rdI32(b, 13)),
      yMm: auToMmFlash(rdI32(b, 17)),
      sizeMm: auToMmDia(rdI32(b, 21)),
      drillMm: auToMm(rdI32(b, 25)),
      netName: "",
      tentTop: (flags1 & 0x20) !== 0,
      tentBot: (flags1 & 0x40) !== 0,
    };
    if (via.sizeMm <= 0) via.sizeMm = 0.45;
    if (via.drillMm <= 0) via.drillMm = 0.2;
    if (net !== kNetNone && net < netNames.length) via.netName = netNames[net]!;
    // START/END：body[29]/[30] Altium 层号（AD025 TOP→MID1=1,2；MID2→BOTTOM=3,32）。
    if (b.length > 30) {
      const startL = b[29] ?? 0;
      const endL = b[30] ?? 0;
      if (startL > 0) via.startAltiumLayer = startL;
      if (endL > 0) via.endAltiumLayer = endL;
    }
    // 正式 CPL 位掩码：Vias6 body[58]（与 ASCII CPL 对齐；AD082 实测）。
    if (b.length > 58) via.planeCpl = b[58]! & 0xff;
    // REMOVEDPADS：body[209+copperIdx]≠0（与 ASCII SerializeLayerHash 逐层一致；AD046）。
    if (b.length >= 209 + 32) {
      const um = Array.from(b.subarray(209, 209 + 32), (v) => v !== 0);
      if (um.some(Boolean)) via.unusedMidRemoved = um;
    }
    applyViaBinaryLayerSizes(b, via, stackCu, copperCount);
    // Via 阻焊：body[66]=CSEV（1=Rule 2=Manual），body[54]=CSE/Manual AU（对齐 Pads6
    // mode@102 / man@90；AD044 Manual+CSE → 开窗=size+2×CSE，勿套板规）。
    if (b.length > 66) {
      const csev = b[66] ?? 0;
      if (csev === 2) {
        via.solderExpMm = b.length >= 58 ? auToMm(rdI32(b, 54)) : 0;
        via.solderFromRule = false;
      } else if (csev === 1) {
        via.solderFromRule = true;
      }
    }
    // Vias6 316/321-byte layout: body[258] is the 0/1 FromHoleEdge flag.
    // 308-byte records use this offset for other data (AD046: 40/67/242).
    if (b.length >= 316 && b[258] === 1) via.solderFromHoleEdge = true;
    vias.push(via);
    pos += 5 + subLen;
  }
}

/** Binary OLE path; ASCII `.PcbDoc` is detected but not fully ported here. */
export function loadAltiumBoard(filePath: string): AltiumBoard {
  const absolute = path.resolve(filePath.trim());
  if (!fs.existsSync(absolute)) {
    throw new Error(`文件不存在：${filePath}`);
  }

  if (isAltiumAsciiPcbDoc(absolute)) {
    return loadAltiumAsciiBoard(absolute);
  }

  if (!isOleCompoundFile(absolute)) {
    throw new Error(`不是 Altium 二进制 .PcbDoc（OLE 复合文档）：${absolute}`);
  }

  const cfb = new AltiumCfb();
  cfb.open(absolute);

  const board = emptyAltiumBoard();
  board.sourcePath = absolute;
  board.projectParams = loadAltiumProjectParams(absolute);

  const boardData = cfb.stream("Board6/Data");
  let boardProps: PropMap = new Map();
  if (boardData.length > 0) {
    const rows = readPropRecords(boardData);
    if (rows.length > 0) boardProps = rows[0]!;
  }
  let version = propGet(boardProps, "VERSION");
  if (!version) version = propGet(boardProps, "KIND");
  if (version) board.notes.push(`Board6 版本：${version}`);

  board.copperCount = inferCopperCount(boardProps);
  parseAltiumStack(boardProps, board.stack, board.notes);
  if (board.stack.copper.length >= 2) {
    board.copperCount = board.stack.copper.length;
  }
  fillAltiumSheet(boardProps, board.sheet);
  fillAltiumPlanePullback(boardProps, board);
  fillAltiumPlaneNets(boardProps, board.stack);

  const netRows = readPropRecords(cfb.stream("Nets6/Data"));
  const netNames: string[] = [];
  let netIndex = 0;
  for (const props of netRows) {
    let name = (props.get("NAME") ?? "").trim();
    if (!name) name = `Net${netIndex}`;
    board.nets.push({ index: netIndex, name });
    netNames.push(name);
    netIndex++;
  }

  const compRows = readPropRecords(cfb.stream("Components6/Data"));
  for (const props of compRows) {
    let refdes = (props.get("SOURCEDESIGNATOR") ?? "").trim();
    if (!refdes) refdes = (props.get("NAME") ?? "").trim();
    if (!refdes) refdes = `U${board.comps.length + 1}`;
    const layer = (props.get("LAYER") ?? "").toUpperCase();
    const comp: AltiumComp = {
      refdes,
      pattern: (props.get("PATTERN") ?? "").trim(),
      libRef: (props.get("SOURCELIBREFERENCE") ?? "").trim(),
      sourceDesc: (props.get("SOURCEDESCRIPTION") ?? "").trim(),
      fpDesc: (props.get("FOOTPRINTDESCRIPTION") ?? "").trim(),
      xMm: parseLenMm(props.get("X") ?? ""),
      yMm: parseLenMm(props.get("Y") ?? ""),
      angleDeg: Number.parseFloat((props.get("ROTATION") ?? "").trim() || "0"),
      onBottom: layer.includes("BOTTOM"),
      nameOn: (props.get("NAMEON") ?? "TRUE").toUpperCase() !== "FALSE",
      commentOn: (props.get("COMMENTON") ?? "FALSE").toUpperCase() === "TRUE",
    };
    board.comps.push(comp);
  }

  const tracksData = cfb.stream("Tracks6/Data");
  const extPrimDataEarly = cfb.stream("ExtendedPrimitiveInformation/Data");
  const trackMaskModes = parseExtendedMaskModes(extPrimDataEarly, "Track");
  const arcMaskModes = parseExtendedMaskModes(extPrimDataEarly, "Arc");
  // 有 LAYER*NEXT 叠构时层数以 stack 为准（含 Internal Plane 39–54）。
  // 无叠构时 copperFromTracks 按逻辑 Mid 抬升；有 stack 时禁止抬升以免垫幽灵层。
  if (board.stack.copper.length < 2) {
    board.copperCount = copperFromTracks(tracksData, board.copperCount);
  }
  parseTracks(
    tracksData,
    netNames,
    board.copperCount,
    board.segs,
    board.lines,
    board.notes,
    board.stack.copper,
    trackMaskModes,
    altiumOriginQuant(boardProps, board.sheet.xMm, board.sheet.yMm),
  );
  parseVias(
    cfb.stream("Vias6/Data"),
    netNames,
    board.vias,
    board.stack.copper,
    board.copperCount,
  );
  parseAltiumPads(cfb.stream("Pads6/Data"), netNames, board.pads, board.notes);
  parseAltiumArcs(
    cfb.stream("Arcs6/Data"),
    netNames,
    board.arcs,
    board.notes,
    arcMaskModes,
  );
  const wideStrings = parseAltiumWideStrings(cfb.stream("WideStrings6/Data"));
  const smartUnions = parseAltiumSmartUnions(cfb.stream("SmartUnions/Data"));
  parseAltiumTexts(
    cfb.stream("Texts6/Data"),
    wideStrings,
    board.texts,
    board.notes,
    smartUnions,
  );
  rewriteAltiumLayerStackTableFromBoard6(board.texts, boardProps, smartUnions);
  applyPhysicalDesignators(board);
  for (const text of board.texts) {
    const comp = text.compIndex >= 0 && text.compIndex < board.comps.length ? board.comps[text.compIndex]! : null;
    expandAltiumSpecialText(
      text,
      comp,
      altiumLayerDisplayName(text.altiumLayer, boardProps, board.copperCount),
      board.projectParams,
    );
  }
  if (Object.keys(board.projectParams).length > 0) {
    board.notes.push(
      `prjpcb params: ${Object.keys(board.projectParams).sort().join(",")}`,
    );
  }
  parseAltiumPolys(cfb.stream("Polygons6/Data"), netNames, board.polys, board.notes);
  parseAltiumRegions(cfb.stream("BoardRegions/Data"), netNames, false, false, board.regions, board.notes);

  const shapeRegions = cfb.stream("ShapeBasedRegions6/Data");
  const regions6 = cfb.stream("Regions6/Data");
  const extPrimData = extPrimDataEarly;
  const regionMaskModes = parseExtendedMaskInfo(extPrimData, "Region");
  const fillMaskModes = parseExtendedMaskInfo(extPrimData, "Fill");
  if (shapeRegions.length > 0) {
    parseAltiumRegions(
      shapeRegions,
      netNames,
      true,
      true,
      board.regions,
      board.notes,
      regionMaskModes,
    );
  } else {
    parseAltiumRegions(
      regions6,
      netNames,
      false,
      true,
      board.regions,
      board.notes,
      regionMaskModes,
    );
  }
  if (regions6.length > 0) {
    attachAltiumPolyIslands(regions6, false, board.polys, board.notes);
  } else if (shapeRegions.length > 0) {
    attachAltiumPolyIslands(shapeRegions, true, board.polys, board.notes);
  }
  // 禁止 Clipper 笔画成面/多岛（AD008：1.4 万 hatch 笔画 → 2.6 万孔环 → Cu~507）。
  // 金标/V5 保留 Polygon 所属 Track/Arc 原笔；不在导入侧做成面联合。
  // recoverPolygonStrokes 仅供 preview 单测显式调用。
  parseAltiumFills(
    cfb.stream("Fills6/Data"),
    netNames,
    board.fills,
    board.notes,
    fillMaskModes,
  );
  parseAltiumDims(cfb.stream("Dimensions6/Data"), board.dims, board.notes);

  const shapeBodies = cfb.stream("ShapeBasedComponentBodies6/Data");
  const compBodies = cfb.stream("ComponentBodies6/Data");
  if (shapeBodies.length > 0) {
    parseAltiumBodies(shapeBodies, true, board.bodies, board.notes);
  } else if (compBodies.length > 0) {
    parseAltiumBodies(compBodies, false, board.bodies, board.notes);
  }
  parseAltiumModels(cfb, board.models, board.notes);
  parseAltiumEmbeddedFonts(cfb, board.embeddedFonts, board.notes);
  parseAltiumClasses(cfb.stream("Classes6/Data"), board.netClasses, board.notes);
  parseAltiumPairs(cfb.stream("DifferentialPairs6/Data"), board.diffPairs, board.notes);
  parseAltiumRules(cfb.stream("Rules6/Data"), board.rules, board.notes);

  // Board6 VX/VY 是 Gerber Profile 外框。BoardRegions 层叠切割可以是另一条折线
  //（AD084 金标起点对齐 VX，不对齐 Layer Stack Region）。较小的 boardCutout 仍作挖槽。
  {
    const outline = boardOutlineFromProps(boardProps);
    if (outline && outline.pts.length >= 3) {
      const bboxArea = (pts: { xMm: number; yMm: number }[]) => {
        let minX = pts[0]!.xMm;
        let maxX = minX;
        let minY = pts[0]!.yMm;
        let maxY = minY;
        for (const p of pts) {
          minX = Math.min(minX, p.xMm);
          maxX = Math.max(maxX, p.xMm);
          minY = Math.min(minY, p.yMm);
          maxY = Math.max(maxY, p.yMm);
        }
        return Math.max(0, (maxX - minX) * (maxY - minY));
      };
      const outlineArea = bboxArea(outline.pts);
      let maxCut: (typeof board.regions)[number] | null = null;
      let maxCutArea = 0;
      for (const r of board.regions) {
        if (!r.boardCutout || r.pts.length < 3) continue;
        const area = bboxArea(r.pts);
        if (area > maxCutArea) {
          maxCutArea = area;
          maxCut = r;
        }
      }
      if (maxCut && maxCutArea >= outlineArea * 0.5) {
        maxCut.pts = outline.pts;
        maxCut.holes = [];
        maxCut.name = "BoardOutline";
        board.notes.push(
          `板框：Profile 用 Board6 VX 外框（${outline.pts.length} 点）。`,
        );
      } else {
        board.regions.push(outline);
        board.notes.push(
          `板框：自 Board6 VX 合成外框 boardCutout（${outline.pts.length} 点）。`,
        );
      }
    }
  }

  let haveCut = false;
  let minX = 0;
  let minY = 0;
  let maxX = 0;
  let maxY = 0;
  for (const region of board.regions) {
    if (!region.boardCutout || region.pts.length < 3) continue;
    for (const pt of region.pts) {
      if (!haveCut) {
        minX = maxX = pt.xMm;
        minY = maxY = pt.yMm;
        haveCut = true;
      } else {
        minX = Math.min(minX, pt.xMm);
        minY = Math.min(minY, pt.yMm);
        maxX = Math.max(maxX, pt.xMm);
        maxY = Math.max(maxY, pt.yMm);
      }
    }
  }
  if (haveCut && maxX - minX > 1e-6 && maxY - minY > 1e-6) {
    // 尺寸跟切割轮廓；原点优先保留 Board6 ORIGIN（Gerber −ORIGIN），勿用 cutout 包围盒左下角
    //（AD004 cutout≈(83.2,37.3) 而 ORIGIN≈(97.8,25.4)，错用 cutout 会整板 XOR ~5000mm²）。
    const keepOrigin =
      boardProps.has("ORIGINX") && boardProps.has("ORIGINY");
    if (!keepOrigin) {
      board.sheet.xMm = minX;
      board.sheet.yMm = minY;
    }
    board.sheet.widthMm = maxX - minX;
    board.sheet.heightMm = maxY - minY;
    board.sheet.valid = true;
    board.notes.push(
      keepOrigin
        ? "板框：尺寸用 BoardRegions；原点用 Board6 ORIGIN（Gerber）。"
        : "板框：已用 BoardRegions 切割轮廓校正 SHEET。",
    );
  }

  // flash：方焊盘 squareDiv → B Mask；矩形 rectMul（f32(rel*0.0254)）→ F Paste
  // （两步 milTrunc 会把同组 171.425 打成 .42499；rectMul 可同时对齐 174.52499）。
  // 先统一图纸中的盘心，再计算阻焊位置。
  if (board.sheet.valid) {
    const sx = board.sheet.xMm;
    const sy = board.sheet.yMm;
    alignAltiumPadCenters(board.pads, altiumOriginQuant(boardProps, sx, sy));
    for (const pad of board.pads) {
      const square = Math.abs(pad.sizeXMm - pad.sizeYMm) <= 1e-3;
      const q = quantizeFlashXyAltiumF32(pad.xMm, pad.yMm, sx, sy, square ? "squareDiv" : "rectMul");
      pad.xMmMask = q.xMm;
      pad.yMmMask = q.yMm;
    }
  }

  if (
    board.nets.length === 0 &&
    board.comps.length === 0 &&
    board.segs.length === 0 &&
    board.lines.length === 0 &&
    board.vias.length === 0 &&
    board.pads.length === 0 &&
    board.polys.length === 0 &&
    board.regions.length === 0 &&
    board.fills.length === 0 &&
    board.dims.length === 0 &&
    board.bodies.length === 0
  ) {
    board.notes.push("未解析到网络/器件/铜线/过孔/焊盘/铜皮/区域/填充（可能仅含未实现原语）。");
  }

  return board;
}

export { AltiumCfb, isOleCompoundFile } from "./cfb.js";