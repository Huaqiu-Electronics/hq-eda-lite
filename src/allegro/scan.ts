import { resolveThermalPins } from "./thermalConnection.js";
/** Load an Allegro `.brd` into memory DTOs. Native16 for 0x131000–0x140000; 17.2 for 0x140400–0x140700. */

import fs from "node:fs";
import path from "node:path";
import { u32 } from "./buf.js";
import { readGfx } from "./gfxScan.js";
import {
  fallbackEtchLayersFromNames,
  peekCopperCountFromPadstacks,
  readEtchLayerEntries,
  readBoardGeometrySubNames,
  readDrawingFormatSubNames,
  syntheticEtchLayerNames,
} from "./layers.js";
import { NativeIndex, readObjects } from "./objects.js";
import { readObjects17 } from "./objects17.js";
import { readPads17 } from "./padScan17.js";
import { readPhotoplotOutline } from "./photoplotOutline.js";
import { createPadReader, readPins } from "./padScan.js";
import { readPours } from "./polyScan.js";
import { normalizeCoveredAllegroVoids } from "./coveredVoids.js";
import { readStringTable } from "./strings.js";
import { readTexts } from "./textScan.js";
import { readTracks } from "./trackScan.js";
import { loadAuditStackup } from "./auditStackup.js";
import {
  loadArtworkViaSuppress,
  loadArtworkPlotNegative,
  loadArtworkEtchAfterPads,
  loadArtworkFilmOutline,
  loadArtworkFilmTooling,
  goldCopperGerberForLayer,
  goldCopperHasStrokeNear,
} from "./artworkSuppress.js";
import { AllegroImportError, type AllegroBoard } from "./types.js";
import { AllegroUnits } from "./units.js";
import { readVias } from "./viaScan.js";

const kMagicMask = 0xffffff00;
const kSniffOff = 0xf8;
const kSniffOff15 = 0x144;
const kVerStrLen = 60;
const kDbKindOff = 8;
const kDbKindBoard = 1;

export function maskedMagic(magic: number): number {
  // The low byte identifies a writer variant within the same record family.
  return magic & kMagicMask;
}

function sniffOffset(magic: number): number {
  const masked = maskedMagic(magic);
  if (masked === 0x00150000) return 0x124;
  return masked >= 0x00150000 ? kSniffOff15 : kSniffOff;
}

export function isAllegroBrdFile(filePath: string): boolean {
  // The sniff path reads only the header, so unsupported libraries never enter board conversion.
  let data: Buffer;
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(kSniffOff15 + kVerStrLen);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    data = buf.subarray(0, n);
  } catch {
    return false;
  }
  if (data.length < kSniffOff + 3) return false;
  const magic = u32(data, 0);
  const masked = maskedMagic(magic);
  if (masked < 0x00130000 || masked > 0x00160100) return false;
  if (u32(data, kDbKindOff) !== kDbKindBoard) return false;
  const sniff = sniffOffset(magic);
  if (data.length < sniff + 3) return false;
  const region = data
    .subarray(sniff, Math.min(data.length, sniff + kVerStrLen))
    .toString("latin1");
  const tag = region.slice(0, 3);
  // Newer headers use a different version prefix, gated by the same board kind check.
  const buildChain = masked >= 0x00150000 && tag === "dbd";
  // Some 16.0 DRA/BRD sniff as `netv16-…/.allv16` (SLUGS) — accept embedded allv/batv.
  if (tag === "all" || tag === "bat" || buildChain) return true;
  return /(?:^|[./])(allv|batv)\d/i.test(region);
}

export function loadAllegroBoard(filePath: string): AllegroBoard {
  const absolute = path.resolve(filePath);
  if (!fs.existsSync(absolute)) {
    throw new AllegroImportError("Allegro 文件不存在：" + filePath);
  }
  if (!isAllegroBrdFile(absolute)) {
    throw new AllegroImportError("不是可识别的 Allegro .brd：" + absolute);
  }
  const data = fs.readFileSync(absolute);
  // Parse object offsets and coordinate scales from the same in-memory file image.
  const magic = u32(data, 0);
  const masked = maskedMagic(magic);
  const sniff = sniffOffset(magic);
  const versionText = data
    .subarray(sniff, Math.min(data.length, sniff + kVerStrLen))
    .toString("latin1")
    .replace(/\0[\s\S]*$/, "")
    .trim();
  const units = new AllegroUnits();
  const notes: string[] = [];
  units.loadHdr(data, notes);
  const { names, objectStart } = readStringTable(data);
  if (!names.size) throw new AllegroImportError("字符串表为空，无法继续。");
  let layerNames: string[] = [];
  let layerTypes: Array<"signal" | "plane"> = [];
  let layerSource = "explicit";
  try {
    const etch = readEtchLayerEntries(data, names, objectStart);
    layerNames = etch.map((e) => e.name);
    layerTypes = etch.map((e) => e.layerType);
  } catch (e) {
    notes.push(`显式 ETCH 表不可用：${e instanceof Error ? e.message : String(e)}`);
    layerNames = [];
    layerTypes = [];
  }
  if (layerNames.length < 2) {
    // Cadence audit/stackup.txt 带真名+CONDUCTOR/PLANE（0x130c 无显式 ETCH 表）。
    // 优先于字符串表/合成 L2…，否则层名与金标 ETCH 对不上。
    const audit = loadAuditStackup(absolute);
    if (audit.layers.length >= 2) {
      layerNames = audit.layers.map((l) => l.name);
      layerTypes = audit.layers.map((l) => l.layerType);
      layerSource = "audit-stackup";
      notes.push(audit.note);
    } else {
      layerNames = fallbackEtchLayersFromNames(names);
      layerTypes = [];
      layerSource = "string-table";
    }
  }
  {
    const peek = peekCopperCountFromPadstacks(data, objectStart);
    const hasTop = layerNames.some((n) => /^top$/i.test(n));
    const hasBot = layerNames.some((n) => /^bottom$/i.test(n));
    const incomplete =
      layerNames.length < 2 ||
      (layerSource !== "explicit" &&
        layerSource !== "audit-stackup" &&
        peek >= 2 &&
        (peek > layerNames.length || !hasTop || !hasBot));
    if (incomplete && peek >= 2) {
      layerNames = syntheticEtchLayerNames(peek);
      layerTypes = [];
      layerSource = "padstack-peek";
    }
  }
  if (layerNames.length < 2) throw new AllegroImportError("ETCH 导体层不足。");
  notes.push(
    layerSource === "explicit"
      ? `层叠：采用头部显式 ETCH 顺序 ${layerNames.join("/")}${
          layerTypes.length === layerNames.length
            ? ` types=${layerTypes.join("/")}`
            : ""
        }`
      : layerSource === "audit-stackup"
        ? `层叠：audit/stackup.txt ${layerNames.join("/")}${
            layerTypes.length === layerNames.length
              ? ` types=${layerTypes.join("/")}`
              : ""
          }`
        : layerSource === "padstack-peek"
          ? `层叠：padstack 层数回退 ${layerNames.join("/")}`
          : `层叠：字符串表回退 ETCH 顺序 ${layerNames.join("/")}`,
  );
  const segLayout16 =
    masked < 0x00140000 || versionText.startsWith("allv16") || versionText.startsWith("batv16");
  const artwork = loadArtworkViaSuppress(absolute, layerNames);
  notes.push(artwork.note);
  const plotNeg = loadArtworkPlotNegative(
    path.join(path.dirname(absolute), "audit"),
    layerNames,
  );
  notes.push(plotNeg.note);
  // Film class selection and source geometry are carried separately into the writer.
  const etchAfter = loadArtworkEtchAfterPads(absolute, layerNames);
  notes.push(etchAfter.note);
  const filmOutline = loadArtworkFilmOutline(absolute, layerNames);
  notes.push(filmOutline.note);
  const filmTooling = loadArtworkFilmTooling(absolute, layerNames);
  notes.push(filmTooling.note);
  const board: AllegroBoard = {
    sourcePath: absolute,
    versionText,
    magic,
    units,
    copperCount: layerNames.length,
    layerNames,
    boardSubNames: readBoardGeometrySubNames(data, names, objectStart),
    drawingSubNames: readDrawingFormatSubNames(data, names, objectStart),
    layerTypes,
    viaSuppressByLayer: artwork.flags,
    suppressDynamicByLayer: artwork.dynamicFlags,
    plotNegByLayer: plotNeg.flags,
    etchAfterPadsByLayer: etchAfter.flags,
    filmOutlineByLayer: filmOutline.flags,
    filmUndefZeroByLayer: filmOutline.undefZero,
    filmToolingByLayer: filmTooling.flags,
    segLayout16,
    nets: [],
    comps: [],
    fpDefKeys: new Set(),
    segs: [],
    vias: [],
    pads: [],
    pours: [],
    outlines: [],
    filmOutlines: [],
    gfx: [],
    texts: [],
    notes,
  };
  // Native16: 16.0–16.6 (`0x130200`…`0x1315xx`); 17.2 artwork `0x140400`–`0x140700`.
  const native16 = masked >= 0x00130000 && masked < 0x00140000;
  const allegro17 = masked >= 0x00140400 && masked <= 0x00140700;
  if (!native16 && !allegro17) {
    throw new AllegroImportError(
      `未支持的 Allegro magic 0x${masked.toString(16)}（需 Native16 或 17.2 0x140400–0x140700）`,
    );
  }
  if (native16) {
    // Retain the source film boundary independently of the mechanical board outline.
    if (masked >= 0x00130200) board.photoplotOutline = readPhotoplotOutline(data, units, objectStart);
    const index = new NativeIndex(data, names, objectStart);
    // Pins, vias and tracks resolve their source references against this native object index.
    const objects = readObjects(index, units);
    board.nets = objects.nets;
    board.comps = objects.comps;
    board.fpDefKeys = objects.fpDefKeys;
    board.notes.push(objects.note);
    readTracks(board, data, objectStart);
    const reader = createPadReader(index, units);
    board.pads = readPins(index, board, reader);
    board.vias = readVias(index, board, reader, data);
    board.pours = readPours(board, data);
  } else {
    // Version 17 uses a different layout for components, padstacks and track segments.
    const objects = readObjects17(data, objectStart, names, units);
    board.nets = objects.nets;
    board.comps = objects.comps;
    board.fpDefKeys = objects.fpDefKeys;
    board.notes.push(objects.note);
    readTracks(board, data, objectStart);
    readPads17(board, data, names);
    board.vias = readVias(null, board, null, data);
    readPours(board, data);
  }
  // Graphics and text share the completed layer map from either source layout.
  board.gfx = readGfx(board, data);
  readTexts(board, data);
  const toolingPts = board.texts.filter((t) => t.use === "tooling");
  if (toolingPts.length && board.filmToolingByLayer.some(Boolean)) {
    const kept: string[] = [];
    for (let i = 0; i < board.filmToolingByLayer.length; i++) {
      if (!board.filmToolingByLayer[i]) continue;
      const gbr = goldCopperGerberForLayer(absolute, layerNames, i);
      const plotted =
        !!gbr &&
        toolingPts.some((t) =>
          goldCopperHasStrokeNear(gbr, t.xMm, t.yMm, t.strokeMm && t.strokeMm > 0 ? t.strokeMm : 0),
        );
      board.filmToolingByLayer[i] = plotted;
      if (plotted) kept.push(layerNames[i]!);
    }
    notes.push(
      kept.length
        ? `artwork film TOOLING_CORNERS 金标铜层有源字笔画：${kept.join("/")}`
        : "artwork film TOOLING_CORNERS：金标铜层无源字笔画，不落 film_tooling",
    );
  }
  board.notes.push(
    `strings=${names.size} nets=${board.nets.length} comps=${board.comps.length} segs=${board.segs.length} vias=${board.vias.length} pads=${board.pads.length} pours=${board.pours.length} gfx=${board.gfx.length} texts=${board.texts.length} copper=${board.copperCount} units=${units.unitName()}/${units.unitsDiv}`,
  );
  // Coverage checks require all ACTUAL islands and the resolved film polarity.
  normalizeCoveredAllegroVoids(board);
  resolveThermalPins(board);
  return board;
}
