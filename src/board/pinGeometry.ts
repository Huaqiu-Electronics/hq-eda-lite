import type { Row } from "./boardEdit";
import { pinOwners, worldPinAngle } from "./objectViews";
import { mirroredLayers } from "./layerSpan";

type Project = { rows(name: string): Row[] };

function normalizePadShape(rawShape: unknown, fallbackGeomType?: number): string {
  const s = String(rawShape || "")
    .trim()
    .toLowerCase();
  if (!s) return fallbackGeomType === 2 ? "circle" : "rect";
  if (s === "circle" || s === "round") return "circle";
  if (s === "rectangle" || s === "rect" || s === "square") return "rect";
  if (s === "oval" || s === "obround" || s === "oblong") return "oval";
  return s;
}

// All lengths and world positions are DBU. Only the file format's rotation is in degrees.
export function pinGeometry(project: Project) {
  const owners = pinOwners(project);
  const mirror = mirroredLayers(project);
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
      const x = Number(pin.abs_x_mm),
        y = Number(pin.abs_y_mm);
      const geometry = geometries.get(def?.padstack_def_id || "") || [];
      const pads = geometry.map((g) => {
        const dx = sign * Number(g.offset_x_mm),
          dy = Number(g.offset_y_mm);
        const layer =
          (sign < 0 ? mirror.get(g.layer_id) : undefined) ?? g.layer_id;
        return {
          layer,
          x: x + dx * Math.cos(rad) - dy * Math.sin(rad),
          y: y + dx * Math.sin(rad) + dy * Math.cos(rad),
          w: Number(g.width_mm) || Number(g.diameter_mm),
          h: Number(g.height_mm) || Number(g.diameter_mm),
          angle: angle + sign * Number(g.rotation_deg),
          shape: normalizePadShape(g.shape_class, Number(g.geometry_type)),
          radius: Number(g.corner_radius_mm),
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
        });
      }
      return {
        pads,
        owner,
        def,
        hole: holes.get(def?.padstack_def_id) || 0,
        plated: holePlated.get(def?.padstack_def_id) ?? true,
      };
    },
  };
}
