/**
 * hqpcb ProjectTables → libgerbv 几何 → RS-274X / Drill。
 * 坐标：ORM 为 mm/DBU；js-gerbv create_* 默认 mm。
 *
 * 覆盖：走线/丝印/线型图元（直线·弧·椭圆弧·Bezier2/3）；
 * graphic_label → addText（Hershey；中文等走 TTF/OTF fontFile）；
 * area_figure / copper_pour 带孔填充多边形（外环 DARK + 孔 CLEAR/%LPC*%），
 * 边支持直线/弧/贝塞尔采样；圆/椭圆/矩形/圆角矩形/正多边形。
 */
import { cellInt, type ProjectTables } from "../../orm";
import { conductorLayers } from "../board/layerSpan";
import { LayerType } from "../kicad/layers";
import { barcodeCaptions, barcodeLayout, barcodePlotter } from "./gerbvBarcode";
import { altiumStrokeOrigin, createTextLayout, textProperties } from "./textLayout";
import { solderPadFrame } from "./gerbvPhotoplot";
import { isUnplacedOwned } from "../board/objectViews";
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
  PASTE_LAYER_TOP,
  PASTE_LAYER_BOTTOM,
  SILK_LAYER_TOP,
  SILK_LAYER_BOTTOM,
} from "./gerbvCommon";
import { fillPolyPoints } from "./gerbvShapeGeometry";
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
  // 负片板框可以晚于盘类，即使该片的 ETCH 排在盘类之前。
  if (session.exportProfile.vendor === "allegro" &&
      (session.etchAfterPadsLayerIds.size || session.outlineAfterPadsLayerIds.size))
    renderGerbvTraces(session, true);
  context.tBench = renderGerbvGraphics(context);
  if (allegroArtworkLayers) {
    context.tBench = renderGerbvPins(context, {
      onlyLayers: allegroArtworkLayers,
      skipDrills: true,
    });
  }
  return finishGerbvImages(context);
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
  // 日期属于制片作业。按作业提供的历日和书写格式排版，不能依赖系统时钟或文件时间。
  const date = exportProfile.vendor === "altium" ? exportProfile.altiumPrintDate : undefined;
  if (date !== undefined) {
    const fields = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(date);
    const [year, month, day] = [Number(fields?.[1]), Number(fields?.[2]), Number(fields?.[3])];
    const calendar = new Date(Date.UTC(year, month - 1, day));
    // UTC 只用于检查月份、闰年和日数，不转换当地日期。
    if (!fields || calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 ||
        calendar.getUTCDate() !== day) throw new Error("Invalid Altium print date");
  }
  const labels = proj.rows("graphic_label");
  const captions = barcodeCaptions(proj);
  const plot = captions.size && exportProfile.vendor === "altium"
    ? barcodePlotter(proj, altiumStrokeOrigin(proj)) : undefined;
  const layout = createTextLayout(proj, labels, pins.owners, exportProfile);
  for (const source of labels) {
    const parent = captions.get(String(source.id));
    // 仅展开独立变量，旧式单引号同义。保留原标签和条码正文，排版与出片使用同一份文字。
    const variable = date && !parent
      ? /^(?:\.print_date|'\.print_date')(\r\n|\r|\n)?$/i.exec(String(source.text || ""))
      : null;
    const row = variable ? { ...source, text: date + (variable[1] ?? "") } : source;
    const text = String(row.text || "");
    // 仅已按对象树与圆环共同出片的 NC 字符不再单独描一次。
    if (context.plottedDrillLabels.has(String(row.id))) continue;
    if (!text || isUnplacedOwned(pins.owners, String(row.id || "").trim())) continue;
    // Altium 工程参数特殊串：金标常按字面绘制（AD004 `.project_title`/`\n`.revision`）；
    // 转换期已把多枚空白分隔特殊串折成多行，此处不再跳过。
    const props = textProperties(row);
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
    const clear = exportProfile.vendor === "allegro" && context.planeNegLayerIds.has(lid);
    const { xMm, yMm, textOpts } = layout(row, props, clear);
    const code = parent && barcodeLayout(parent, row, xMm, yMm);
    if (code) {
      // 条码和注字在同一局部坐标中一次绘制，镜像与旋转只做一次。
      textOpts.barcode = { ...code.options, plot };
      textOpts.boxWidth = 0;
      textOpts.boxHeight = 0;
      img.addText(code.x, code.y, text, textOpts);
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

  // 全层制片按工程声明补建空图像，仍由同一个 RS-274X 写出器生成单位、坐标格式和结束码。
  // 所有图元处理完才补建，避免空图像参与负片、开窗或丝印运算。无声明的层不创建。
  if (exportProfile.vendor === "altium" && exportProfile.altiumIncludeEmptyLayers) {
    const processLayers = new Set([
      MASK_LAYER_TOP, MASK_LAYER_BOTTOM, PASTE_LAYER_TOP, PASTE_LAYER_BOTTOM,
      SILK_LAYER_TOP, SILK_LAYER_BOTTOM,
    ]);
    for (const [lid, layer] of meta) {
      if (layer.conductor || processLayers.has(lid)) ensure(lid);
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
