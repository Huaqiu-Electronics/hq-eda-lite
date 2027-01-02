/**
 * ORM ProjectTables → Cloud Scene NDJSON.gz（lite/web 与兼容 fmt=17）。
 */
import zlib from "zlib";
import { boardToCloud, cloudToNdjson } from "./cloud";
import { appendLabels } from "./sceneLabels";
import { packageSegsToWorld } from "../board/packageLocal";
import { cellInt, cellNum, decodeBlobCell, type ProjectTables } from "../../orm";
import { selectActualCopper } from "../board/copper/storedGeometry";
import { conductorLayers } from "../board/layerSpan";
import { V5_LAYER_META } from "../board/v5Layers";
import { pinGeometry } from "../board/pinGeometry";
import { sceneComponents, BodyContours } from "./sceneComponents";
import { isUnplacedOwned, pinOwners } from "../board/objectViews";

export { decodeBlobCell };

const BOARD_LAYER = 3000;
const MAX_TRACES = 50000;
const MAX_VIAS = 50000;
const MAX_PADS = 50000;
const MAX_PATHS = 50000;

/** @param {[number,number,number,number]} c */
function hexColor(c) {
  return (
    "#" +
    (c[0] & 255).toString(16).padStart(2, "0") +
    (c[1] & 255).toString(16).padStart(2, "0") +
    (c[2] & 255).toString(16).padStart(2, "0")
  );
}

const TOP_GROUP_NAMES: Record<number, string> = {
  1: "mask",
  2: "component",
  3: "board",
  4: "constraint",
  5: "keepout",
  6: "manufacturing",
  7: "user",
};

function inferLayerGroup(layerId: number): string {
  const v5 = V5_LAYER_META.get(layerId);
  if (v5) return v5.group;
  if (layerId >= 0 && layerId < 1000) return "conductor";
  return TOP_GROUP_NAMES[Math.floor(layerId / 1000)] || "other";
}

/** @param {number} layerId */
function defaultColor(layerId) {
  const v5 = V5_LAYER_META.get(layerId);
  if (v5) return v5.color;
  if (layerId === 0) return [200, 52, 52, 255];
  if (layerId === 1) return [77, 127, 196, 255];
  if (layerId === BOARD_LAYER) return [220, 200, 40, 255];
  if (layerId === 1004) return [242, 237, 161, 255];
  return [180, 180, 180, 255];
}

/**
 * @param {number} figureType
 * @param {number} layerId
 * @param {string} name
 */
function areaKind(figureType, layerId, name) {
  const n = String(name || "").toLowerCase();
  if (figureType === 3 || layerId === BOARD_LAYER || n.includes("outline")) return "board";
  if (figureType === 4 || layerId === 4000 || n.includes("keepin")) return "keepin";
  if (figureType === 5 || n.includes("package")) return "package";
  return "area";
}

/**
 * @param {string} raw
 * @param {string} key
 */
function jsonField(raw, key) {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object" && key in obj) return obj[key];
  } catch (_) {}
  return null;
}

/**
 * @param {Record<number,string>} netNames
 * @param {number} netId
 * @param {string} [rawJson]
 */
function resolveNet(
  netNames: Record<number, string>,
  netId: number,
  rawJson?: string
): string {
  const fromJson = jsonField(rawJson || "", "net");
  if (fromJson != null && String(fromJson)) return String(fromJson);
  if (netId && netNames[netId]) return netNames[netId];
  return "";
}

/**
 * @param {number} x1
 * @param {number} y1
 * @param {number} x2
 * @param {number} y2
 * @param {number} cx
 * @param {number} cy
 * @param {boolean} clockwise
 */
function arcPoints(x1, y1, x2, y2, cx, cy, clockwise) {
  const r = Math.max(Math.hypot(x1 - cx, y1 - cy), Math.hypot(x2 - cx, y2 - cy));
  if (r <= 1e-9) return { xs: [x1, x2], ys: [y1, y2] };
  let a0 = Math.atan2(y1 - cy, x1 - cx);
  let a1 = Math.atan2(y2 - cy, x2 - cx);
  let delta = a1 - a0;
  if (clockwise) {
    while (delta > 0) delta -= Math.PI * 2;
    if (delta === 0) delta = -Math.PI * 2;
  } else {
    while (delta < 0) delta += Math.PI * 2;
    if (delta === 0) delta = Math.PI * 2;
  }
  const n = 24;
  const xs = new Array(n + 1);
  const ys = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const a = a0 + (delta * i) / n;
    xs[i] = cx + r * Math.cos(a);
    ys[i] = cy + r * Math.sin(a);
  }
  xs[0] = x1;
  ys[0] = y1;
  xs[n] = x2;
  ys[n] = y2;
  return { xs, ys };
}

/**
 * 起点 / 弧上中点 / 终点 三点定弧并采样（V5 trace_segment 的 cx/cy 为弧上中点）。
 * 三点共线时退化为折线 起点→中点→终点。
 * @param {number} x1
 * @param {number} y1
 * @param {number} mx
 * @param {number} my
 * @param {number} x2
 * @param {number} y2
 */
function arcThroughMidPoint(x1, y1, mx, my, x2, y2) {
  const ux = mx - x1;
  const uy = my - y1;
  const vx = x2 - x1;
  const vy = y2 - y1;
  const cross = ux * vy - uy * vx;
  if (!Number.isFinite(cross) || cross === 0) return { xs: [x1, mx, x2], ys: [y1, my, y2] };
  // 以起点为原点求外接圆心，避免大坐标相减的精度损失。
  const uu = ux * ux + uy * uy;
  const vv = vx * vx + vy * vy;
  const cx = x1 + (uu * vy - vv * uy) / (2 * cross);
  const cy = y1 + (ux * vv - vx * uu) / (2 * cross);
  // 起点→中点→终点为顺时针（Y 向上）时 cross<0。
  return arcPoints(x1, y1, x2, y2, cx, cy, cross < 0);
}

function copperContourPoints(segments) {
  if (!segments?.length) return;
  const xs: number[] = [];
  const ys: number[] = [];
  let endX: number;
  let endY: number;
  for (const s of segments.sort((a, b) => cellInt(a, "seq_no") - cellInt(b, "seq_no"))) {
    const [x1, y1, x2, y2] = ["x1", "y1", "x2", "y2"].map(key => Number(s[key]));
    if (![x1, y1, x2, y2].every(Number.isSafeInteger) ||
        (xs.length && (x1 !== endX || y1 !== endY))) return;
    const kind = cellInt(s, "segment_type", 1);
    if (kind === 1) {
      xs.push(x1);
      ys.push(y1);
    } else if (kind === 2 || kind === 3) {
      const cx = Number(s.cx), cy = Number(s.cy);
      if (![cx, cy].every(Number.isSafeInteger)) return;
      const arc = arcPoints(x1, y1, x2, y2, cx, cy, Number(s.sweep_angle_deg) < 0);
      xs.push(...arc.xs.slice(0, -1));
      ys.push(...arc.ys.slice(0, -1));
    } else return;
    endX = x2;
    endY = y2;
  }
  if (xs.length >= 3 && xs[0] === endX && ys[0] === endY) return { xs, ys };
}

/** 将当前修订的正式铜岛和其孔投影为画布图元。 */
function appendCopperItems(proj: ProjectTables, items, netNames) {
  const { actual: actualByPour } = selectActualCopper(proj.rows("copper_pour_geometry"));
  const groupBy = (table, field) => {
    const groups = new Map();
    for (const row of proj.rows(table)) {
      const key = row[field];
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return groups;
  };
  const regions = groupBy("copper_pour_region", "geometry_id");
  const contours = groupBy("copper_pour_contour", "region_id");
  const segments = groupBy("copper_pour_segment", "contour_id");
  for (const row of proj.rows("copper_pour")) {
    const layer_id = cellInt(row, "layer_id");
    const net = resolveNet(netNames, cellInt(row, "net_id"), "");
    const actual = actualByPour.get(row.id);
    if (!actual) continue;
    for (const region of regions.get(actual.id) || []) {
      const rings = (contours.get(region.id) || []).map(contour => ({
        ...copperContourPoints(segments.get(contour.id)),
        role: cellInt(contour, "contour_type"),
      }));
      if (rings.filter(ring => ring.role === 1).length !== 1 ||
          rings.some(ring => !ring.xs || (ring.role !== 1 && ring.role !== 2))) continue;
      for (const { xs, ys, role } of rings)
        items.push({ kind: "copper", layer_id, net, xs, ys, filled: true, region_id: region.id, pour_id: row.id, hole: role === 2 });
    }
  }
}

/**
 * @param {number} cx
 * @param {number} cy
 * @param {number} radius
 */
function circlePoly(cx, cy, radius) {
  const n = 48;
  const xs = [];
  const ys = [];
  for (let i = 0; i < n; i++) {
    const ang = (2 * Math.PI * i) / n;
    xs.push(cx + radius * Math.cos(ang));
    ys.push(cy + radius * Math.sin(ang));
  }
  xs.push(xs[0]);
  ys.push(ys[0]);
  return { xs, ys };
}

/**
 * @param {import('../../orm/load').ProjectTables} proj
 */
function projectToBoardItems(proj) {
  /** @type {any[]} */
  const items = [];
  /** @type {Map<number,[number,number,number,number]>} */
  const colors = new Map();
  const layerConfigNames = new Map<number, string>();
  /** @type {Map<number,{name:string,group:string}>} */
  const layerMeta = new Map();
  /** @type {Map<string,string>} */
  const layerAliases = new Map();
  /** @type {Record<number,string>} */
  const netNames = {};

  for (const row of proj.rows("layer_configuration")) {
    const lid = cellInt(row, "id");
    const cfgName = String(row.name || "").trim();
    if (cfgName) layerConfigNames.set(lid, cfgName);
    colors.set(lid, [
      Math.max(0, Math.min(255, cellInt(row, "r", 200))),
      Math.max(0, Math.min(255, cellInt(row, "g", 200))),
      Math.max(0, Math.min(255, cellInt(row, "b", 200))),
      Math.max(0, Math.min(255, cellInt(row, "a", 255))),
    ]);
  }
  for (const row of proj.rows("layer")) {
    const lid = cellInt(row, "layer_id");
    layerMeta.set(lid, {
      name: String(row.logical_layer_name || row.cad_layer_name || "").trim(),
      group: row.layer_group || "",
    });
  }
  for (const row of proj.rows("layer_stack")) {
    const sysId = String(row.system_id || "").trim();
    const alias = String(row.layer_name || "").trim();
    if (sysId && alias) layerAliases.set(sysId, alias);
  }
  for (const row of proj.rows("constraint_net")) {
    const nid = cellInt(row, "id");
    const nname = String(row.netname || "").trim();
    if (nid && nname) netNames[nid] = nname;
  }

  const owners = pinOwners(proj), bodies = new BodyContours();
  /** @type {Map<string,any>} */
  const areaFigs = new Map();
  for (const row of proj.rows("area_figure")) {
    const fid = row.id;
    if (!fid || isUnplacedOwned(owners, fid)) continue;
    const rawLid = String(row.layer_id ?? "").trim();
    const parsedLid = rawLid === "" ? null : Number(rawLid);
    areaFigs.set(fid, {
      figure_type: cellInt(row, "figure_type", -1),
      name: row.figure_name || "",
      geometry_type: cellInt(row, "geometry_type"),
      layer_id:
        parsedLid !== null && Number.isFinite(parsedLid)
          ? Math.trunc(parsedLid)
          : null,
      ox: cellNum(row, "origin_x_mm"),
      oy: cellNum(row, "origin_y_mm"),
      width: cellNum(row, "width_mm"),
      height: cellNum(row, "height_mm"),
      diameter: cellNum(row, "diameter_mm"), bottom: /bot/i.test(row.corner_usage || ""),
      rotation: Number(row.rotation_deg || 0) || 0,
      is_filled: cellInt(row, "is_filled") !== 0,
    });
  }
  const areaLayer = (meta) =>
    meta.figure_type === 3 || meta.layer_id === BOARD_LAYER
      ? BOARD_LAYER
      : meta.layer_id !== null
        ? meta.layer_id
        : BOARD_LAYER;
  /** @type {Map<string,string>} */
  const contourToFig = new Map();
  for (const row of proj.rows("area_figure_contour")) {
    const cid = row.id;
    const figId = row.area_figure_id;
    if (cid && figId) contourToFig.set(cid, figId);
  }
  /** @type {Map<string,any[]>} */
  const segsByContour = new Map();
  for (const row of proj.rows("area_figure_segment")) {
    const cid = row.contour_id;
    if (!cid) continue;
    if (!segsByContour.has(cid)) segsByContour.set(cid, []);
    segsByContour.get(cid).push({
      seq: cellInt(row, "seq_no"),
      st: cellInt(row, "segment_type", 1),
      x1: cellNum(row, "x1"),
      y1: cellNum(row, "y1"),
      x2: cellNum(row, "x2"),
      y2: cellNum(row, "y2"),
      cx: cellNum(row, "cx"),
      cy: cellNum(row, "cy"),
      rad: cellNum(row, "radius"),
      cw: cellInt(row, "clockwise") !== 0,
    });
  }
  const emitted = new Set();
  for (const [cid, figId] of contourToFig) {
    const meta = areaFigs.get(figId);
    if (!meta) continue;
    if (meta.geometry_type === 2 && meta.diameter > 0) continue;
    const sorted: any[] = (segsByContour.get(cid) || []).slice().sort((a, b) => a.seq - b.seq);
    const rawSegs = packageSegsToWorld(meta, sorted);
    if (!rawSegs.length) continue;
    const lid = areaLayer(meta);
    const kind = areaKind(meta.figure_type, lid, meta.name);
    const xs = [];
    const ys = [];
    for (const s of rawSegs) {
      if (!xs.length) {
        xs.push(s.x1);
        ys.push(s.y1);
      }
      if (s.st === 2) {
        const arc = arcPoints(s.x1, s.y1, s.x2, s.y2, s.cx, s.cy, s.cw);
        xs.push(...arc.xs.slice(1));
        ys.push(...arc.ys.slice(1));
      } else if (s.st === 4) {
        const n = 16;
        for (let i = 1; i <= n; i++) {
          const t = i / n;
          const u = 1 - t;
          xs.push(u * u * s.x1 + 2 * u * t * s.cx + t * t * s.x2);
          ys.push(u * u * s.y1 + 2 * u * t * s.cy + t * t * s.y2);
        }
      } else if (s.st === 5) {
        const n = 20;
        for (let i = 1; i <= n; i++) {
          const t = i / n;
          const u = 1 - t;
          xs.push(u * u * u * s.x1 + 3 * u * u * t * s.cx + 3 * u * t * t * s.cx + t * t * t * s.x2);
          ys.push(u * u * u * s.y1 + 3 * u * u * t * s.cy + 3 * u * t * t * s.cy + t * t * t * s.y2);
        }
      } else {
        xs.push(s.x2);
        ys.push(s.y2);
      }
    }
    if (xs.length < 2) continue;
    const body = meta.figure_type === 5 && !emitted.has(figId), owner = owners.get(figId)?.id;
    if (body && owner) bodies.add(owner, meta.diameter, xs, ys, meta);
    items.push({
      kind, layer_id: lid, xs, ys,
      // 独立机械体没有器件主键，沿原轮廓传递高度，不能借用最近的器件。
      ...(body && !owner && { free_body: { height: meta.diameter / 1e6, bottom: meta.bottom } }),
      filled: meta.is_filled || kind === "area",
    });
    emitted.add(figId);
  }

  for (const [figId, meta] of areaFigs) {
    if (meta.geometry_type === 2 && meta.diameter > 0) {
      const lid = areaLayer(meta);
      const kind = areaKind(meta.figure_type, lid, meta.name);
      const poly = circlePoly(meta.ox, meta.oy, meta.diameter * 0.5);
      items.push({
        kind,
        layer_id: lid,
        xs: poly.xs,
        ys: poly.ys,
        filled: meta.is_filled || kind === "area",
      });
      emitted.add(figId);
      continue;
    }
    if (emitted.has(figId)) continue;
    const lid = areaLayer(meta);
    const kind = areaKind(meta.figure_type, lid, meta.name);
    if (kind !== "board" || (Math.abs(meta.width) <= 0 && Math.abs(meta.height) <= 0)) continue;
    const { ox, oy, width: w, height: h } = meta;
    items.push({
      kind: "board",
      layer_id: lid,
      xs: [ox, ox + w, ox + w, ox, ox],
      ys: [oy, oy, oy + h, oy + h, oy],
    });
  }

  let nTrace = 0;
  for (const row of proj.rows("trace_segment")) {
    if (nTrace >= MAX_TRACES) break;
    nTrace++;
    const type = cellInt(row, "segment_type", 1);
    const x1 = cellNum(row, "x1_mm");
    const y1 = cellNum(row, "y1_mm");
    const x2 = cellNum(row, "x2_mm");
    const y2 = cellNum(row, "y2_mm");
    const w = cellNum(row, "width_mm");
    const cx = cellNum(row, "cx_mm");
    const cy = cellNum(row, "cy_mm");
    const cw = cellInt(row, "clockwise") !== 0;
    const net = resolveNet(netNames, cellInt(row, "net_id"), row.raw_geom_json || "");
    const lid = cellInt(row, "layer_id");
    let xs;
    let ys;
    if (type === 2) {
      // V5 TraceSegment：cx/cy 是弧上中点（不是圆心），起点/中点/终点三点定弧。
      const arc = arcThroughMidPoint(x1, y1, cx, cy, x2, y2);
      xs = arc.xs;
      ys = arc.ys;
    } else if (type === 4) {
      // Bezier2：控制点在 cx/cy
      const n = 16;
      xs = [];
      ys = [];
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        const u = 1 - t;
        xs.push(u * u * x1 + 2 * u * t * cx + t * t * x2);
        ys.push(u * u * y1 + 2 * u * t * cy + t * t * y2);
      }
    } else if (type === 5) {
      // Bezier3：control1=cx/cy；control2 尽量从 raw_geom_json 取
      let c2x = cx;
      let c2y = cy;
      try {
        const raw = JSON.parse(row.raw_geom_json || "");
        const c2 = raw?.control2 || raw?.c2;
        if (c2) {
          c2x = Number(c2.x ?? c2.X ?? c2x);
          c2y = Number(c2.y ?? c2.Y ?? c2y);
        }
      } catch (_) {}
      const n = 20;
      xs = [];
      ys = [];
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        const u = 1 - t;
        xs.push(u * u * u * x1 + 3 * u * u * t * cx + 3 * u * t * t * c2x + t * t * t * x2);
        ys.push(u * u * u * y1 + 3 * u * u * t * cy + 3 * u * t * t * c2y + t * t * t * y2);
      }
    } else {
      xs = [x1, x2];
      ys = [y1, y2];
    }
    items.push({ kind: "trace", layer_id: lid, xs, ys, width: w, net });
  }

  let nVia = 0;
  for (const row of proj.rows("via")) {
    if (nVia >= MAX_VIAS) break;
    nVia++;
    const minX = cellNum(row, "bbox_min_x");
    const minY = cellNum(row, "bbox_min_y");
    const maxX = cellNum(row, "bbox_max_x");
    const maxY = cellNum(row, "bbox_max_y");
    const dx = Math.abs(maxX - minX);
    const dy = Math.abs(maxY - minY);
    const dia = dx > 0 && dy > 0 ? Math.max(dx, dy) : 400000;
    items.push({
      kind: "via",
      id: row.id,
      to_layer: cellInt(row, "layer_to_id"),
      blind_buried: cellInt(row, "is_blind_buried") !== 0,
      layer_id: cellInt(row, "layer_from_id"),
      xs: [cellNum(row, "x_mm")],
      ys: [cellNum(row, "y_mm")],
      width: dia,
      filled: true,
      net: resolveNet(netNames, cellInt(row, "net_id")),
    });
  }

  const pins = pinGeometry(proj);
  const copper = new Set(conductorLayers(proj));
  for (const row of proj.rows("component_pin").slice(0, MAX_PADS)) {
    const { pads, owner, def } = pins.projectPin(row);
    if (owner && Number(owner.placed_flag) === 0) continue;
    for (const p of pads) {
      if (copper.size && !copper.has(p.layer)) continue;
      if (p.outline) {
        items.push({ kind: "copper", layer_id: Number(p.layer), owner, filled: true,
          xs: p.outline.map(pt => pt.x), ys: p.outline.map(pt => pt.y),
          pin_id: row.id, pin_num: def?.pin_number || "",
          net: resolveNet(netNames, cellInt(row, "net_id")) });
        continue;
      }
      items.push({
        kind: "pad",
        owner,
        angle: p.angle,
        shape: p.shape,
        layer_id: Number(p.layer),
        xs: [p.x],
        ys: [p.y],
        width: p.w,
        height: p.h,
        filled: true,
        net: resolveNet(netNames, cellInt(row, "net_id")),
        pin_num: def?.pin_number || "",
        pin_name: def?.pin_name || "",
      });
    }
  }

  /** @type {Map<string,{layer:number,width:number}>} */
  const pathWidths = new Map();
  for (const row of proj.rows("graphic_path")) {
    pathWidths.set(row.id, {
      layer: cellInt(row, "layer_id"),
      width: cellNum(row, "line_width_mm", 100000),
    });
  }
  /** @type {Map<string,any[]>} */
  const pathSegs = new Map();
  for (const row of proj.rows("graphic_path_segment")) {
    const pid = row.graphic_path_id;
    if (!pid) continue;
    if (!pathSegs.has(pid)) pathSegs.set(pid, []);
    pathSegs.get(pid).push({
      seq: cellInt(row, "seq_no"),
      st: cellInt(row, "segment_type", 1),
      x1: cellNum(row, "x1_mm"),
      y1: cellNum(row, "y1_mm"),
      x2: cellNum(row, "x2_mm"),
      y2: cellNum(row, "y2_mm"),
      cx: cellNum(row, "cx_mm"),
      cy: cellNum(row, "cy_mm"),
      cw: cellInt(row, "clockwise") !== 0,
    });
  }
  let nPath = 0;
  for (const [pid, segs] of pathSegs) {
    if (nPath >= MAX_PATHS) break;
    if (isUnplacedOwned(owners, pid)) continue;
    const meta = pathWidths.get(pid) || { layer: 1004, width: 100000 };
    segs.sort((a, b) => a.seq - b.seq);
    const xs = [];
    const ys = [];
    for (const s of segs) {
      if (nPath >= MAX_PATHS) break;
      nPath++;
      let px;
      let py;
      if (s.st === 2) {
        const arc = arcPoints(s.x1, s.y1, s.x2, s.y2, s.cx, s.cy, s.cw);
        px = arc.xs;
        py = arc.ys;
      } else if (s.st === 4) {
        const n = 16;
        px = [];
        py = [];
        for (let i = 0; i <= n; i++) {
          const t = i / n;
          const u = 1 - t;
          px.push(u * u * s.x1 + 2 * u * t * s.cx + t * t * s.x2);
          py.push(u * u * s.y1 + 2 * u * t * s.cy + t * t * s.y2);
        }
      } else if (s.st === 5) {
        const n = 20;
        px = [];
        py = [];
        for (let i = 0; i <= n; i++) {
          const t = i / n;
          const u = 1 - t;
          // 无第二控制点列时退化为二次
          px.push(u * u * u * s.x1 + 3 * u * u * t * s.cx + 3 * u * t * t * s.cx + t * t * t * s.x2);
          py.push(u * u * u * s.y1 + 3 * u * u * t * s.cy + 3 * u * t * t * s.cy + t * t * t * s.y2);
        }
      } else {
        px = [s.x1, s.x2];
        py = [s.y1, s.y2];
      }
      if (!xs.length) {
        xs.push(...px);
        ys.push(...py);
      } else {
        xs.push(...px.slice(1));
        ys.push(...py.slice(1));
      }
    }
    if (xs.length >= 2) {
      items.push({
        kind: "path",
        layer_id: meta.layer,
        xs,
        ys,
        width: meta.width,
      });
    }
  }

  // line_figure：同 graphic_path，支持直线/弧/贝塞尔
  /** @type {Map<string,{layer:number,width:number}>} */
  const lineMeta = new Map();
  for (const row of proj.rows("line_figure")) {
    lineMeta.set(row.id, {
      layer: cellInt(row, "layer_id"),
      width: cellNum(row, "line_width_mm", 100000),
    });
  }
  /** @type {Map<string,any[]>} */
  const lineSegMap = new Map();
  for (const row of proj.rows("line_figure_segment")) {
    const fid = row.line_figure_id;
    if (!fid) continue;
    if (!lineSegMap.has(fid)) lineSegMap.set(fid, []);
    lineSegMap.get(fid).push({
      seq: cellInt(row, "seq_no"),
      st: cellInt(row, "segment_type", 1),
      x1: cellNum(row, "x1_mm"),
      y1: cellNum(row, "y1_mm"),
      x2: cellNum(row, "x2_mm"),
      y2: cellNum(row, "y2_mm"),
      cx: cellNum(row, "cx_mm"),
      cy: cellNum(row, "cy_mm"),
      cw: cellInt(row, "clockwise") !== 0,
    });
  }
  for (const [fid, segs] of lineSegMap) {
    if (isUnplacedOwned(owners, fid)) continue;
    const meta = lineMeta.get(fid) || { layer: 1004, width: 100000 };
    segs.sort((a, b) => a.seq - b.seq);
    const xs = [];
    const ys = [];
    for (const s of segs) {
      let px;
      let py;
      if (s.st === 2) {
        const arc = arcPoints(s.x1, s.y1, s.x2, s.y2, s.cx, s.cy, s.cw);
        px = arc.xs;
        py = arc.ys;
      } else if (s.st === 4) {
        const n = 16;
        px = [];
        py = [];
        for (let i = 0; i <= n; i++) {
          const t = i / n;
          const u = 1 - t;
          px.push(u * u * s.x1 + 2 * u * t * s.cx + t * t * s.x2);
          py.push(u * u * s.y1 + 2 * u * t * s.cy + t * t * s.y2);
        }
      } else {
        px = [s.x1, s.x2];
        py = [s.y1, s.y2];
      }
      if (!xs.length) {
        xs.push(...px);
        ys.push(...py);
      } else {
        xs.push(...px.slice(1));
        ys.push(...py.slice(1));
      }
    }
    if (xs.length >= 2) {
      items.push({ kind: "path", layer_id: meta.layer, xs, ys, width: meta.width });
    }
  }

  const hasAdSilk = appendLabels(proj, items, owners);
  appendCopperItems(proj, items, netNames);

  const used = new Set(items.map((it) => it.layer_id));
  const allLayerIds = new Set<number>();
  for (const lid of used) {
    if (Number.isFinite(lid)) allLayerIds.add(lid);
  }
  let hasConductorMeta = false;
  for (const lid of layerMeta.keys()) {
    allLayerIds.add(lid);
    if (lid >= 0 && lid < 1000) hasConductorMeta = true;
  }
  for (const lid of colors.keys()) {
    if (lid >= 1000 || (!hasConductorMeta && lid >= 0 && lid < 1000)) {
      allLayerIds.add(lid);
    }
  }
  if (![...allLayerIds].some((lid) => lid >= 0 && lid < 1000)) {
    allLayerIds.add(0);
    allLayerIds.add(1);
  }
  for (const lid of V5_LAYER_META.keys()) {
    if (lid >= 1000) allLayerIds.add(lid);
  }

  // 空导电层仍属于板层叠，画布需要允许用户查看和选择它。
  for (const lid of copper) {
    const n = Number(lid);
    if (Number.isFinite(n)) allLayerIds.add(n);
  }
  const sortedLayerIds = [...allLayerIds].sort((a, b) => a - b);
  /** @type {any[]} */
  const layers = [];
  let zi = 0;
  for (const lid of sortedLayerIds) {
    const meta = layerMeta.get(lid);
    const v5 = V5_LAYER_META.get(lid);
    const baseName =
      meta?.name ||
      layerConfigNames.get(lid) ||
      v5?.name ||
      (lid >= 0 && lid < 1000 ? `Conductor${lid + 1}` : `Layer${lid}`);
    const name = layerAliases.get(baseName) || baseName;
    const group = meta?.group || inferLayerGroup(lid);
    layers.push({
      id: lid,
      name,
      group,
      color: hexColor(colors.get(lid) || defaultColor(lid)),
      // AD bottom silkscreen is mirrored in the top view. Keep it independently switchable.
      visible: !(hasAdSilk && lid === 1005),
      z: -(++zi),
    });
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const it of items) {
    // 文字锚点可能在字框角上，缩放到全板时也需要覆盖远端及笔画半径。
    if (it.vector) {
      const [x0, y0, x1, y1] = it.vector.bounds;
      minX = Math.min(minX, x0 * 1e6);
      minY = Math.min(minY, y0 * 1e6);
      maxX = Math.max(maxX, x1 * 1e6);
      maxY = Math.max(maxY, y1 * 1e6);
    }
    for (let k = 0; k < it.xs.length; k++) {
      const x = it.xs[k];
      const y = it.ys[k];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }

  return {
    items,
    layers,
    components: sceneComponents(proj, owners, bodies),
    hasBounds: Number.isFinite(minX),
    min_x: Number.isFinite(minX) ? minX : 0,
    min_y: Number.isFinite(minY) ? minY : 0,
    max_x: Number.isFinite(maxX) ? maxX : 0,
    max_y: Number.isFinite(maxY) ? maxY : 0,
  };
}

/** 在线预览和单文件 HTML 使用相同的分块及压缩方式。 */
function projectToSceneGzip(proj: ProjectTables): Buffer {
  const cloud = boardToCloud(projectToBoardItems(proj));
  return zlib.gzipSync(cloudToNdjson(cloud));
}

export { projectToBoardItems, boardToCloud, cloudToNdjson, projectToSceneGzip };
