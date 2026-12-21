/**
 * ASCII `|RECORD=` `.PcbDoc` 扫描（对齐 V5 AltiumAsciiScan.cpp + Meta）。
 */

import crypto from "node:crypto";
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
import { altiumLayerDisplayName, altiumLayerFromName } from "./layers.js";
import {
  altiumPlotLayerName,
  fillAltiumSheet,
  fillAltiumPlanePullback,
  fillAltiumPlaneNets,
} from "./primScan.js";
import { fillAltiumRuleFromProps } from "./ruleScan.js";
import { parseAltiumStack } from "./stackScan.js";
import {
  applyAltiumTextAnchor,
  applyAltiumTextJustAlignOnly,
  applyPhysicalDesignators,
  strokeLocalInsetDeltaMm,
  expandAltiumSpecialText,
  loadAltiumProjectParams,
  normalizeAltiumFontFamily,
} from "./textUtil.js";
import {
  AltiumFontType,
  AltiumStrokeFont,
  emptyAltiumBoard,
  type AltiumBoard,
  type AltiumBody,
  type AltiumEmbeddedFont,
  type AltiumComp,
  type AltiumDiffPair,
  type AltiumModel,
  type AltiumNetClass,
  type AltiumRule,
  type AltiumText,
} from "./types.js";
import { altiumOriginQuant, quantizeFlashXyAltiumF32, type PropMap } from "./util.js";

function parseAsciiStrokeFont(token: string): AltiumStrokeFont {
  const t = token.trim().toUpperCase();
  if (t === "SANSSERIF" || t === "SANS-SERIF" || t === "SANS") {
    return AltiumStrokeFont.SansSerif;
  }
  if (t === "SERIF") return AltiumStrokeFont.Serif;
  return AltiumStrokeFont.Default;
}

function fromWideCsv(wide: string): string {
  if (!wide.trim()) return "";
  let out = "";
  for (const code of wide.split(",")) {
    const cp = Number.parseInt(code.trim(), 10);
    if (Number.isFinite(cp) && cp > 0) out += String.fromCharCode(cp);
  }
  return out;
}

/** ASCII 无 EmbeddedFonts6：从 HQPCB_FONT_DIR / 板旁 fonts_extracted 灌入 project_font。 */
function loadAsciiFallbackFonts(
  board: AltiumBoard,
  asciiDir: string,
): void {
  if (board.embeddedFonts.length) return;
  const dirs: string[] = [];
  for (const key of ["HQPCB_FONT_DIR", "HQPCB_FONTS_DIR"] as const) {
    const v = process.env[key];
    if (v?.trim()) dirs.push(v.trim());
  }
  dirs.push(path.join(asciiDir, "fonts_extracted"));
  dirs.push(path.join(asciiDir, "fonts"));
  const seenSha = new Set<string>();
  const fonts: AltiumEmbeddedFont[] = [];
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/\.(ttf|otf)$/i.test(name)) continue;
      // 跳过重复 stem 变体（Arial_Regular.ttf 与 Arial.ttf）
      if (/_(Regular|Bold)_.+\.(ttf|otf)$/i.test(name)) continue;
      const full = path.join(dir, name);
      let data: Buffer;
      try {
        data = fs.readFileSync(full);
      } catch {
        continue;
      }
      if (data.length < 16) continue;
      const sha = crypto.createHash("sha256").update(data).digest("hex");
      if (seenSha.has(sha)) continue;
      seenSha.add(sha);
      const stem = name.replace(/\.(ttf|otf)$/i, "").replace(/_/g, " ");
      const bold = /\bbold\b/i.test(stem);
      const italic = /\b(italic|oblique)\b/i.test(stem);
      let family = stem
        .replace(/\s+(Regular|Bold|Italic|Oblique|Bold Italic)$/i, "")
        .trim();
      if (!family) family = stem;
      fonts.push({
        displayName: stem,
        familyName: family,
        styleName: bold ? (italic ? "Bold Italic" : "Bold") : italic ? "Italic" : "Regular",
        format: /\.otf$/i.test(name) ? "otf" : "ttf",
        faceIndex: 0,
        weight: bold ? 700 : 400,
        italic: italic ? 1 : 0,
        contentSha256: sha,
        data,
      });
    }
    if (fonts.length) break;
  }
  if (!fonts.length) return;
  board.embeddedFonts.push(...fonts);
  board.notes.push(
    `ASCII 字体：自磁盘灌入 project_font ${fonts.length} 面（${fonts.map((f) => f.displayName).join(", ")}）。`,
  );
}

function emptyText(): AltiumText {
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
    fmt: {
      fontType: AltiumFontType.Stroke,
      strokeFont: AltiumStrokeFont.Default,
      strokeWidthMm: 0,
      bold: false,
      italic: false,
    },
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

function fillAsciiText(
  props: PropMap,
  text: AltiumText,
): { ok: boolean; layerName: string } {
  const layer = props.get("LAYER") ?? "";
  text.altiumLayer = altiumLayerFromName(layer);
  if (text.altiumLayer <= 0) text.altiumLayer = 33;
  text.xMm = asciiLenMm(props.get("X") ?? "");
  text.yMm = asciiLenMm(props.get("Y") ?? "");
  const storedXMm = text.xMm;
  const storedYMm = text.yMm;
  text.heightMm = asciiLenMm(props.get("HEIGHT") ?? "");
  if (text.heightMm <= 0) text.heightMm = 1;
  text.angleDeg = Number.parseFloat((props.get("ROTATION") ?? "").trim() || "0");
  text.mirrored = asciiBool(props.get("MIRROR") ?? "");
  text.isDesignator = asciiBool(props.get("DESIGNATOR") ?? "");
  text.isComment = asciiBool(props.get("COMMENT") ?? "");
  text.inverted = asciiBool(props.get("INVERTED") ?? "");
  text.invertedRect = asciiBool(props.get("USEINVERTEDRECTANGLE") ?? "");
  // ASCII MULTILINE=TRUE ↔ Texts6 isFrame（多板核对 0 误报）。无 Frame 时
  // INVRECT/X1X2 常是墨区 AABB，不能当文本框（AD046 LimeSDR-QPCIe / 旋转框字）。
  const isFrame = asciiBool(props.get("MULTILINE") ?? "");
  text.boxWidthMm = 0;
  text.boxHeightMm = 0;
  if (isFrame || text.invertedRect) {
    text.boxWidthMm = asciiLenMm(props.get("INVRECTWIDTH") ?? "");
    text.boxHeightMm = asciiLenMm(props.get("INVRECTHEIGHT") ?? "");
    if (text.boxWidthMm <= 1e-9) {
      const x1 = asciiLenMm(props.get("X1") ?? "");
      const x2 = asciiLenMm(props.get("X2") ?? "");
      const y1 = asciiLenMm(props.get("Y1") ?? "");
      const y2 = asciiLenMm(props.get("Y2") ?? "");
      text.boxWidthMm = Math.abs(x2 - x1);
      text.boxHeightMm = Math.abs(y2 - y1);
    }
  }
  if (text.invertedRect) text.inverted = true;

  const useTt = asciiBool(props.get("USETTFONTS") ?? "");
  const textKind = Number.parseInt((props.get("TEXTKIND") ?? "").trim() || "0", 10);
  const barcodeKind = Number.parseInt(
    (props.get("BARCODEKIND") ?? "").trim() || "0",
    10,
  );
  if (textKind === AltiumFontType.Barcode) {
    text.fmt.fontType = AltiumFontType.Barcode;
  } else if (useTt || textKind === AltiumFontType.TrueType) {
    text.fmt.fontType = AltiumFontType.TrueType;
  } else {
    text.fmt.fontType = AltiumFontType.Stroke;
  }
  text.fmt.strokeFont = parseAsciiStrokeFont(props.get("FONT") ?? "");
  // 笔宽在 STROKEWIDTH（AD 导出）；偶见 WIDTH。勿只读 WIDTH→笔宽 0→丝印大 XOR。
  text.fmt.strokeWidthMm = asciiLenMm(
    props.get("STROKEWIDTH") ?? props.get("WIDTH") ?? "",
  );
  text.fmt.bold = asciiBool(props.get("BOLD") ?? "");
  text.fmt.italic = asciiBool(props.get("ITALIC") ?? "");

  const fontName = (props.get("FONTNAME") ?? "").trim();
  if (text.fmt.fontType === AltiumFontType.TrueType) {
    text.fontFamily = fontName;
  } else if (text.fmt.fontType === AltiumFontType.Barcode) {
    text.barcode.present = true;
    text.barcode.kind = barcodeKind;
    text.barcode.fullWMm = asciiLenMm(props.get("BARCODEFULLWIDTH") ?? "");
    text.barcode.fullHMm = asciiLenMm(props.get("BARCODEFULLHEIGHT") ?? "");
    text.barcode.marginXMm = asciiLenMm(props.get("BARCODEXMARGIN") ?? "");
    text.barcode.marginYMm = asciiLenMm(props.get("BARCODEYMARGIN") ?? "");
    text.barcode.minWMm = asciiLenMm(props.get("BARCODEMINWIDTH") ?? "");
    text.barcode.renderMode = Number.parseInt(
      (props.get("BARCODERENDERMODE") ?? "").trim() || "0",
      10,
    );
    text.barcode.inverted = asciiBool(props.get("BARCODEINVERTED") ?? "");
    text.barcode.showText =
      !props.has("BARCODESHOWTEXT") ||
      asciiBool(props.get("BARCODESHOWTEXT") ?? "");
    text.barcode.fontName = (props.get("BARCODEFONTNAME") ?? "").trim();
    text.fontFamily = text.barcode.fontName;
  }
  normalizeAltiumFontFamily(text);

  // 优先 WIDESTRING：TEXT 常为 UTF-8 被按 latin1 读入（AD001「Testing – Neil」→ mojibake）。
  const wideBody = fromWideCsv(props.get("WIDESTRING") ?? "");
  let body = wideBody || props.get("TEXT") || "";
  body = body.replace(/\r\n/g, "\n");
  text.text = body;

  const comp = (props.get("COMPONENT") ?? "").trim();
  if (comp) {
    const idx = Number.parseInt(comp, 10);
    // COMPONENT = INDEXFORSAVE（与二进制一致），勿再 -1。
    text.compIndex = Number.isFinite(idx) && idx >= 0 ? idx : -1;
  }

  text.textAlign = "left";
  text.textBaseline = "bottom";
  // TEXTJUSTIFY 常缺；TTFINVERTEDTEXTJUSTIFY 在非反白 TrueType/Stroke 仍带 justCode
  // （AD001 SW1=2、脚位「1」=6），对齐二进制 Texts6 body[132]。
  let justCode = Number.parseInt(
    (props.get("TEXTJUSTIFY") ?? "").trim() || "0",
    10,
  );
  if (justCode < 1 || justCode > 9) {
    justCode = Number.parseInt(
      (props.get("TTFINVERTEDTEXTJUSTIFY") ?? "").trim() || "0",
      10,
    );
  }
  // 与二进制一致：默认不信任 justCode（位号 Stroke just=5/6 仍左下）。
  // TrueType 仅真框（MULTILINE/isFrame 或反白）非默认码；Stroke justCode=6 特例。
  let justValid = false;
  if (
    (isFrame || text.invertedRect) &&
    text.fmt.fontType === AltiumFontType.TrueType &&
    justCode >= 1 &&
    justCode <= 9 &&
    justCode !== 3
  ) {
    justValid = true;
  }
  let strokeJc6InsetAfterAnchor = 0;
  const justCodeRaw = justCode;
  // Stroke justCode=6：小框脚位「1」先内缩 (sw,sw) 再左下；大框先 bottom_center 再内缩。
  if (
    justCode === 6 &&
    text.fmt.fontType === AltiumFontType.Stroke &&
    text.fmt.strokeWidthMm > 0
  ) {
    const sw = text.fmt.strokeWidthMm;
    const smallPinBox = (text.boxWidthMm || 0) <= 2 * text.heightMm + 1e-6;
    if (smallPinBox) {
      const d = strokeLocalInsetDeltaMm(text.angleDeg, sw, text.mirrored);
      text.xMm += d.dx;
      text.yMm += d.dy;
      justCode = 3;
      justValid = false;
    } else {
      justValid = true;
      strokeJc6InsetAfterAnchor = sw;
    }
  }
  let boxW = text.boxWidthMm;
  if (text.inverted || text.invertedRect) {
    // 金标阴文矩形是外框 INVRECT（AD049 CAM 2 / AD022 LED 1），
    // INVERTEDTTTEXTBORDER 是框内边距，不能从 just 锚点框宽里扣掉。
    boxW = text.boxWidthMm;
  } else if (boxW <= 1e-9) {
    // 非反白框：INVRECT* / X1X2 已写入 boxWidthMm；锚点仍要用框宽。
    boxW = text.boxWidthMm;
  }
  // 真框：Altium 写出 JUSTIFICATIONCENETER* 即金标锚点（AD073 OSC Tune）。
  // 无框位号（AD001 P2）即使带该字段仍以 X/Y 为落点，金标与存储点一致。
  const hasJc =
    (isFrame || text.invertedRect) &&
    props.has("JUSTIFICATIONCENETERX") &&
    props.has("JUSTIFICATIONCENETERY");
  const jcX = hasJc ? asciiLenMm(props.get("JUSTIFICATIONCENETERX") ?? "") : 0;
  const jcY = hasJc ? asciiLenMm(props.get("JUSTIFICATIONCENETERY") ?? "") : 0;
  // JC≠X/Y：存储点仍是框角，金标落在 JustificationCenter（AD073 OSC Tune）。
  // JC≡X/Y：该字段未给出新落点，仍走原 just/内缩（AD001 SW1 / 脚位「1」）。
  const jcMoved =
    hasJc &&
    (Math.abs(jcX - storedXMm) > 1e-6 || Math.abs(jcY - storedYMm) > 1e-6);
  if (jcMoved) {
    text.xMm = jcX;
    text.yMm = jcY;
    applyAltiumTextJustAlignOnly(text, justCodeRaw);
  } else {
    applyAltiumTextAnchor(text, justCode, justValid, boxW);
  }
  if (strokeJc6InsetAfterAnchor > 0) {
    const d = strokeLocalInsetDeltaMm(
      text.angleDeg,
      strokeJc6InsetAfterAnchor,
      text.mirrored,
      !jcMoved,
    );
    text.xMm += d.dx;
    text.yMm += d.dy;
  }
  // Stroke Default + isFrame(MULTILINE) + 单行左下：与二进制 Texts6 body[230] 一致内缩。
  // 旋转框 AABB 的 X1/Y1 不等于锚点，旧 boxCorner 门控会漏掉 AD046 90° 框字。
  // 镜像内缩：local X 取反再旋转（与 mirrorX 绘制一致）。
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
  return { ok: !!text.text.trim(), layerName: layer };
}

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
  if (board.sheet.valid && showSheet && sheetCoversContent) return;
  const kMarginMm = 2;
  board.sheet.xMm = box.minX - kMarginMm;
  board.sheet.yMm = box.minY - kMarginMm;
  board.sheet.widthMm = box.maxX - box.minX + 2 * kMarginMm;
  board.sheet.heightMm = box.maxY - box.minY + 2 * kMarginMm;
  board.sheet.valid = true;
  board.notes.push(
    "板框：已用几何包围盒校正 SHEET（原图纸与板分离或未显示）。",
  );
}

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
  if (t === "class") {
    const kind = Number.parseInt((props.get("KIND") ?? "-1").trim() || "-1", 10);
    const superClass = asciiBool(props.get("SUPERCLASS") ?? "");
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
  if (t === "componentbody") {
    const body: AltiumBody = {
      name: (props.get("NAME") ?? "").trim() || (props.get("IDENTIFIER") ?? "").trim(),
      altiumLayer: 57,
      compIndex: -1,
      pts: [],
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

function commitRecord(
  type: string,
  props: PropMap,
  ctx: {
    board: AltiumBoard;
    boardProps: PropMap;
    compsByIndex: AltiumComp[];
    netNames: string[];
    textLayerNames: string[];
    rawTracks: AsciiTrackRaw[];
    rulesByKey: Map<string, AltiumRule>;
    asciiDir: string;
    state: { maxMidIdx: number; hasBottom: boolean };
    stats: Record<string, number>;
  },
): void {
  const t = type.toLowerCase();
  if (t === "board") {
    for (const [k, v] of props) ctx.boardProps.set(k.toUpperCase(), v);
    return;
  }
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
  if (t === "component") {
    // 另存 ASCII 常无 SOURCEDESIGNATOR/DESIGNATOR/NAME（AD024/009/028）；
    // writeComponents 跳过空 refdes → 无 component_pin → Mask/Paste/Cu 千级 file1_only。
    // 与二进制 scan 一致：NAME 回退后再 U{n}，保证器件与焊盘索引可写出。
    let refdes = (props.get("SOURCEDESIGNATOR") ?? "").trim();
    if (refdes === "*") refdes = "";
    if (!refdes) refdes = (props.get("DESIGNATOR") ?? "").trim();
    if (refdes === "*") refdes = "";
    if (!refdes) refdes = (props.get("NAME") ?? "").trim();
    if (refdes === "*") refdes = "";
    const idx = asciiSaveIndex(props, ctx.compsByIndex.length);
    if (!refdes) refdes = `U${idx + 1}`;
    const comp: AltiumComp = {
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
  if (t === "track") {
    if (commitAsciiTrack(props, ctx.netNames, ctx.rawTracks, ctx.state)) {
      ctx.stats.trackN++;
    }
    return;
  }
  if (t === "pad") {
    if (commitAsciiPad(props, ctx.netNames, ctx.board.pads, ctx.state)) {
      ctx.stats.padN++;
    }
    return;
  }
  if (t === "via") {
    if (commitAsciiVia(props, ctx.netNames, ctx.board.vias)) ctx.stats.viaN++;
    return;
  }
  if (t === "arc") {
    if (commitAsciiArc(props, ctx.netNames, ctx.board.arcs)) ctx.stats.arcN++;
    return;
  }
  if (t === "fill") {
    if (commitAsciiFill(props, ctx.netNames, ctx.board.fills)) ctx.stats.fillN++;
    return;
  }
  if (t === "polygon") {
    if (commitAsciiPolygon(props, ctx.netNames, ctx.board.polys, ctx.state)) {
      ctx.stats.polyN++;
    }
    return;
  }
  if (t === "region") {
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

  const boardProps: PropMap = new Map();
  const compsByIndex: AltiumComp[] = [];
  const netNames: string[] = [];
  const textLayerNames: string[] = [];
  const rawTracks: AsciiTrackRaw[] = [];
  const rulesByKey = new Map<string, AltiumRule>();
  const state = { maxMidIdx: -1, hasBottom: false };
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

  const mark = "|RECORD=";
  // Region / ComponentBody 等行常以裸 `RECORD=` 起头（无前导 `|`）；归一后再扫。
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
    // RECORD 类型本身不在 body 中；保留原始大小写无关
    commitRecord(type, props, ctx);
  }

  board.comps = compsByIndex;
  applyPhysicalDesignators(board);
  board.rules = [...rulesByKey.values()];

  parseAltiumStack(boardProps, board.stack, board.notes);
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
  fillAltiumSheet(boardProps, board.sheet);
  flushAsciiTracks(
    rawTracks,
    board.copperCount,
    board.segs,
    board.lines,
    board.stack.copper,
    altiumOriginQuant(boardProps, board.sheet.xMm, board.sheet.yMm),
  );
  fillAltiumPlanePullback(boardProps, board);
  fillAltiumPlaneNets(boardProps, board.stack);

  // 外框：ASCII 挖槽 Region 常在，但最大环偶缺 → 用 Board VX 补外轮廓。
  {
    const outline = boardOutlineFromProps(boardProps);
    if (outline) {
      const outlineArea = (() => {
        let minX = outline.pts[0]!.xMm;
        let maxX = minX;
        let minY = outline.pts[0]!.yMm;
        let maxY = minY;
        for (const p of outline.pts) {
          minX = Math.min(minX, p.xMm);
          maxX = Math.max(maxX, p.xMm);
          minY = Math.min(minY, p.yMm);
          maxY = Math.max(maxY, p.yMm);
        }
        return Math.max(0, (maxX - minX) * (maxY - minY));
      })();
      let maxCutArea = 0;
      for (const r of board.regions) {
        if (!r.boardCutout || r.pts.length < 3) continue;
        let minX = r.pts[0]!.xMm;
        let maxX = minX;
        let minY = r.pts[0]!.yMm;
        let maxY = minY;
        for (const p of r.pts) {
          minX = Math.min(minX, p.xMm);
          maxX = Math.max(maxX, p.xMm);
          minY = Math.min(minY, p.yMm);
          maxY = Math.max(maxY, p.yMm);
        }
        maxCutArea = Math.max(maxCutArea, (maxX - minX) * (maxY - minY));
      }
      if (maxCutArea < outlineArea * 0.5) {
        board.regions.push(outline);
        board.notes.push(
          `ASCII 板框：自 Board VX 合成外框 boardCutout（${outline.pts.length} 点；已有挖槽 ${board.regions.filter((r) => r.boardCutout).length - 1}）。`,
        );
      } else {
        let maxCut = null as (typeof board.regions)[number] | null;
        let best = 0;
        for (const r of board.regions) {
          if (!r.boardCutout || r.pts.length < 3) continue;
          let minX = r.pts[0]!.xMm;
          let maxX = minX;
          let minY = r.pts[0]!.yMm;
          let maxY = minY;
          for (const p of r.pts) {
            minX = Math.min(minX, p.xMm);
            maxX = Math.max(maxX, p.xMm);
            minY = Math.min(minY, p.yMm);
            maxY = Math.max(maxY, p.yMm);
          }
          const area = Math.max(0, (maxX - minX) * (maxY - minY));
          if (area > best) {
            best = area;
            maxCut = r;
          }
        }
        if (maxCut) {
          maxCut.pts = outline.pts;
          maxCut.holes = [];
          maxCut.name = "BoardOutline";
          board.notes.push(
            `ASCII 板框：Profile 用 Board VX 外框（${outline.pts.length} 点）。`,
          );
        }
      }
    }
  }

  // 挂到铺铜的 KIND=0 Region 为避让后铜岛。
  {
    let attached = 0;
    const free = [];
    for (const region of board.regions) {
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
    if (attached > 0) {
      board.regions = free;
      board.notes.push(`ASCII Region：合并避让后铜岛 ${attached} 处。`);
    }
  }

  // 板框尺寸：优先 cutout；原点保留 ORIGIN。
  {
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
          ? "板框：尺寸用 Board VX/Region；原点用 ORIGIN（Gerber）。"
          : "板框：已用 Board VX/Region 切割轮廓校正 SHEET。",
      );
    } else {
      reconcileAsciiSheet(board, boardProps);
    }
  }

  if (board.sheet.valid) {
    const sx = board.sheet.xMm;
    const sy = board.sheet.yMm;
    for (const pad of board.pads) {
      const square = Math.abs(pad.sizeXMm - pad.sizeYMm) <= 1e-3;
      const q = quantizeFlashXyAltiumF32(
        pad.xMm,
        pad.yMm,
        sx,
        sy,
        square ? "squareDiv" : "rectMul",
      );
      pad.xMmMask = q.xMm;
      pad.yMmMask = q.yMm;
    }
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
