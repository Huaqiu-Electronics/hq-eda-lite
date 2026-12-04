import { storedOutline } from "./padOutline";
import type { Row } from "./boardEdit";
import { pinOwners, worldPinAngle } from "./objectViews";
import { conductorLayers, copperSpan, mirroredLayers, normalizeCopperLayerId } from "./layerSpan";

type Project = { rows(name: string): Row[] };

/** geometry_type：1=rect 2=circle 3=oval 4=rounded_rectangle 5=custom */
const GEOM_TYPE_SHAPES: Record<number, string> = {
  1: "rect",
  2: "circle",
  3: "oval",
  4: "rounded_rectangle",
  5: "custom",
};

export function normalizePadShape(
  rawShape: unknown,
  fallbackGeomType?: number,
  defaultShape = "rect",
): string {
  const s = String(rawShape || "")
    .trim()
    .toLowerCase();
  if (!s) {
    // 无 shape_class 时按 geometry_type 回退，与 footprint.normalizeShape 一致。
    return (
      (fallbackGeomType !== undefined
        ? GEOM_TYPE_SHAPES[fallbackGeomType]
        : undefined) || defaultShape
    );
  }
  if (s === "circle" || s === "round") return "circle";
  if (s === "rectangle" || s === "rect") return "rect";
  if (s === "square") return "square";
  if (s === "oval" || s === "obround" || s === "oblong") return "oval";
  if (
    s === "roundrect" ||
    s === "rounded_rectangle" ||
    s === "roundedrect" ||
    s === "rounded-rectangle"
  ) {
    // Altium 导入常把 obround 写成 shape_class=roundrect + geometry_type=3；
    // 若按 roundrect 导出 AMRoundRect（r=min/2）会退化/错轴，应走 Gerber O。
    if (fallbackGeomType === 3) return "oval";
    return "rounded_rectangle";
  }
  return s;
}

// All lengths and world positions are DBU. Only the file format's rotation is in degrees.
export function pinGeometry(project: Project) {
  const owners = pinOwners(project);
  const copperOrder = conductorLayers(project);
  const copperSet = new Set(copperOrder);
  const topCopper = copperOrder[0] || "0";
  const mirror = mirroredLayers(project);
  const defs = new Map(project.rows("symbol_pin_def").map((r) => [r.id, r]));
  const nodes = project.rows("object_node");
  const objects = new Map(nodes.map((n) => [n.id, n.object_id]));
  const parent = new Map(
    nodes.map((n) => [n.object_id, objects.get(n.parent_node_id)]),
  );
  const outlines = new Map<string, ReturnType<typeof storedOutline>>();
  const geometries = new Map<string, Row[]>();
  const validLayers = new Set(project.rows("layer").map((r) => r.layer_id));
  for (const g of project.rows("pad_geometry")) {
    if (+g.pad_use_type !== 1) continue;
    if (g.layer_id === "-1") continue;
    if (validLayers.size && !validLayers.has(g.layer_id)) continue;
    const stack = parent.get(g.id);
    if (!stack) continue;
    if (!geometries.has(stack)) geometries.set(stack, []);
    geometries.get(stack)!.push(g);
  }
  const padstacks = new Map(project.rows("padstack_def").map((r) => [r.id, r]));
  const holes = new Map<string | undefined, number>();
  const holePlated = new Map<string | undefined, boolean>();
  for (const r of project.rows("drill_geometry")) {
    const stackId = parent.get(r.id);
    if (!stackId) continue;
    holes.set(stackId, Number(r.diameter_mm));
    const stack = padstacks.get(stackId);
    const dt = Number(r.drill_type || stack?.drill_type || 1);
    holePlated.set(stackId, dt !== 2);
  }
  return {
    owners,
    holes,
    holePlated,
    projectPin(pin: Row) {
      const owner = owners.get(pin.id);
      const def = defs.get(pin.symbol_pin_def_id);
      const angle = worldPinAngle(owner, Number(def?.rotation_deg || 0));
      const normAngle = Number.isFinite(angle)
        ? ((angle % 360) + 360) % 360
        : 0;
      const rad = (normAngle * Math.PI) / 180,
        sign = Number(owner?.is_mirrored) ? -1 : 1;
      // KiCad RotatePoint 在 Y-up 下为正角顺时针：90° → (x,y)->(y,-x)
      const cosA = Math.cos(rad);
      const sinA = Math.sin(rad);
      const x = Number(pin.abs_x_mm),
        y = Number(pin.abs_y_mm);
      const geometry = geometries.get(def?.padstack_def_id || "") || [];
      const pinSpan = new Set(
        copperSpan(copperOrder, pin.layer_from_id, pin.layer_to_id),
      );
      const geomCopper = geometry
        .map((g) => normalizeCopperLayerId(g.layer_id))
        .filter((l) => copperSet.has(l));
      const alreadyBottomSmd =
        sign < 0 &&
        geomCopper.length > 0 &&
        !geomCopper.includes(topCopper) &&
        geomCopper.every((l) => pinSpan.has(l));
      const shouldMirrorLayer = sign < 0 && !alreadyBottomSmd;
      // KiCad pad.at → pin.abs（几何铜心）；hole=at+CW_Rotate(drill.offset)。
      // Pcbnew 绘铜/阻焊时 flash 落在孔心（TO-92 等 offset 焊盘），不是 at。
      // 为与 KiCad Gerber 对齐：铜/阻焊与孔同用 abs+CW_Rotate(offset)。
      let holeOffX = 0;
      let holeOffY = 0;
      for (const g of geometry) {
        const ox = Number(g.offset_x_mm) || 0;
        const oy = Number(g.offset_y_mm) || 0;
        if (ox || oy) {
          holeOffX = sign * ox;
          holeOffY = oy;
          break;
        }
      }
      // KiCad RotatePoint：正角顺时针。
      const holeX = x + holeOffX * cosA + holeOffY * sinA;
      const holeY = y - holeOffX * sinA + holeOffY * cosA;
      const pads = geometry.map((g) => {
        const layer =
          (shouldMirrorLayer ? mirror.get(g.layer_id) : undefined) ?? g.layer_id;
        const cx = holeX;
        const cy = holeY;
        const padAngle = angle + sign * (Number(g.rotation_deg) || 0);
        const theta = (padAngle * Math.PI) / 180;
        if (!outlines.has(g.id)) outlines.set(g.id, storedOutline(g));
        const outline = outlines.get(g.id)?.map((pt) => ({
          x: cx + sign * pt.x * Math.cos(theta) - pt.y * Math.sin(theta),
          y: cy + sign * pt.x * Math.sin(theta) + pt.y * Math.cos(theta),
        }));
        let customPts: { x: number; y: number }[] | undefined;
        let customAnchor: "rect" | "circle" | undefined;
        let customMerged = false;
        const raw = String(g.raw_geom_json || "");
        if (raw.includes("pts") || raw.includes("anchor")) {
          try {
            const obj = JSON.parse(raw) as {
              pts?: [number, number][];
              anchor?: string;
              merged?: boolean;
            };
            if (Array.isArray(obj.pts) && obj.pts.length >= 3) {
              // raw 为 mm；导出与其它焊盘字段统一用 DBU。
              // 勿对 pts 再乘 is_mirrored 符号：导入已按板坐标写入 pad 局部轮廓，
              // 再翻 X 会把底面 custom（PowerPAK 等）镜到错误一侧（B Mask/B.Cu XOR）。
              customPts = obj.pts.map(([px, py]) => ({
                x: px * 1e6,
                y: py * 1e6,
              }));
            }
            const a = String(obj.anchor || "").toLowerCase();
            if (a === "circle" || a === "rect") customAnchor = a;
            // 阻焊已并集+ROUND 外扩的单一轮廓，导出勿再叠锚区。
            customMerged = obj.merged === true;
          } catch {
            /* ignore */
          }
        }
        return {
          layer,
          x: cx,
          y: cy,
          outline,
          w: Number(g.width_mm) || Number(g.diameter_mm) || 0,
          h: Number(g.height_mm) || Number(g.diameter_mm) || 0,
          angle: padAngle,
          shape: normalizePadShape(g.shape_class, Number(g.geometry_type)),
          radius: Number(g.corner_radius_mm) || 0,
          customPts,
          customAnchor,
          customMerged,
        };
      });
      if (!pads.length) {
        let raw: { widthMm?: number; heightMm?: number; shape?: string } = {};
        try {
          raw = JSON.parse(def?.raw_pin_obj || "{}") || {};
        } catch {}
        pads.push({
          layer: pin.layer_from_id,
          x,
          y,
          w: (Number(raw.widthMm) || 0.5) * 1e6,
          h: (Number(raw.heightMm) || Number(raw.widthMm) || 0.5) * 1e6,
          angle,
          shape: normalizePadShape(raw.shape),
          radius: 0,
          outline: undefined,
          customMerged: false,
          customPts: undefined,
          customAnchor: undefined,
        });
      }
      return {
        pads,
        owner,
        def,
        hole: holes.get(def?.padstack_def_id) || 0,
        holeX,
        holeY,
        plated: holePlated.get(def?.padstack_def_id) ?? true,
      };
    },
  };
}
