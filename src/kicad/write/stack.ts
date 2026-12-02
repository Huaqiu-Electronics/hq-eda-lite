import type { WriteCtx } from "./context";

/** Seed layer_stack from KiCad setup.stackup when present. */
export function writeStack(ctx: WriteCtx): void {
  const src = ctx.src;
  const layers = src?.stackup.layers ?? [];
  if (!layers.length) {
    ctx.stats.notes.push("叠构：无 setup.stackup，保留骨架层表。");
    return;
  }
  const templateId = "1";
  ctx.board.table("layer_stack_template").add({
    id: "1",
    template_key: "kicad_import",
    conductor_count: String(ctx.copper),
    fpc_enabled: "0",
    is_current: "1",
    ordinal: "0",
  });
  let ordinal = 0;
  for (const layer of layers) {
    ctx.board.table("layer_stack").add({
      id: String(ordinal + 1),
      template_id: templateId,
      ordinal: String(ordinal),
      layer_name: layer.name,
      layer_type: layer.type,
      material: layer.material,
      thickness: layer.hasThickness ? String(layer.thicknessMm) : "",
      dielectric: layer.hasEpsilon ? String(layer.epsilonR) : "",
      loss_tangent: layer.hasLoss ? String(layer.lossTangent) : "",
    });
    ordinal++;
  }
  ctx.stats.notes.push(`叠构：写入 ${ordinal} 层 stackup。`);
}
