import type { AltiumBoard } from "../types.js";
import { LayerType, mmToStore } from "../layers.js";
import { TableId } from "./context.js";
import type { WriteCtx } from "./context.js";

export function writeComponents(ctx: WriteCtx, src: AltiumBoard): void {
  const bot = ctx.copper - 1;
  src.comps.forEach((comp, ci) => {
    if (!comp.refdes.trim()) return;
    const compId = ctx.board.nextId("component_instance", TableId.ComponentInstance);
    ctx.board.table("component_instance").add({
      id: compId,
      refdes: comp.refdes,
      instance_name: comp.refdes,
      package_name: comp.pattern || comp.libRef,
      symbol_def_id: "0",
      com_def_id: "0",
      x_mm: String(mmToStore(comp.xMm)),
      y_mm: String(mmToStore(comp.yMm)),
      angle_deg: String(comp.angleDeg),
      is_mirrored: comp.onBottom ? "1" : "0",
      layer_id: String(comp.onBottom ? bot : LayerType.Conductor1),
      placed_flag: "1",
    });
    const compNode = ctx.board.addNode(compId);
    ctx.compIdByIndex.set(ci, compId);
    ctx.compNodeByIndex.set(ci, compNode);
    ctx.parentByRef.set(comp.refdes, compNode);
    ctx.stats.placeWritten++;
  });
}