import { applyOutlineSize } from "./asciiRegion.js";
import { projectPlotSettings } from "./plot.js";
/**
 * ASCII `|RECORD=` `.PcbDoc` 扫描（对齐 V5 AltiumAsciiScan.cpp + Meta）。
 */

import { importStackRegions } from "./stackRegions.js";
import { appendCenterDimension, appendCopperDimension, appendDistanceLines } from "./copperDimension.js";
import { ProjectShelf } from "./projectShelf.js";
import { collectComponentClass, collectPadClass } from "./classScan.js";
import { emptyText, fillAsciiText, loadAsciiFallbackFonts } from "./asciiText.js";
import fs from "node:fs";
import path from "node:path";
import {
  asciiBool,
  asciiCopperNeed,
  asciiLenMm,
  asciiSaveIndex,
  asciiWantType,
  boardOutlineFromProps,
  commitAsciiArc,
  commitAsciiFill,
  commitAsciiPad,
  commitAsciiPolygon,
  commitAsciiRegion,
  commitAsciiTrack,
  commitAsciiVia,
  flushAsciiTracks,
  parseAsciiProps,
  resolveAsciiRegionCompFromPads,
  type AsciiTrackRaw,
} from "./asciiPrim.js";
import { altiumLayerDisplayName } from "./layers.js";
import {
  altiumPlotLayerName,
  fillAltiumSheet,
  fillAltiumPlanePullback,
  fillAltiumPlaneNets,
} from "./primScan.js";
import { fillAltiumRuleFromProps } from "./ruleScan.js";
import { parseAltiumStack } from "./stackScan.js";
import {
  applyPhysicalDesignators,
  expandAltiumSpecialText,
  loadAltiumProjectParams,
} from "./textUtil.js";
import {
  emptyAltiumBoard,
  type AltiumBoard,
  type AltiumBody,
  type AltiumComp,
  type AltiumDiffPair,
  type AltiumModel,
  type AltiumNetClass,
  type AltiumRule,
} from "./types.js";
import { alignAltiumFillCenters, alignAltiumPadCenters, altiumOriginQuant, type PropMap } from "./util.js";

function inferAsciiCopper(boardProps: PropMap): number {
  let signal = 0;
  let withCopper = 0;
  for (const [key, val] of boardProps) {
    if (key.startsWith("V9_STACK_LAYER") && key.endsWith("_COPTHICK")) {
      if (asciiLenMm(val) > 1e-9) withCopper++;
      continue;
    }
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
    if (
      name.includes("top layer") ||
      name.includes("bottom layer") ||
      name.includes("mid layer") ||
      name.includes("mid-layer") ||
      name.includes("signal") ||
      name.includes("ground") ||
      name.includes("plane")
    ) {
      signal++;
    }
  }
  const inferred = Math.max(signal, withCopper);
  return Math.max(2, inferred > 0 ? inferred : 2);
}

function expandBBox(
  x: number,
  y: number,
  box: { have: boolean; minX: number; minY: number; maxX: number; maxY: number },
): void {
  if (!box.have) {
    box.minX = box.maxX = x;
    box.minY = box.maxY = y;
    box.have = true;
    return;
  }
  box.minX = Math.min(box.minX, x);
  box.minY = Math.min(box.minY, y);
  box.maxX = Math.max(box.maxX, x);
  box.maxY = Math.max(box.maxY, y);
}

function reconcileAsciiSheet(board: AltiumBoard, boardProps: PropMap): void {
  const box = { have: false, minX: 0, minY: 0, maxX: 0, maxY: 0 };
  for (const seg of board.segs) {
    expandBBox(seg.x1Mm, seg.y1Mm, box);
    expandBBox(seg.x2Mm, seg.y2Mm, box);
  }
  for (const line of board.lines) {
    expandBBox(line.x1Mm, line.y1Mm, box);
    expandBBox(line.x2Mm, line.y2Mm, box);
  }
  for (const via of board.vias) expandBBox(via.xMm, via.yMm, box);
  for (const pad of board.pads) expandBBox(pad.xMm, pad.yMm, box);
  for (const arc of board.arcs) {
    expandBBox(arc.cxMm - arc.radiusMm, arc.cyMm - arc.radiusMm, box);
    expandBBox(arc.cxMm + arc.radiusMm, arc.cyMm + arc.radiusMm, box);
  }
  for (const text of board.texts) expandBBox(text.xMm, text.yMm, box);
  for (const fill of board.fills) {
    expandBBox(fill.x1Mm, fill.y1Mm, box);
    expandBBox(fill.x2Mm, fill.y2Mm, box);
  }
  for (const poly of board.polys) {
    for (const pt of poly.pts) expandBBox(pt.xMm, pt.yMm, box);
  }
  for (const region of board.regions) {
    for (const pt of region.pts) expandBBox(pt.xMm, pt.yMm, box);
  }
  for (const comp of board.comps) {
    if (!comp.refdes && !comp.pattern) continue;
    expandBBox(comp.xMm, comp.yMm, box);
  }
  // 空集合和退化范围不足以定义图纸尺寸。
  if (!box.have || box.maxX - box.minX < 1e-3 || box.maxY - box.minY < 1e-3) {
    return;
  }
  const showSheet =
    (boardProps.get("SHOWSHEET") ?? "").toUpperCase() !== "FALSE";
  const cx = 0.5 * (box.minX + box.maxX);
  const cy = 0.5 * (box.minY + box.maxY);
  let sheetCoversContent = false;
  if (board.sheet.valid) {
    const x0 = board.sheet.xMm;
    const y0 = board.sheet.yMm;
    const x1 = x0 + board.sheet.widthMm;
    const y1 = y0 + board.sheet.heightMm;
    sheetCoversContent = cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1;
  }
  // 显式图纸完整覆盖内容时直接保留原图纸。
  if (board.sheet.valid && showSheet && sheetCoversContent) return;
  const kMarginMm = 2;
  // 无外框时只补显示范围，显式 ORIGIN 包括 (0, 0) 必须保留。
  if (!board.sheet.originAu) {
    board.sheet.xMm = box.minX - kMarginMm;
    board.sheet.yMm = box.minY - kMarginMm;
  }
  board.sheet.widthMm = box.maxX - box.minX + 2 * kMarginMm;
  board.sheet.heightMm = box.maxY - box.minY + 2 * kMarginMm;
  board.sheet.valid = true;
  board.notes.push(
    "板框：已用几何包围盒校正 SHEET（原图纸与板分离或未显示）。",
  );
}

// 与铜层顺序无关的元数据可在首次扫描中解析。
function commitMeta(
  type: string,
  props: PropMap,
  board: AltiumBoard,
  rulesByKey: Map<string, AltiumRule>,
  asciiDir: string,
): void {
  const t = type.toLowerCase();
  if (t === "dxprule" || t === "rule") {
    const rule = {
      name: "",
      kind: "",
      priority: 1,
      enabled: true,
      scope1: "",
      scope2: "",
      scopeAll: true,
      style: "",
      gapMm: 0,
      widthMm: 0,
      minWidthMm: 0,
      maxWidthMm: -1,
      drillMm: 0,
    } satisfies AltiumRule;
    if (!fillAltiumRuleFromProps(props, rule)) return;
    const key = `${rule.kind.trim().toUpperCase()}|${rule.name.trim()}`;
    const preferDx = t === "dxprule";
    if (preferDx || !rulesByKey.has(key)) rulesByKey.set(key, rule);
    return;
  }
  // 分类成员保留源文件中的引用关系。
  if (t === "class") {
    const kind = Number.parseInt((props.get("KIND") ?? "-1").trim() || "-1", 10);
    const superClass = asciiBool(props.get("SUPERCLASS") ?? "");
    // 旧版网络类及新版器件类的成员均直接来自当前文档。
    if (kind === 1 && !superClass) collectComponentClass(props, board.componentClasses ??= new Map());
    if (kind === 3) collectPadClass(props, board.padClasses ??= { supers: new Set(), members: new Map() });
    if (kind !== 0 || superClass) return;
    const cls: AltiumNetClass = {
      name: (props.get("NAME") ?? "").trim(),
      memberNames: [],
    };
    if (!cls.name) return;
    for (let i = 0; i < 4096; i++) {
      if (!props.has(`M${i}`)) break;
      const member = (props.get(`M${i}`) ?? "").trim();
      if (member) cls.memberNames.push(member);
    }
    board.netClasses.push(cls);
    return;
  }
  // 差分对的正负网络由记录字段指定。
  if (t === "differentialpair") {
    const pair: AltiumDiffPair = {
      name: (props.get("NAME") ?? "").trim(),
      netPos: (props.get("POSITIVENETNAME") ?? "").trim(),
      netNeg: (props.get("NEGATIVENETNAME") ?? "").trim(),
    };
    if (!pair.name || !pair.netPos || !pair.netNeg || pair.netPos === pair.netNeg) {
      return;
    }
    board.diffPairs.push(pair);
    return;
  }
  // 实体外轮廓与三维模型按不同的记录类型处理。
  if (t === "componentbody") {
    const body: AltiumBody = {
      name: (props.get("NAME") ?? "").trim() || (props.get("IDENTIFIER") ?? "").trim(),
      altiumLayer: 57,
      compIndex: -1,
      pts: [],
      isExtrusion: props.get("MODEL.MODELTYPE")?.trim() === "0",
      ...(props.get("MODEL.MODELTYPE")?.trim() === "2" && {
        cylinderRadiusMm: asciiLenMm(props.get("MODEL.CYLINDER.RADIUS") ?? ""),
        cylinderHeightMm: asciiLenMm(props.get("MODEL.CYLINDER.HEIGHT") ?? ""),
      }),
      modelId: (props.get("MODELID") ?? "").replace(/[{}]/g, "").toUpperCase(),
      modelName: (props.get("MODEL.NAME") ?? "").trim(),
      heightMm: asciiLenMm(props.get("OVERALLHEIGHT") ?? ""),
      standoffMm: asciiLenMm(props.get("STANDOFFHEIGHT") ?? ""),
      rotXDeg: Number.parseFloat(props.get("MODEL.3D.ROTX") ?? "0"),
      rotYDeg: Number.parseFloat(props.get("MODEL.3D.ROTY") ?? "0"),
      rotZDeg: Number.parseFloat(props.get("MODEL.3D.ROTZ") ?? "0"),
      dzMm: asciiLenMm(props.get("MODEL.3D.DZ") ?? ""),
      x2dMm: asciiLenMm(props.get("MODEL.2D.X") ?? ""),
      y2dMm: asciiLenMm(props.get("MODEL.2D.Y") ?? ""),
      // ASCII 与二进制文件使用相同的器件体投影语义。
      projection: /^[01]$/.test(props.get("BODYPROJECTION")?.trim() ?? "")
        ? Number(props.get("BODYPROJECTION")) : undefined,
      rot2dDeg: Number.parseFloat(props.get("MODEL.2D.ROTATION") ?? "0"),
    };
    const comp = (props.get("COMPONENT") ?? "").trim();
    if (comp) {
      const idx = Number.parseInt(comp, 10);
      // COMPONENT = INDEXFORSAVE（与二进制一致），勿再 -1。
      body.compIndex = Number.isFinite(idx) && idx >= 0 ? idx : -1;
    }
    if (!body.modelId && body.pts.length < 3 && !body.name) return;
    board.bodies.push(body);
    return;
  }
  if (t === "model") {
    const model: AltiumModel = {
      id: (props.get("ID") ?? props.get("MODELID") ?? "")
        .replace(/[{}]/g, "")
        .toUpperCase(),
      name: (props.get("NAME") ?? "").trim(),
      rotXDeg: Number.parseFloat(props.get("ROTX") ?? "0"),
      rotYDeg: Number.parseFloat(props.get("ROTY") ?? "0"),
      rotZDeg: Number.parseFloat(props.get("ROTZ") ?? "0"),
      dzMm: 0,
      checksum: Number.parseInt(props.get("CHECKSUM") ?? "0", 10) || 0,
      streamIndex: -1,
      zlibStep: Buffer.alloc(0),
    };
    const dz = props.get("DZ") ?? "";
    if (dz) {
      if (/[mi]/i.test(dz)) model.dzMm = asciiLenMm(dz);
      else model.dzMm = (Number.parseFloat(dz) / 10000) * 0.0254;
    }
    const stepPath = (props.get("STEPPATH") ?? "").trim();
    if (stepPath) {
      const abs = path.isAbsolute(stepPath)
        ? stepPath
        : path.join(asciiDir, stepPath);
      try {
        if (fs.existsSync(abs)) {
          const zlib = fs.readFileSync(abs);
          if (zlib.length && zlib[0] === 0x78) model.zlibStep = zlib;
        }
      } catch {
        /* ignore */
      }
    }
    if (!model.zlibStep.length) {
      const b64 = (props.get("ZLIBSTEP") ?? "").trim();
      if (b64) {
        const zlib = Buffer.from(b64, "base64");
        if (zlib.length && zlib[0] === 0x78) model.zlibStep = zlib;
      }
    }
    if (model.id || model.name) board.models.push(model);
  }
}

// 记录分派在此共享网络索引、器件表和延迟处理的走线。
function commitRecord(
  type: string,
  props: PropMap,
  ctx: {
    board: AltiumBoard;
    boardProps: PropMap;
    dimensions: PropMap[];
    stackRegions: PropMap[];
    shelf: ProjectShelf;
    compsByIndex: AltiumComp[];
    netNames: string[];
    textLayerNames: string[];
    rawTracks: AsciiTrackRaw[];
    rulesByKey: Map<string, AltiumRule>;
    asciiDir: string;
    state: { maxMidIdx: number; hasBottom: boolean; gridNm: number };
    stats: Record<string, number>;
  },
): void {
  const t = type.toLowerCase();
  if (t === "board") {
    for (const [k, v] of props) ctx.boardProps.set(k.toUpperCase(), v);
    // 同二进制入口，未绑定输出工程时保留原有毫米换算。
    ctx.state.gridNm = ctx.boardProps.has("ORIGINX") && ctx.boardProps.has("ORIGINY")
      ? projectPlotSettings(ctx.board.sourcePath).gridNm : 0;
    return;
  }
  // 按出现顺序维护供后续图元引用的网络索引。
  if (t === "net") {
    const idx = asciiSaveIndex(props, ctx.netNames.length);
    let name = (props.get("NAME") ?? "").trim();
    if (!name) name = `Net${idx}`;
    while (ctx.netNames.length <= idx) ctx.netNames.push("");
    ctx.netNames[idx] = name;
    ctx.board.nets.push({ index: idx, name });
    ctx.stats.netN++;
    return;
  }
  // 器件可能被后面的焊盘、区域和文字引用。
  if (t === "component") {
    // 另存 ASCII 常无 SOURCEDESIGNATOR/DESIGNATOR/NAME（AD024/009/028）；
    // writeComponents 跳过空 refdes → 无 component_pin → Mask/Paste/Cu 千级 file1_only。
    // 与二进制 scan 一致：NAME 回退后再 U{n}，保证器件与焊盘索引可写出。
    const logicalRefdes = (props.get("SOURCEDESIGNATOR") ?? "").trim();
    let refdes = logicalRefdes;
    if (refdes === "*") refdes = "";
    if (!refdes) refdes = (props.get("DESIGNATOR") ?? "").trim();
    if (refdes === "*") refdes = "";
    if (!refdes) refdes = (props.get("NAME") ?? "").trim();
    if (refdes === "*") refdes = "";
    const idx = asciiSaveIndex(props, ctx.compsByIndex.length);
    if (!refdes) refdes = `U${idx + 1}`;
    const comp: AltiumComp = {
      logicalRefdes,
      refdes,
      pattern: (props.get("PATTERN") ?? "").trim(),
      libRef: (props.get("SOURCELIBREFERENCE") ?? "").trim(),
      sourceDesc: (props.get("SOURCEDESCRIPTION") ?? "").trim(),
      fpDesc: (props.get("FOOTPRINTDESCRIPTION") ?? "").trim(),
      xMm: asciiLenMm(props.get("X") ?? ""),
      yMm: asciiLenMm(props.get("Y") ?? ""),
      angleDeg: Number.parseFloat((props.get("ROTATION") ?? "").trim() || "0"),
      onBottom: (props.get("LAYER") ?? "").toUpperCase().includes("BOTTOM"),
      nameOn: asciiBool(props.get("NAMEON") ?? ""),
      commentOn: asciiBool(props.get("COMMENTON") ?? ""),
    };
    while (ctx.compsByIndex.length <= idx) {
      ctx.compsByIndex.push({
        refdes: "",
        pattern: "",
        libRef: "",
        sourceDesc: "",
        fpDesc: "",
        xMm: 0,
        yMm: 0,
        angleDeg: 0,
        onBottom: false,
        nameOn: true,
        commentOn: false,
      });
    }
    ctx.compsByIndex[idx] = comp;
    return;
  }
  // 暂存整数端点，待读到完整的层叠和图纸原点再投影。
  if (t === "track") {
    if (commitAsciiTrack(props, ctx.netNames, ctx.rawTracks, ctx.state, ctx.state.gridNm > 0)) {
      ctx.stats.trackN++;
    }
    return;
  }
  if (t === "pad") {
    if (commitAsciiPad(props, ctx.netNames, ctx.board.pads, ctx.state, ctx.state.gridNm > 0)) {
      ctx.stats.padN++;
    }
    return;
  }
  // 过孔中心与焊盘统一在扫描末尾换算。
  if (t === "via") {
    if (commitAsciiVia(props, ctx.netNames, ctx.board.vias)) ctx.stats.viaN++;
    return;
  }
  if (t === "arc") {
    if (commitAsciiArc(props, ctx.netNames, ctx.board.arcs, ctx.state.gridNm > 0)) ctx.stats.arcN++;
    return;
  }
  if (t === "fill") {
    if (commitAsciiFill(props, ctx.netNames, ctx.board.fills)) ctx.stats.fillN++;
    return;
  }
  // Polygon 是编辑轮廓，缓存岛属于单独的 Region 记录。
  if (t === "polygon") {
    // 保留源槽位。搁置只阻止本对象及其子岛发布，不改变下一条的 POLYGON 下标。
    if (ctx.shelf.check(ctx.board.sourcePath, ctx.boardProps, props, ctx.board.polys.length, ctx.board.notes)) {
      props.set("SHELVED", "TRUE");
    } else if (asciiBool(props.get("SHELVED") ?? "")) {
      // 独立 ASCII 的显式搁置同样抑制缓存子岛。
      ctx.shelf.omitted.add(ctx.board.polys.length);
    }
    if (commitAsciiPolygon(props, ctx.netNames, ctx.board.polys, ctx.state)) {
      ctx.stats.polyN++;
    }
    return;
  }
  // 旧式独立标注与 Embedded 的子图元表示互斥，避免重复展开。
  if (t === "dimension" && props.get("OBJECTID") === "13") {
    appendDistanceLines(ctx.board, props);
    return;
  }
  if (t === "embedded" && props.get("OBJECTID") === "13" && props.has("DIMENSIONLAYER")) {
    ctx.dimensions.push(props);
    return;
  }
  if (t === "region") {
    if (props.get("OBJECTKIND") === "BoardRegion") ctx.stackRegions.push(props);
    if (
      commitAsciiRegion(
        props,
        ctx.netNames,
        ctx.board.regions,
        ctx.state,
        ctx.board.pads,
      )
    ) {
      ctx.stats.regionN++;
    }
    return;
  }
  if (t === "text") {
    const text = emptyText();
    const { ok, layerName } = fillAsciiText(props, text);
    if (ok) {
      ctx.board.texts.push(text);
      ctx.textLayerNames.push(layerName);
      ctx.stats.textCount++;
    } else {
      ctx.stats.skippedEmpty++;
    }
    return;
  }
  commitMeta(type, props, ctx.board, ctx.rulesByKey, ctx.asciiDir);
}

// ASCII 入口与复合文件扫描返回同一板级模型。
export function loadAltiumAsciiBoard(filePath: string): AltiumBoard {
  const absolute = path.resolve(filePath.trim());
  if (!fs.existsSync(absolute)) {
    throw new Error(`文件不存在：${filePath}`);
  }
  const raw = fs.readFileSync(absolute);
  if (!raw.length) {
    throw new Error(`ASCII .PcbDoc 为空：${absolute}`);
  }

  const board = emptyAltiumBoard();
  board.sourcePath = absolute;
  board.copperCount = 2;
  board.notes.push("ASCII 文本格式 .PcbDoc。");
  board.projectParams = loadAltiumProjectParams(absolute);
  const asciiDir = path.dirname(absolute);

  // 原始 Board 属性保留至所有依赖图纸原点的字段完成解析。
  const boardProps: PropMap = new Map();
  const compsByIndex: AltiumComp[] = [];
  const netNames: string[] = [];
  const textLayerNames: string[] = [];
  // 原始走线与输出段分开，避免在不知道铜层数时提前分层。
  const rawTracks: AsciiTrackRaw[] = [];
  const rulesByKey = new Map<string, AltiumRule>();
  const state = { maxMidIdx: -1, hasBottom: false, gridNm: 0 };
  const stats = {
    textCount: 0,
    skippedEmpty: 0,
    trackN: 0,
    padN: 0,
    viaN: 0,
    arcN: 0,
    fillN: 0,
    polyN: 0,
    regionN: 0,
    netN: 0,
  };

  const ctx = {
    dimensions: [] as PropMap[],
    stackRegions: [] as PropMap[],
    shelf: new ProjectShelf(),
    board,
    boardProps,
    compsByIndex,
    netNames,
    textLayerNames,
    rawTracks,
    rulesByKey,
    asciiDir,
    state,
    stats,
  };

  // 先切分记录，再对需要的字段进行字符解码。
  const mark = "|RECORD=";
  // Region / ComponentBody 等行常以裸 `RECORD=` 起头（无前导 `|`）；归一后再扫。
  if (raw.includes("DIMENSIONLAYER=TOPOVERLAY") || raw.includes("DIMENSIONLAYER=BOTTOMOVERLAY")) {
    board.dimensionWidths = new Map();
  }
  const latin = raw
    .toString("latin1")
    .replace(/(^|[\r\n])RECORD=/g, "$1|RECORD=");
  let pos = 0;
  while (pos < latin.length) {
    const recAt = latin.indexOf(mark, pos);
    if (recAt < 0) break;
    const typeStart = recAt + mark.length;
    let typeEnd = typeStart;
    while (
      typeEnd < latin.length &&
      latin[typeEnd] !== "|" &&
      latin[typeEnd] !== "\r" &&
      latin[typeEnd] !== "\n"
    ) {
      typeEnd++;
    }
    let type = latin.slice(typeStart, typeEnd).trim();
    let bodyStart = typeEnd;
    if (bodyStart < latin.length && latin[bodyStart] === "|") bodyStart++;
    const nextRec = latin.indexOf(mark, bodyStart);
    const bodyEnd = nextRec >= 0 ? nextRec : latin.length;
    const body = latin.slice(bodyStart, bodyEnd);
    pos = nextRec >= 0 ? nextRec : latin.length;
    if (!asciiWantType(type)) continue;
    const props = parseAsciiProps(body);
    // 只按显式保存序号关联标注，不能按输出图元的排列顺序查找。
    if (board.dimensionWidths && /^(track|arc)$/i.test(type) && /^\d+$/.test(props.get("INDEXFORSAVE") ?? "")) {
      const key = type.toLowerCase() + props.get("INDEXFORSAVE");
      board.dimensionWidths.set(key, asciiLenMm(props.get("WIDTH") ?? ""));
    }
    // RECORD 类型本身不在 body 中；保留原始大小写无关
    commitRecord(type, props, ctx);
  }

  board.comps = compsByIndex;
  applyPhysicalDesignators(board, boardProps.get("DESIGNATORDISPLAYMODE")?.trim() === "1");
  board.rules = [...rulesByKey.values()];

  parseAltiumStack(boardProps, board.stack, board.notes);
  // 正式层叠优先于原语扫描过程中观察到的层号。
  const copperFromStack = inferAsciiCopper(boardProps);
  if (board.stack.copper.length >= 2) {
    // LAYER*NEXT 已含全部导体（含 Internal Plane 39–54）；勿再用
    // asciiCopperNeed 按逻辑 Mid 抬升，否则垫幽灵层导致 Bottom 错位（见 scan.ts）。
    board.copperCount = board.stack.copper.length;
  } else {
    board.copperCount = asciiCopperNeed(
      copperFromStack,
      state.maxMidIdx,
      state.hasBottom,
    );
  }
  // 文字中的层名依赖最终确定的叠构。
  for (let i = 0; i < board.texts.length; i++) {
    const text = board.texts[i]!;
    const comp =
      text.compIndex >= 0 && text.compIndex < board.comps.length
        ? board.comps[text.compIndex]!
        : null;
    expandAltiumSpecialText(
      text,
      comp,
      altiumLayerDisplayName(text.altiumLayer, boardProps, board.copperCount),
      board.projectParams,
    );
  }
  // 原点换算使用 Board 声明的 AU，不能用显示范围左下角代替。
  fillAltiumSheet(boardProps, board.sheet);
  flushAsciiTracks(
    rawTracks,
    board.copperCount,
    board.segs,
    board.lines,
    board.stack.copper,
    altiumOriginQuant(boardProps, board.sheet.xMm, board.sheet.yMm, state.gridNm),
  );
  // 内电层网络和内缩量依赖同一套物理层映射。
  fillAltiumPlanePullback(boardProps, board);
  fillAltiumPlaneNets(boardProps, board.stack);

  // ASCII Region 的开槽和 Board VX 外框独立保存。
  const outline = boardOutlineFromProps(boardProps);
  if (outline) board.regions.push(outline);

  importStackRegions(board, boardProps, ctx.stackRegions);
  // 焊盘锚点及物理层序在读取全部记录后才可引用。
  for (const row of ctx.dimensions) {
    if (appendCopperDimension(board, row)) continue;
    appendCenterDimension(board, row);
  }
  delete board.dimensionWidths;
  // 挂到铺铜的 KIND=0 Region 为避让后铜岛。
  {
    let attached = 0;
    const free = [];
    for (const region of board.regions) {
      // 已搁置父对象的缓存岛也不能作为自由区域重新进入铜面。
      if (region.kind === 0 && !region.keepout && !region.boardCutout && ctx.shelf.omitted.has(region.polyIndex)) continue;
      if (
        region.polyIndex >= 0 &&
        region.polyIndex < board.polys.length &&
        region.kind === 0 &&
        !region.keepout &&
        !region.boardCutout &&
        region.pts.length >= 3
      ) {
        const parent = board.polys[region.polyIndex]!;
        if (parent.pts.length >= 3 && region.altiumLayer === parent.altiumLayer) {
          parent.islands.push(region);
          attached++;
          continue;
        }
      }
      free.push(region);
    }
    if (free.length !== board.regions.length) {
      board.regions = free;
      board.notes.push(`ASCII Region：合并避让后铜岛 ${attached} 处。`);
    }
  }

  // 圆弧和直线共同决定外框，不让内容包围盒参与已有原点的量化。
  if (applyOutlineSize(board.regions, board.sheet)) {
    board.notes.push(board.sheet.originAu
      ? "板框：尺寸取切割轮廓，原点保留 ORIGIN。"
      : "板框：已用切割轮廓校正 SHEET。");
  } else {
    reconcileAsciiSheet(board, boardProps);
  }

  // 完成图纸定位后，焊盘和过孔才共享最终的工程平移量。
  if (board.sheet.valid) {
    const sx = board.sheet.xMm;
    const sy = board.sheet.yMm;
    const designOrigin = altiumOriginQuant(boardProps, sx, sy, state.gridNm);
    // 阻焊与锡膏继承正式盘心，形状和长宽不改变坐标。
    alignAltiumPadCenters(board.pads, designOrigin);
    // 过孔各层共用同一中心，铜盘、孔与开窗同步定位。
    alignAltiumPadCenters(board.vias, designOrigin);
    // 矩形在完成设计原点定位后再作为独立闪点投影。
    alignAltiumFillCenters(board.fills, designOrigin);
  }

  const version = boardProps.get("VERSION") ?? "";
  if (version) board.notes.push(`ASCII Board 版本：${version}`);
  board.notes.push(
    `ASCII 几何：Track=${stats.trackN} Pad=${stats.padN} Via=${stats.viaN} Arc=${stats.arcN} Fill=${stats.fillN} Poly=${stats.polyN} Region=${stats.regionN} Net=${stats.netN} Text=${stats.textCount} (空串跳过 ${stats.skippedEmpty}) Comp=${board.comps.length} copper=${board.copperCount}。`,
  );
  board.notes.push(
    `ASCII 分流：segs=${board.segs.length} lines=${board.lines.length}。`,
  );
  board.notes.push(
    `ASCII 约束：Rules=${board.rules.length} NetClass=${board.netClasses.length} DiffPair=${board.diffPairs.length}。`,
  );
  // 没有三维模型的板仍可通过二维原语完成导入。
  if (!board.models.length && !board.bodies.length) {
    board.notes.push(
      "ASCII 3D：源文件无 Model/ComponentBody/STEPPATH，Board3D 不会显示 STEP；请用二进制 .PcbDoc。",
    );
  } else if (board.bodies.length && !board.models.length) {
    board.notes.push(
      `ASCII 3D：ComponentBody=${board.bodies.length}，无 Model/STEP 数据（另存常剥离）；Board3D 无实体。`,
    );
  }

  loadAsciiFallbackFonts(board, asciiDir);

  // Region 常夹在 Pads 流中间：PADINDEX 提交时 pads 未齐，扫完再映 compIndex。
  resolveAsciiRegionCompFromPads(board.regions, board.pads);

  if (
    board.texts.length === 0 &&
    boardProps.size === 0 &&
    board.segs.length === 0 &&
    board.pads.length === 0 &&
    board.vias.length === 0
  ) {
    throw new Error(`ASCII .PcbDoc 未解析到有效内容：${absolute}`);
  }
  return board;
}
