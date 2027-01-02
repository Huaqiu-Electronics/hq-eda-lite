import type { WriteCtx } from "./context.js";

const kDielThickMm = 0.2;
const kCuThickMm = 0.035;

/** Record ETCH names in layer_stack. Copper Gerber ids still come from the skeleton. */
export function writeStack(ctx: WriteCtx): void {
  const copper = ctx.copper;
  const names = ctx.src.layerNames;
  const types = ctx.src.layerTypes ?? [];
  const templateId = "1";
  ctx.board.table("layer_stack_template").add({
    id: templateId,
    template_key: "allegro_import",
    conductor_count: String(copper),
    fpc_enabled: "0",
    is_current: "1",
    ordinal: "0",
  });
  let ordinal = 0;
  const addRow = (name: string, type: string, thick: number) => {
    ctx.board.table("layer_stack").add({
      id: String(++ordinal),
      template_id: templateId,
      ordinal: String(ordinal - 1),
      layer_name: name,
      layer_type: type,
      thickness: String(thick),
    });
  };
  const suppress = ctx.src.viaSuppressByLayer ?? [];
  const dynamic = ctx.src.suppressDynamicByLayer ?? [];
  const plotNeg = ctx.src.plotNegByLayer ?? [];
  const etchAfter = ctx.src.etchAfterPadsByLayer ?? [];
  const filmOutline = ctx.src.filmOutlineByLayer ?? [];
  const filmUndefZero = ctx.src.filmUndefZeroByLayer ?? [];
  const filmTooling = ctx.src.filmToolingByLayer ?? [];
  for (let i = 0; i < copper; i++) {
    if (i > 0) addRow(`Dielectric ${i}`, "dielectric", kDielThickMm);
    const name = names[i] || `Signal ${i + 1}`;
    // 只认 ETCH flags bit 0x8000；缺表时默认 signal，禁止层名 gnd|pwr 启发。
    const typ =
      types.length === copper ? types[i]! : "signal";
    const viaSup = suppress.length === copper && suppress[i] ? 1 : 0;
    // DYNAMIC=2：与 YES=1 分流。via_suppressed 仍为 1，导出按三态读 pin_suppressed。
    const pinSup =
      dynamic.length === copper && dynamic[i] ? 2 : viaSup;
    const neg = plotNeg.length === copper && plotNeg[i] ? 1 : 0;
    ctx.board.table("layer_stack").add({
      id: String(++ordinal),
      template_id: templateId,
      ordinal: String(ordinal - 1),
      layer_name: name,
      layer_type: typ,
      thickness: String(kCuThickMm),
      pin_suppressed: String(pinSup),
      // 已解析的实例槽不再用盘心是否位于铜岛内作第二次选择。
      via_suppressed: String(ctx.src.resolvedViaLayers?.has(i) ? 0 : viaSup),
      plot_negative: String(neg),
      fpc_layer: [
        etchAfter.length === copper && etchAfter[i] ? "etch_after_pads" : "",
        filmOutline.length === copper && filmOutline[i] ? "film_outline" : "",
        // 已按片展开的板框不能再触发共享板框的第二次曝光。
        neg && filmOutline.length === copper && filmOutline[i] && ctx.src.outlineAfterPadsByLayer?.[i]
          ? "outline_after_pads" : "",
        filmOutline.length === copper && filmOutline[i] && filmUndefZero[i] ? "film_undef_zero" : "",
        filmTooling.length === copper && filmTooling[i] ? "film_tooling" : "",
        ctx.src.filmMetric ? "film_metric" : "",
        ctx.src.filmInchDigits ? `film_inch_digits_${ctx.src.filmInchDigits}` : "",
      ]
        .filter(Boolean)
        .join(" "),
    });
  }
  ctx.stats.notes.push(`叠构：写入 ${ordinal} 层 stackup。`);
}
