/**
 * hqpcb ProjectTables → libgerbv 几何 → RS-274X / Drill。
 * 坐标：ORM 为 mm/DBU；js-gerbv create_* 默认 mm。
 *
 * 覆盖：走线/丝印/线型图元（直线·弧·椭圆弧·Bezier2/3）；
 * graphic_label → addText（Hershey；中文等走 TTF/OTF fontFile）；
 * area_figure / copper_pour 带孔填充多边形（外环 DARK + 孔 CLEAR/%LPC*%），
 * 边支持直线/弧/贝塞尔采样；圆/椭圆/矩形/圆角矩形/正多边形。
 */
import { cellInt, cellNum, type ProjectTables } from "../../orm";
import { conductorLayers } from "../board/layerSpan";
import { LayerType } from "../kicad/layers";
import { solderPadFrame } from "./gerbvPhotoplot";
import { isUnplacedOwned } from "../board/objectViews";
import {
  resolveAltiumBoldBase,
  resolveExactFontFile,
  resolveFontFile,
  resolveKicadPlotFont,
  resolveProjectFontFile,
  textNeedsTtf,
} from "./cjkFont";
import type { GerberExportOptions, GerberExportProfile } from "./gerberExportProfile";
import { resolveExportWithKicadPlot } from "./kicadGerberParams";
import {
  MM_TO_DBU,
  benchMark,
  dbuMm,
  mm,
  type GerbvDrillLayer,
  type GerbvFromProject,
  subtractMaskFromSilk,
  type GerbvBuiltLayer,
  classifyLayer,
  type GerberFromProject,
  buildCopperFileNameMap,
  type GerberLayerFile,
  layerFileName,
  type LayerKind,
  MASK_LAYER_BOTTOM,
  MASK_LAYER_TOP,
} from "./gerbvCommon";
import { fillPolyPoints, addMirroredText } from "./gerbvShapeGeometry";
import type { PinPadGeom } from "./gerbvPadState";
import { createGerbvSession, type GerbvSession } from "./gerbvSession";
import { renderGerbvCopperPours, type GerbvCopperState } from "./gerbvCopperPours";
import { renderGerbvTraces } from "./gerbvTraces";
import { createGerbvPadState, type GerbvPadState } from "./gerbvPadState";
import { renderGerbvPins } from "./gerbvPins";
import { renderGerbvVias } from "./gerbvVias";
import { renderGerbvGraphics } from "./gerbvGraphics";

// 保持曝光顺序，铺铜开窗必须先于走线、暗闪和其后的工艺层合并。

/**
 * 工程表 → 各层 gerbv image（坐标 mm）。
 *
 * 铺铜 / 图形 / FreePoly pad 只走 copper_pour_*、area_figure_*、pad_geometry_contour*
 * 等段表；禁止 raw_geom_json、
 * sibling .kicad_pcb filled_polygon 等金标旁路（等于用 plot 结果冒充导入几何）。
 *
 * @param opts.vendor 导出参数集（kicad|altium|allegro|auto）；有工程时缺省 auto。
 */
function projectToGerbvLayers(
  proj: ProjectTables,
  opts?: GerberExportOptions,
): GerbvFromProject {
  const session = createGerbvSession(proj, opts);
  const { tBench, ...copper } = renderGerbvCopperPours(session);
  renderGerbvTraces(session);
  const padState = createGerbvPadState({ ...session, ...copper });
  const context = { ...session, ...copper, ...padState, tBench };
  // Cadence 贴装/装配胶片在区域开窗之后才闪 PIN。先闪后清会吃掉与开窗重叠的盘
  //（09 Placement_All 上 L29 矩形盘）。铜、阻焊、钢网仍保持先盘后图形。
  const allegroArtworkLayers =
    session.exportProfile.vendor === "allegro"
      ? new Set([
          LayerType.AssemblyTop,
          LayerType.AssemblyBottom,
          LayerType.PlacementTop,
          LayerType.PlacementBottom,
          LayerType.PlacementAll,
          2100,
          2101,
          2102,
        ])
      : undefined;
  context.tBench = renderGerbvPins(
    context,
    allegroArtworkLayers ? { skipLayers: allegroArtworkLayers } : undefined,
  );
  context.tBench = renderGerbvVias(context);
  context.tBench = renderGerbvGraphics(context);
  if (allegroArtworkLayers) {
    context.tBench = renderGerbvPins(context, {
      onlyLayers: allegroArtworkLayers,
      skipDrills: true,
    });
  }
  return finishGerbvImages(context);
}

// 旧工程只有图纸毫米坐标，不能从中猜测源 AU。缺轴、空值和越界都保留原排版。
function altiumStrokeOrigin(proj: ProjectTables) {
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

function finishGerbvImages(context: GerbvSession & GerbvCopperState & GerbvPadState): GerbvFromProject {
  const {
    proj,
    pins,
    ensure,
    exportProfile,
    kicadPlot,
    flashPadOntoImage,
    maskAsPoly,
    fromKicad,
    meta,
    images,
    drillGroups,
    tBench,
  } = context;
  // —— graphic_label → js-gerbv addText（ASCII=Hershey；中文等=TTF）——
  const strokeOrigin = context.fromAltiumVendor ? altiumStrokeOrigin(proj) : undefined;
  const labels = proj.rows("graphic_label");
  type InkGroup = Array<{
    text: string; width: number; height: number; bottom: boolean;
    knockout?: { size: number; descent: number; bold: boolean; italic: boolean };
  }>;
  const groups = new Map<string, InkGroup>();
  const byLabel = new Map<(typeof labels)[number], InkGroup>();
  // 中心和左下锚点分别核对。合成粗斜体会改变轮廓边界，不能参与字面度量。
  for (const row of labels) {
    // 单行反白字的框角和基线给出独立边距。先把差向量转回局部坐标，
    // 同一工程字体族的不同字号共同约束绘图设备，每种字重单独核验轮廓。
    if (strokeOrigin && row.font_type === "truetype" && row.font_family &&
        row.text_baseline === "baseline" && row.text_align === "left" &&
        cellInt(row, "is_inverted_rect") && !cellInt(row, "is_mult_line") &&
        row.text && !/[\r\n\t]/.test(row.text) && row.text.trim() === row.text &&
        !isUnplacedOwned(pins.owners, String(row.id))) {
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
        cellInt(row, "is_bold") || cellInt(row, "is_italic") ||
        cellInt(row, "is_inverted") || cellInt(row, "is_inverted_rect") ||
        cellNum(row, "box_width_mm") || cellNum(row, "box_height_mm") ||
        !row.text || /[\r\n]/.test(row.text) || isUnplacedOwned(pins.owners, String(row.id))) continue;
    const width = mm(cellNum(row, "text_width_mm"));
    const height = mm(cellNum(row, "text_height_mm"));
    if (!(width > 0 && height > 0 && cellNum(row, "font_size_mm") > 0)) continue;
    // 字符串和尺寸均取自可编辑的标签，字体轮廓由渲染器读取。
    const key = JSON.stringify([row.font_id, row.font_family, row.font_size_mm, bottom]);
    const group = groups.get(key) ?? [];
    group.push({ text: row.text, width, height, bottom });
    groups.set(key, group);
    byLabel.set(row, group);
  }
  for (const row of labels) {
    const text = String(row.text || "");
    // 仅已按对象树与圆环共同出片的 NC 字符不再单独描一次。
    if (context.plottedDrillLabels.has(String(row.id))) continue;
    if (!text || isUnplacedOwned(pins.owners, String(row.id || "").trim())) continue;
    // Altium 工程参数特殊串：金标常按字面绘制（AD004 `.project_title`/`\n`.revision`）；
    // 转换期已把多枚空白分隔特殊串折成多行，此处不再跳过。
    let props: Record<string, unknown> | null = null;
    try {
      props = JSON.parse(String(row.properties_json || "{}"));
    } catch {}
    // 源有可用 render_cache：只画 cache。缺字被 KiCad 替换时 cache 作废，改走 addText。
    // 导入侧只在 cache 有效时置位（缺字替换 → false，金标机有字 → 保留 cache）。
    if (props?.kicadRenderCache === true) continue;
    const lid = cellInt(row, "layer_id", 1004);
    // min_width 合并已把笔画阻焊字收成开窗多边形，这里不再用孔径描一次。
    if (
      maskAsPoly &&
      fromKicad &&
      (lid === MASK_LAYER_TOP || lid === MASK_LAYER_BOTTOM) &&
      !String(row.font_type || "").toLowerCase().includes("true") &&
      !cellInt(row, "is_use_ttfonts") &&
      !cellInt(row, "is_inverted") &&
      !cellInt(row, "is_inverted_rect")
    ) {
      continue;
    }
    // Internal Plane TTF：金标暗绘 G36 NonConductor（AD013）；负片层上暗=开窗，勿 LPC 跳过。
    const img = ensure(lid);
    if (typeof img.addText !== "function") {
      throw new Error(
        "js-gerbv addText unavailable — upgrade @huaqiu/js-gerbv for silk text"
      );
    }
    const xMm = mm(cellNum(row, "origin_x_mm"));
    const yMm = mm(cellNum(row, "origin_y_mm"));
    // 缺省 0.4 仅兜底「字高未写入」；不可 Math.max(..., 0.4) 抬高真实小字
    // （004 B.Cu `UA-MK-II Δ` size 0.3 被抬到 0.4 → 竖向 XOR ~0.11）。
    const rawHeightMm = Math.max(
      mm(cellNum(row, "font_size_mm")),
      mm(cellNum(row, "text_height_mm")),
    );
    const heightMm = rawHeightMm > 0 ? rawHeightMm : 0.4;
    let strokeMm = mm(cellNum(row, "stroke_width_mm"));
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
    // KiCad 标签走 Newstroke+'?'；仅 Altium 因非 ASCII 自动 TTF。
    const wantTtf = textNeedsTtf(text, {
      isUseTtfonts: cellInt(row, "is_use_ttfonts", 0) !== 0,
      fontType: String(row.font_type || ""),
      fontFamily: String(row.font_family || ""),
      preferStroke: !isAltiumLabel,
    });
    const multiline = /\r?\n/.test(text);
    const boxWidthMm = boxWForAlign;
    const boxHeightMm = mm(cellNum(row, "box_height_mm"));
    const hasTextBox = boxWidthMm > 0 || boxHeightMm > 0;
    const altiumStroke = isAltiumLabel && !wantTtf;
    // Default 框已按源对齐码定位，保留 bottom 供 .Fnt 排版。无框单行使用存储基线。
    if (altiumStroke && valign === "bottom" && !multiline) {
      // 其他笔画字库保留既有尺寸兼容逻辑，不参与 Default 框的锚点计算。
      const legacyBaseline = labelStroke !== "default" && heightMm > 0 && (
        boxWidthMm <= 2 * heightMm + 1e-6 ||
        (heightMm <= 1.2 + 1e-6 && boxHeightMm > 0 && boxHeightMm <= 2 * heightMm + 1e-6)
      );
      if (!hasTextBox || legacyBaseline) valign = "baseline";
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
    // 仅 properties 标记、未写 is_mirrored：角度里已含 +180，绘制前减掉并用 addMirroredText
    const mirrored = flagMirrored || kicadMirror;
    if (kicadMirror && !flagMirrored) {
      angle = ((angle - 180) % 360 + 360) % 360;
    }

    const textOpts: {
      height: number;
      charWidth: number;
      strokeWidth: number;
      align: "left" | "center" | "right";
      valign: "baseline" | "bottom" | "center" | "top";
      angle: number;
      lineGap: number;
      fontFile?: string;
      fontFaceIndex?: number;
      /** 字体族名，嵌入字体的落盘路径可能只有摘要 */
      fontFamily?: string;
      /** TTF is_bold：无 Bold 字重时 js-gerbv FreeType 合成粗体 */
      bold?: boolean;
      /** KiCad Newstroke 斜体（ITALIC_TILT）；Altium/TTF 不用 */
      italic?: boolean;
      inverted?: boolean;
      invertedRect?: boolean;
      knockoutMargin?: number;
      mirrorX?: boolean;
      /** 镜像 Newstroke：字形 X 用 KiROUND（见 js-gerbv add-text） */
      roundGlyphXKi?: boolean;
      strokeFont?: string;
      /** Altium Stroke 等宽字盒（mm/字）；KiCad 不设 */
      fixedAdvance?: number;
      strokeGridMm?: number;
      /** kicad=Newstroke fudge；altium=.Fnt；allegro=ansifont stick、无 fudge */
      layout?: "altium" | "kicad" | "allegro";
      /** Texts6 文本框高（mm）；Stroke 2 行过大框时行距改 2×H */
      boxHeight?: number;
      /** Texts6 文本框宽（mm）；TTF 阴文矩形用 */
      boxWidth?: number;
      boxOrigin?: { x: number; y: number };
      /** 来自 GerberExportProfile.font → js-gerbv Altium TTF */
      inkSize?: { width: number; height: number } | "auto";
      altiumStrokeOriginAu?: { x: number; y: number };
      altiumInkGroup?: InkGroup;
      altiumDeviceEm?: number;
      ttfMaxChordMm?: number;
      ttfMaxChordDeviceUnits?: number;
      ttfMaxFlatnessDeviceUnits?: number;
      ttfSnapDeviceGrid?: boolean;
      ttfUnhintedUseEmCell?: boolean;
      ttfUnhintedOutlineScale?: number;
      ttfUnhintedOutlineScaleX?: number;
      ttfUnhintedOutlineScaleY?: number;
      ttfHintedOutlineScale?: number;
      ttfHintedOutlineScaleX?: number;
      ttfHintedOutlineScaleY?: number;
      ttfUnhintedMaxChordDeviceUnits?: number;
      ttfOutlineEngine?: "auto" | "freetype" | "coretext" | "bitmap" | "opentype";
      useFreeTypeHinting?: boolean;
      ttfHoleFill?: "lpc" | "nolpc" | "evenodd";
      /**
       * Altium Stroke 大框注释内缩/填行距（AD003 CURRENT/Spy）。
       * 位号框勿开（AD001 误开→丝印/铜字整板 XOR）。
       */
      strokeBoxPad?: boolean;
    } = {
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
    };
    // 基线锚定的反白字使用独立框角。历史九点对齐文字仍围绕原来的锚点排版。
    if (isAltiumLabel && wantTtf && textOpts.invertedRect && baseline === "baseline") {
      textOpts.boxOrigin = { x: mm(cellNum(row, "box_left_mm")), y: mm(cellNum(row, "box_bottom_mm")) };
      if (!multiline && !cellInt(row, "is_mult_line") && strokeOrigin) textOpts.altiumStrokeOriginAu = strokeOrigin;
    }
    // 反白描边向外扩半个笔宽。零宽是显式无边距，不能用普通文字缺省笔宽。
    if (isAltiumLabel && wantTtf && textOpts.inverted && !textOpts.invertedRect &&
        baseline === "baseline" && !hasTextBox) {
      textOpts.knockoutMargin = mm(cellNum(row, "stroke_width_mm")) / 2;
    }
    if (boxHeightMm > 0) textOpts.boxHeight = boxHeightMm;
    if (boxWidthMm > 0) textOpts.boxWidth = boxWidthMm;
    // Altium：全套 GDI/FT 参数。KiCad TTF：至少 holeFill=nolpc（金标无 LPC）+ 弦长。
    if (isAltiumLabel || wantTtf) {
      textOpts.ttfMaxChordMm = exportProfile.font.ttfMaxChordMm;
      textOpts.ttfOutlineEngine = exportProfile.font.ttfOutlineEngine;
      textOpts.ttfHoleFill = exportProfile.font.ttfHoleFill;
    }
    if (isAltiumLabel) {
      // 单行文字的原生墨区和折行框各自独立。按字号取形，再将墨区定位到左下锚点。
      const width = mm(cellNum(row, "text_width_mm"));
      const height = mm(cellNum(row, "text_height_mm"));
      const size = mm(cellNum(row, "font_size_mm"));
      const inkGroup = byLabel.get(row);
      if (wantTtf && !hasTextBox && !multiline && !textOpts.inverted &&
          align === "left" && valign === "bottom" && size > 0) {
        textOpts.height = size;
        // 普通正体的缓存墨区已交由字格求解器核验。按排版后的自然边界定位，
        // 不能再用同一缓存拉伸字距和笔画。合成样式未参与核验，仍保留其尺寸。
        const naturalInk = exportProfile.vendor === "altium" && inkGroup != null;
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

    if (wantTtf) {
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
        textOpts.fontFaceIndex = plot.faceIndex;
      }
      // 优先使用工程内匹配的样式，缺失时再按同一族和样式寻找可用字体。
      if (!fontFile) {
        fontFile = resolveExactFontFile(family, { bold, italic });
      }
      // 无样式面时再退 Regular（FT Embolden / italic tilt）。
      if (!fontFile && (bold || italic)) {
        fontFile = resolveExactFontFile(family) || resolveProjectFontFile(proj, {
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
      if (!fontFile) {
        throw new Error(
          "png/gerber: Chinese/TTF text needs a TTF/OTF font. " +
            "Embed via project_font / EmbeddedFonts, set overrides.font.defaultTtfPath, " +
            `or HQPCB_FONT (family=${family || "?"}).`
        );
      }
      textOpts.fontFile = fontFile;
      if (family) textOpts.fontFamily = family;
      if (bold) textOpts.bold = true;
      if (italic) textOpts.italic = true;
      // 文件的 OS/2 和 head 样式位由光绘端读取，文件名不参与字重判定。
      if (isAltiumLabel) {
        textOpts.layout = "altium";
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
      if (valign === "bottom") valign = "baseline";
      textOpts.valign = valign;
    } else if (isAltiumLabel) {
      if (strokeOrigin && !hasTextBox && !textOpts.inverted) textOpts.altiumStrokeOriginAu = strokeOrigin;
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

    // Default 正文的行高与内距由字形度量确定，旧式笔画填距只适用于其他字库或反白。
    if (altiumStroke && hasTextBox && multiline && cellInt(row, "is_designator") === 0 &&
        (labelStroke !== "default" || textOpts.inverted)) {
      const nLines = text.replace(/(?:\r?\n)+$/, "").split(/\r?\n/).length;
      if (boxHeightMm < 2 * nLines * heightMm - 1e-6 &&
          strokeMm >= 0.25 - 1e-6 && boxHeightMm >= 2.5 * heightMm - 1e-6) {
        textOpts.strokeBoxPad = true;
      }
    }

    if (mirrored && textOpts.inverted) {
      // 阴文须先 mirrorX 再算 knockout AABB（mirror(AABB)≠AABB(mirror)）；
      // addMirroredText 后镜像会让镂空与 KiCad 错位（jetson B Silk 显著差）。
      img.addText(xMm, yMm, text, { ...textOpts, mirrorX: true });
    } else if (mirrored) {
      // valign=center 已按 KiCad 1.17/stroke fudge 对齐；镜像旋转后无需再做 0.2*H 锚点平移。
      addMirroredText(img, xMm, yMm, text, textOpts);
    } else {
      img.addText(xMm, yMm, text, textOpts);
    }
  }

  // subtractmaskfromsilk 的完整丝印∩阻焊裁剪仍待对齐 KiCad。金标在焊盘
  // layers 声明丝印时仍闪光该盘（42 块板核对，D03 数=声明丝印的焊盘数），
  // 所以丝印焊盘不再因同侧 Mask 被跳过；勿对全部阻焊盘做丝印 %LPC*%（024）。
  void subtractMaskFromSilk(kicadPlot);

  // PIN 负片只使用导入时已经解析的独立工艺槽。按实例投影保留偏移、角度和轮廓。
  const SOLDERPAD_LAYER = 9100;
  if (exportProfile.vendor === "allegro" && proj.rows("pad_geometry").some(
    g => Number(g.layer_id) === SOLDERPAD_LAYER && g.layer_scope === "SolderPad_Top",
  )) {
    const hits: PinPadGeom[] = [];
    for (const row of proj.rows("component_pin")) {
      const { pads, owner } = pins.projectPin(row);
      if (owner && Number(owner.placed_flag) === 0) continue;
      for (const p of pads) {
        if (Number(p.layer) === SOLDERPAD_LAYER && Number(p.w) > 0 && Number(p.h) > 0) hits.push(p);
      }
    }
    const frame = solderPadFrame(proj);
    if (hits.length && frame) {
      // 独立 PIN 负片沿用 100 mil 工艺边，仅从正式矩形板框外扩。
      const { minX, minY, maxX, maxY } = frame;
      const margin = 2.54 * MM_TO_DBU;
      const img = ensure(SOLDERPAD_LAYER);
      fillPolyPoints(
        img,
        [minX - margin, maxX + margin, maxX + margin, minX - margin],
        [minY - margin, minY - margin, maxY + margin, maxY + margin],
      );
      for (const hit of hits) {
        const round = hit.shape === "roundrect" || hit.shape === "rounded_rectangle" ? hit : undefined;
        flashPadOntoImage(img, hit, true, round, maskAsPoly);
      }
      meta.set(SOLDERPAD_LAYER, {
        conductor: false,
        group: "solderpad",
        name: "SolderPad_Top",
        alias: "SolderPad_Top",
      });
    }
  }

  const layers: GerbvBuiltLayer[] = [];
  for (const [lid, img] of images) {
    const m = meta.get(lid) || {
      conductor: false,
      group: "",
      name: "L" + lid,
      alias: "L" + lid,
    };
    layers.push({
      layerId: lid,
      name: m.name,
      alias: m.alias || m.name,
      kind: classifyLayer(lid, meta),
      image: img,
    });
  }

  const drillsList = [...drillGroups.values()].sort(
    (a, b) =>
      a.sortA - b.sortA ||
      a.sortB - b.sortB ||
      (a.plated === b.plated ? 0 : a.plated ? -1 : 1),
  );
  const drills: GerbvDrillLayer[] = drillsList.map(
    ({ sortA: _a, sortB: _b, ...d }) => d,
  );
  const throughDrill =
    drills.find((d) => d.through && d.plated)?.image ??
    drills.find((d) => d.through)?.image ??
    drills[0]?.image ??
    null;

  benchMark("labels+pack layers", tBench);
  return {
    layers,
    drill: throughDrill,
    drills,
  };
}

/**
 * @param proj HQPCBX 工程表
 * @param opts 导出参数（有工程时 vendor 缺省 auto；可显式 kicad/altium/allegro）
 */
function projectToGerberFiles(
  proj: ProjectTables,
  opts?: GerberExportOptions,
): GerberFromProject {
  let tBench = process.hrtime.bigint();
  const built = projectToGerbvLayers(proj, opts);
  tBench = benchMark("projectToGerbvLayers", tBench);
  const copperOrder = conductorLayers(proj);
  // KiCad：物理序 CopperConductor；Altium：InP→CopperPlaneN.GPN；
  // Allegro 胶片映射依赖物理序 CopperConductor，勿拆 Plane 名。
  const { profile: nameProfile } = resolveExportWithKicadPlot(proj, opts);
  const copperFileByLid =
    nameProfile.vendor === "kicad" || nameProfile.vendor === "altium"
      ? buildCopperFileNameMap(proj, copperOrder, nameProfile.vendor)
      : undefined;
  const files: GerberLayerFile[] = [];
  // 导入侧已完成图纸坐标转换。导出保留绘图器生成的每个端点。
  for (const L of built.layers) {
    const raw = L.image.exportRs274x();
    if (!raw || !raw.length) continue;
    const buf: Buffer = Buffer.from(raw);
    files.push({
      name: layerFileName(
        L.kind,
        L.layerId,
        L.name,
        copperOrder,
        copperFileByLid,
      ),
      data: Buffer.from(buf),
    });
  }
  for (const D of built.drills) {
    const buf = D.image.exportDrill();
    if (buf && buf.length) {
      const text = Buffer.from(buf).toString("utf8");
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const comment = [
        `;DRILL_SPAN: L${D.fromLayer}-L${D.toLayer}`,
        `;DRILL_PLATING: ${D.plated ? "PTH" : "NPTH"}`,
      ].join(eol);
      const annotated = /^M48\r?$/m.test(text)
        ? text.replace(/^(M48\r?$)/m, `$1${eol}${comment}`)
        : `${comment}${eol}${text}`;
      files.push({ name: D.name, data: Buffer.from(annotated, "utf8") });
    }
  }
  benchMark("exportRs274x+drill", tBench);
  if (!files.length) {
    throw new Error("gerbv: no geometry exported from project");
  }
  return { files };
}

/**
 * 显式的 AD 指令兼容验收。转换后的轮廓会合并重复顶点、拆开弧尾直线，
 * 无法从几何唯一恢复源表顺序，故须提供本通路对应的原 PcbDoc。
 * 先正常出片，再逐笔核对 X36 工程轮廓和源顶点，任何不一致均拒绝复现。
 * 比对文本可能含省轴或不等半径弧，始终与可交付的 files 分开。
 */
export function projectToAltiumProfileComparison(proj: ProjectTables, pcbDoc: string) {
  // 空板也有 AD 导入器写入的整数原点，不能依靠焊盘栈命名来判断来源。
  const origin = altiumStrokeOrigin(proj);
  if (!origin) throw Error("需要带图纸原点的 AD 工程");

  // 仅在显式请求时加载读取器。二进制和 ASCII 各自只读自己的 Board 记录。
  const { isAltiumAsciiPcbDoc } = require("../altium/scan") as typeof import("../altium/scan");
  let record: string;
  if (isAltiumAsciiPcbDoc(pcbDoc)) {
    const fs = require("node:fs") as typeof import("node:fs");
    const rows = fs.readFileSync(pcbDoc, "latin1").match(/^\|RECORD=Board\|[^\r\n]*/gm);
    // ASCII 会按属性分成多条 Board 记录，合并后由解析器检查重复和缺失的顶点。
    if (!rows?.length) throw Error("缺少 ASCII Board 记录");
    record = rows.join("|");
  } else {
    const { AltiumCfb } = require("../altium/cfb") as typeof import("../altium/cfb");
    const cfb = new AltiumCfb();
    cfb.open(pcbDoc);
    const data = cfb.stream("Board6/Data");
    if (data.length < 4 || data.readUInt32LE(0) > data.length - 4) throw Error("Board6 被截断");
    record = data.toString("latin1", 4, 4 + data.readUInt32LE(0)).replace(/\0+$/, "");
  }

  const manufacturing = projectToGerberFiles(proj, { vendor: "auto" });
  const outlines = manufacturing.files.filter(f => f.name === "BoardOutline.GKO");
  if (outlines.length !== 1) throw Error("需要唯一的工程板框文件");
  const { comparisonProfile } = require("@huaqiu/js-gerbv/lib/altium-profile-comparison.js") as {
    comparisonProfile(record: string, origin: { x: number; y: number }, exported: string): string;
  };
  const text = comparisonProfile(record, origin, outlines[0].data.toString("ascii"));
  return { manufacturing, comparison: { name: "BoardOutline.comparison.txt", text } };
}

export {
  projectToGerberFiles,
  projectToGerbvLayers,
  classifyLayer,
  mm,
  dbuMm,
};
export type { GerberExportOptions, GerberExportProfile };
export type { GerberLayerFile, GerberFromProject, LayerKind, GerbvBuiltLayer, GerbvDrillLayer, GerbvFromProject };
