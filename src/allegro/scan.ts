import { linkBases16, linkBases172 } from "./baseLinks16.js";
import { resolveThermalPins, resolveTopSolderPad } from "./thermalConnection.js";
/** Load an Allegro `.brd` into memory DTOs. Native16 for 0x131000–0x140000; 17.2 for 0x140400–0x140700. */

import fs from "node:fs";
import path from "node:path";
import { u32 } from "./buf.js";
import { drawingShapes16 } from "./drawingShapes16.js";
import { silkFilm16 } from "./silkFilm16.js";
import { silkLines16 } from "./silkLines16.js";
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
import { boardFilm16 } from "./boardFilm16.js";
import { readOutlineText16 } from "./outlineText16.js";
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
  artworkLineWidths,
  loadArtworkFilmOutline,
  loadArtworkFilmTooling,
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
    // 负片引用板框时需先解析放置实例及其定义。
    if (masked >= 0x00130200 && plotNeg.boardOutline && !board.photoplotOutline) {
      board.photoplotOutline = boardFilm16(data, objectStart, board);
    }
    board.notes.push(objects.note);
    readTracks(board, data, objectStart, names);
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
    readTracks(board, data, objectStart, names);
    readPads17(board, data, names);
    board.vias = readVias(null, board, null, data);
    readPours(board, data);
  }
  // Graphics and text share the completed layer map from either source layout.
  const widths = artworkLineWidths(absolute);
  const film = native16 ? silkFilm16(data, objectStart, board, widths) : undefined;
  board.gfx = readGfx(board, data, widths, film?.silkFaces);
  readTexts(board, data, widths);
  // 板级 OUTLINE 标签单独验证完整源链，按胶片明确选择的层写入。
  if (film) {
    const { placed, outlines, silkFaces, outlineFilms, drawingFilms } = film;
    const view = film.placementFilm;
    if (view?.boardLayers) {
      board.explicitPlacementTop = true;
      const members = new Map([...view.boardLayers].map(code => [code,view]));
      // Resolve membership separately from the production films, without merging
      // their default widths or inheriting automatic placement decorations.
      const graphics = drawingShapes16(data,objectStart,board,placed,members);
      const lines = silkLines16(data,board,objectStart,placed,widths,[],members,view);
      for (const g of [...graphics,...lines]) board.gfx.push({ ...g, placeWith: "film", placementMember: true });
      const texts = readOutlineText16(data,objectStart,units,[],placed,widths,0,silkFaces,members,view);
      for (const label of texts) board.texts.push(label);
    }
    if (drawingFilms.size) {
      board.gfx = board.gfx.filter(g => g.use === "assembly" ? !drawingFilms.has(g.onBottom ? 0xfc09 : 0xfd09)
        : g.use !== "silk" || !drawingFilms.has(g.onBottom ? 0xf609 : 0xf709));
      board.texts = board.texts.filter(t => t.use !== "assembly" || !drawingFilms.has(t.onBottom ? 0xfc0d : 0xfd0d));
      for (const g of drawingShapes16(data,objectStart,board,placed,drawingFilms)) board.gfx.push(g);
    }
    // Resolved faces take labels only from the board and placed-instance text chains.
    board.texts = board.texts.filter(t => t.use !== "silk" || !silkFaces.has(!!t.onBottom));
    for (const line of silkLines16(data, board, objectStart, placed, widths, outlineFilms, drawingFilms)) board.gfx.push(line);
    for (const outline of outlines) board.gfx.push(outline);
    const labels = readOutlineText16(data, objectStart, units, filmOutline.widths ?? [], placed, widths, board.copperCount, silkFaces, drawingFilms);
    for (const label of labels) {
      if (label.use === "silk" && label.refdes && silkFaces.get(!!label.onBottom) === false) continue;
      board.texts.push(label);
    }
  }
  // 制片声明只决定层选择，文字归属已由板级 STR_WRAP 链核实。
  if (!board.texts.some(t => t.use === "tooling")) board.filmToolingByLayer.fill(false);
  board.notes.push(
    `strings=${names.size} nets=${board.nets.length} comps=${board.comps.length} segs=${board.segs.length} vias=${board.vias.length} pads=${board.pads.length} pours=${board.pours.length} gfx=${board.gfx.length} texts=${board.texts.length} copper=${board.copperCount} units=${units.unitName()}/${units.unitsDiv}`,
  );
  // Coverage checks require all ACTUAL islands and the resolved film polarity.
  if (native16) linkBases16(data, objectStart, board);
  else if (allegro17) linkBases172(data, objectStart, board);
  normalizeCoveredAllegroVoids(board);
  resolveThermalPins(board, native16 ? plotNeg.pinFilms : undefined);
  if (allegro17 && plotNeg.solderPadStacks?.size) resolveTopSolderPad(board, plotNeg.solderPadStacks);
  return board;
}
