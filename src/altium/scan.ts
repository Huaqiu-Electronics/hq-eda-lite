import { customPadMasks } from "./padMaskLayers.js";
import { applyOutlineSize } from "./asciiRegion.js";
import { importStackRegions } from "./stackRegions.js";
import { projectPlotSettings } from "./plot.js";
import { appendTrack, expandMultiArcs, bindPolygonNets } from "./multiLayer.js";
import { binaryContact } from "./planeContact.js";
/** loadAltiumBoard orchestration (mirrors AltiumPcbScan.cpp). */

import fs from "node:fs";
import path from "node:path";
import {
  attachAltiumPolyIslands,
  parseAltiumBodies,
  parseAltiumFills,
  parseAltiumRegions,
  parseExtendedMaskInfo,
  type AltiumMaskExt,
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
import { importPlanePullback } from "./planePullback.js";
import { emptyAltiumBoard } from "./types.js";
import {
  alignAltiumFillCenters, alignAltiumPadCenters, altiumOriginQuant, altiumPlotMmFromAu,
  auToMm, auToMmRaw,
  auToMmDia,
  auToMmFlash,
  auToMmFromOrigin,
  auToMmTrack,
  parseLenMm,
  propGet,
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

// 缺少正式叠构时，底层编号不能直接当成导体数。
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

// 走线和图形线共用 Tracks6，解析时按铜层索引分流。
export function parseTracks(
  data: Buffer,
  netNames: string[],
  copperCount: number,
  segs: AltiumSeg[],
  lines: AltiumLine[],
  notes: string[] | null,
  stackCopper?: readonly { altiumIndex: number }[] | null,
  /** Tracks6 流序号 → solderMaskExpMode（ExtendedPrimitive TYPE=Mask）。 */
  maskByStreamIdx?: ReadonlyMap<number, AltiumMaskExt>,
  origin?: { gridNm?: number; xAu: number; yAu: number; xMm: number; yMm: number } | null,
  nativeGrid = false,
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
    // 丝印的圆形光圈由 WIDTH 直接定义，不对笔宽使用坐标吸附。
    const overlay = (layer === 33 || layer === 34) && b[2] !== 2;
    const copper = nativeGrid && layer >= 1 && layer <= 32 && b[2] !== 2;
    let widthMm = (overlay ? altiumPlotMmFromAu : copper ? auToMmRaw : auToMm)(rdI32(b, 29));
    // 源 WIDTH=0 对应样例 Gerber 的零孔径，不能改写成缺省笔宽。
    if (widthMm < 0) widthMm = 0;
    const mask = maskByStreamIdx?.get(streamIdx);
    const cu = altiumCopperIndex(layer, copperCount, stackCopper);
    // 上下丝印与铜走线共用相对设计原点的绘图网格。
    const multi = layer === 74 && b[2] !== 2;
    const plotTrack = cu >= 0 || multi || layer === 33 || layer === 34;
    // D01 先扣图纸原点，再与 D03 闪点共用相对毫米换算。
    const x1Mm = plotTrack && origin
      ? auToMmFromOrigin(x1Au, origin.xAu, origin.xMm, origin.gridNm)
      : plotTrack ? auToMmTrack(x1Au) : auToMm(x1Au);
    const y1Mm = plotTrack && origin
      ? auToMmFromOrigin(y1Au, origin.yAu, origin.yMm, origin.gridNm)
      : plotTrack ? auToMmTrack(y1Au) : auToMm(y1Au);
    const x2Mm = plotTrack && origin
      ? auToMmFromOrigin(x2Au, origin.xAu, origin.xMm, origin.gridNm)
      : plotTrack ? auToMmTrack(x2Au) : auToMm(x2Au);
    const y2Mm = plotTrack && origin
      ? auToMmFromOrigin(y2Au, origin.yAu, origin.yMm, origin.gridNm)
      : plotTrack ? auToMmTrack(y2Au) : auToMm(y2Au);
    if (cu >= 0 || multi) {
      const seg: AltiumSeg = {
        polyIndex: net === kNetNone ? rd16(b, 5) : undefined,
        x1Mm,
        y1Mm,
        x2Mm,
        y2Mm,
        widthMm,
        layerIndex: cu,
        netName: net !== kNetNone && net < netNames.length ? netNames[net]! : "",
        keepout: b[2] === 2,
        solderMaskExpMode: mask?.mode ?? 0, solderMaskExpMm: mask?.maskMm ?? 0,
        // TYPE=Mask 可能只开启锡膏，缺字段时保持关闭。
        pasteMaskExpMode: mask?.pasteMode ?? 0, pasteMaskExpMm: mask?.pasteMm ?? 0,
      };
      appendTrack(segs, seg, copperCount, stackCopper);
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
          // Tracks6 与 Arcs6 的禁布标志不依赖层号，保留到图形层映射阶段。
          keepout: b[2] === 2,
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
// 物理层顺序与 Via 数据的固定尺寸槽号分开处理。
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

// 先解析孔心和孔径，层间几何共用同一个过孔对象。
export function parseVias(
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
      // 位 2 表示可编辑，与 ASCII LOCKED 逻辑相反。
      locked: (flags1 & 0x04) === 0,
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
    via.planeContact = binaryContact(b, 31);
    // 与 ASCII 共用源单位。孔与两侧 CPC 先合成再一次转换到 DBU。
    via.diameterAu = rdI32(b, 21);
    if (b.length >= 50 && rdI32(b, 25) > 0 && rdI32(b, 46) > 0) {
      via.clearDiameterAu = rdI32(b, 25) + 2 * rdI32(b, 46);
    }
    // REMOVEDPADS：body[209+copperIdx]≠0（与 ASCII SerializeLayerHash 逐层一致；AD046）。
    if (b.length >= 209 + 32) {
      const um = Array.from(b.subarray(209, 209 + 32), (v) => v !== 0);
      if (um.some(Boolean)) via.unusedMidRemoved = um;
    }
    applyViaBinaryLayerSizes(b, via, stackCu, copperCount);
    // Via 阻焊：body[66]=CSEV（1=Rule 2=Manual），body[54]=CSE/Manual AU（对齐 Pads6
    // mode@102 / man@90；AD044 Manual+CSE → 开窗=size+2×CSE，勿套板规）。
    if (b.length >= 58) {
      via.solderExpMm = auToMm(rdI32(b, 54));
      // 单面盖油是逐面覆盖。另一面的开窗取该孔的 CSE，包括零值。
      // 旧版仍保留全局 CSEV，转为 ASCII 时已展开成 Manual。
      // 32 个 REMOVEDPADS 字节之后紧跟 CUSE 和有符号 CSB。独立底面不改写 CSEV。
      if (b.length >= 246 && b[241] === 1) via.solderExpBotMm = auToMm(rdI32(b, 242));
      const sideOverride = via.solderExpBotMm == null && via.tentTop !== via.tentBot;
      via.solderFromRule = b[66] !== 2 && !sideOverride;
    }
    // Vias6 偏移 254 为扩展块的字节数，首字段是孔边外扩布尔值。
    // 同一记录长度可能使用不同布局。只解析有完整已知扩展块的记录。
    const extra = b.length > 258 ? rd32(b, 254) : 0;
    if ((extra === 33 || extra === 41 || extra === 42 || extra === 45) &&
        extra <= b.length - 258 && b[258] === 1) via.solderFromHoleEdge = true;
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
    return bindPolygonNets(expandMultiArcs(loadAltiumAsciiBoard(absolute)));
  }

  if (!isOleCompoundFile(absolute)) {
    throw new Error(`不是 Altium 二进制 .PcbDoc（OLE 复合文档）：${absolute}`);
  }

  const cfb = new AltiumCfb();
  cfb.open(absolute);

  const board = emptyAltiumBoard();
  board.sourcePath = absolute;
  board.projectParams = loadAltiumProjectParams(absolute);

  // Board6 属性提供原始 ORIGIN 和层映射所需的元数据。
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
  // 图纸毫米用于存储，原始 AU 用于相对坐标换算。
  fillAltiumSheet(boardProps, board.sheet);
  fillAltiumPlanePullback(boardProps, board);
  fillAltiumPlaneNets(boardProps, board.stack);

  // 网络记录顺序对应二进制图元中的网络编号。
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
    const logicalRefdes = (props.get("SOURCEDESIGNATOR") ?? "").trim();
    let refdes = logicalRefdes;
    if (!refdes) refdes = (props.get("NAME") ?? "").trim();
    if (!refdes) refdes = `U${board.comps.length + 1}`;
    const layer = (props.get("LAYER") ?? "").toUpperCase();
    const comp: AltiumComp = {
      logicalRefdes,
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

  // 扩展属性按原语流位置关联，不能按输出实体重新编号。
  const tracksData = cfb.stream("Tracks6/Data");
  const extPrimDataEarly = cfb.stream("ExtendedPrimitiveInformation/Data");
  const trackMaskModes = parseExtendedMaskInfo(extPrimDataEarly, "Track");
  const arcMaskModes = parseExtendedMaskInfo(extPrimDataEarly, "Arc");
  // 有 LAYER*NEXT 叠构时层数以 stack 为准（含 Internal Plane 39–54）。
  // 无叠构时 copperFromTracks 按逻辑 Mid 抬升；有 stack 时禁止抬升以免垫幽灵层。
  if (board.stack.copper.length < 2) {
    board.copperCount = copperFromTracks(tracksData, board.copperCount);
  }
  // 轨迹两端必须采用同一对原点，避免直线端点错位。
  // 原点与工程输出配置共同决定能否保留原始光圈精度。
  const gridNm = boardProps.has("ORIGINX") && boardProps.has("ORIGINY")
    ? projectPlotSettings(absolute).gridNm : 0;
  const nativeGrid = gridNm > 0;
  parseTracks(
    tracksData,
    netNames,
    board.copperCount,
    board.segs,
    board.lines,
    board.notes,
    board.stack.copper,
    trackMaskModes,
    altiumOriginQuant(boardProps, board.sheet.xMm, board.sheet.yMm, gridNm),
    nativeGrid,
  );
  parseVias(
    cfb.stream("Vias6/Data"),
    netNames,
    board.vias,
    board.stack.copper,
    board.copperCount,
  );
  const masks = customPadMasks(cfb.stream("CustomMaskShapes/Data"));
  parseAltiumPads(cfb.stream("Pads6/Data"), netNames, board.pads, board.notes, nativeGrid, masks);
  parseAltiumArcs(
    cfb.stream("Arcs6/Data"),
    netNames,
    board.arcs,
    board.notes,
    arcMaskModes, nativeGrid,
  );
  // 文本记录同时引用外部宽字符串和组合对象。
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
  // 特殊字符串展开前必须先解析物理位号。
  applyPhysicalDesignators(board, boardProps.get("DESIGNATORDISPLAYMODE")?.trim() === "1");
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
  // Polygon 提供编辑轮廓，已填充区域在读取区域流后按归属挂接。
  parseAltiumPolys(cfb.stream("Polygons6/Data"), netNames, board.polys, board.notes);
  // Board6 VX 定义板边。独立层叠区域仅在缺少板边时提供轮廓。
  const outline = boardOutlineFromProps(boardProps);
  if (outline) {
    board.regions.push(outline);
  } else {
    parseAltiumRegions(cfb.stream("BoardRegions/Data"), netNames, false, false, board.regions, board.notes);
    for (const region of board.regions) region.boardOutline = region.boardCutout;
  }

  importStackRegions(board, boardProps, cfb);
  // 形状流保存原生圆弧，离散区域流提供已填充铜岛。
  const shapeRegions = cfb.stream("ShapeBasedRegions6/Data");
  const regions6 = cfb.stream("Regions6/Data");
  importPlanePullback(board, boardProps, gridNm, tracksData, shapeRegions, regions6);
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
  const dimensions = cfb.stream("Dimensions6/Data");
  if (dimensions.includes("DIMENSIONLAYER=TOPOVERLAY") || dimensions.includes("DIMENSIONLAYER=BOTTOMOVERLAY")) {
    // Dimensions6 引用流内编号；被过滤的禁布线和跨层复制都不能改变它。
    const widths = board.dimensionWidths = new Map<string, number>();
    const collect = (data: Buffer, type: number, key: string, offset: number) => {
      let slot = 0;
      for (let at = 0; at + 5 <= data.length;) {
        const n = data.readUInt32LE(at + 1);
        if (!n || at + 5 + n > data.length) break;
        if (data[at] === type) {
          if (n >= offset + 4) widths.set(key + slot, auToMmRaw(data.readInt32LE(at + 5 + offset)));
          slot++;
        }
        at += n + 5;
      }
    };
    collect(tracksData, 4, "track", 29);
    collect(cfb.stream("Arcs6/Data"), 1, "arc", 41);
  }
  parseAltiumDims(dimensions, board.dims, board.notes, board);
  delete board.dimensionWidths;

  // 组件实体的轮廓与模型资源分开读取。
  const shapeBodies = cfb.stream("ShapeBasedComponentBodies6/Data");
  const compBodies = cfb.stream("ComponentBodies6/Data");
  if (shapeBodies.length > 0) {
    parseAltiumBodies(shapeBodies, true, board.bodies, board.notes);
  } else if (compBodies.length > 0) {
    parseAltiumBodies(compBodies, false, board.bodies, board.notes);
  }
  parseAltiumModels(cfb, board.models, board.notes);
  parseAltiumEmbeddedFonts(cfb, board.embeddedFonts, board.notes);
  // 两种类共用数据流，器件类只在规则求值时使用。
  parseAltiumClasses(cfb.stream("Classes6/Data"), board.netClasses, board.notes, board.componentClasses, board.padClasses);
  parseAltiumPairs(cfb.stream("DifferentialPairs6/Data"), board.diffPairs, board.notes);
  parseAltiumRules(cfb.stream("Rules6/Data"), board.rules, board.notes);

  // 圆弧和直线共同决定外框，不让内容包围盒参与已有原点的量化。
  if (applyOutlineSize(board.regions, board.sheet)) {
    board.notes.push(board.sheet.originAu
      ? "板框：尺寸取切割轮廓，原点保留 ORIGIN。"
      : "板框：已用切割轮廓校正 SHEET。");
  }

  if (board.sheet.valid) {
    const sx = board.sheet.xMm;
    const sy = board.sheet.yMm;
    const designOrigin = altiumOriginQuant(boardProps, sx, sy, gridNm);
    // 阻焊与锡膏继承正式盘心，形状和长宽不改变坐标。
    alignAltiumPadCenters(board.pads, designOrigin);
    // 过孔各层共用同一中心，铜盘、孔与开窗同步定位。
    alignAltiumPadCenters(board.vias, designOrigin);
    // 矩形在完成设计原点定位后再作为独立闪点投影。
    alignAltiumFillCenters(board.fills, designOrigin);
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

  return bindPolygonNets(expandMultiArcs(board));
}

export { AltiumCfb, isOleCompoundFile } from "./cfb.js";
