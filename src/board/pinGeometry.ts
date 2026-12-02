import type { Row } from "./boardEdit";
import { pinOwners, worldPinAngle } from "./objectViews";

type Project = { rows(name: string): Row[] };

function normalizePadShape(rawShape: unknown, fallbackGeomType?: number): string {
  const s = String(rawShape || "")
    .trim()
    .toLowerCase();
  if (!s) {
    // geometry_type: 1=rect 2=circle 3=roundrect 4=oval 5=custom
    if (fallbackGeomType === 2) return "circle";
    if (fallbackGeomType === 3) return "roundrect";
    if (fallbackGeomType === 4) return "oval";
    if (fallbackGeomType === 5) return "custom";
    return "rect";
  }
  if (s === "circle" || s === "round") return "circle";
  if (s === "rectangle" || s === "rect" || s === "square") return "rect";
  if (s === "oval" || s === "obround" || s === "oblong") return "oval";
  if (
    s === "roundrect" ||
    s === "rounded_rectangle" ||
    s === "roundedrect" ||
    s === "rounded-rectangle"
  ) {
    return "roundrect";
  }
  return s;
}

// All lengths and world positions are DBU. Only the file format's rotation is in degrees.
export function pinGeometry(project: Project) {
  const owners = pinOwners(project);
  const defs = new Map(project.rows("symbol_pin_def").map((r) => [r.id, r]));
  const nodes = project.rows("object_node");
  const objects = new Map(nodes.map((n) => [n.id, n.object_id]));
  const parent = new Map(
    nodes.map((n) => [n.object_id, objects.get(n.parent_node_id)]),
  );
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
      // KiCad：pad (at)/pin.abs = 孔位；offset = 孔→铜皮中心（局部）；
      // ShapePos = hole + RotCW(offset, orient)。勿用数学 CCW，否则 90° 偏孔会反号。
      // pad_geometry.layer_id 已是板级绝对层（底面 SMD 为 B.Cu/Mask）；
      // is_mirrored 只翻局部 offset/角度，不能再对层做 top↔bottom，否则底面焊盘会画到顶层。
      const pads = geometry.map((g) => {
        const dx = sign * (Number(g.offset_x_mm) || 0);
        const dy = Number(g.offset_y_mm) || 0;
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
          layer: g.layer_id,
          x: x + dx * cosA + dy * sinA,
          y: y - dx * sinA + dy * cosA,
          w: Number(g.width_mm) || Number(g.diameter_mm) || 0,
          h: Number(g.height_mm) || Number(g.diameter_mm) || 0,
          angle: angle + sign * (Number(g.rotation_deg) || 0),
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
        holeX: x,
        holeY: y,
        plated: holePlated.get(def?.padstack_def_id) ?? true,
      };
    },
  };
}
