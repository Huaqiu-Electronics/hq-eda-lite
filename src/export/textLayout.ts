/** 出片与预览共用的工程文字排版。输入工程 DBU，输出毫米、角度和字面参数。 */
import { hasAltiumParameter } from "../altium/textUtil.js";
import { cellInt, cellNum, type ProjectTables } from "../../orm";
import type { Row } from "../board/boardEdit";
import type { GerberExportProfile } from "./gerberExportProfile";
import { mm } from "./gerbvCommon";
import type { GerbvTextOptions, InkGroup } from "./gerbvTextOptions";
import { kicadGlyphRegions, kicadKnockoutRegions } from "./kicadGlyphRegions";
import { isUnplacedOwned } from "../board/objectViews";
import {
  resolveAltiumBoldBase,
  resolveAltiumRegular,
  resolveExactFontFile,
  resolveFontFile,
  resolveKicadPlotFont,
  resolveProjectFontFile,
  textNeedsTtf,
} from "./cjkFont";

// 旧工程只有图纸毫米坐标，不能从中猜测源 AU。缺轴、空值和越界都保留原排版。
export function altiumStrokeOrigin(proj: ProjectTables) {
  let x: number | undefined, y: number | undefined;
  for (const row of proj.rows("project_meta")) {
    if (row.key !== "altium_origin_x_au" && row.key !== "altium_origin_y_au") continue;
    const value = String(row.value ?? "").trim();
    if (!/^-?\d+$/.test(value)) return;
    const au = Number(value);
    if (!Number.isInteger(au) || au < -2147483648 || au > 2147483647) return;
    if (row.key === "altium_origin_x_au") x = au;
    else y = au;
  }
  if (x !== undefined && y !== undefined) return { x, y };
}

/** 标签的源格式扩展可缺省；损坏的扩展不影响显式列。 */
export function textProperties(row: Row): Record<string, unknown> | null {
  try {
    return JSON.parse(String(row.properties_json || "{}"));
  } catch {
    return null;
  }
}

/** 自由字的墨区和显式单行框均使用局部轴。旋转与镜像不会交换本地宽高。 */
function faceGroups(labels: Row[], owners: Map<string, Row>) {
  type Measurements = NonNullable<GerbvTextOptions["altiumFaceGroup"]>;
  const groups = new Map<string, Measurements>();
  const byLayer = new Map<string, Measurements>();
  const byLabel = new Map<Row, Measurements>();
  for (const row of labels) {
    const baseline = row.text_baseline === "baseline";
    if (row.font_type !== "truetype" || !row.font_family || (!baseline && row.text_baseline !== "bottom") ||
        row.text_align !== "left" || cellInt(row, "is_bold") || cellInt(row, "is_italic") ||
        cellInt(row, "is_inverted") || cellInt(row, "is_inverted_rect") || !row.text ||
        isUnplacedOwned(owners, String(row.id))) continue;
    // 多行框可使用同一字面已核实的设备网格，但不能拿段落总宽高当作单行墨区。
    const paragraph = /[\r\n]/.test(row.text);
    if (!paragraph && (/\t/.test(row.text) || row.text.trim() !== row.text)) continue;
    const au = (key: string) => Math.round(mm(cellNum(row, key)) / 0.00000254);
    const size = au("font_size_mm");
    if (!(size > 0)) continue;
    const frame = au("box_width_mm") > 0 || au("box_height_mm") > 0;
    const width = au(frame ? "box_width_mm" : "text_width_mm");
    const height = au(frame ? "box_height_mm" : "text_height_mm");
    // 同一字族的项目内嵌字面与系统字面分开，不能把留白框当作自由字宽。
    if (paragraph && !frame) continue;
    const key = JSON.stringify([row.font_id, row.font_family]);
    const layerKey = JSON.stringify([key, row.layer_id]);
    // 同一制造层的同一字面必须能以各自字号重现全部基线墨区，才能共用设备网格。
    // 与左下锚点和段落框隔离，不能用单个字号的局部解覆盖整组的矛盾。
    if (baseline) {
      if (frame || !(width > 0 && height > 0)) continue;
      const localKey = JSON.stringify([key, row.layer_id, "baseline"]);
      const records = byLayer.get(localKey) ?? [];
      records.push({ text: row.text, size, width, height, frame, baseline });
      byLayer.set(localKey, records);
      byLabel.set(row, records);
      continue;
    }
    const group = groups.get(key) ?? [];
    const local = byLayer.get(layerKey) ?? [];
    if (!paragraph && width > 0 && height > 0) {
      const measurement = { text: row.text, size, width, height, frame };
      group.push(measurement);
      local.push(measurement);
    }
    groups.set(key, group);
    byLayer.set(layerKey, local);
    // 自由字在各自的制造层上独立出片。换字号查字面时也不能引入其他层的墨区。
    // 段落框仍按工程字体排版，框内折行不由当前出片的层集合决定。
    byLabel.set(row, frame ? group : local);
  }
  return byLabel;
}

// 粗体和常规体可以同时嵌入。只采集独立、未反白的自由字墨区，
// 框尺寸、参数占位符及未放置元件都不能证明某种粗体轮廓。
function boldFaces(labels: Row[], owners: Map<string, Row>, proj: ProjectTables) {
  type Group = NonNullable<GerbvTextOptions["altiumBoldFace"]>;
  const faces = new Map<string, Group & { family: string }>();
  const result = new Map<Row, Group>();
  for (const row of labels) {
    if (row.font_type !== "truetype" || !row.font_family || !cellInt(row, "is_bold") ||
        cellInt(row, "is_italic") || !row.text || isUnplacedOwned(owners, String(row.id))) continue;
    const family = String(row.font_family);
    const key = JSON.stringify([family, row.font_id]);
    let group = faces.get(key);
    if (!group) {
      group = { family, regular: "", rows: [] };
      faces.set(key, group);
    }
    result.set(row, group);
    if (cellInt(row, "is_inverted") || cellInt(row, "is_inverted_rect") ||
        cellNum(row, "box_width_mm") || cellNum(row, "box_height_mm") ||
        /[\r\n\t]/.test(row.text) || hasAltiumParameter(row.text)) continue;
    const au = (key: string) => Math.round(mm(cellNum(row, key)) / 0.00000254);
    const width = au("text_width_mm"), height = au("text_height_mm"), size = au("font_size_mm");
    if (width > 0 && height > 0 && size > 0) group.rows.push({ text: row.text, size, width, height });
  }
  for (const group of faces.values()) {
    if (new Set(group.rows.map(o => o.size)).size < 2) continue;
    const { family } = group;
    group.regular = resolveProjectFontFile(proj, { family }) || resolveAltiumRegular(family) || "";
  }
  return result;
}

/** 同一批行只计算一次字面分组，保持对象键与 SQLite 读取的行一致。 */
function inkGroups(labels: Row[], owners: Map<string, Row>, strokeOrigin?: { x: number; y: number }) {
  const groups = new Map<string, InkGroup>();
  const byLabel = new Map<(typeof labels)[number], InkGroup>();
  // 普通体、粗体与斜体分组。左下锚点的样式字还须由渲染器核对真实字面与全部轮廓。
  for (const row of labels) {
    // 单行反白字的框角和基线给出独立边距。先把差向量转回局部坐标，
    // 同一工程字体族的不同字号共同约束绘图设备，每种字重单独核验轮廓。
    if (strokeOrigin && row.font_type === "truetype" && row.font_family &&
        row.text_baseline === "baseline" && row.text_align === "left" &&
        cellInt(row, "is_inverted_rect") && !cellInt(row, "is_mult_line") &&
        row.text && !/[\r\n\t]/.test(row.text) && row.text.trim() === row.text &&
        !isUnplacedOwned(owners, String(row.id))) {
      const turn = cellNum(row, "rotation_deg") / 90;
      if (!Number.isInteger(turn)) continue;
      const au = (key: string) => Math.round(mm(cellNum(row, key)) * 10000 / 0.0254);
      const dx = au("origin_x_mm") - au("box_left_mm");
      const dy = au("origin_y_mm") - au("box_bottom_mm");
      const [u, v] = [[dx, dy], [dy, -dx], [-dx, -dy], [-dy, dx]][(turn % 4 + 4) % 4]!;
      const pad = cellInt(row, "is_mirrored") ? -u! : u!;
      const width = au("box_width_mm") - 2 * pad, height = au("box_height_mm") - 2 * pad;
      const size = au("font_size_mm");
      if (pad < 0 || width <= 0 || height <= 0 || size <= 0) continue;
      const key = JSON.stringify(["knockout", row.font_family]);
      const group = groups.get(key) ?? [];
      group.push({ text: row.text, width: width * 0.0254 / 10000, height: height * 0.0254 / 10000,
        bottom: false, knockout: { size, descent: v! - pad,
          bold: !!cellInt(row, "is_bold"), italic: !!cellInt(row, "is_italic") } });
      groups.set(key, group);
      byLabel.set(row, group);
      continue;
    }
    const bottom = row.text_align === "left" && row.text_baseline === "bottom";
    if (bottom ? cellNum(row, "rotation_deg") % 360 !== 0 :
        row.text_align !== "center" || row.text_baseline !== "middle") continue;
    if (row.font_type !== "truetype" || !cellInt(row, "is_use_ttfonts") ||
        (!bottom && (cellInt(row, "is_bold") || cellInt(row, "is_italic"))) ||
        cellInt(row, "is_inverted") || cellInt(row, "is_inverted_rect") ||
        cellNum(row, "box_width_mm") || cellNum(row, "box_height_mm") ||
        !row.text || /[\r\n]/.test(row.text) || isUnplacedOwned(owners, String(row.id))) continue;
    const width = mm(cellNum(row, "text_width_mm"));
    const height = mm(cellNum(row, "text_height_mm"));
    if (!(width > 0 && height > 0 && cellNum(row, "font_size_mm") > 0)) continue;
    // 字符串和尺寸均取自可编辑的标签，字体轮廓由渲染器读取。
    const key = JSON.stringify([row.layer_id, row.font_id, row.font_family, row.font_size_mm, bottom,
      cellInt(row, "is_bold"), cellInt(row, "is_italic")]);
    const group = groups.get(key) ?? [];
    group.push({ text: row.text, width, height, bottom });
    groups.set(key, group);
    byLabel.set(row, group);
  }

  return byLabel;
}

/** 区分笔画字库与轮廓字体，按来源归一化笔宽、基线和旋转。 */
function measureLabel(row: Row, props: Record<string, unknown> | null, clear: boolean,
  exportProfile: GerberExportProfile, strokeOrigin?: { x: number; y: number }) {
  const text = String(row.text || "");
  const xMm = mm(cellNum(row, "origin_x_mm"));
  const yMm = mm(cellNum(row, "origin_y_mm"));
  // 缺省 0.4 仅兜底「字高未写入」；不可 Math.max(..., 0.4) 抬高真实小字
  // （004 B.Cu `UA-MK-II Δ` size 0.3 被抬到 0.4 → 竖向 XOR ~0.11）。
  const rawHeightMm = Math.max(
    mm(cellNum(row, "font_size_mm")),
    mm(cellNum(row, "text_height_mm")),
  );
  const heightMm = rawHeightMm > 0 ? rawHeightMm : 0.4;
  const declaredStrokeMm = mm(cellNum(row, "stroke_width_mm"));
  let strokeMm = declaredStrokeMm;
  let charWidthMm = 0;
  /** KiCad justify mirror：导入常把镜像收成 +180° 且 is_mirrored=0，需还原真镜像 */
  let kicadMirror = false;
  try {
    if (props && Number(props.thicknessMm) > 0) {
      strokeMm = strokeMm > 0 ? strokeMm : Number(props.thicknessMm);
    }
    if (props && Number(props.charWidthMm) > 0) {
      charWidthMm = Number(props.charWidthMm);
    }
    if (props && props.kicadMirror === true) kicadMirror = true;
  } catch (_) {}
  // KiCad labels always carry thicknessMm+charWidthMm (or kicad* flags).
  // Altium: properties.source==="altium" or font_type set without KiCad props.
  // 勿把 font_family=StrokeSans 判成 KiCad（Altium Sans Serif 正式族名）→ AD001 Silk 崩。
  const isKicadLabel =
    !!props &&
    (props.kicadMirror === true ||
      props.kicadMultiline === true ||
      (Number(props.thicknessMm) > 0 && Number(props.charWidthMm) > 0));
  const fontTypeRaw = String(row.font_type || "").toLowerCase();
  const strokeFontRaw = String(row.stroke_font || "").toLowerCase();
  const profileStroke = String(exportProfile.font.defaultStrokeFont || "")
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  const labelStroke = strokeFontRaw.replace(/[\s_-]+/g, "");
  const stickName = (n: string) =>
    n === "allegro" || n === "allegrostick" || n === "stick" || n === "ansifont";
  // 标签 stroke_font 优先；空则用导出参数 defaultStrokeFont（Allegro 套=ansifont）。
  const isAllegroStick =
    stickName(labelStroke) || (!labelStroke && stickName(profileStroke));
  const isAltiumLabel =
    !isKicadLabel &&
    !isAllegroStick &&
    (props?.source === "altium" ||
      fontTypeRaw === "stroke" ||
      fontTypeRaw.includes("true") ||
      fontTypeRaw === "truetype");

  if (!(strokeMm > 0)) {
    strokeMm =
      heightMm *
      (exportProfile.font.strokeWidthOverHeight > 0
        ? exportProfile.font.strokeWidthOverHeight
        : isAltiumLabel
          ? 0.15
          : 0.12);
  }
  if (!(charWidthMm > 0)) charWidthMm = heightMm;
  // KiCad EDA_TEXT::GetEffectiveTextPenWidth → ClampTextPenSize(..., strict=false)：
  // maxPen = 0.25 * min(|size.x|, |size.y|)。字粗 pen 超过字号 1/4 时 Gerber 会夹紧
  // （如 size 1.524×1.016、thickness 0.3048 → 0.254），导出需同口径。
  // Altium 不夹：用 Texts6 笔宽原样，避免字重被压扁。
  if (!isAltiumLabel && !isAllegroStick) {
    const minGlyph = Math.min(Math.abs(heightMm), Math.abs(charWidthMm));
    if (minGlyph > 0) {
      const maxPen = 0.25 * minGlyph;
      if (strokeMm > maxPen) strokeMm = maxPen;
    }
  }

  const alignRaw = String(row.text_align || "left").toLowerCase();
  let align: "center" | "left" | "right" =
    alignRaw === "center" || alignRaw === "middle"
      ? "center"
      : alignRaw === "right"
        ? "right"
        : "left";
  // 无框笔画字按落笔点输出。TrueType 可以在没有文本框的情况下保存显式的墨区中心。
  const boxWForAlign = mm(cellNum(row, "box_width_mm"));
  if (
    isAltiumLabel &&
    align === "center" &&
    !cellInt(row, "is_use_ttfonts", 0) &&
    !(boxWForAlign > 1e-6)
  ) {
    align = "left";
  }

  const baseline = String(row.text_baseline || row.origin_type || "")
    .toLowerCase()
    .replace(/_/g, "");
  let valign: "baseline" | "bottom" | "center" | "top" = "baseline";
  if (baseline.includes("top")) valign = "top";
  else if (baseline.includes("bottom")) valign = "bottom";
  else if (baseline.includes("center") || baseline.includes("middle"))
    valign = "center";
  // 已指定的 AD 笔画字体按 .Fnt 处理超表字符。显式 TrueType 仍由字库渲染。
  const wantTtf = textNeedsTtf(text, {
    isUseTtfonts: cellInt(row, "is_use_ttfonts", 0) !== 0,
    fontType: String(row.font_type || ""),
    fontFamily: String(row.font_family || ""),
    preferStroke: !isAltiumLabel || fontTypeRaw === "stroke",
  });
  // V5 文本帧将 CR 编码为 LF，单行声明仍由导入器写入。按显式行模式处理字格，
  // 不对工程参数展开后的段落、未声明行模式的旧记录或正式文字框改变换行行为。
  const inlineControl = !!strokeOrigin && isAltiumLabel && fontTypeRaw === "stroke" && !wantTtf &&
    String(row.is_mult_line) === "0" && !boxWForAlign && !cellNum(row, "box_height_mm") &&
    !hasAltiumParameter(text) && /[\r\n]/.test(text);
  const multiline = !inlineControl && /[\r\n]/.test(text);
  const boxWidthMm = boxWForAlign;
  const boxHeightMm = mm(cellNum(row, "box_height_mm"));
  const hasTextBox = boxWidthMm > 0 || boxHeightMm > 0;
  const altiumStroke = isAltiumLabel && !wantTtf;
  // 无框单行的落笔点在基线上。有框时以正式对齐方式为准，窄框也需要保留笔宽内距。
  // 含工程参数的自由字明确区分基线和墨区下沿，排版后才能确定下伸量。
  if (altiumStroke && valign === "bottom" && !multiline && !hasTextBox && !hasAltiumParameter(text)) {
    valign = "baseline";
  }

  const gapMm = mm(cellNum(row, "line_gap"));
  // 行距缺省来自 exportProfile.font（Altium Stroke 1.68 / TTF 1.0 / KiCad 1.2）。
  // TTF 在 lineGap≈1 时 js-gerbv 再按 valign 分流 pitch。详见 Altium-PcbDoc §6。
  const lineGap =
    heightMm > 0 && gapMm > 0
      ? Math.max(0.8, gapMm / heightMm)
      : isAltiumLabel
        ? wantTtf
          ? exportProfile.font.ttfLineGap
          : exportProfile.font.strokeLineGap
        : exportProfile.font.ttfLineGap;
  const rawAngle = Number(row.rotation_deg) || 0;
  let angle = Number.isFinite(rawAngle)
    ? ((rawAngle % 360) + 360) % 360
    : 0;
  const flagMirrored = cellInt(row, "is_mirrored") !== 0;
  // 仅 properties 标记、未写 is_mirrored：角度里已含 +180，绘制前减掉并设置 mirrorX
  const mirrored = flagMirrored || kicadMirror;
  if (kicadMirror && !flagMirrored) {
    angle = ((angle - 180) % 360 + 360) % 360;
  }

  const textOpts: GerbvTextOptions = {
    height: heightMm,
    charWidth: charWidthMm,
    strokeWidth: strokeMm,
    align,
    valign,
    angle,
    lineGap,
    inverted:
      cellInt(row, "is_inverted") !== 0 ||
      cellInt(row, "is_inverted_rect") !== 0,
    invertedRect: cellInt(row, "is_inverted_rect") !== 0,
    // Cadence Mode Negative 把图签笔画按 LPC 清除，不画阴文 knockout 框。
    clear,
  };
  if (inlineControl) textOpts.altiumSingleLineStroke = true;
  // PCB_TEXT 以声明笔宽排版，只有挖空轮廓和边距使用有效笔宽。
  if (isKicadLabel && !isAllegroStick && !wantTtf && textOpts.inverted && declaredStrokeMm > 0) {
    textOpts.layoutStrokeWidth = declaredStrokeMm;
  }
  // 基线锚定的反白字使用独立框角。历史九点对齐文字仍围绕原来的锚点排版。
  if (isAltiumLabel && wantTtf && textOpts.invertedRect && baseline === "baseline") {
    // 旧工程可能没有框角字段，缺省值不能经数值转换变成板原点。
    if (row.box_left_mm != null && row.box_left_mm !== "" &&
        row.box_bottom_mm != null && row.box_bottom_mm !== "") {
      const left = cellNum(row, "box_left_mm"), bottom = cellNum(row, "box_bottom_mm");
      const originX = cellNum(row, "origin_x_mm"), originY = cellNum(row, "origin_y_mm");
      // 基线与锚点重合时，显式零内距也要保留字形下伸。缺值不等于零内距。
      const border = row.stroke_width_mm;
      if (left === originX && bottom === originY && border != null && border !== "") {
        textOpts.knockoutMargin = mm(cellNum(row, "stroke_width_mm"));
      } else {
        textOpts.boxOrigin = { x: mm(left), y: mm(bottom) };
      }
    }
    if (!multiline && !cellInt(row, "is_mult_line") && strokeOrigin) textOpts.altiumStrokeOriginAu = strokeOrigin;
  }
  // 反白描边向外扩半个笔宽。零宽是显式无边距，不能用普通文字缺省笔宽。
  if (isAltiumLabel && wantTtf && textOpts.inverted && !textOpts.invertedRect &&
      (baseline === "baseline" || baseline === "middle") && !hasTextBox) {
    textOpts.knockoutMargin = mm(cellNum(row, "stroke_width_mm")) / 2;
  }
  // 反白段落的正式描边定义两侧留白总宽，零边距仍可折行。
  if (isAltiumLabel && wantTtf && textOpts.invertedRect && cellInt(row, "is_mult_line") && hasTextBox) {
    textOpts.knockoutMargin = mm(cellNum(row, "stroke_width_mm")) / 2;
  }
  if (boxHeightMm > 0) textOpts.boxHeight = boxHeightMm;
  if (boxWidthMm > 0) textOpts.boxWidth = boxWidthMm;
  return { textOpts, xMm, yMm, text, mirrored, isAltiumLabel, isKicadLabel, wantTtf, hasTextBox, multiline,
    isAllegroStick, charWidthMm, heightMm, profileStroke, altiumStroke, boxWidthMm, boxHeightMm, strokeMm };
}

type FaceOptions = Pick<GerbvTextOptions, "fontFile" | "fontFaceIndex" | "fontFamily" | "bold" | "italic">;
type FontFallback = (unicode: boolean, bold: boolean) => string | null;

/** 只在当前工程投影内缓存字面，避免重复解码嵌入字体或跨工程复用同一个 font_id。 */
export function createTextLayout(
  proj: ProjectTables, labels: Row[], owners: Map<string, Row>, exportProfile: GerberExportProfile,
  fallback?: FontFallback,
) {
  const strokeOrigin = exportProfile.vendor === "altium" ? altiumStrokeOrigin(proj) : undefined;
  const byLabel = inkGroups(labels, owners, strokeOrigin);
  const byFace = strokeOrigin && faceGroups(labels, owners);
  const byBold = strokeOrigin && boldFaces(labels, owners, proj);
  const faces = new Map<string, ReturnType<typeof resolveFace>>();
  return (row: Row, props: Record<string, unknown> | null, clear = false) => {
    const { textOpts, xMm, yMm, text, mirrored, isAltiumLabel, isKicadLabel, wantTtf, hasTextBox, multiline,
      isAllegroStick, charWidthMm, heightMm, profileStroke, altiumStroke, boxWidthMm, boxHeightMm, strokeMm } =
      measureLabel(row, props, clear, exportProfile, strokeOrigin);
    if (isAltiumLabel || wantTtf) {
      configureOutline(textOpts, row, exportProfile, byLabel.get(row), isAltiumLabel, isKicadLabel,
        wantTtf, hasTextBox, multiline);
    }
    let substituted = false;
    if (wantTtf) {
      const unicode = !!fallback && /[^\x00-\x7f]/.test(text);
      const key = JSON.stringify([row.font_id, row.font_family, row.is_bold, row.is_italic, isAltiumLabel, unicode]);
      let face = faces.get(key);
      if (!face) {
        face = resolveFace(proj, row, exportProfile, isAltiumLabel, fallback, unicode);
        faces.set(key, face);
      }
      substituted = face.substituted;
      Object.assign(textOpts, face.options);
      if (isAltiumLabel) {
        textOpts.layout = "altium";
        // 仅原字面可以校验保存的尺寸，替代字体不能提供设备标尺。
        if (!substituted) {
          textOpts.altiumFaceGroup = byFace?.get(row);
          const bold = byBold?.get(row);
          if (bold?.regular && bold.regular !== textOpts.fontFile) textOpts.altiumBoldFace = bold;
        }
        // 墨高可能超过字号，基线字仍按原字号排版。
        if (textOpts.altiumFaceGroup?.[0]?.baseline) textOpts.height = mm(cellNum(row, "font_size_mm"));
        if (strokeOrigin && !hasTextBox && !multiline && !textOpts.inverted && !textOpts.invertedRect) {
          textOpts.altiumStrokeOriginAu = strokeOrigin;
        }
      }
    } else if (isAllegroStick) {
      // Cadence ansifont：字形 X = FontDef CharWidth；光标 = CharWidth + CharacterSpace
      //（KiCad FontDef_X08；样板 03 块1=25+4、块45≈字高；旧 28/25 是对字距的近似）。
      textOpts.strokeFont = "allegro";
      textOpts.layout = "allegro";
      textOpts.charWidth = charWidthMm > 0 ? charWidthMm : heightMm;
      const fixedAdv =
        props && Number(props.fixedAdvanceMm) > 0
          ? Number(props.fixedAdvanceMm)
          : charWidthMm > 0
            ? charWidthMm
            : heightMm;
      textOpts.fixedAdvance = fixedAdv;
      if (props && Number(props.strokeGridMm) > 0) textOpts.strokeGridMm = Number(props.strokeGridMm);
      if (textOpts.valign === "bottom") textOpts.valign = "baseline";
    } else if (isAltiumLabel) {
      // 框内普通笔画也是 D01，局部对齐后按完整图纸原点量化。反白轮廓走区域路径。
      if (strokeOrigin && !textOpts.inverted && !textOpts.invertedRect) textOpts.altiumStrokeOriginAu = strokeOrigin;
      // Altium Stroke* → 内置 .Fnt 字形/比例字距（js-gerbv altium-stroke-fonts.json）；
      // 禁止扫参 fixedAdvance。KiCad 仍走 Newstroke。
      const altiumDefault =
        profileStroke === "default" ||
        profileStroke === "sans" ||
        profileStroke === "serif"
          ? exportProfile.font.defaultStrokeFont
          : "";
      const sf = String(
        row.stroke_font || altiumDefault || row.font_family || "",
      ).toLowerCase();
      textOpts.strokeFont =
        sf.includes("serif") && !sf.includes("sans")
          ? "serif"
          : sf.includes("sans")
            ? "sans"
            : "default";
      textOpts.layout = "altium";
      textOpts.charWidth = heightMm;
    }

    if (isKicadLabel && cellInt(row, "is_italic") !== 0 && !wantTtf) {
      textOpts.italic = true;
    }

    // 正字框的行高与内距由 .Fnt 度量确定，旧式笔画填距只适用于反白。
    if (altiumStroke && hasTextBox && multiline && cellInt(row, "is_designator") === 0 && textOpts.inverted) {
      const nLines = text.replace(/(?:\r\n|\r|\n)+$/, "").split(/\r\n|\r|\n/).length;
      if (boxHeightMm < 2 * nLines * heightMm - 1e-6 &&
          strokeMm >= 0.25 - 1e-6 && boxHeightMm >= 2.5 * heightMm - 1e-6) {
        textOpts.strokeBoxPad = true;
      }
    }

    // 先镜像再计算反白框。镜像和旋转由 js-gerbv 在字形落点取整前完成。
    if (mirrored) textOpts.mirrorX = true;
    return { xMm, yMm, text, textOpts, substituted };
  };
}

/** 轮廓离散精度、墨区和孔处理取自同一厂商配置。 */
function configureOutline(
  textOpts: GerbvTextOptions, row: Row, exportProfile: GerberExportProfile, inkGroup: InkGroup | undefined,
  isAltiumLabel: boolean, isKicadLabel: boolean, wantTtf: boolean, hasTextBox: boolean, multiline: boolean,
) {
  const { align, valign } = textOpts;
  textOpts.ttfMaxChordMm = exportProfile.font.ttfMaxChordMm;
  textOpts.ttfOutlineEngine = exportProfile.font.ttfOutlineEngine;
  textOpts.ttfHoleFill = exportProfile.font.ttfHoleFill;
  // 正文按字切孔，反白还要在整段文字的外框内一次性扣除所有字形。
  if (isKicadLabel && wantTtf) {
    if (textOpts.inverted) textOpts.kicadKnockoutRegions = kicadKnockoutRegions;
    else textOpts.kicadGlyphRegions = kicadGlyphRegions;
  }
  if (isAltiumLabel) {
    // 单行文字的原生墨区和折行框各自独立。按字号取形，再将墨区定位到左下锚点。
    const width = mm(cellNum(row, "text_width_mm"));
    const height = mm(cellNum(row, "text_height_mm"));
    const size = mm(cellNum(row, "font_size_mm"));
    if (wantTtf && !hasTextBox && !multiline && !textOpts.inverted &&
        align === "left" && valign === "bottom" && size > 0) {
      textOpts.height = size;
      // 普通正体的缓存墨区已交由字格求解器核验。按排版后的自然边界定位，
      // 不能再用同一缓存拉伸字距和笔画。合成样式未参与核验，仍保留其尺寸。
      const naturalInk = exportProfile.vendor === "altium" && inkGroup != null &&
        !cellInt(row, "is_bold") && !cellInt(row, "is_italic");
      textOpts.inkSize = naturalInk || !(width > 0 && height > 0) ? "auto" : { width, height };
    }
    if (inkGroup && wantTtf) {
      textOpts.height = size;
      textOpts.altiumInkGroup = inkGroup;
    }
    textOpts.altiumDeviceEm = exportProfile.font.altiumDeviceEm;
    textOpts.ttfMaxChordDeviceUnits =
      exportProfile.font.ttfMaxChordDeviceUnits;
    textOpts.ttfMaxFlatnessDeviceUnits =
      exportProfile.font.ttfMaxFlatnessDeviceUnits;
    textOpts.ttfSnapDeviceGrid = exportProfile.font.ttfSnapDeviceGrid;
    textOpts.ttfUnhintedUseEmCell = exportProfile.font.ttfUnhintedUseEmCell;
    textOpts.ttfUnhintedOutlineScale =
      exportProfile.font.ttfUnhintedOutlineScale;
    textOpts.ttfUnhintedOutlineScaleX =
      exportProfile.font.ttfUnhintedOutlineScaleX;
    textOpts.ttfUnhintedOutlineScaleY =
      exportProfile.font.ttfUnhintedOutlineScaleY;
    textOpts.ttfHintedOutlineScale =
      exportProfile.font.ttfHintedOutlineScale;
    textOpts.ttfHintedOutlineScaleX =
      exportProfile.font.ttfHintedOutlineScaleX;
    textOpts.ttfHintedOutlineScaleY =
      exportProfile.font.ttfHintedOutlineScaleY;
    textOpts.ttfUnhintedMaxChordDeviceUnits =
      exportProfile.font.ttfUnhintedMaxChordDeviceUnits;
    textOpts.useFreeTypeHinting = exportProfile.font.useFreeTypeHinting;
  }
}

/** 先查工程内嵌字面，再按样式解析文件。预览只输出几何，不传递字体文件路径。 */
function resolveFace(
  proj: ProjectTables, row: Row, exportProfile: GerberExportProfile, isAltiumLabel: boolean,
  fallback: FontFallback | undefined, unicode: boolean,
) {
  const face: FaceOptions = {};
  const family = String(row.font_family || "");
  const bold = cellInt(row, "is_bold") !== 0;
  const italic = cellInt(row, "is_italic") !== 0;
  // 1) project_font.data_blob（Altium EmbeddedFonts / 工程导入）
  // 2) 精确族名/路径（禁止 MiSTer 等回退到 Arial Unicode）
  // 3) 导出参数 defaultTtfPath / defaultTtfFamily
  // 4) 默认 CJK（仅非 Altium）
  // project_font 优先（已按 weight/italic 精确匹配，不会返回误挂的 Regular）；
  // 缺失时再查磁盘/系统精确样式面（AD008 ascii/V5 Consolas Bold Italic）。
  let fontFile =
    resolveProjectFontFile(proj, {
      fontId: cellInt(row, "font_id"),
      family,
      bold,
      italic,
    }) ||
    null;
  // 保留精确的工程粗体和粗斜体。只有缺少正体粗字面时才检查合成用字库。
  if (!fontFile && isAltiumLabel && bold && !italic) {
    fontFile = resolveAltiumBoldBase(proj, family);
  }
  // KiCad FindFont：fontconfig 文件优先于文件名 stem（缺族跟替换面，含 Black→Bold）。
  if (!fontFile && !isAltiumLabel) {
    const plot = resolveKicadPlotFont(family, { bold, italic });
    fontFile = plot.file;
    face.fontFaceIndex = plot.faceIndex;
  }
  // 优先使用工程内匹配的样式，缺失时再按同一族和样式寻找可用字体。
  if (!fontFile) {
    fontFile = isAltiumLabel && !bold && !italic
      ? resolveAltiumRegular(family) : resolveExactFontFile(family, { bold, italic });
  }
  // 无样式面时再退 Regular（FT Embolden / italic tilt）。
  if (!fontFile && (bold || italic)) {
    const regular = isAltiumLabel ? resolveAltiumRegular(family) : resolveExactFontFile(family);
    fontFile = regular || resolveProjectFontFile(proj, {
      fontId: cellInt(row, "font_id"),
      family,
      bold: false,
      italic: false,
    });
  }
  if (!fontFile && exportProfile.font.defaultTtfPath) {
    fontFile = exportProfile.font.defaultTtfPath;
  }
  if (!fontFile && exportProfile.font.defaultTtfFamily) {
    fontFile = resolveFontFile(exportProfile.font.defaultTtfFamily, {
      bold,
      italic,
    });
  }
  if (!fontFile && !isAltiumLabel) {
    fontFile = resolveFontFile(family, { bold, italic });
  }
  // 只有预览允许在找不到字面时选择替代字体。制造输出仍保持原有严格校验。
  const substituted = !fontFile;
  if (!fontFile && fallback) fontFile = fallback(unicode, bold);
  if (!fontFile) {
    throw new Error(
      "png/gerber: Chinese/TTF text needs a TTF/OTF font. " +
        "Embed via project_font / EmbeddedFonts, set overrides.font.defaultTtfPath, " +
        `or HQPCB_FONT (family=${family || "?"}).`
    );
  }
  face.fontFile = fontFile;
  if (family) face.fontFamily = family;
  if (bold) face.bold = true;
  if (italic) face.italic = true;
  return { options: face, substituted };
}
