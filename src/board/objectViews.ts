import type { Row } from "./boardEdit";

export function isComponentLocked(r: Row): boolean {
  const raw = String(r.custom_attr_raw || "").trim();
  if (!raw) return false;
  if (raw === "locked" || raw === "true") return true;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Boolean((parsed as Record<string, unknown>).locked);
    }
  } catch {
    return /\blocked\s*:\s*true\b/i.test(raw);
  }
  return false;
}

export function componentView(r: Row) {
  return {
    id: r.id,
    refdes: r.refdes,
    symbolDefId: r.symbol_def_id,
    side: Number(r.is_mirrored) ? "bottom" : "top",
    package: r.package_name,
    x: Number(r.x_mm) / 1e6,
    y: Number(r.y_mm) / 1e6,
    angle: Number(r.angle_deg),
    mirrored: Number(r.is_mirrored) !== 0,
    layer_id: Number(r.layer_id),
    placed: Number(r.placed_flag) !== 0,
    locked: isComponentLocked(r),
    com_def_id: r.com_def_id === "0" ? "" : r.com_def_id,
  };
}

export function pinOwners(project: { rows(name: string): Row[] }) {
  const components = new Map(
    project.rows("component_instance").map((r) => [r.id, r]),
  );
  const nodes = project.rows("object_node");
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const owners = new Map<string, Row>();
  for (const n of nodes) {
    let parent = byId.get(n.parent_node_id);
    const visited = new Set<string>();
    while (parent && !visited.has(parent.id)) {
      const owner = components.get(parent.object_id);
      if (owner) {
        owners.set(n.object_id, owner);
        break;
      }
      visited.add(parent.id);
      parent = byId.get(parent.parent_node_id);
    }
  }
  return owners;
}

export function isUnplacedOwned(owners: Map<string, Row>, objectId: string): boolean {
  const owner = owners.get(objectId);
  return Boolean(owner && Number(owner.placed_flag) === 0);
}

export function worldPinAngle(owner: Row | undefined, local: number) {
  return (
    Number(owner?.angle_deg || 0) +
    (Number(owner?.is_mirrored) ? -local : local)
  );
}

export function viaPadDiametersByLayer(project: {
  rows(name: string): Row[];
}): Map<string, Map<string, number>> {
  const nodes = project.rows("object_node");
  const objects = new Map(nodes.map((n) => [n.id, n.object_id]));
  const parent = new Map(
    nodes.map((n) => [n.object_id, objects.get(n.parent_node_id)]),
  );
  const byStack = new Map<string, Map<string, number>>();
  for (const g of project.rows("pad_geometry")) {
    // 1=copper, 2=soldermask/paste tech openings (Altium via Solder_Top/Bottom).
    // 3=AntiPad — plane CLEAR only; excluded so dark flashes keep Regular size.
    const use = Number(g.pad_use_type);
    if (use !== 1 && use !== 2) continue;
    const stackId = parent.get(g.id);
    if (!stackId) continue;
    const d = Math.max(
      Number(g.diameter_mm) || 0,
      Number(g.width_mm) || 0,
      Number(g.height_mm) || 0,
    );
    if (!(d > 0)) continue;
    // Begin/F.Cu 常为空 layer_id，与 conductorLayers 的 "0" 对齐
    const layer =
      String(g.layer_id ?? "").trim() === "" ? "0" : String(g.layer_id);
    let layers = byStack.get(stackId);
    if (!layers) {
      layers = new Map<string, number>();
      byStack.set(stackId, layers);
    }
    const prev = layers.get(layer) ?? 0;
    if (d > prev) layers.set(layer, d);
  }
  return byStack;
}

function padUseDiametersByLayer(
  project: { rows(name: string): Row[] },
  padUseType: number,
): Map<string, Map<string, number>> {
  const nodes = project.rows("object_node");
  const objects = new Map(nodes.map((n) => [n.id, n.object_id]));
  const parent = new Map(
    nodes.map((n) => [n.object_id, objects.get(n.parent_node_id)]),
  );
  const byStack = new Map<string, Map<string, number>>();
  for (const g of project.rows("pad_geometry")) {
    if (Number(g.pad_use_type) !== padUseType) continue;
    const stackId = parent.get(g.id);
    if (!stackId) continue;
    const d = Math.max(
      Number(g.diameter_mm) || 0,
      Number(g.width_mm) || 0,
      Number(g.height_mm) || 0,
    );
    if (!(d > 0)) continue;
    const layer =
      String(g.layer_id ?? "").trim() === "" ? "0" : String(g.layer_id);
    let layers = byStack.get(stackId);
    if (!layers) {
      layers = new Map<string, number>();
      byStack.set(stackId, layers);
    }
    const prev = layers.get(layer) ?? 0;
    if (d > prev) layers.set(layer, d);
  }
  return byStack;
}

/** pad_use_type=3 AntiPad diameters for plane CLEAR flashes. */
export function viaAntipadDiametersByLayer(project: {
  rows(name: string): Row[];
}): Map<string, Map<string, number>> {
  return padUseDiametersByLayer(project, 3);
}

/** pad_use_type=4 Thermal diameters (padstack slot+2); PlotNeg CLEAR prefers these. */
export function viaThermalDiametersByLayer(project: {
  rows(name: string): Row[];
}): Map<string, Map<string, number>> {
  return padUseDiametersByLayer(project, 4);
}

export function viaDrillDiameters(project: { rows(name: string): Row[] }) {
  const nodes = project.rows("object_node");
  const objects = new Map(nodes.map((n) => [n.id, n.object_id]));
  const parent = new Map(
    nodes.map((n) => [n.object_id, objects.get(n.parent_node_id)]),
  );
  const map = new Map<string, number>();
  for (const d of project.rows("drill_geometry")) {
    const stackId = parent.get(d.id);
    const dia = Number(d.diameter_mm);
    if (stackId && Number.isFinite(dia) && dia > 0) {
      map.set(stackId, dia / 1e6);
    }
  }
  return map;
}

export function viaView(r: Row, drillDiameterMm?: number) {
  const bw = Math.abs(Number(r.bbox_max_x) - Number(r.bbox_min_x));
  const bh = Math.abs(Number(r.bbox_max_y) - Number(r.bbox_min_y));
  const padDiameter = bw > 0 || bh > 0 ? Math.max(bw, bh) / 1e6 : 0;
  return {
    id: r.id,
    netId: r.net_id,
    padstackId: r.padstackdef_id,
    name: r.via_name,
    x: Number(r.x_mm) / 1e6,
    y: Number(r.y_mm) / 1e6,
    fromLayer: Number(r.layer_from_id),
    toLayer: Number(r.layer_to_id),
    blindBuried: Number(r.is_blind_buried) !== 0,
    padDiameter,
    drillDiameter: drillDiameterMm ?? 0,
    fixed: Number(r.is_fixed) !== 0,
    locked: Number(r.is_locked) !== 0,
  };
}
