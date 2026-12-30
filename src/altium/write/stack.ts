import { projectPlotSettings } from "../plot.js";
import type { AltiumBoard } from "../types.js";
import type { WriteCtx } from "./context.js";

// 厚度常量均为毫米，仅供未提供正厚度的层使用。
const kMaskThickMm = 0.4 * 0.0254;
const kDielThickMm = 0.2;
const kCuThickMm = 0.035;

export function writeStack(ctx: WriteCtx): number {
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

  // 制片选项进入正式叠构，不删除焊盘栈，也不改变负片连接槽或编辑几何。
  const { suppressMid: suppress, gridNm } = projectPlotSettings(ctx.src.sourcePath);
  // 制片步长独立于编辑精度。工程没有原点时不假定零坐标。
  if (ctx.src.sheet.valid && ctx.src.sheet.originAu && gridNm) {
    ctx.edit.table("project_meta").add({ key: "gerber_grid_nm", value: String(gridNm) });
  }
  let ordinal = 0;
  // ordinal 是整个物理栈的序号，含介质与阻焊，不能用它作为导体编号。
  const addRow = (
    name: string,
    type: string,
    thick: number,
    material = "",
    diel = "",
    unusedSlot = 0,
    signalRole = "",
  ) => {
    ctx.board.table("layer_stack").add({
      id: String(++ordinal),
      template_id: templateId,
      ordinal: String(ordinal - 1),
      layer_name: name,
      layer_type: type,
      ...(signalRole ? { function_name: signalRole } : {}),
      material,
      thickness: thick > 0 ? String(thick) : "",
      dielectric: diel,
      loss_tangent: "",
      ...(unusedSlot ? { pin_suppressed: "1" } : {}),
      // 过孔有独立的起止层，逻辑顶底层仍是其外层盘径及保留槽。
      ...(unusedSlot >= 2 && unusedSlot <= 31 ? { via_suppressed: "1" } : {}),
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
  // 物理链首尾不等于逻辑 TOP/BOTTOM 时，单独写出信号功能。不能把层挪到
  // 首尾，否则会改变盲孔跨度。可编辑层名不参与此映射。
  const top = cuRows.findIndex(c => c.altiumIndex === 1);
  const bottom = cuRows.findIndex(c => c.altiumIndex === 32);
  const explicitFaces = top >= 0 && bottom >= 0 && (top !== 0 || bottom !== cuRows.length - 1);
  for (let i = 0; i < cuRows.length; i++) {
    const cu = cuRows[i]!;
    // 每对相邻导体只写一次介质，使用后一个导体携带的层间参数。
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
    // 通孔焊盘跨物理全栈。逻辑 TOP/BOTTOM 也可能位于两层导体之间。
    const thick =
      cu.hasCopper && cu.copperMm > 0 ? cu.copperMm : kCuThickMm;
    addRow(
      cu.name || (cu.isPlane ? `Plane ${i + 1}` : `Signal ${i + 1}`),
      cu.isPlane ? "plane" : "signal",
      thick, "", "",
      suppress && i > 0 && i + 1 < cuRows.length && !cu.isPlane &&
        cu.altiumIndex >= 1 && cu.altiumIndex <= 32 ? cu.altiumIndex : 0,
      !explicitFaces ? "" : i === top ? "Top Signal" : i === bottom ? "Bottom Signal" : "",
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
  // 后续过孔建栈使用同一次读取的有效步长。
  return ctx.src.sheet.valid && ctx.src.sheet.originAu ? gridNm : 0;
}

export function noteView(board: AltiumBoard): string {
  if (board.sheet.valid) {
    return `sheet ${board.sheet.widthMm.toFixed(1)}x${board.sheet.heightMm.toFixed(1)}mm`;
  }
  return "view: 默认骨架 layer/view";
}