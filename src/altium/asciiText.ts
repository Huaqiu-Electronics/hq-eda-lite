/** ASCII 文本和所用字面。保留源坐标，仅对声明的文本框执行框锚点变换。 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { asciiBool, asciiLenAu, asciiLenMm } from "./asciiFields.js";
import { altiumLayerFromName } from "./layers.js";
import { applyAltiumTextAnchor, applyAltiumTextJustAlignOnly, applyAutoKnockout, insetTextFrame, setFreeTextInkSize, strokeLocalInsetDeltaMm,
  hasAltiumParameter, normalizeAltiumFontFamily, keepAltiumImportedText } from "./textUtil.js";
import { AltiumFontType, AltiumStrokeFont, type AltiumBoard, type AltiumEmbeddedFont,
  type AltiumText } from "./types.js";
import { altiumPlotMmFromAu, auToMmRaw, type PropMap } from "./util.js";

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
export function loadAsciiFallbackFonts(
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

export function emptyText(): AltiumText {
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

/** ASCII 记录在扫描时按 Latin1 分隔。只对能逐字节往返的字体字段做 UTF-8 解码。 */
function asciiFontName(value = "") {
  const bytes = Buffer.from(value, "latin1");
  if (bytes.toString("latin1") !== value) return value.trim();
  const decoded = bytes.toString("utf8");
  return (Buffer.from(decoded, "utf8").equals(bytes) ? decoded : value).trim();
}

export function fillAsciiText(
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
  // 缺字段才取默认字高，显式零高的位号仍参与器件属性解析。
  if (!props.has("HEIGHT") || text.heightMm < 0) text.heightMm = 1;
  text.angleDeg = Number.parseFloat((props.get("ROTATION") ?? "").trim() || "0");
  text.mirrored = asciiBool(props.get("MIRROR") ?? "");
  text.isDesignator = asciiBool(props.get("DESIGNATOR") ?? "");
  text.isComment = asciiBool(props.get("COMMENT") ?? "");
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
  // 普通笔画不读取 TrueType 的反白缓存。正式文本框仍由 MULTILINE 控制。
  const ttf = text.fmt.fontType === AltiumFontType.TrueType;
  text.inverted = ttf && asciiBool(props.get("INVERTED") ?? "");
  text.invertedRect = ttf && asciiBool(props.get("USEINVERTEDRECTANGLE") ?? "");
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

  text.fmt.strokeFont = parseAsciiStrokeFont(props.get("FONT") ?? "");
  // 笔宽在 STROKEWIDTH（AD 导出）；偶见 WIDTH。勿只读 WIDTH→笔宽 0→丝印大 XOR。
  text.fmt.strokeWidthMm = asciiLenMm(
    props.get("STROKEWIDTH") ?? props.get("WIDTH") ?? "",
  );
  text.fmt.bold = asciiBool(props.get("BOLD") ?? "");
  text.fmt.italic = asciiBool(props.get("ITALIC") ?? "");

  const fontName = asciiFontName(props.get("FONTNAME"));
  if (text.fmt.fontType === AltiumFontType.TrueType) {
    text.fontFamily = fontName;
  } else if (text.fmt.fontType === AltiumFontType.Barcode) {
    text.barcode.present = true;
    text.barcode.kind = barcodeKind;
    text.barcode.fullWMm = asciiLenMm(props.get("BARCODEFULLWIDTH") ?? "");
    text.barcode.fullHMm = asciiLenMm(props.get("BARCODEFULLHEIGHT") ?? "");
    text.barcode.marginXMm = asciiLenMm(props.get("BARCODEXMARGIN") ?? "");
    text.barcode.marginYMm = asciiLenMm(props.get("BARCODEYMARGIN") ?? "");
    text.barcode.minWMm = auToMmRaw(asciiLenAu(props.get("BARCODEMINWIDTH") ?? ""));
    text.barcode.renderMode = Number.parseInt(
      (props.get("BARCODERENDERMODE") ?? "").trim() || "0",
      10,
    );
    text.barcode.inverted = asciiBool(props.get("BARCODEINVERTED") ?? "");
    text.barcode.showText =
      !props.has("BARCODESHOWTEXT") ||
      asciiBool(props.get("BARCODESHOWTEXT") ?? "");
    text.barcode.fontName = asciiFontName(props.get("BARCODEFONTNAME"));
    text.fontFamily = text.barcode.fontName;
  }
  normalizeAltiumFontFamily(text);

  // 优先 WIDESTRING：TEXT 常为 UTF-8 被按 latin1 读入（AD001「Testing – Neil」→ mojibake）。
  const wideBody = fromWideCsv(props.get("WIDESTRING") ?? "");
  let body = wideBody || props.get("TEXT") || "";
  // 正式段落和 TrueType 保持换行。单行笔画字的独立墨区包含控制字符的字格，
  // 保留原字符供字库处理。CRLF 仍作为一个换行，不能拆成两个码位。
  body = body.replace(/\r\n/g, "\n");
  const inlineStroke = !isFrame && text.fmt.fontType === AltiumFontType.Stroke &&
    !body.includes("\n") && asciiLenAu(props.get("INVRECTWIDTH") ?? "") > 0 &&
    asciiLenAu(props.get("INVRECTHEIGHT") ?? "") > 0;
  if (!inlineStroke) body = body.replace(/\r/g, "\n");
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
  // MULTILINE 表示文本框，即使内容只有一行也按框对齐。字形内距留给光绘。
  const defaultFrame = isFrame && !text.inverted && !text.invertedRect &&
    text.fmt.fontType === AltiumFontType.Stroke && text.fmt.strokeFont === AltiumStrokeFont.Default;
  let justValid = defaultFrame;
  if (
    (isFrame || text.invertedRect) &&
    text.fmt.fontType === AltiumFontType.TrueType &&
    justCode >= 1 &&
    justCode <= 9 &&
    justCode !== 3
  ) {
    justValid = true;
  }
  // 只认 MULTILINE 和反白矩形标志，不能由字高和缓存宽度推断框。
  const stroke = text.fmt.fontType === AltiumFontType.Stroke;
  const strokeJc6InsetAfterAnchor = (isFrame || text.invertedRect) &&
    !defaultFrame && stroke && justCode === 6 ? text.fmt.strokeWidthMm : 0;
  // 正片排版框与字号按源 AU 一次换算。缺少显式尺寸时仍使用两角恢复出的框。
  const strokeFrame = isFrame && !text.invertedRect && !text.inverted && text.fmt.fontType === AltiumFontType.Stroke;
  if (strokeFrame || (isFrame && !text.invertedRect && !text.inverted && text.fmt.fontType === AltiumFontType.TrueType)) {
    if (strokeFrame) text.fmt.strokeWidthMm = auToMmRaw(asciiLenAu(props.get("STROKEWIDTH") || props.get("WIDTH") || ""));
    const size = asciiLenAu(props.get("HEIGHT") ?? "");
    const w = asciiLenAu(props.get("INVRECTWIDTH") ?? "");
    const h = asciiLenAu(props.get("INVRECTHEIGHT") ?? "");
    if (size > 0) text.heightMm = auToMmRaw(size);
    if (w > 0) text.boxWidthMm = auToMmRaw(w);
    if (h > 0) text.boxHeightMm = auToMmRaw(h);
  }
  const boxW = text.boxWidthMm;
  // 无框居中 TrueType 的 X/Y 受存档时的字形网格影响。高级捕捉保存的两轴中心独立于该网格。
  const centeredTtf = !isFrame && !text.inverted && !text.invertedRect && (justCode === 5 || justCode === 6) &&
    text.fmt.fontType === AltiumFontType.TrueType && asciiBool(props.get("ADVANCESNAPPING") ?? "");
  const hasAxes =
    !!props.get("JUSTIFICATIONCENETERX")?.trim() && !!props.get("JUSTIFICATIONCENETERY")?.trim();
  // 左下捕捉点和字号基线独立。边距或联合对象会改变矩形的含义。
  const lengthAu = (key: string) => asciiLenAu(props.get(key) ?? "");
  // 与 Texts6 一致，先保留自由文字的落笔点、字号和显式对齐点。
  const free = !isFrame && !text.inverted && !text.invertedRect;
  const freeTtf = free && text.fmt.fontType === AltiumFontType.TrueType;
  if (freeTtf || (free && stroke)) {
    text.xMm = auToMmRaw(lengthAu("X"));
    text.yMm = auToMmRaw(lengthAu("Y"));
    const height = lengthAu("HEIGHT");
    if (height > 0) text.heightMm = auToMmRaw(height);
  }
  const inkAnchor = hasAxes && !isFrame && justCode === 3 &&
    asciiBool(props.get("ADVANCESNAPPING") ?? "") &&
    asciiLenMm(props.get("TEXTBORDERMARGIN") ?? "0mil") === 0 &&
    setFreeTextInkSize(text, auToMmRaw(lengthAu("INVRECTWIDTH")), auToMmRaw(lengthAu("INVRECTHEIGHT")),
      Number(props.get("UNIONINDEX") ?? 0) !== 0);
  // 与 Texts6 一致，显式中心独立于局部墨区。保留字号和宽高的 AU 精度。
  if (inkAnchor && lengthAu("HEIGHT") > 0) text.heightMm = auToMmRaw(lengthAu("HEIGHT"));
  // 未捕捉的基线没有独立的中心坐标。尺寸只用于复核设备网格，不影响定位。
  if (freeTtf && !text.fmt.bold && !text.fmt.italic && justCode === 5 &&
      props.has("ADVANCESNAPPING") && !centeredTtf && lengthAu("TEXTBORDERMARGIN") === 0 &&
      Number(props.get("UNIONINDEX") ?? 0) === 0) {
    setFreeTextInkSize(text, auToMmRaw(lengthAu("INVRECTWIDTH")), auToMmRaw(lengthAu("INVRECTHEIGHT")), false);
  }
  if (centeredTtf && justCode === 5 && hasAxes && lengthAu("TEXTBORDERMARGIN") === 0 && Number(props.get("UNIONINDEX") ?? 0) === 0) {
    const widthMm = auToMmRaw(lengthAu("INVRECTWIDTH"));
    const heightMm = auToMmRaw(lengthAu("INVRECTHEIGHT"));
    const size = auToMmRaw(lengthAu("HEIGHT"));
    if (widthMm > 0 && heightMm > 0 && size > 0) {
      text.inkSize = { widthMm, heightMm };
      text.heightMm = size;
    }
  }
  // 工程参数的左侧捕捉点是局部墨区的外角。字号、笔宽和锚点都保留源 AU。
  const variableStroke = free && stroke && hasAltiumParameter(text.text);
  const snapStroke = variableStroke && text.compIndex < 0 && (justCode === 1 || justCode === 3) &&
    hasAxes && asciiBool(props.get("ADVANCESNAPPING") ?? "");
  if (snapStroke) text.fmt.strokeWidthMm = auToMmRaw(asciiLenAu(props.get("STROKEWIDTH") || props.get("WIDTH") || ""));
  const hasJc = hasAxes && (isFrame || text.invertedRect || centeredTtf || inkAnchor || snapStroke);
  const anchorMm = (key: string) => freeTtf || snapStroke ? auToMmRaw(lengthAu(key)) : asciiLenMm(props.get(key) ?? "");
  const jcX = hasJc ? anchorMm("JUSTIFICATIONCENETERX") : 0;
  const jcY = hasJc ? anchorMm("JUSTIFICATIONCENETERY") : 0;
  // 只有框角需要判定是否另有落点。无框时，即使两坐标相等，中心对齐方式仍然有效。
  const jcMoved =
    hasJc &&
    (Math.abs(jcX - storedXMm) > 1e-6 || Math.abs(jcY - storedYMm) > 1e-6);
  // 反白框没有独立对齐点时，先按 X45 定位实心区域的角点。
  if (!jcMoved && isFrame && text.invertedRect && text.fmt.fontType === AltiumFontType.TrueType) {
    text.xMm = altiumPlotMmFromAu(lengthAu("X"));
    text.yMm = altiumPlotMmFromAu(lengthAu("Y"));
  }
  const border = props.get("INVERTEDTTTEXTBORDER");
  // 默认内距模式按框内净宽排版。固定框不消费遗留的反白描边。
  const spacing = props.get("BORDERSPACETYPE")?.trim() || "0";
  if (isFrame && text.invertedRect && spacing === "0" && border?.trim() && asciiLenMm(border) >= 0) {
    text.wrapInvertedText = true;
    text.fmt.strokeWidthMm = 2 * asciiLenMm(border);
  }
  // 只有反白自由字没有独立锚点时才按边距包围实际墨迹，保留显式的零边距。
  if (!isFrame && !jcMoved && text.invertedRect && justCode === 5 &&
      text.fmt.fontType === AltiumFontType.TrueType && border?.trim() && asciiLenMm(border) >= 0) {
    applyAutoKnockout(text, asciiLenMm(border));
  } else if (!isFrame && text.invertedRect && (hasAxes ? justCode === 3 : justCode !== 5) &&
      text.fmt.fontType === AltiumFontType.TrueType) {
    // 与 Texts6 保持相同的整数源精度。缺尺寸时保留按两角计算的框。
    const raw = (key: string) => auToMmRaw(lengthAu(key));
    text.xMm = raw("X");
    text.yMm = raw("Y");
    // 无独立框角时以源基线为锚，保持坐标 (0,0) 与缺省的区别。
    text.boxOrigin = hasJc
      ? { xMm: raw("JUSTIFICATIONCENETERX"), yMm: raw("JUSTIFICATIONCENETERY") }
      : { xMm: text.xMm, yMm: text.yMm };
    if (text.boxOrigin.xMm === text.xMm && text.boxOrigin.yMm === text.yMm) {
      text.fmt.strokeWidthMm = Math.max(0, raw("INVERTEDTTTEXTBORDER"));
    }
    if (lengthAu("HEIGHT") > 0) text.heightMm = raw("HEIGHT");
    if (lengthAu("INVRECTWIDTH") > 0 && lengthAu("INVRECTHEIGHT") > 0) {
      text.boxWidthMm = raw("INVRECTWIDTH");
      text.boxHeightMm = raw("INVRECTHEIGHT");
    }
    text.textBaseline = "baseline";
  } else if (inkAnchor || snapStroke || jcMoved || (hasJc && centeredTtf)) {
    text.xMm = jcX;
    text.yMm = jcY;
    applyAltiumTextJustAlignOnly(text, justCode);
  } else {
    applyAltiumTextAnchor(text, justCode, justValid, boxW);
    if (variableStroke) text.textBaseline = "baseline";
  }
  // 自由字底中捕捉点只使用显式正字边距，反白描边不是正字的边距。
  if (centeredTtf && hasAxes && justCode === 6 && spacing === "0") {
    insetTextFrame(text, auToMmRaw(lengthAu("TEXTBORDERMARGIN")));
  }
  if (isFrame && spacing === "0") {
    const inset = props.get("TEXTBORDERMARGIN") ?? border ?? "";
    insetTextFrame(text, strokeFrame ? auToMmRaw(asciiLenAu(inset)) : asciiLenMm(inset));
  }
  if (strokeJc6InsetAfterAnchor > 0 && (text.inverted || text.invertedRect || !/\n[\s\S]/.test(text.text))) {
    const d = strokeLocalInsetDeltaMm(
      text.angleDeg,
      strokeJc6InsetAfterAnchor,
      text.mirrored,
      !jcMoved,
    );
    text.xMm += d.dx;
    text.yMm += d.dy;
  }
  // 条码 X/Y 已是局部原点。高级捕捉中心只控制编辑时的手柄。
  if (text.fmt.fontType === AltiumFontType.Barcode) {
    text.xMm = storedXMm;
    text.yMm = storedYMm;
  }
  return { ok: keepAltiumImportedText(text), layerName: layer };
}
