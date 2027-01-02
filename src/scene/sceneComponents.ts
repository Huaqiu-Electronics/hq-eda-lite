import type { ProjectTables } from "../../orm";
import { componentView, type pinOwners } from "../board/objectViews";

/** 只传递模型属性，兼容旧工程的非 JSON 属性。 */
function attributes(raw: string) {
  if (!raw) return {};
  try {
    return JSON.parse(raw) ?? {};
  } catch {
    return {};
  }
}

/** 收集已有装配外轮廓。输入为板坐标 DBU，场景只保存毫米。 */
export class BodyContours {
  readonly byOwner = new Map<string, { ring: number[][]; height: number }[]>();

  add(id: string | undefined, diameter: number, xs: number[], ys: number[]) {
    if (!id || !(diameter > 0) || xs.length < 3 || xs.length !== ys.length) return;
    const ring = xs.map((x, i) => [x / 1e6, ys[i]! / 1e6]);
    if (xs[0] === xs[xs.length - 1] && ys[0] === ys[ys.length - 1]) ring.pop();
    if (ring.length < 3 || !ring.every(pt => pt.every(Number.isFinite))) return;
    // figure_type=5 复用直径列表示挤出高度，限制与原生视图一致。
    if (!this.byOwner.has(id)) this.byOwner.set(id, []);
    this.byOwner.get(id)!.push({ ring, height: Math.min(diameter / 1e6, 12) });
  }
}

/** 只发送毫米、角度和局部比例。二进制几何按字符串定义 ID 单独读取。 */
export function sceneComponents(proj: ProjectTables, owners?: ReturnType<typeof pinOwners>, bodies?: BodyContours) {
  // 自定义焊盘可能只投影成铜区。保留原始引脚中心范围，区分纯图形与缺少矩形焊盘的器件。
  const bounds = new Map<string, number[]>();
  if (owners) {
    for (const pin of proj.rows("component_pin")) {
      const id = owners.get(pin.id)?.id;
      if (!id) continue;
      const x = Number(pin.abs_x_mm) / 1e6, y = Number(pin.abs_y_mm) / 1e6;
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const b = bounds.get(id);
      if (!b) bounds.set(id, [x, y, x, y]);
      else {
        b[0] = Math.min(b[0]!, x);
        b[1] = Math.min(b[1]!, y);
        b[2] = Math.max(b[2]!, x);
        b[3] = Math.max(b[3]!, y);
      }
    }
  }
  const defs = new Map(proj.rows("component_def").map(d => [d.id, d]));
  function placement(id: string, scale: unknown, opposite: unknown) {
    const d = defs.get(id);
    if (!d) return;
    const dz = Number(d.dz || 0), standoff = Number(d.standoff || 0);
    const seat = Number(d.seatZ || 0);
    // 仅对缺少安装信息的旧数据推断穿板脚。显式的零偏移不可重新居中。
    const through = !Number(d.has_standoff) && standoff < -0.0254 && Math.abs(standoff - dz) > 0.05;
    const valid = Array.isArray(scale) && scale.length === 3 && scale.every(v => Number.isFinite(v) && v > 0);
    return { com_def_id: id, has_step: !!proj.stepBlob(d.id)?.length,
      model_scale: valid ? scale : undefined, model_opposite: opposite === true || undefined,
      rx: Number(d.rx), ry: Number(d.ry), rz: Number(d.rz),
      dx: Number(d.dx), dy: Number(d.dy), dz, standoff,
      has_standoff: !!Number(d.has_standoff), z_shift: (through ? 0 : dz) - seat };
  }
  return proj.rows("component_instance").map(row => {
    // null 表示核实无引脚。旧场景未传此字段时保留原回退逻辑。
    const c = { ...componentView(row), body_contours: bodies?.byOwner.get(row.id),
      pin_bounds: owners ? bounds.get(row.id) ?? null : undefined };
    if (!c.com_def_id) return c;
    const attrs = attributes(row.custom_attr_raw);
    const main = placement(c.com_def_id, attrs.model_scale, attrs.model_opposite);
    if (!main) return c;
    const parts = [];
    if (Array.isArray(attrs.model_parts)) {
      for (const part of attrs.model_parts) {
        const p = placement(part?.id, part?.model_scale, part?.model_opposite);
        if (p?.has_step) parts.push(p);
      }
    }
    // 有 STEP 的器件只需轻量预览，避免重复发送复杂投影。
    return { ...c, ...main, body_contours: main.has_step ? undefined : c.body_contours, model_parts: parts.length ? parts : undefined };
  });
}
