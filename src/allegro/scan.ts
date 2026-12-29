import { isLayout25 } from "./layout25.js";
import { readDrillSymbols16 } from "./drillSymbols16.js";
import { linkBases16, linkBases172 } from "./baseLinks16.js";
import { resolveThermalPins, resolveTopSolderPad } from "./thermalConnection.js";
/** Load an Allegro `.brd` into memory DTOs. Native16 for 0x131000–0x140000; 17.2 and 25.1 have separate header layouts. */

import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { u32 } from "./buf.js";
import { drawingShapes16 } from "./drawingShapes16.js";
import { projectFilms172 } from "./films172.js";
import { silkFilm16 } from "./silkFilm16.js";
import { silkLines16 } from "./silkLines16.js";
import { readGfx } from "./gfxScan.js";
import {
  fallbackEtchLayersFromNames,
  peekCopperCountFromPadstacks,
  readEtchLayerEntries,
  readBoardGeometrySubNames,
  readDrawingFormatSubNames,
  readPackageSubNames,
  readManufacturingSubNames,
  syntheticEtchLayerNames,
} from "./layers.js";
import { NativeIndex, readObjects } from "./objects.js";
import { readObjects17 } from "./objects17.js";
import { readPads17 } from "./padScan17.js";
import { hasPhotoplotDefinition, readPhotoplotOutline } from "./photoplotOutline.js";
import { boardFilm16 } from "./boardFilm16.js";
import { drawingExtents16, drawingExtents17 } from "./drawingExtents16.js";
import { readOutlineText16 } from "./outlineText16.js";
import { createPadReader, readPins } from "./padScan.js";
import { readPours } from "./polyScan.js";
import { normalizeCoveredAllegroVoids } from "./coveredVoids.js";
import { expandHatchStrokes16 } from "./hatchStrokes16.js";
import { readStringTable } from "./strings.js";
import { readTexts } from "./textScan.js";
import { readTracks } from "./trackScan.js";
import { loadAuditStackup } from "./auditStackup.js";
import { artworkLineWidths, plottedFilmNames, readCopperPlotOptions } from "./artworkSuppress.js";
import { copperFilms, resolveOutlinePens } from "./copperFilm.js";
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
  // DBDoctor can overwrite every editor tag in a 17.2 board’s fixed version slot.
  if (masked === 0x00140400 && region.startsWith("dbdv17-2")) return true;
  const buildChain = masked >= 0x00150000 && tag === "dbd";
  // Some 16.0 DRA/BRD sniff as `netv16-…/.allv16` (SLUGS) — accept embedded allv/batv.
  if (tag === "all" || tag === "bat" || buildChain) return true;
  return /(?:^|[./])(allv|batv)\d/i.test(region);
}

export function loadAllegroBoard(filePath: string, expected?: { layout: number; digest: string }): AllegroBoard {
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
  if (expected && (masked !== expected.layout || createHash("sha256").update(data).digest("hex") !== expected.digest)) {
    throw new AllegroImportError("制片板版本或摘要与双 BRD 回执不符。");
  }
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
    if (isLayout25(masked)) throw e;
    notes.push(`显式 ETCH 表不可用：${e instanceof Error ? e.message : String(e)}`);
    layerNames = [];
    layerTypes = [];
  }
  // 25.1 必须提供板内的显式导体层表，不能从旁文件或孔栈补层。
  if (isLayout25(masked) && layerNames.length < 2) throw new AllegroImportError("25.1 ETCH 导体层不足。");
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
  if (!isLayout25(masked)) {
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
  // Only the board defines layer identity and draw order. Plot settings use the exact film name.
  const films = copperFilms(data,objectStart,names,layerNames,plottedFilmNames(absolute));
  const plot = readCopperPlotOptions(absolute,films);
  const outlineWidths = films.map(f => f?.outline ? f.width / units.unitsDiv : undefined);
  notes.push(`BRD 铜胶片 ${films.filter(Boolean).length}/${layerNames.length}`);
  const board: AllegroBoard = {
    sourcePath: absolute,
    versionText,
    magic,
    units,
    copperCount: layerNames.length,
    layerNames,
    boardSubNames: readBoardGeometrySubNames(data, names, objectStart),
    packageSubNames: readPackageSubNames(data,names,objectStart),
    manufacturingSubNames: readManufacturingSubNames(data,names,objectStart),
    drawingSubNames: readDrawingFormatSubNames(data, names, objectStart),
    layerTypes,
    viaSuppressByLayer: plot.layers.map(p => p.suppress),
    suppressDynamicByLayer: plot.layers.map(p => p.dynamic),
    plotNegByLayer: films.map(f => !!f?.negative),
    etchAfterPadsByLayer: films.map(f => !!f?.etchAfterPads),
    filmOutlineByLayer: films.map(f => !!f?.outline),
    filmUndefZeroByLayer: films.map(f => !!f?.outline && f.width === 0),
    filmToolingByLayer: films.map(f => !!f?.tooling),
    filmMetric: plot.metricOutput,
    filmInchDigits: plot.inchDigits,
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
  const explicitPins = (masked >= 0x00140400 && masked <= 0x00140700) || isLayout25(masked);
  if (!native16 && !explicitPins) {
    throw new AllegroImportError(
      `未支持的 Allegro magic 0x${masked.toString(16)}（需 Native16、17.2 0x140400–0x140700 或 25.1 0x160100）`,
    );
  }
  let nativeIndex: NativeIndex | undefined;
  if (native16) {
    // Retain the source film boundary independently of the mechanical board outline.
    if (masked >= 0x00130200) board.photoplotOutline = readPhotoplotOutline(data, units, objectStart);
    const index = nativeIndex = new NativeIndex(data, names, objectStart);
    // Pins, vias and tracks resolve their source references against this native object index.
    const objects = readObjects(index, units);
    board.nets = objects.nets;
    board.comps = objects.comps;
    board.fpDefKeys = objects.fpDefKeys;
    // 负片引用板框时需先解析放置实例及其定义。显式胶片框损坏时不能改用板框。
    const filmDefined = hasPhotoplotDefinition(data, objectStart);
    const boardFallback = plot.boardOutline || (!plot.logPresent && board.plotNegByLayer.some(Boolean));
    if (masked >= 0x00130200 && !board.photoplotOutline && !filmDefined && board.plotNegByLayer.some(Boolean)) {
      board.photoplotOutline = drawingExtents16(data, objectStart, board);
    }
    if (masked >= 0x00130200 && boardFallback && !board.photoplotOutline && !filmDefined) {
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
    board.photoplotOutline = readPhotoplotOutline(data, units, objectStart);
    board.notes.push(objects.note);
    readTracks(board, data, objectStart, names);
    readPads17(board, data, names);
    board.vias = readVias(null, board, null, data);
    readPours(board, data);
  }
  // Graphics and text share the completed layer map from either source layout.
  const widths = artworkLineWidths(absolute);
  const film = native16 ? silkFilm16(data, objectStart, board, widths, films) : undefined;
  board.gfx = readGfx(board, data, widths, film?.silkFaces);
  readTexts(board, data, widths);
  if (explicitPins) projectFilms172(data,objectStart,board,films);
  // 板级 OUTLINE 标签单独验证完整源链，按胶片明确选择的层写入。
  if (film) {
    const { placed, compKeys, outlines, silkFaces, outlineFilms, drawingFilms } = film;
    const view = film.placementFilm;
    if (view?.boardLayers) {
      board.explicitPlacementTop = true;
      const members = new Map([...view.boardLayers].map(code => [code,view]));
      // Resolve membership separately from the production films, without merging
      // their default widths or inheriting automatic placement decorations.
      const graphics = drawingShapes16(data,objectStart,board,placed,members, compKeys);
      const lines = silkLines16(data,board,objectStart,placed,widths,[],members,view, compKeys);
      for (const g of [...graphics,...lines]) board.gfx.push({ ...g, placeWith: "film", placementMember: true });
      const texts = readOutlineText16(data,objectStart,units,[],placed,widths,0,silkFaces,members,view, compKeys);
      for (const label of texts) board.texts.push(label);
    }
    if (drawingFilms.size) {
      board.gfx = board.gfx.filter(g => g.use === "assembly" ? !drawingFilms.has(g.onBottom ? 0xfc09 : 0xfd09)
        : g.use !== "silk" || !drawingFilms.has(g.onBottom ? 0xf609 : 0xf709));
      board.texts = board.texts.filter(t => t.use !== "assembly" || !drawingFilms.has(t.onBottom ? 0xfc0d : 0xfd0d));
      for (const g of drawingShapes16(data,objectStart,board,placed,drawingFilms, compKeys)) board.gfx.push(g);
    }
    // Resolved faces take labels only from the board and placed-instance text chains.
    board.texts = board.texts.filter(t => t.use !== "silk" || !silkFaces.has(!!t.onBottom));
    for (const line of silkLines16(data, board, objectStart, placed, widths, outlineFilms, drawingFilms, undefined, compKeys)) board.gfx.push(line);
    for (const outline of outlines) board.gfx.push(outline);
    const etchPens = new Map(widths);
    films.forEach((f, layer) => { if (f) etchPens.set(`ETCH/${layer}`, f.width / units.unitsDiv); });
    const labels = readOutlineText16(data, objectStart, units, outlineWidths, placed, etchPens, board.copperCount, silkFaces, drawingFilms, undefined, compKeys);
    for (const label of labels) {
      if (label.use === "silk" && label.refdes && silkFaces.get(!!label.onBottom) === false) continue;
      board.texts.push(label);
    }
    // 图签和板内图元均来自同一份胶片声明。每片分别读取制片宽度、面别和原始层集合。
    for (const target of film.processFilms?.values() ?? []) {
      if (!target?.boardLayers || target.use === "outline") continue;
      const members = new Map([...target.boardLayers].map(code => [code,target]));
      // VIA 的阻焊与钢网技术槽独立。仅在该片未声明本面 VIA CLASS 时排除对应槽。
      if (target.use === "soldermask" || target.use === "pastemask") {
        const paste = target.use === "pastemask", side = Number(target.onBottom);
        const viaCode = (paste ? 0xfb12 : 0xfd12) - side*256;
        const slot = (paste ? -3 : -1) - side;
        if (!members.has(viaCode)) {
          for (const via of board.vias) via.layerGeometries = via.layerGeometries.filter(l => l.layerIndex !== slot);
        }
      }
      // 正式装配层的焊盘直接引用物理外层的普通槽，不复制热槽、过孔或避让槽。
      if (target.use === "assembly") {
        const layer = target.onBottom ? board.copperCount-1 : 0;
        if (members.has(layer*256+12)) (board.assemblyPinLayers ??= new Set()).add(layer);
      }
      const graphics = drawingShapes16(data, objectStart, board, placed, members, compKeys);
      const lines = silkLines16(data, board, objectStart, placed, widths, [], members, target, compKeys);
      const texts = readOutlineText16(data, objectStart, units, [], placed, widths, 0, silkFaces, members, target, compKeys);
      if (target.use === "etch" && target.copperLayer !== undefined) {
        const copperLayer = target.copperLayer;
        // 图框线和图签跟随同一物理层的制片宽度。原有导体不能被覆盖。
        for (const g of [...graphics,...lines]) board.gfx.push({ ...g, layerIndex:copperLayer });
        for (const label of texts) board.texts.push({ ...label, use:"etch", copperLayer, filmMember16:true });
        continue;
      }
      // 不从其它工艺片复制图形。贴装三片须分别匹配。
      const {use,onBottom,placementAll,fabSheet} = target;
      const page = fabSheet ? {fabSheet} : {};
      const other = (g: {use?: string; onBottom?: boolean; placementAll?: boolean; fabSheet?: number}) =>
        g.fabSheet !== fabSheet ||
        (g.use ?? "silk") !== use || !!g.onBottom !== onBottom || !!g.placementAll !== !!placementAll;
      board.gfx = board.gfx.filter(other);
      board.texts = board.texts.filter(other);
      // 清理旧图层后再展开 NC 符号，保留新建的独立笔画和文字。
      if (target.use === "dimension" && nativeIndex) {
        const markers = readDrillSymbols16(nativeIndex, board, target.boardLayers, target.widthMm, target);
        for (const marker of markers) (board.drillSymbols ??= []).push(marker);
      }
      // 已有独立装配片时，旧放置轮廓不得跨层生成装配图形。
      if (use === "assembly") {
        for (const g of board.gfx) {
          if (g.use === "placement" && !!g.onBottom === onBottom && !g.filled && !g.radiusMm &&
              !g.placementMember && !g.filmMember16 && g.placeWith === "side+all") delete g.placeWith;
        }
      }
      // 双面片不接受自动副本。原三面对象仍分别保留在单面贴装层。
      if (placementAll && members.has(12)) {
        const sides: typeof board.gfx = [];
        for (const g of board.gfx) {
          if (g.filmMember16 || g.placementMember) continue;
          if (g.placeWith === "all3" && g.use === "placement") {
            sides.push({ ...g, onBottom:!g.onBottom, placeWith:"side" });
            g.placeWith = "side";
          } else if (g.placeWith === "side+all" || (!g.placeWith && g.use === "placement")) {
            g.placeWith = "side";
          }
        }
        for (const g of sides) board.gfx.push(g);
      }
      for (const g of [...graphics,...lines]) board.gfx.push({ ...g, filmMember16:true, placementAll, ...page });
      for (const label of texts) board.texts.push({ ...label, use, filmMember16:true, placementAll, ...page });
    }
  }
  // 独立工艺片解析后，仅剩未发布的铜层使用共享板框。
  if (native16) resolveOutlinePens(board, films);
  // 制片声明只决定层选择，文字归属已由板级 STR_WRAP 链核实。
  if (!board.texts.some(t => t.use === "tooling")) board.filmToolingByLayer.fill(false);
  board.notes.push(
    `strings=${names.size} nets=${board.nets.length} comps=${board.comps.length} segs=${board.segs.length} vias=${board.vias.length} pads=${board.pads.length} pours=${board.pours.length} gfx=${board.gfx.length} texts=${board.texts.length} copper=${board.copperCount} units=${units.unitName()}/${units.unitsDiv}`,
  );
  // Coverage checks require all ACTUAL islands and the resolved film polarity.
  if (native16) linkBases16(data, objectStart, board);
  else if (explicitPins) linkBases172(data, objectStart, board);
  normalizeCoveredAllegroVoids(board);
  resolveThermalPins(board, native16 || masked === 0x00140400 ? plot.layers.map(p => p.pins) : undefined,
    masked === 0x00140400);
  if (explicitPins && plot.solderPadStacks?.size) resolveTopSolderPad(board, plot.solderPadStacks);
  if (native16) expandHatchStrokes16(data, objectStart, board);
  else if (masked >= 0x00140400 && masked <= 0x00140700 && !board.photoplotOutline?.length)
    board.photoplotOutline = drawingExtents17(data, objectStart, board);
  return board;
}
