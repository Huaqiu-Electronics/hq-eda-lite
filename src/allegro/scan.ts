import { isBigEndian16, decodeBigEndian16 } from "./bigEndian16.js";
import { resolveInternalPads172 } from "./internalPads172.js";
import { normalizeNestedFaces } from "./nestedFaces.js";
import { isLayout142, isLayout15, isLayout25 } from "./layout25.js";
import { loadAllegro15 } from "./scan15.js";
import { readDrillSymbols16 } from "./drillSymbols16.js";
import { resolveArcJunctions16 } from "./arcJunctions16.js";
import { linkBases16, linkBases172 } from "./baseLinks16.js";
import { resolveThermalPins, resolveTopSolderPad } from "./thermalConnection.js";
/** Load an Allegro `.brd` into memory DTOs. Native16 for 0x131000–0x140000; 17.2 and 25.1 have separate header layouts. */

import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { u32 } from "./buf.js";
import { nativeOpenings, drawingShapes16, placedMaskArcs16 } from "./drawingShapes16.js";
import { resolveFilmFrames } from "./filmFrames.js";
import { projectFilms172 } from "./films172.js";
import { silkFilm16 } from "./silkFilm16.js";
import { silkLines16 } from "./silkLines16.js";
import { allRouteKeepouts16 } from "./ring16.js";
import { readGfx } from "./gfxScan.js";
import {
  readEtchLayerEntries,
  readBoardGeometrySubNames,
  readDrawingFormatSubNames,
  readPackageSubNames,
  readManufacturingSubNames,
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
import { unionContactRings } from "./contactRings.js";
import { normalizeCoveredAllegroVoids } from "./coveredVoids.js";
import { expandHatchStrokes16 } from "./hatchStrokes16.js";
import { readStringTable } from "./strings.js";
import { readTexts } from "./textScan.js";
import { readTracks } from "./trackScan.js";
import { copperFilms, negativeRectOversize, resolveOutlinePens, type TechnicalFilms } from "./copperFilm.js";
import { plottedFilmPolarities, readCopperPlotOptions } from "./artworkSuppress.js";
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
  if (isBigEndian16(data)) return true;
  const magic = u32(data, 0);
  const masked = maskedMagic(magic);
  if ((!isLayout142(masked) && masked < 0x00120000) || masked > 0x00160100) return false;
  if (u32(data, kDbKindOff) !== kDbKindBoard) return false;
  const sniff = sniffOffset(magic);
  if (data.length < sniff + 3) return false;
  const region = data
    .subarray(sniff, Math.min(data.length, sniff + kVerStrLen))
    .toString("latin1");
  // Do not open other 14.x variants or a library carrying an editor history.
  if (isLayout142(masked)) return /^(?:all|bat)v14-2/.test(region);
  // Layout 转 16.6 的原板可以只有 l2a 版本标识，仍需满足上面的 BOARD 类型。
  if (masked === 0x00131500 && region.startsWith("l2av16-6")) return true;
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
  const rawBoard = fs.readFileSync(absolute);
  const data = isBigEndian16(rawBoard) ? decodeBigEndian16(rawBoard) : rawBoard;
  // Parse object offsets and coordinate scales from the same in-memory file image.
  const magic = u32(data, 0);
  const masked = maskedMagic(magic);
  if (expected && (masked !== expected.layout || createHash("sha256").update(rawBoard).digest("hex") !== expected.digest)) {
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
  // 物理层、极性和成员顺序只由正在导入的 BRD 决定。无可验证的层表时
  // 不从相邻文件、孔栈数量或字符串出现顺序推测其他层。
  const etch = readEtchLayerEntries(data, names, objectStart);
  if (etch.length < 2) throw new AllegroImportError("BRD 显式 ETCH 导体层不足。");
  const layerNames = etch.map(e => e.name);
  const layerTypes = etch.map(e => e.layerType);
  notes.push(`层叠：采用头部显式 ETCH 顺序 ${layerNames.join("/")} types=${layerTypes.join("/")}`);
  const segLayout16 =
    masked < 0x00140000 || versionText.startsWith("allv16") || versionText.startsWith("batv16");
  const technical: TechnicalFilms = { pens: new Map() };
  const films = copperFilms(data,objectStart,names,layerNames,technical,etch,
    masked === 0x140400 ? plottedFilmPolarities(absolute) : undefined);
  // 技术片接口以设计单位传递笔宽，写入图形时只做一次毫米换算。
  const widths = new Map([...technical.pens].map(([key,raw])=>[key,raw/units.unitsDiv]));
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
    viaSuppressByLayer: films.map(f => !!f?.suppressUnused),
    suppressDynamicByLayer: films.map(f => !!f?.suppressDynamic),
    plotNegByLayer: films.map(f => !!f?.negative),
    filmPinByLayer: films.map(f => f ? f.pin : true),
    filmViaByLayer: films.map(f => f ? f.via : true),
    filmViaMembers: films.map(f => f?.viaMembers),
    etchAfterPadsByLayer: films.map(f => !!f?.etchAfterPads),
    filmOutlineByLayer: films.map(f => !!f?.outline),
    outlineAfterPadsByLayer: films.map(f => !!f?.outlineAfterPads),
    filmUndefZeroByLayer: films.map(f => !!f?.outline && f.width === 0),
    filmToolingByLayer: films.map(f => !!f?.tooling),
    filmMetric: false,
    filmInchDigits: 0,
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
  // Native16: 16.0–16.6; 15.x has its own object layout; 17.2 artwork `0x140400`–`0x140700`.
  const layout15 = isLayout142(masked) || isLayout15(masked);
  const native16 = masked >= 0x00130000 && masked < 0x00140000;
  const explicitPins = (masked >= 0x00140400 && masked <= 0x00140700) || isLayout25(masked);
  if (!layout15 && !native16 && !explicitPins) {
    throw new AllegroImportError(
      `未支持的 Allegro magic 0x${masked.toString(16)}（需 Allegro 14.2、15、Native16、17.2 0x140400–0x140700 或 25.1 0x160100）`,
    );
  }
  let nativeIndex: NativeIndex | undefined;
  if (layout15) {
    loadAllegro15(data, objectStart, names, board);
  } else if (native16) {
    // Retain the source film boundary independently of the mechanical board outline.
    if (masked >= 0x00130200)
      board.photoplotOutline = readPhotoplotOutline(data, units, objectStart, negativeRectOversize(films));
    const index = nativeIndex = new NativeIndex(data, names, objectStart);
    // Pins, vias and tracks resolve their source references against this native object index.
    const objects = readObjects(index, units);
    board.nets = objects.nets;
    board.comps = objects.comps;
    board.fpDefKeys = objects.fpDefKeys;
    // 负片引用板框时需先解析放置实例及其定义。显式胶片框损坏时不能改用板框。
    const filmDefined = hasPhotoplotDefinition(data, objectStart);
    const boardFallback = board.plotNegByLayer.some(Boolean);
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
  if (layout15) return board;
  // Graphics and text share the completed layer map from either source layout.
  const film = native16 ? silkFilm16(data, objectStart, board, widths, films) : undefined;
  // 16.0 大端板未建任何胶片时，零宽丝印采用显示轮廓的 0.1 mm 笔宽并取整到板格。
  // 仅按原板实际类及面别投影，不读取外部胶片，也不覆盖已声明的零笔宽。
  if (film && data !== rawBoard && !u32(data, 0xb0)) {
    const unit = units.rawToMm(1);
    const widthMm = Math.max(1, Math.round(0.1 / unit)) * unit;
    for (const onBottom of [false, true]) {
      const codes = onBottom ? [0xf609, 0xf001, 0xfa0d] : [0xf709, 0xf101, 0xfb0d];
      widths.set(onBottom ? "SILK_BOTTOM" : "SILK_TOP", widthMm / units.unitToMm());
      film.silkFaces.set(onBottom, true);
      for (const code of codes) film.drawingFilms.set(code, { use: "silk", onBottom, widthMm });
    }
    board.notes.push("16.0 大端板无制片定义，零宽丝印使用 0.1 mm 显示笔宽并对齐板格");
  }
  board.gfx = readGfx(board, data, widths, film?.silkFaces);
  // 全层布线禁布不属于制片成员。层号和使用范围都由源 SHAPE 决定。
  if (nativeIndex) {
    // 机械放置实例可以没有位号，仍须从定义的放置链可达。定义自身不能成为图形宿主。
    for (const g of allRouteKeepouts16(data, objectStart, units, nativeIndex.owners)) board.gfx.push(g);
  }
  // 17.2 的零笔宽铜字取当前铜胶片的未定义线宽，不能套用丝印或其它层的制片笔。
  if (masked === 0x140400) films.forEach((film,layer) => {
    if (film) widths.set(`ETCH/${layer}`, film.width / units.unitsDiv);
  });
  readTexts(board, data, widths);
  if (explicitPins) projectFilms172(data,objectStart,board,films);
  // 板级 OUTLINE 标签单独验证完整源链，按胶片明确选择的层写入。
  if (film) {
    const { placed, compKeys, outlines, silkFaces, outlineFilms, drawingFilms } = film;
    // 放置实例的原生阻焊开窗与装配视图分开发布。禁止把板级或定义侧图形重复投影。
    for (const opening of placedMaskArcs16(data, objectStart, board, film)) board.gfx.push(opening);
    // 仅有两张外层纯铜片时，板级阻焊实填区域独立于放置实例开窗。
    if (film.outerPair) nativeOpenings(data,objectStart,board,new Set());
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
        // 物理过孔槽叠印在同面阻焊上。只复制普通盘，不沿用铜层避让与热焊盘。
        const layer = side ? board.copperCount-1 : 0;
        if (!paste && members.has(viaCode) && members.has(layer*256+18)) {
          for (const via of board.vias) {
            const regular = via.layerGeometries.find(g=>g.layerIndex===layer);
            if (!regular || regular.sizeXMm<=0 || regular.sizeYMm<=0) continue;
            const {figType,sourceFigType,sizeXMm,sizeYMm,offsetXMm,offsetYMm,outline} = regular;
            via.layerGeometries.push({layerIndex:slot,figType,sourceFigType,sizeXMm,sizeYMm,offsetXMm,offsetYMm,outline});
          }
        }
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
      // 制造丝印只接管本面丝印。保留原封装已有的放置/装配投影，不将图签复制到这些层。
      const shared = use === "silk" && target.manufacturing;
      board.gfx = board.gfx.filter(g => {
        if (other(g)) return true;
        if (!shared || g.filmMember16 || !g.placeWith || g.placeWith === "film") return false;
        g.auxiliaryOnly = true;
        return true;
      });
      board.texts = board.texts.filter(t => {
        if (other(t)) return true;
        if (!shared || t.filmMember16 || !t.packagePin) return false;
        t.auxiliaryOnly = true;
        return true;
      });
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
  if (native16) resolveArcJunctions16(board);
  // 开窗只读取完成覆盖裁剪的实际铜面。
  if (masked===0x140400) resolveFilmFrames(board);
  // 同目录出片日志按原始片名和极性绑定。毫米出片保持毫米网格，负片无热闪时用普通盘清除。
  const plot = readCopperPlotOptions(absolute, films);
  board.filmMetric = plot.metricOutput;
  // 仅有板内动态声明和本次制片表同时成立时，才能消除旧布局的 PIN 两解。
  if (magic===0x131504)
    board.darkPinTools=plot.layers.map((layer,i)=>films[i]?.suppressDynamic ? layer.tools : undefined);
  // 坐标格式只作用于出片网格，不改动导入后的设计坐标。
  board.filmInchDigits = plot.inchDigits;
  // 金标按本次出片日志的 YES / NO / DYNAMIC 闪光。片名和极性都对上时，覆盖胶片静态字节。
  plot.layers.forEach((layer, i) => {
    if (!layer.declared) return;
    board.viaSuppressByLayer[i] = layer.suppress;
    board.suppressDynamicByLayer[i] = layer.dynamic;
  });
  // 低字节是修订号。masked 会把 16.6 修订 3 和修订 4 收成同一族，不能用来区分。
  const internal = new Set<number>();
  let dynamicPins = false, staticPins = false;
  for (let i = 1; i + 1 < etch.length; i++) {
    if (!board.suppressDynamicByLayer[i]) {
      staticPins ||= !!board.viaSuppressByLayer[i];
      continue;
    }
    if (magic === 0x00131503) {
      // 16.6 修订 3 的动态引脚仅在正片信号内层逐实例选择。过孔单独处理。
      board.viaSuppressByLayer[i] = false;
      if ((etch[i]!.flags & 0x8000) && !board.plotNegByLayer[i]) internal.add(i);
    }
    if (magic !== 0x00140400) continue;
    // DYNAMIC 指向本层 ETCH 的未连盘设置。显式 YES / NO 已在上面独立处理。
    // 0x400 只去未连过孔，0x600 同时去未连引脚，无标志则两者均保留。
    const mask = etch[i]!.flags & 0x600;
    dynamicPins ||= mask === 0x600;
    if (mask === 0x600 && !board.plotNegByLayer[i]) internal.add(i);
    board.viaSuppressByLayer[i] = !!(mask & 0x400);
    board.suppressDynamicByLayer[i] = mask === 0x400;
  }
  // DYNAMIC 只检查电气引脚。整栈保留位不能跨越同板的静态 YES 层。
  if (dynamicPins && !staticPins) {
    for (const pin of board.pads) {
      if (pin.isMechanical && !pin.number && !pin.netName && pin.drillMm > 0)
        pin.keepUnusedInternal = true;
    }
  }
  resolveThermalPins(board, plot.layers.map(layer => layer.pins), masked === 0x00140400);
  resolveInternalPads172(data,objectStart,board,internal);
  if (explicitPins && technical.topSolderPad)
    resolveTopSolderPad(board, plot.logPresent ? plot.solderPadStacks : undefined);
  // 实例级保盘与热桥需要两端原始键，完成连接解析才能归并。
  if (magic===0x140400) unionContactRings(data,objectStart,board);
  if (native16) {
    normalizeNestedFaces(board);
    expandHatchStrokes16(data, objectStart, board);
  }
  else if (masked >= 0x00140400 && masked <= 0x00140700 && !board.photoplotOutline?.length)
    board.photoplotOutline = drawingExtents17(data, objectStart, board);
  return board;
}
