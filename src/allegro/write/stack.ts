import type { WriteCtx } from "./context.js";

const kDielThickMm = 0.2;
const kCuThickMm = 0.035;

/** Match V5 AllegroStackWrite::copperFunction — Plane vs Signal by alias. */
function copperLayerType(alias: string): "plane" | "signal" {
  const lower = alias.toLowerCase();
  if (
    lower.includes("gnd") ||
    lower.includes("pwr") ||
    lower.includes("power") ||
    lower.includes("plane") ||
    lower.includes("dummy")
  ) {
    return "plane";
  }
  return "signal";
}

/** Record ETCH names in layer_stack. Copper Gerber ids still come from the skeleton. */
export function writeStack(ctx: WriteCtx): void {
  const copper = ctx.copper;
  const names = ctx.src.layerNames;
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
  const pourLayers = new Set(
    (ctx.src.pours || []).map((p) => p.layerIndex).filter((i) => i >= 0),
  );
  for (let i = 0; i < copper; i++) {
    if (i > 0) addRow(`Dielectric ${i}`, "dielectric", kDielThickMm);
    const name = names[i] || `Signal ${i + 1}`;
    // Inner Dynamic Shape hosts are often aliased L3/signal but plotted Negative.
    const innerPour = i > 0 && i < copper - 1 && pourLayers.has(i);
    addRow(name, innerPour ? "plane" : copperLayerType(name), kCuThickMm);
  }
  ctx.stats.notes.push(`叠构：写入 ${ordinal} 层 stackup。`);
}
