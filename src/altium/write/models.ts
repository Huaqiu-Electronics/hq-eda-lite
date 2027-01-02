import { inflateSync } from "node:zlib";
import { encodeBlobCell, zipStoreFile } from "../../kicad/write/models.js";
import type { AltiumBoard } from "../types.js";
import { TableId, type WriteCtx } from "./context.js";

/** UUID 在不同版本的 Models 与 Bodies 中可能带花括号。 */
function modelKey(id: string) {
  return id.trim().replace(/^\{|\}$/g, "").toUpperCase();
}

/** 模型目录存压缩 STEP，装配变换来自实例下的 ComponentBody。 */
export function writeModels(ctx: WriteCtx, src: AltiumBoard): void {
  const models = new Map(src.models.filter(m => m.zlibStep.length).map(m => [modelKey(m.id), m]));
  const instances = new Map(ctx.edit.rows("component_instance").map(c => [c.id, c]));
  const payloads = new Map<string, string>();
  const defs = new Map<string, string>();
  // 一个封装可引用多条 ComponentBody，例如排针或芯片与插座。
  const parts = new Map<string, { id: string; model_opposite?: boolean }[]>();
  const oppositePrimary = new Set<string>();
  let binds = 0;
  for (const body of src.bodies) {
    const host = src.comps[body.compIndex];
    const inst = instances.get(ctx.compIdByIndex.get(body.compIndex) ?? "");
    const mid = modelKey(body.modelId);
    const model = models.get(mid);
    if (!host || !inst || !mid || !model) continue;
    if (!payloads.has(mid)) {
      try {
        const step = inflateSync(model.zlibStep, { maxOutputLength: 128 * 1024 * 1024 });
        if (!step.subarray(0, 512).includes("ISO-10303-21")) throw Error("invalid STEP");
        payloads.set(mid, encodeBlobCell(zipStoreFile("model.step", step, true)));
      } catch {
        // 破损目录条目不能阻止同一封装的后续模型或其它器件显示。
        payloads.set(mid, "");
        ctx.stats.notes.push("STEP unavailable: " + model.name);
      }
    }
    const step = payloads.get(mid);
    if (!step) continue;
    // MODEL.2D 坐标是板坐标，先反旋转，再撤销底面 Y 翻转。
    const rad = host.angleDeg * Math.PI / 180;
    const x = body.x2dMm - host.xMm, y = body.y2dMm - host.yMm;
    const dx = x * Math.cos(rad) + y * Math.sin(rad);
    const dy = (y * Math.cos(rad) - x * Math.sin(rad)) * (host.onBottom ? -1 : 1);
    // 反向投影翻转模型，不改实例或焊盘的板面，Z 偏移在查看器按实际板厚计算。
    const opposite = body.projection != null && (body.projection === 1) !== !!host.onBottom;
    const rx = body.rotXDeg + (opposite ? 180 : 0);
    const angle = (opposite ? -body.rotZDeg : body.rotZDeg) - body.rot2dDeg + (host.onBottom ? host.angleDeg : -host.angleDeg);
    const rz = ((angle % 360 + 540) % 360) - 180;
    // 同一目录模型可以有多套贴装方向。量化精度与 PCB_V5 定义键一致。
    const key = [mid, ...[rx, body.rotYDeg, rz].map(n => n.toFixed(3)),
      ...[dx, dy, body.dzMm, body.standoffMm].map(n => n.toFixed(4))].join("|");
    let id = defs.get(key);
    if (!id) {
      id = ctx.edit.nextId("component_def", TableId.ComponentDef);
      ctx.edit.table("component_def").add({
        id, name: body.modelName || model.name || mid, step,
        rx: String(rx), ry: String(body.rotYDeg), rz: String(rz),
        dx: String(dx), dy: String(dy), dz: String(body.dzMm),
        standoff: String(body.standoffMm), has_standoff: "1", seatZ: "0",
      });
      ctx.edit.addNode(id);
      defs.set(key, id);
    }
    if (Number(inst.com_def_id)) {
      if (!parts.has(inst.id)) parts.set(inst.id, []);
      parts.get(inst.id)!.push({ id, model_opposite: opposite || undefined });
      continue;
    }
    if (opposite) oppositePrimary.add(inst.id);
    inst.com_def_id = id;
    binds++;
  }
  for (const key of new Set([...parts.keys(), ...oppositePrimary])) {
    const inst = instances.get(key)!;
    // 用原有属性通道保存附属定义的字符串主键。
    try {
      const attrs = JSON.parse(inst.custom_attr_raw || "{}");
      if (attrs && typeof attrs === "object" && !Array.isArray(attrs))
        inst.custom_attr_raw = JSON.stringify({ ...attrs, model_parts: parts.get(key),
          model_opposite: oppositePrimary.has(key) || undefined });
    } catch {
      // 保留旧版非 JSON 属性。
    }
  }
  ctx.stats.notes.push(`models: catalog=${src.models.length} defs=${defs.size} binds=${binds}`);
}
