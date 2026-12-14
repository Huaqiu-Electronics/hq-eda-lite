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
  const plotNeg = ctx.src.plotNegByLayer ?? [];
  for (let i = 0; i < copper; i++) {
    if (i > 0) addRow(`Dielectric ${i}`, "dielectric", kDielThickMm);
    const name = names[i] || `Signal ${i + 1}`;
    // 只认 ETCH flags bit 0x8000；缺表时默认 signal，禁止层名 gnd|pwr 启发。
    const typ =
      types.length === copper ? types[i]! : "signal";
    const viaSup = suppress.length === copper && suppress[i] ? 1 : 0;
    const neg = plotNeg.length === copper && plotNeg[i] ? 1 : 0;
    ctx.board.table("layer_stack").add({
      id: String(++ordinal),
      template_id: templateId,
      ordinal: String(ordinal - 1),
      layer_name: name,
      layer_type: typ,
      thickness: String(kCuThickMm),
      pin_suppressed: String(viaSup),
      via_suppressed: String(viaSup),
      plot_negative: String(neg),
    });
  }
  ctx.stats.notes.push(`叠构：写入 ${ordinal} 层 stackup。`);
}
