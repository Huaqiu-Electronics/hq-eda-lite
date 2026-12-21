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
import { conductorLayers, normalizeCopperLayerId } from "../board/layerSpan";
import { isUnplacedOwned } from "../board/objectViews";
import {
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
  context.tBench = renderGerbvPins(context);
  context.tBench = renderGerbvVias(context);
  context.tBench = renderGerbvGraphics(context);
  return finishGerbvImages(context);
}

function finishGerbvImages(context: GerbvSession & GerbvCopperState & GerbvPadState): GerbvFromProject {
  const {
    proj,
    pins,
    ensure,
    exportProfile,
    kicadPlot,
    copperOrder,
    flashPadOntoImage,
    maskAsPoly,
    meta,
    images,
    drillGroups,
    tBench,
  } = context;
  // —— graphic_label → js-gerbv addText（ASCII=Hershey；中文等=TTF）——
  for (const row of proj.rows("graphic_label")) {
    const text = String(row.text || "");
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
    // Altium justCode 中心：applyAltiumTextAnchor 已按框/字高平移锚点。
    // boxW=0 时再按字形居中会沿字向（旋转 90° 时的板 Y）偏半宽（AD002「14」）。
    const boxWForAlign = mm(cellNum(row, "box_width_mm"));
    if (
      isAltiumLabel &&
      align === "center" &&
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
      /** 字体族名（embedded 落盘路径无族名时供 Open Sans 门控） */
      fontFamily?: string;
      /** TTF is_bold：无 Bold 字重时 js-gerbv FreeType 合成粗体 */
      bold?: boolean;
      /** KiCad Newstroke 斜体（ITALIC_TILT）；Altium/TTF 不用 */
      italic?: boolean;
      /** project_font.weight；≥600 时勿再 Embolden（sha.ttf 无 Bold 文件名） */
      fontWeight?: number;
      /** 真粗体面（Arial Bold 等） */
      faceAlreadyBold?: boolean;
      inverted?: boolean;
      invertedRect?: boolean;
      mirrorX?: boolean;
      /** 镜像 Newstroke：字形 X 用 KiROUND（见 js-gerbv add-text） */
      roundGlyphXKi?: boolean;
      strokeFont?: string;
      /** Altium Stroke 等宽字盒（mm/字）；KiCad 不设 */
      fixedAdvance?: number;
      /** kicad=Newstroke fudge；altium=.Fnt；allegro=ansifont stick、无 fudge */
      layout?: "altium" | "kicad" | "allegro";
      /** Texts6 文本框高（mm）；Stroke 2 行过大框时行距改 2×H */
      boxHeight?: number;
      /** Texts6 文本框宽（mm）；TTF 阴文矩形用 */
      boxWidth?: number;
      /** 来自 GerberExportProfile.font → js-gerbv Altium TTF */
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
    if (boxHeightMm > 0) textOpts.boxHeight = boxHeightMm;
    if (boxWidthMm > 0) textOpts.boxWidth = boxWidthMm;
    // Altium：全套 GDI/FT 参数。KiCad TTF：至少 holeFill=nolpc（金标无 LPC）+ 弦长。
    if (isAltiumLabel || wantTtf) {
      textOpts.ttfMaxChordMm = exportProfile.font.ttfMaxChordMm;
      textOpts.ttfOutlineEngine = exportProfile.font.ttfOutlineEngine;
      textOpts.ttfHoleFill = exportProfile.font.ttfHoleFill;
    }
    if (isAltiumLabel) {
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
      // KiCad FindFont：fontconfig 文件优先于文件名 stem（缺族跟替换面，含 Black→Bold）。
      if (!fontFile && !isAltiumLabel) {
        const plot = resolveKicadPlotFont(family, { bold, italic });
        fontFile = plot.file;
      }
      if (!fontFile && family && (bold || italic)) {
        fontFile = resolveExactFontFile(family, { bold, italic });
      }
      // EmbeddedFonts 常只嵌 Regular（weight=400），Texts6 另标 is_bold。
      // 若系统/字体目录有真 Bold 面则优先（AD004 Arial Bold 标题）；否则仍走
      // Regular+FreeType Embolden（AD003 Open Sans）。
      if (fontFile && bold && family) {
        const fid = cellInt(row, "font_id");
        const pf =
          fid > 0
            ? proj
                .rows("project_font")
                .find((r) => Math.trunc(Number(r.id) || 0) === fid)
            : undefined;
        const weight = pf ? Number(pf.weight) || 400 : 400;
        const disp = pf
          ? String(pf.display_name || pf.family_name || "").toLowerCase()
          : "";
        const embeddedBold =
          weight >= 600 ||
          /bold|black|heavy|extrabold|demibold|semibold/.test(disp);
        // Open Sans 即使有 Bold.ttf 也必须走 Regular+FT Embolden（AD003
        // ÷54×0.980 nudge 锁定）；误用 Bold 面 → F Silk ~31。
        // Arial：HQPCB_FONT_DIR / 系统真 Bold 优于 embedded sha（AD004 标题；
        // AD006 B Silk「ONLY SET ONE!」sha 轮廓 1px 边）。
        if (!/^open\s*sans$/i.test(family.trim())) {
          if (!embeddedBold || /^arial$/i.test(family.trim())) {
            const exactBold = resolveExactFontFile(family, {
              bold: true,
              italic,
            });
            if (exactBold) fontFile = exactBold;
          }
        }
      }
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
      // embedded 落盘 sha.ttf：把 project_font.weight 传给 js-gerbv，避免真 Bold 再 Embolden。
      // 若实际选用的是磁盘样式面（路径含 Bold），亦标 faceAlreadyBold。
      {
        const fid = cellInt(row, "font_id");
        const pf =
          fid > 0
            ? proj
                .rows("project_font")
                .find((r) => Math.trunc(Number(r.id) || 0) === fid)
            : undefined;
        const weight = pf ? Number(pf.weight) || 0 : 0;
        const disp = pf ? String(pf.display_name || '').toLowerCase() : '';
        const fileBase = String(fontFile || "")
          .toLowerCase()
          .split(/[/\\]/)
          .pop() || "";
        if (weight > 0) textOpts.fontWeight = weight;
        if (
          weight >= 600 ||
          /bold|black|heavy|extrabold|demibold|semibold/.test(disp) ||
          /bold|black|heavy/.test(fileBase)
        ) {
          textOpts.faceAlreadyBold = true;
        }
      }
      if (isAltiumLabel) textOpts.layout = "altium";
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
      if (valign === "bottom") valign = "baseline";
      textOpts.valign = valign;
    } else if (isAltiumLabel) {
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

  // Allegro TOP_SOLDERPAD：Dark 场 + Clear PIN（Cadence 负片胶片；≠ Pastemask）。
  // 金标样板 02 场为板框 ±2.54 mm（-2.54…162.56）。
  const SOLDERPAD_LAYER = 9100;
  {
    type SpHit = {
      copper: PinPadGeom;
      round: PinPadGeom | undefined;
    };
    const hits: SpHit[] = [];
    for (const row of proj.rows("component_pin")) {
      const { pads, owner, def } = pins.projectPin(row);
      if (owner && Number(owner.placed_flag) === 0) continue;
      let flag = false;
      try {
        const raw = JSON.parse(String(def?.raw_pin_obj || "{}"));
        flag = !!raw.allegroSolderPad;
      } catch {
        flag = false;
      }
      if (!flag) continue;
      const copper = pads.find((c) =>
        copperOrder.includes(normalizeCopperLayerId(c.layer)),
      );
      if (!copper || !(Number(copper.w) > 0) || !(Number(copper.h) > 0)) continue;
      const round = pads.find(
        (c) =>
          (c.shape === "roundrect" || c.shape === "rounded_rectangle") &&
          copperOrder.includes(normalizeCopperLayerId(c.layer)) &&
          Number(c.radius) >= 0,
      );
      hits.push({ copper, round });
    }
    if (hits.length) {
      const margin = 2.54 * MM_TO_DBU;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      const expandXY = (x: number, y: number) => {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      };
      // Cadence 场 ≈ 板框 ±2.54 mm；用铺铜段估板框（Lite Allegro 常无 outline 表）。
      for (const row of proj.rows("copper_pour_segment")) {
        expandXY(cellNum(row, "x1"), cellNum(row, "y1"));
        expandXY(cellNum(row, "x2"), cellNum(row, "y2"));
      }
      if (!(maxX > minX) || !(maxY > minY)) {
        for (const hit of hits) {
          const hx = Math.max(Number(hit.copper.w), Number(hit.copper.h)) / 2;
          expandXY(Number(hit.copper.x) - hx, Number(hit.copper.y) - hx);
          expandXY(Number(hit.copper.x) + hx, Number(hit.copper.y) + hx);
        }
      }
      const img = ensure(SOLDERPAD_LAYER);
      fillPolyPoints(
        img,
        [minX - margin, maxX + margin, maxX + margin, minX - margin],
        [minY - margin, minY - margin, maxY + margin, maxY + margin],
      );
      for (const hit of hits) {
        flashPadOntoImage(img, hit.copper, true, hit.round, maskAsPoly);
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
 * Altium 画线端点的 5 位金标值在比较器 `.4f` 取整时是平局（第 5 位=5）。
 * 金标文本 FS 4.5 且已减 sheet 原点：`19990845/1e5=199.90845`（二进制偏下 → 199.9084）；
 * 导出为绝对坐标 FS 4.6，比较器再 `+(-sheet)`，浮点累加偏上 → 199.9085，
 * 整条 0.127 线宽走线 1px 竖条差（AD065 In3 3.54×0.01）。
 * 对这类平局端点让 6 位坐标 ±1e-6，使 `+(-sheet)` 后的 `.4f` 与金标 5 位值的 `.4f` 一致；
 * 几何偏移 1e-6 mm，非平局端点不动。仅 D01/D02 行、非 G36 区内。
 */
function alignAltiumDrawTies(
  buf: Buffer,
  sheetXMm: number,
  sheetYMm: number,
): Buffer {
  const text = Buffer.from(buf).toString("utf8");
  const m = /%FSLAX(\d)6Y(\d)6\*%/.exec(text);
  if (!m) return buf;
  const sx6 = Math.round(sheetXMm * 1e6);
  const sy6 = Math.round(sheetYMm * 1e6);
  const fix = (tok: string, sheet6: number, sheetMm: number): string => {
    const neg = tok.startsWith("-");
    const digits = neg ? tok.slice(1) : tok;
    const u = (neg ? -1 : 1) * Number.parseInt(digits, 10);
    if (!Number.isFinite(u)) return tok;
    const rel6 = u - sheet6;
    if (rel6 % 10 !== 0) return tok;
    const d5 = (((rel6 / 10) % 10) + 10) % 10;
    if (d5 !== 5) return tok;
    const want = (rel6 / 10 / 1e5).toFixed(4);
    const got = (u / 1e6 + -sheetMm).toFixed(4);
    if (want === got) return tok;
    for (const k of [-1, 1]) {
      const u2 = u + k;
      if ((u2 / 1e6 + -sheetMm).toFixed(4) === want) {
        const body = String(Math.abs(u2)).padStart(digits.length, "0");
        return (u2 < 0 ? "-" : "") + body;
      }
    }
    return tok;
  };
  let inRegion = false;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const out = text.split(/\r?\n/).map((ln) => {
    if (ln.includes("G36")) inRegion = true;
    if (ln.includes("G37")) inRegion = false;
    if (inRegion || !/D0[12]\*$/.test(ln)) return ln;
    return ln
      .replace(/X(-?\d+)/, (_a, t: string) => `X${fix(t, sx6, sheetXMm)}`)
      .replace(/Y(-?\d+)/, (_a, t: string) => `Y${fix(t, sy6, sheetYMm)}`);
  });
  return Buffer.from(out.join(eol), "utf8");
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
  let tieSheet: { x: number; y: number } | null = null;
  if (nameProfile.vendor === "altium") {
    let tx: number | null = null;
    let ty: number | null = null;
    for (const row of proj.rows("project_meta")) {
      if (row.key === "altium_sheet_x_mm") tx = Number(row.value);
      if (row.key === "altium_sheet_y_mm") ty = Number(row.value);
    }
    if (tx != null && ty != null && Number.isFinite(tx) && Number.isFinite(ty)) {
      tieSheet = { x: tx, y: ty };
    }
  }
  for (const L of built.layers) {
    const raw = L.image.exportRs274x();
    if (!raw || !raw.length) continue;
    let buf: Buffer = Buffer.from(raw);
    if (tieSheet) buf = alignAltiumDrawTies(buf, tieSheet.x, tieSheet.y);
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

export {
  projectToGerberFiles,
  projectToGerbvLayers,
  classifyLayer,
  mm,
  dbuMm,
};
export type { GerberExportOptions, GerberExportProfile };
export type { GerberLayerFile, GerberFromProject, LayerKind, GerbvBuiltLayer, GerbvDrillLayer, GerbvFromProject };
