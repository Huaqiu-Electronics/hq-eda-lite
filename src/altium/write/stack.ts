import type { AltiumBoard } from "../types.js";
import type { WriteCtx } from "./context.js";

const kMaskThickMm = 0.4 * 0.0254;
const kDielThickMm = 0.2;
const kCuThickMm = 0.035;

export function writeStack(ctx: WriteCtx): void {
  const stack = ctx.src.stack;
  const copper = ctx.copper;
  const templateId = "1";
  ctx.board.table("layer_stack_template").add({
    id: templateId,
    template_key: "altium_import",
    conductor_count: String(copper),
    fpc_enabled: "0",
    is_current: "1",
    ordinal: "0",
  });

  let ordinal = 0;
  const addRow = (
    name: string,
    type: string,
    thick: number,
    material = "",
    diel = "",
  ) => {
    ctx.board.table("layer_stack").add({
      id: String(++ordinal),
      template_id: templateId,
      ordinal: String(ordinal - 1),
      layer_name: name,
      layer_type: type,
      material,
      thickness: thick > 0 ? String(thick) : "",
      dielectric: diel,
      loss_tangent: "",
    });
  };

  // Keep inferred stack values distinguishable from manufacturing requirements.
  const defaults: string[] = [];
  if (stack.copper.length !== copper || stack.copper.some(c => !c.hasCopper || !(c.copperMm > 0))) defaults.push("copper");
  if (stack.copper.length !== copper || stack.copper.slice(1).some(c => !c.hasDiel || !(c.dielMm > 0))) defaults.push("dielectric");
  ctx.edit.table("project_meta").add({ key: "altium_stack_defaults", value: defaults.join(",") });
  let cuRows = stack.copper.slice();
  if (cuRows.length > copper) {
    const bottom = cuRows[cuRows.length - 1]!;
    cuRows = cuRows.slice(0, copper);
    cuRows[cuRows.length - 1] = bottom;
  }
  while (cuRows.length < copper) {
    cuRows.push({
      altiumIndex: cuRows.length === copper - 1 ? 32 : 1 + cuRows.length,
      name:
        cuRows.length === 0
          ? "Top Layer"
          : cuRows.length === copper - 1
            ? "Bottom Layer"
            : `Mid-Layer ${cuRows.length}`,
      hasCopper: true,
      copperMm: kCuThickMm,
      hasDiel: false,
      dielMm: 0,
      dielMaterial: "",
      dielConst: 0,
      dielType: 0,
    });
  }

  if (stack.hasMaskTop) {
    addRow("Top Solder Mask", "soldermask", stack.maskTopMm || kMaskThickMm);
  }
  for (let i = 0; i < cuRows.length; i++) {
    const cu = cuRows[i]!;
    if (i > 0) {
      const dielMm = cu.hasDiel && cu.dielMm > 0 ? cu.dielMm : kDielThickMm;
      addRow(
        cu.dielMaterial || `Dielectric ${i}`,
        "dielectric",
        dielMm,
        cu.dielMaterial,
        cu.dielConst > 0 ? String(cu.dielConst) : "",
      );
    }
    const thick =
      cu.hasCopper && cu.copperMm > 0 ? cu.copperMm : kCuThickMm;
    addRow(
      cu.name || (cu.isPlane ? `Plane ${i + 1}` : `Signal ${i + 1}`),
      cu.isPlane ? "plane" : "signal",
      thick,
    );
  }
  if (stack.hasMaskBot) {
    addRow(
      "Bottom Solder Mask",
      "soldermask",
      stack.maskBotMm || kMaskThickMm,
    );
  }
  ctx.stats.notes.push(`叠构：写入 ${ordinal} 层 stackup。`);
}

export function noteView(board: AltiumBoard): string {
  if (board.sheet.valid) {
    return `sheet ${board.sheet.widthMm.toFixed(1)}x${board.sheet.heightMm.toFixed(1)}mm`;
  }
  return "view: 默认骨架 layer/view";
}