import type { AltiumBoard } from "../types.js";
import { TableId, WriteCtx } from "./context.js";

/** Bind 3D model metadata; STEP zlib inflate omitted in lite. */
export function writeModels(ctx: WriteCtx, src: AltiumBoard): void {
  if (!src.models.length && !src.bodies.length) return;
  const modelById = new Map(src.models.map((m) => [m.id.toUpperCase(), m]));
  let binds = 0;
  for (const body of src.bodies) {
    const compIdx = body.compIndex;
    const compId =
      compIdx >= 0 ? ctx.compIdByIndex.get(compIdx) : undefined;
    if (!compId) continue;
    const mid = body.modelId.trim().toUpperCase();
    const model = modelById.get(mid);
    const defId = ctx.edit.nextId("component_def", TableId.ComponentDef);
    ctx.edit.table("component_def").add({
      id: defId,
      name: body.modelName || model?.name || mid,
      rx: String(body.rotXDeg),
      ry: String(body.rotYDeg),
      rz: String(body.rotZDeg),
      dx: String(body.x2dMm),
      dy: String(body.y2dMm),
      dz: String(body.dzMm),
      standoff: String(body.standoffMm),
      has_standoff: body.standoffMm > 0 ? "1" : "0",
      seatZ: "0",
    });
    ctx.edit.addNode(defId);
    binds++;
  }
  ctx.stats.notes.push(
    `models: catalog=${src.models.length} binds=${binds} (STEP zlib not inflated)`,
  );
}