/**
 * ORM ProjectTables → Cloud Scene NDJSON.gz（lite/web 与兼容 fmt=17）。
 */
import zlib from "zlib";
import { cellInt, cellNum, decodeBlobCell, type ProjectTables } from "../../orm";
import { decodeCopperRing, selectActualCopper } from "../board/copper/storedGeometry";
import { conductorLayers } from "../board/layerSpan";
import { V5_LAYER_META } from "../board/v5Layers";
import { pinGeometry } from "../board/pinGeometry";
import { componentView, isUnplacedOwned, pinOwners } from "../board/objectViews";

export { decodeBlobCell };

const MM_TO_DBU = 1e6;
const BOARD_LAYER = 3000;
const MAX_TRACES = 50000;
const MAX_VIAS = 50000;
const MAX_PADS = 50000;
const MAX_PATHS = 50000;

/** @param {number} v */
function mm(v) {
  return v / MM_TO_DBU;
}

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

function copperContourPoints(contour, segments) {
  if (!segments?.length) return decodeCopperRing(contour.ring_data);
  if (contour.ring_data?.replace(/^\\b/, "").trim()) return;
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
    } else if (kind === 2) {
      const cx = Number(s.cx), cy = Number(s.cy);
      if (![cx, cy].every(Number.isSafeInteger)) return;
      const arc = arcPoints(x1, y1, x2, y2, cx, cy, cellInt(s, "clockwise") !== 0);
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
  const { actual: actualByPour, versioned } = selectActualCopper(proj.rows("copper_pour_geometry"));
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
    const net = resolveNet(netNames, cellInt(row, "net_id"), row.raw_geom_json || "");
    const actual = actualByPour.get(row.id);
    if (versioned.has(row.id)) {
      if (!actual) continue;
      for (const region of regions.get(actual.id) || []) {
        const rings = (contours.get(region.id) || []).map(contour => ({
          ...copperContourPoints(contour, segments.get(contour.id)),
          role: cellInt(contour, "contour_type"),
        }));
        if (rings.filter(ring => ring.role === 1).length !== 1 ||
            rings.some(ring => !ring.xs || (ring.role !== 1 && ring.role !== 2))) continue;
        for (const { xs, ys, role } of rings)
          items.push({ kind: "copper", layer_id, net, xs, ys, filled: true, region_id: region.id, pour_id: row.id, hole: role === 2 });
      }
      continue;
    }
    // 尚未迁到版本槽位的旧铜形保留历史显示。
    const minX = cellNum(row, "min_x"), minY = cellNum(row, "min_y");
    const maxX = cellNum(row, "max_x"), maxY = cellNum(row, "max_y");
    if (maxX === minX && maxY === minY) continue;
    items.push({ kind: "copper", layer_id, net, filled: true,
      xs: [minX, maxX, maxX, minX, minX], ys: [minY, minY, maxY, maxY, minY] });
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

/** @param {number[][]} pts */
function bbox(pts) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  return [minX, minY, maxX, maxY];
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

  const owners = pinOwners(proj);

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
      diameter: cellNum(row, "diameter_mm"),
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
    const rawSegs = (segsByContour.get(cid) || []).slice().sort((a, b) => a.seq - b.seq);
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
    items.push({
      kind,
      layer_id: lid,
      xs,
      ys,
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

  let hasAdSilk = false;
  for (const row of proj.rows("graphic_label")) {
    const text = row.text || "";
    if (!text || isUnplacedOwned(owners, row.id)) continue;
    const adText = /"source"\s*:\s*"altium"/.test(row.properties_json || "");
    const boxed = adText && cellInt(row, "is_use_ttfonts") !== 0;
    if (adText && cellInt(row, "layer_id") === 1005) hasAdSilk = true;
    items.push({
      kind: "label",
      align: row.text_align || "left",
      baseline: row.text_baseline || "top",
      boxWidth: boxed ? cellNum(row, "box_width_mm") : 0,
      boxHeight: boxed ? cellNum(row, "box_height_mm") : 0,
      layer_id: cellInt(row, "layer_id"),
      xs: [cellNum(row, "origin_x_mm")],
      ys: [cellNum(row, "origin_y_mm")],
      width: Math.max(cellNum(row, "font_size_mm"), cellNum(row, "text_height_mm")),
      angle: cellNum(row, "rotation_deg"),
      mirrored: cellInt(row, "is_mirrored") !== 0,
      designator: cellInt(row, "is_designator") !== 0,
      text,
    });
  }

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
    components: proj.rows("component_instance").map(componentView),
    hasBounds: Number.isFinite(minX),
    min_x: Number.isFinite(minX) ? minX : 0,
    min_y: Number.isFinite(minY) ? minY : 0,
    max_x: Number.isFinite(maxX) ? maxX : 0,
    max_y: Number.isFinite(maxY) ? maxY : 0,
  };
}

/**
 * @param {any} scene
 */
function boardToCloud(scene) {
  const layersOut = scene.layers || [];
  const traces = [];
  const vias = [];
  const pads = [];
  const paths = [];
  const coppers = [];
  const outlines = [];
  const texts = [];
  let oid = 1;

  for (const it of scene.items || []) {
    const kind = String(it.kind || "").toLowerCase();
    const lid = it.layer_id | 0;
    const xs = it.xs || [];
    const ys = it.ys || [];
    const wMm = it.width ? mm(it.width) : 0;
    const hMm = it.height ? mm(it.height) : 0;
    const net = it.net || "";

    if (kind === "trace" && xs.length >= 2) {
      for (let i = 0; i < xs.length - 1; i++) {
        traces.push({
          id: oid++,
          layer_id: lid,
          x1: mm(xs[i]),
          y1: mm(ys[i]),
          x2: mm(xs[i + 1]),
          y2: mm(ys[i + 1]),
          width: wMm || 0.2,
          net,
        });
      }
    } else if (kind === "via" && xs.length) {
      vias.push({
        id: it.id,
        to_layer: it.to_layer,
        blind_buried: !!it.blind_buried,
        x: mm(xs[0]),
        y: mm(ys[0]),
        r: Math.max(0.05, (wMm || 0.4) * 0.5),
        from_layer: lid,
        net,
      });
    } else if ((kind === "pad" || kind === "pin") && xs.length) {
      pads.push({
        id: oid++,
        root_id: it.owner?.id,
        refdes: it.owner?.refdes,
        rot: it.angle,
        shape: it.shape,
        x: mm(xs[0]),
        y: mm(ys[0]),
        w: wMm || 0.5,
        h: hMm || wMm || 0.5,
        layer_id: lid,
        net,
        pin_num: it.pin_num || "",
        pin_name: it.pin_name || "",
      });
    } else if ((kind === "path" || kind === "silk") && xs.length >= 2) {
      for (let i = 0; i < xs.length - 1; i++) {
        paths.push({
          layer_id: lid,
          x1: mm(xs[i]),
          y1: mm(ys[i]),
          x2: mm(xs[i + 1]),
          y2: mm(ys[i + 1]),
          width: wMm || 0.15,
        });
      }
    } else if ((kind === "copper" || kind === "pour") && xs.length >= 3) {
      const pts = xs.map((x, i) => [mm(x), mm(ys[i])]);
      const b = bbox(pts);
      coppers.push({
        id: oid++,
        ...(it.pin_id && { root_id: it.owner?.id, refdes: it.owner?.refdes, pin_id: it.pin_id, pin_num: it.pin_num }),
        layer_id: lid,
        region_id: it.region_id ?? oid,
        ...(it.pour_id && { pour_id: it.pour_id }),
        points: pts,
        hole: !!it.hole,
        min_x: b[0],
        min_y: b[1],
        max_x: b[2],
        max_y: b[3],
        net,
      });
    } else if (
      ["board", "outline", "keepin", "area", "package"].includes(kind) &&
      xs.length >= 2
    ) {
      const pts = xs.map((x, i) => [mm(x), mm(ys[i])]);
      const b = bbox(pts);
      outlines.push({
        points: pts,
        layer_id: lid,
        kind,
        min_x: b[0],
        min_y: b[1],
        max_x: b[2],
        max_y: b[3],
      });
    } else if (kind === "label" && xs.length) {
      texts.push({
        id: oid++,
        x: mm(xs[0]),
        y: mm(ys[0]),
        text: String(it.text || ""),
        layer_id: lid,
        align: it.align,
        baseline: it.baseline,
        ...(it.boxWidth > 0 && { maxWidth: mm(it.boxWidth) }),
        size: it.boxHeight > 0 ? Math.min(wMm || 1.0, mm(it.boxHeight)) : wMm || 1.0,
        rot: Number(it.angle || 0),
        mirrored: !!it.mirrored,
        designator: !!it.designator,
      });
    }
  }

  const pad = 2.0;
  const bounds = scene.hasBounds
    ? {
        min_x: mm(scene.min_x) - pad,
        min_y: mm(scene.min_y) - pad,
        max_x: mm(scene.max_x) + pad,
        max_y: mm(scene.max_y) + pad,
      }
    : { min_x: 0, min_y: 0, max_x: 1, max_y: 1 };

  const netSet = new Set();
  for (const arr of [traces, vias, pads, coppers]) {
    for (const x of arr) if (x.net) netSet.add(x.net);
  }
  const nets = [...netSet].sort();

  return {
    fmt: 17,
    unit: "mm",
    bounds,
    layers: layersOut,
    components: scene.components || [],
    vias,
    traces,
    coppers,
    pads,
    paths,
    outlines,
    texts,
    barcodes: [],
    browser: { nets: nets.map((n) => ({ name: n })) },
    stats: {
      components: scene.components?.length || 0,
      vias: vias.length,
      traces: traces.length,
      coppers: coppers.length,
      // A pour can contain multiple outer contours and clearance holes.
      copperAreas: new Set(coppers.filter(c => !c.hole).map(c => c.pour_id ?? c.region_id)).size,
      pads: pads.length,
      outlines: outlines.length,
      nets: nets.length,
    },
    truncated: false,
    message: "ok",
  };
}

/**
 * @param {any} sc
 * @returns {Buffer}
 */
function cloudToNdjson(sc) {
  const lines = [];
  const chunk = (obj) => lines.push(JSON.stringify(obj));
  chunk({
    part: "meta",
    fmt: sc.fmt || 17,
    unit: sc.unit || "mm",
    bounds: sc.bounds,
    layers: sc.layers || [],
    stats: sc.stats || {},
    truncated: !!sc.truncated,
    message: sc.message || "ok",
  });
  for (const key of ["outlines", "components", "vias", "traces"]) {
    chunk({ part: key, [key]: sc[key] || [] });
  }
  const coppers = sc.coppers || [];
  const batch = 2500;
  if (!coppers.length) {
    chunk({ part: "coppers", coppers: [], append: false, more: false });
  } else {
    for (let i = 0; i < coppers.length; i += batch) {
      const end = Math.min(i + batch, coppers.length);
      chunk({
        part: "coppers",
        coppers: coppers.slice(i, end),
        append: i > 0,
        more: end < coppers.length,
        total: coppers.length,
      });
    }
  }
  for (const key of ["pads", "paths", "texts", "barcodes", "browser"]) {
    chunk({ part: key, [key]: sc[key] || (key === "browser" ? {} : []) });
  }
  chunk({ part: "done" });
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

/**
 * @param {import('../../orm/load').ProjectTables} proj
 * @returns {Buffer}
 */
function projectToSceneGzip(proj) {
  const board = projectToBoardItems(proj);
  const cloud = boardToCloud(board);
  return zlib.gzipSync(cloudToNdjson(cloud));
}

export { projectToBoardItems, boardToCloud, cloudToNdjson, projectToSceneGzip };
