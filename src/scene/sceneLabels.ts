import { cellInt, cellNum, type ProjectTables } from "../../orm";
import type { Row } from "../board/boardEdit";
import { isUnplacedOwned } from "../board/objectViews";
import { resolveDefaultCjkFont, resolveExactFontFile } from "../export/cjkFont";
import { resolveGerberExportProfile } from "../export/gerberExportProfile";
import { createTextLayout, textProperties } from "../export/textLayout";
import { labelVector, type LabelVector } from "./labelVector";

// 优先保证离线可重现。缺字面时英文可用随包 Open Sans，中文需有 Unicode 字库。
function previewFont(unicode: boolean, bold: boolean) {
  if (unicode) return resolveDefaultCjkFont();
  return resolveExactFontFile("Open Sans", { bold }) ?? resolveExactFontFile("Open Sans");
}

/** 英制 Allegro 胶片先在指定的小数位落点，再投影回毫米。 */
function allegroFilm(proj: ProjectTables) {
  let scale = 1e6;
  for (const row of proj.rows("layer_stack")) {
    const flags = String(row.fpc_layer || "").split(/\s+/);
    if (flags.includes("film_metric")) return;
    for (const flag of flags) {
      const digits = /^film_inch_digits_([1-5])$/.exec(flag);
      if (digits) scale = 10 ** Number(digits[1]);
    }
  }
  return { x: 0, y: 0, scale };
}

/** 每枚标注仍然只对应一个可选对象。返回是否需要沿用 AD 底丝印的初始显隐。 */
export function appendLabels(proj: ProjectTables, items: unknown[], owners: Map<string, Row>) {
  const labels = proj.rows("graphic_label");
  if (!labels.length) return false;
  const profile = resolveGerberExportProfile(undefined, proj);
  const layout = createTextLayout(proj, labels, owners, profile, previewFont);
  const film = profile.image.inchApertureQuantize ? allegroFilm(proj) : undefined;
  let hasAdSilk = false;
  for (const row of labels) {
    const text = row.text || "";
    if (!text || isUnplacedOwned(owners, row.id)) continue;
    const props = textProperties(row);
    const adText = props?.source === "altium";
    const boxed = adText && cellInt(row, "is_use_ttfonts") !== 0;
    if (adText && cellInt(row, "layer_id") === 1005) hasAdSilk = true;
    // 导入的 KiCad 字形已经作为 area_figure 落库，不能再叠一层替代字体。
    const renderCache = props?.kicadRenderCache === true;
    let vector: LabelVector | undefined;
    let fontFallback = false;
    if (!renderCache) {
      try {
        const { xMm, yMm, textOpts, substituted } = layout(row, props);
        vector = labelVector(xMm, yMm, text, textOpts, film);
        fontFallback = substituted || !vector;
      } catch {
        // 损坏或缺失的单个字面不应阻止打开整板。保留原文并标识浏览器降级绘制。
        fontFallback = true;
      }
    }
    items.push({
      kind: "label",
      align: row.text_align || "left",
      baseline: row.text_baseline || "top",
      boxWidth: boxed ? cellNum(row, "box_width_mm") : 0,
      boxHeight: boxed ? cellNum(row, "box_height_mm") : 0,
      layer_id: cellInt(row, "layer_id"),
      xs: [cellNum(row, "origin_x_mm")],
      ys: [cellNum(row, "origin_y_mm")],
      width: Math.max(cellNum(row, "font_size_mm"), cellNum(row, "text_height_mm")),
      angle: cellNum(row, "rotation_deg"),
      mirrored: cellInt(row, "is_mirrored") !== 0,
      designator: cellInt(row, "is_designator") !== 0,
      text, vector, renderCache, fontFallback,
    });
  }
  return hasAdSilk;
}
