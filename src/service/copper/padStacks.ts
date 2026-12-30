import { boardError, type Row } from "../../board/boardEdit";
import { normalizePadShape } from "../../board/pinGeometry";
import { loadPadGeometryOuterEdges, padContourPoints } from "../../board/padContour";
import type { PadShapeInput } from "../../board/copper/padShape";

type Project = { rows(name: string): Row[] };
type Choice = { regular?: Row; anti?: Row; regularCount: number };

function scoped(scope: string, layers: string[]) {
  switch ((scope || "").trim().toLowerCase()) {
    case "top": case "top_only": case "begin": return layers.slice(0, 1);
    case "bottom": case "bottom_only": case "end": return layers.slice(-1);
    case "inner": case "internal": case "internal_only": return layers.slice(1, -1);
    case "all": case "through": case "all_conductors": return layers;
    default: return [];
  }
}

function dimensions(g: Row) {
  const diameter = Number(g.diameter_mm || 0);
  const shape = Number(g.geometry_type) === 6 && !g.shape_class ? "regularpolygon" :
    normalizePadShape(g.shape_class, Number(g.geometry_type), diameter ? "circle" : "rect");
  const w = Number(g.width_mm || 0), h = Number(g.height_mm || 0);
  const d = shape === "circle" ? (diameter > 0 ? diameter : Math.max(w, h)) : 0;
  return { shape, w: d || w, h: d || h };
}

function extent(g: Row) {
  const { w, h } = dimensions(g);
  return w > 0 && h > 0 ? Math.max(w, h) : 0;
}

// V5 PadGeomPick：只在本层 Regular 缺失或明显为占位尺寸时回退。
function pick(choice?: Choice) {
  const { regular, anti } = choice ?? {};
  return !regular || (anti && extent(regular) * 4 < extent(anti)) ? anti : regular;
}

/** `2` 是 V5 反焊盘，但在 Lite 导入记录中也表示阻焊或 ThermalPad。 */
function padRole(g: Row, def?: Row) {
  const use = Number(g.pad_use_type);
  const name = `${g.layer_scope || ""} ${g.figure_name || ""}`;
  const tag = /^\s*<([\w:-]+)/.exec(g.raw_vx_item || "")?.[1]?.toLowerCase();
  if (/paste|solder|mask|thermal|relief/i.test(name) || tag === "thermalpad" || tag === "keepoutpad") return;
  if (use === 1) return "regular";
  if (use !== 2 && use !== 3) return;
  if (tag === "antipad" || /antipad/i.test(g.figure_name || "")) return "anti";
  const key = def?.definition_key || def?.padstack_name || "";
  if (/^(?:ad|allegro)_/i.test(key)) return use === 3 ? "anti" : undefined;
  if (/^kicad_/i.test(key)) return;
  // Lite PSK/FPT 用 3；没有来源标记的 V5 原生记录用 2。
  if (/^\s*<Padstack\b/i.test(def?.raw_definition || "")) return use === 3 ? "anti" : undefined;
  return use === 2 ? "anti" : undefined;
}

/** 仅在单次铺铜快照内使用。不要改变显示、Gerber 或 DRC 的图层投影。 */
export function copperStacks(project: Project, layers: string[]) {
  const nodes = project.rows("object_node");
  const objects = new Map(nodes.map(n => [n.id, n.object_id]));
  const parent = new Map(nodes.map(n => [n.object_id, objects.get(n.parent_node_id)]));
  const defs = new Map(project.rows("padstack_def").map(d => [d.id, d]));
  const stacks = new Map<string, Map<string, Choice>>();
  const drills = new Map<string, Row[]>();
  for (const d of project.rows("drill_geometry")) {
    const stack = parent.get(d.id);
    if (!stack) continue;
    if (!drills.has(stack)) drills.set(stack, []);
    drills.get(stack)!.push(d);
  }
  for (const g of project.rows("pad_geometry")) {
    const stack = parent.get(g.id);
    if (!stack) continue;
    const role = padRole(g, defs.get(stack));
    if (!role) continue;
    // 显式层号不能被另一个层的作用域覆盖。旧记录只有作用域时才展开。
    const exact = (g.layer_id || "").trim();
    const scope = scoped(g.layer_scope, layers);
    const targets = exact && exact !== "-1" ? [exact] : (scope.length || exact === "-1" ? scope : ["0"]);
    for (const layer of targets) {
      if (!layers.includes(layer)) continue;
      if (!stacks.has(stack)) stacks.set(stack, new Map());
      const byLayer = stacks.get(stack)!;
      if (!byLayer.has(layer)) byLayer.set(layer, { regularCount: 0 });
      const choice = byLayer.get(layer)!;
      if (role === "regular") choice.regularCount++;
      if (!extent(g)) continue;
      if (!choice[role] || extent(g) > extent(choice[role])) choice[role] = g;
    }
  }

  // 复用元件姿态、镜像、封装局部层及自定义轮廓投影。仅替换铺铜用的电气图元。
  const pins: Row[] = [], regularPins: Row[] = [];
  const pinFallbacks = new Set<string>();
  for (const [stack, byLayer] of stacks) for (const [layer, choice] of byLayer) {
    const g = pick(choice);
    if (choice.regular) regularPins.push({ ...choice.regular, layer_id: layer });
    if (g && g !== choice.regular) pinFallbacks.add(stack);
    if (g) pins.push({ ...g, layer_id: layer, pad_use_type: "1",
      figure_name: (g.figure_name || "").replace(/^allegro_antipad_(\d+)$/, "allegro_fig_$1") });
  }
  const forPins = (rows: Row[]) => ({ rows: (name: string) => name === "pad_geometry" ? rows : project.rows(name) });

  /** 在使用实例时校验唯一钻孔；不从铜盘或不完整的槽轴推算物理孔。 */
  function drillAt(stack: string, id: string, x: number, y: number, angle: number): PadShapeInput | undefined {
    const rows = drills.get(stack);
    if (!rows?.length) return;
    if (rows.length > 1) throw boardError(409, `焊盘栈 ${stack} 包含多个钻孔（${id}）`);
    const d = rows[0];
    const w = Number(d.slot_width_mm || 0), h = Number(d.slot_height_mm || 0);
    const dia = Number(d.diameter_mm || 0);
    if (![w, h, dia].every(n => Number.isSafeInteger(n) && n >= 0) || (w > 0) !== (h > 0))
      throw boardError(409, `钻孔 ${id} 的槽尺寸不完整或无效`);
    if (w > 0) return { x, y, w, h, angle, shape: /rect|square/i.test(d.shape_name) ? "rect" : "oval" };
    if (dia <= 0) throw boardError(409, `钻孔 ${id} 的直径无效`);
    return { x, y, w: dia, h: dia, angle: 0, shape: "circle" };
  }

  let outlines: ReturnType<typeof loadPadGeometryOuterEdges>;
  function flash(g: Row, stack: string, x: number, y: number, axis: number, sign: number,
                 width = 0, height = 0): PadShapeInput {
    const rotation = axis + sign * Number(g.rotation_deg || 0);
    const transform = (dx: number, dy: number, degrees: number) => {
      const rad = degrees * Math.PI / 180;
      return { x: dx * Math.cos(rad) - sign * dy * Math.sin(rad),
        y: dx * Math.sin(rad) + sign * dy * Math.cos(rad) };
    };
    const offset = transform(Number(g.offset_x_mm || 0), Number(g.offset_y_mm || 0), axis);
    const { w, h, shape } = dimensions(g);
    const pad: PadShapeInput = { x: x + offset.x, y: y + offset.y, w: width || w, h: height || h,
      shape, angle: -rotation, radius: Number(g.corner_radius_mm || 0),
      isAltium: /^ad_/i.test(defs.get(stack)?.definition_key || defs.get(stack)?.padstack_name || "") };
    if (shape === "regularpolygon" || shape === "octagon") {
      const sides = Number(g.polygon_side_count || 0);
      if (sides >= 3) pad.polygonSides = sides;
      else if (Number(g.geometry_type) === 6) pad.polygonSides = 8;
    }
    if (shape === "custom") {
      outlines ??= loadPadGeometryOuterEdges(project);
      const edges = outlines.get(g.id);
      if (!edges) throw boardError(409, "自定义铜盘缺少正式轮廓 " + g.id);
      pad.outline = padContourPoints(edges).map(p => {
        const t = transform(p.x, p.y, rotation);
        return { x: pad.x + t.x, y: pad.y + t.y };
      });
    }
    return pad;
  }

  function projectVia(row: Row, layer: string) {
    const stack = row.padstackdef_id, def = defs.get(stack), choice = stacks.get(stack)?.get(layer);
    const x = Number(row.x_mm), y = Number(row.y_mm), axis = Number(row.rotation_deg || 0);
    const mirror = Number(row.mirror_type || 0);
    if (![0, 1, 2, 3].includes(mirror) || !Number.isFinite(axis))
      throw boardError(409, "过孔方向非法 " + row.id);
    const sign = mirror === 1 || mirror === 2 ? -1 : 1;
    const drill = drillAt(stack, row.id, x, y, -axis - sign * Number(def?.hole_rotation_deg || 0));
    // 独立机械孔不是铜盘，历史栈即使残留铜形也不产生接触点。
    const mechanical = !!Number(row.is_mechanical);
    if (!mechanical && choice && choice.regularCount > 1)
      throw boardError(409, "过孔同层存在多个 Regular 铜盘 " + row.id);
    if (!mechanical && choice?.regularCount && !choice.regular)
      throw boardError(409, "过孔目标层 Regular 铜盘尺寸无效 " + row.id);
    const pad = !mechanical && choice?.regular ? flash(choice.regular, stack, x, y, axis, sign) : undefined;
    const kind = Number(def?.object_type) === 1 ? "smd" :
      def?.usage_raw?.trim().toUpperCase() === "THRU_PIN" ? "through" : "via";
    return { pad, drill, kind, hasCopper: !!stacks.get(stack) &&
      [...stacks.get(stack).values()].some(c => !!c.regular) } as const;
  }
  const viaByLayer = new Map<string, Map<string, ReturnType<typeof projectVia>>>();
  function via(row: Row, layer: string) {
    if (!viaByLayer.has(layer)) viaByLayer.set(layer, new Map());
    const cache = viaByLayer.get(layer)!;
    // 批次内的实例和目标层铜形固定；间距与连接仍由每个铜区单独解释。
    if (!cache.has(row.id)) cache.set(row.id, projectVia(row, layer));
    return cache.get(row.id)!;
  }

  const catalog = new Map(project.rows("object_catalog").map(c => [c.row_id || c.id, c]));
  const layerByRow = new Map(project.rows("layer").map(l => [l.row_id || l.id, l.layer_id]));
  function freePads(layer: string) {
    return project.rows("free_pad").flatMap(f => {
      const id = f.row_id || f.id, c = catalog.get(id);
      const stack = f.padstack_definition_row_id || f.padstackdef_id || f.padstack_def_id;
      const scope = f.layer_scope?.trim() || "all";
      const exact = c?.layer_row_id ? layerByRow.get(c.layer_row_id) : f.layer_id;
      if (c?.layer_row_id && exact == null) throw boardError(409, "独立焊盘层映射缺失 " + id);
      if (exact != null && exact !== "" && exact !== "-1") {
        if (exact !== layer) return [];
      } else {
        const targets = scoped(scope, layers);
        if (!targets.length) throw boardError(409, "独立焊盘层范围无效 " + id);
        if (!targets.includes(layer)) return [];
      }
      const x = Number(f.position_x ?? f.x_mm), y = Number(f.position_y ?? f.y_mm);
      const axis = Number(f.rotation_degrees || f.rotation_deg || 0);
      const w = Number(f.width || f.width_mm || 0), h = Number(f.height || f.height_mm || 0);
      const g = pick(stacks.get(stack)?.get(layer));
      const pad: PadShapeInput = g ? flash(g, stack, x, y, axis, 1, w > 0 && h > 0 ? w : 0, w > 0 && h > 0 ? h : 0)
        : { x, y, w, h, shape: "rect", angle: -axis };
      if (!(pad.w > 0 && pad.h > 0) || ![x, y, axis].every(Number.isFinite))
        throw boardError(409, "独立焊盘缺少本层有效铜形状 " + id);
      return [{ id, pad, net: c?.net_row_id || f.net_id || "0" }];
    });
  }
  return { pinProject: forPins(pins), regularPinProject: forPins(regularPins), pinFallbacks, drillAt, via, freePads };
}
