import { inflateSync } from "node:zlib";
import { encodeBlobCell, zipStoreFile } from "../../kicad/write/models.js";
import type { AltiumBody, AltiumBoard } from "../types.js";
import { TableId, type WriteCtx } from "./context.js";

// 按解压后字节数限制单个装配，兼容大型子板并保持明确上限。
const MAX_STEP_BYTES = 192 * 1024 * 1024;

/** UUID 在不同版本的 Models 与 Bodies 中可能带花括号。 */
function modelKey(id: string) {
  return id.trim().replace(/^\{|\}$/g, "").toUpperCase();
}

/** 仅当相反的四分之一转角唯一吻合原机械轮廓时改向。 */
function outlineYaw(body: AltiumBody, load: () => Buffer, yaw: number, bottom: boolean): number {
  if (body.pts.length < 4 || Math.abs(body.rot2dDeg % 180) !== 90) return yaw;
  const bounds = () => [Infinity, Infinity, -Infinity, -Infinity];
  const extend = (box: number[], x: number, y: number) => {
    box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
  };
  const expected = bounds();
  for (const p of body.pts) {
    if (p.isArc) return yaw;
    extend(expected, p.xMm - body.x2dMm, (p.yMm - body.y2dMm) * (bottom ? -1 : 1));
  }
  // 中心对称的轮廓无法判别正负，子装配的顶点也不直接位于根坐标系。
  if (Math.abs(expected[0] + expected[2]) + Math.abs(expected[1] + expected[3]) < .5) return yaw;
  const text = load().toString("latin1");
  if (!text.includes(".MILLI.") || /MAPPED_ITEM|ITEM_DEFINED_TRANSFORMATION/.test(text)) return yaw;
  const ids = new Set<string>();
  for (const m of text.matchAll(/VERTEX_POINT\s*\(\s*'[^']*'\s*,\s*#(\d+)\s*\)/g)) ids.add(m[1]);
  // 只用拓扑顶点，排除圆心、辅助坐标架和样条控制点。
  const [rx, ry, rz] = [body.rotXDeg, body.rotYDeg, yaw].map(d => d * Math.PI / 180);
  const actual = bounds();
  const point = /#(\d+)\s*=\s*CARTESIAN_POINT\s*\(\s*'[^']*'\s*,\s*\(\s*([+\d.Ee-]+)\s*,\s*([+\d.Ee-]+)\s*,\s*([+\d.Ee-]+)\s*\)/g;
  for (const m of text.matchAll(point)) {
    if (!ids.delete(m[1])) continue;
    const [x, y, z] = m.slice(2).map(Number);
    const u = Math.cos(ry) * x + Math.sin(ry) * (Math.sin(rx) * y + Math.cos(rx) * z);
    const v = Math.cos(rx) * y - Math.sin(rx) * z;
    extend(actual, Math.cos(rz) * u - Math.sin(rz) * v, Math.sin(rz) * u + Math.cos(rz) * v);
  }
  if (ids.size || !actual.every(Number.isFinite)) return yaw;
  // 正负 90° 相差 180°，因此反向后的两对极值互换并变号。
  const error = (alt: boolean) => Math.max(...expected.map((v, i) => Math.abs(v - (alt ? -actual[i ^ 2] : actual[i]))));
  return error(false) > .5 && error(true) < .01 ? yaw + 2 * body.rot2dDeg : yaw;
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
  // 同一安装面上的贴片焊盘提供独立的面向依据。多层、跨面器件不参与推断。
  const smd = new Map<number, boolean>();
  for (const pad of src.pads) {
    const host = src.comps[pad.compIndex];
    if (!host) continue;
    const aligned = !pad.thruHole && pad.altiumLayer === (host.onBottom ? 32 : 1);
    smd.set(pad.compIndex, aligned && smd.get(pad.compIndex) !== false);
  }
  const bodyCounts = new Map<number, number>();
  for (const b of src.bodies) bodyCounts.set(b.compIndex, (bodyCounts.get(b.compIndex) ?? 0) + 1);
  let binds = 0;
  for (const body of src.bodies) {
    const host = src.comps[body.compIndex];
    const inst = instances.get(ctx.compIdByIndex.get(body.compIndex) ?? "");
    const mid = modelKey(body.modelId);
    const model = models.get(mid);
    if (!host || !inst || !mid || !model) continue;
    if (!payloads.has(mid)) {
      try {
        const step = inflateSync(model.zlibStep, { maxOutputLength: MAX_STEP_BYTES });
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
    // 单体贴片复制翻面后投影标志可能过期。仅零高度、平放且居中时采信同面焊盘。
    const flatSmd = smd.get(body.compIndex) && bodyCounts.get(body.compIndex) === 1 &&
      body.dzMm === 0 && body.standoffMm === 0 && body.rotXDeg === 0 && body.rotYDeg === 0 &&
      Math.hypot(x, y) < 0.001;
    const opposite = !flatSmd && body.projection != null && (body.projection === 1) !== !!host.onBottom;
    const rx = body.rotXDeg + (opposite ? 180 : 0);
    const yaw = (opposite ? -body.rotZDeg : body.rotZDeg) - body.rot2dDeg;
    const checked = opposite ? yaw : outlineYaw(body,
      () => inflateSync(model.zlibStep, { maxOutputLength: MAX_STEP_BYTES }), yaw, !!host.onBottom);
    const angle = checked + (host.onBottom ? host.angleDeg : -host.angleDeg);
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
  // 同一封装的引脚可来自 STEP，外壳来自独立拉伸体。省略缺省类型和失联模型的投影。
  const extrusions = new Map<string, { name: string; x: number; y: number; z_min: number;
    z_max: number; radius?: number; cx?: number; cy?: number; model_opposite?: boolean }[]>();
  for (const [i, body] of src.bodies.entries()) {
    // 圆柱须垂直板面，且轴向长度与源上下界一致。不能把倾斜圆柱画成竖直引脚。
    const { cylinderRadiusMm: radius, cylinderHeightMm: height } = body;
    const cylinder = radius && radius > 0 && Number.isFinite(radius) && height && height > 0 &&
      body.rotXDeg % 180 === 0 && body.rotYDeg % 180 === 0 &&
      Math.abs(body.heightMm - body.standoffMm - height) < .001;
    if ((!body.isExtrusion && !cylinder) || body.pts.length < 3 || payloads.get(modelKey(body.modelId))) continue;
    const inst = instances.get(ctx.compIdByIndex.get(body.compIndex) ?? "");
    const host = src.comps[body.compIndex];
    const { standoffMm: z_min, heightMm: z_max } = body;
    if (!host || !inst || !Number(inst.com_def_id) || !(z_max > z_min) ||
        !Number.isFinite(z_min) || !Number.isFinite(z_max)) continue;
    // 沿用面积图形的名称和原点区分同名引脚，避免重复存储展开后的圆弧。
    let x = Infinity, y = Infinity;
    for (const p of body.pts) {
      x = Math.min(x, p.xMm);
      y = Math.min(y, p.yMm);
    }
    const opposite = body.projection != null && (body.projection === 1) !== !!host.onBottom;
    if (!extrusions.has(inst.id)) extrusions.set(inst.id, []);
    extrusions.get(inst.id)!.push({ name: body.name?.trim() || `body_${i}`, x, y, z_min, z_max,
      ...(cylinder && { radius, cx: body.x2dMm, cy: body.y2dMm }),
      model_opposite: opposite || undefined });
  }
  for (const key of new Set([...parts.keys(), ...oppositePrimary, ...extrusions.keys()])) {
    const inst = instances.get(key)!;
    // 用原有属性通道保存附属定义的字符串主键。
    try {
      const attrs = JSON.parse(inst.custom_attr_raw || "{}");
      if (attrs && typeof attrs === "object" && !Array.isArray(attrs))
        inst.custom_attr_raw = JSON.stringify({ ...attrs, model_parts: parts.get(key),
          model_extrusions: extrusions.get(key),
          model_opposite: oppositePrimary.has(key) || undefined });
    } catch {
      // 保留旧版非 JSON 属性。
    }
  }
  ctx.stats.notes.push(`models: catalog=${src.models.length} defs=${defs.size} binds=${binds}`);
}
