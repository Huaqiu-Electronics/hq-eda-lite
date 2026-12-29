/**
 * HQ design rows → editable KiCad board. Kept independent of Node and Qt so
 * Lite and the native KiCad plugin use the same coordinates and format.
 */
function kicadExportTables() {
  return [
    "project_meta", "global", "layer", "layer_stack_template", "layer_stack", "constraint_net", "object_node",
    "trace_path", "trace_segment", "via", "padstack_def", "pad_geometry", "drill_geometry",
    "component_instance", "component_pin", "symbol_pin_def", "pad_geometry_contour",
    "pad_geometry_contour_segment", "graphic_path", "graphic_path_segment", "graphic_label",
    "area_figure", "area_figure_contour", "area_figure_segment", "copper_pour",
    "copper_pour_geometry", "copper_pour_region", "copper_pour_contour", "copper_pour_segment",
  ];
}

const mm = value => String(Number((Number(value || 0) / 1000000).toFixed(6)));
const quote = value => JSON.stringify(String(value == null ? "" : value));
const point = (x, y) => [Number(x || 0), Number(y || 0)];
const xy = ([x, y]) => mm(x) + " " + mm(-y);
const at = (p, angle) => "(at " + xy(p) + (angle ? " " + Number(angle.toFixed(6)) : "") + ")";
const pointList = ring => "(pts " + ring.map(p => "(xy " + xy(p) + ")").join(" ") + ")";
const equal = (a, b) => a[0] === b[0] && a[1] === b[1];
const byId = rows => new Map(rows.map(row => [row.id, row]));

function group(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  return groups;
}

/** The Qt engine lacks Array.flatMap. Append without spreading large zone lists. */
function flattenMap(rows, map) {
  const results = [];
  for (const row of rows) {
    const value = map(row);
    if (Array.isArray(value)) {
      for (const item of value) results.push(item);
    } else results.push(value);
  }
  return results;
}

function data(rows, name) {
  return rows[name] || [];
}

function json(value) {
  try { return JSON.parse(value) || {}; } catch (_) { return {}; }
}

/** V5 and Lite use typed object IDs. Keep them as strings throughout joins. */
function objectParents(rows) {
  const nodes = byId(data(rows, "object_node"));
  return new Map(data(rows, "object_node").map(row => {
    const parent = nodes.get(row.parent_node_id);
    return [row.object_id, parent && parent.object_id];
  }));
}

function ownerOf(ctx, id) {
  const seen = new Set();
  let parent = ctx.parents.get(id);
  while (parent && !seen.has(parent)) {
    if (ctx.components.has(parent)) return ctx.components.get(parent);
    seen.add(parent);
    parent = ctx.parents.get(parent);
  }
}

function titleBlock(globals) {
  const title = json(globals.get("kicad.text.title_block"));
  const fields = [["title", title.title], ["date", title.date], ["rev", title.revision], ["company", title.company]];
  const parts = fields.filter(([, value]) => typeof value === "string" && value)
    .map(([key, value]) => "(" + key + " " + quote(value) + ")");
  if (Array.isArray(title.comments)) {
    for (let i = 0; i < Math.min(title.comments.length, 9); i++) {
      const value = title.comments[i];
      if (typeof value === "string" && value) parts.push("(comment " + (i + 1) + " " + quote(value) + ")");
    }
  }
  return parts.length ? "(title_block " + parts.join(" ") + ")" : "";
}

function plotSetup(globals) {
  const get = key => globals.get("kicad.plot." + key);
  const numeric = (key, value) => value != null && value !== "" && Number.isFinite(Number(value))
    ? " (" + key + " " + Number(value) + ")" : "";
  const tenting = get("via_tenting");
  const defaultTenting = ["front", "back", "front back", "none"].includes(tenting) ? tenting
    : get("viasonmask") === "1" ? "none" : "front back";
  const maskClearance = Number(get("pad_to_mask_clearance")) || 0;
  const tokens = numeric("pad_to_mask_clearance", maskClearance) +
    numeric("solder_mask_min_width", get("solder_mask_min_width") || globals.get("kicad.solder_mask_min_width"));
  return { defaultTenting, maskClearance, kicadImported: globals.has("kicad.plot.viasonmask"), section: "(setup" + tokens + " (tenting " + defaultTenting + "))" };
}

/** Bounds use HQ board coordinates (nanometers, with Y up). */
function drawingBounds() {
  const bounds = {left: Infinity, right: -Infinity, bottom: Infinity, top: -Infinity};
  return { bounds, include([x, y], radius = 0) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(radius)) return;
    bounds.left = Math.min(bounds.left, x - radius);
    bounds.right = Math.max(bounds.right, x + radius);
    bounds.bottom = Math.min(bounds.bottom, y - radius);
    bounds.top = Math.max(bounds.top, y + radius);
  } };
}

/** Reserve the standard worksheet border and the title block below the PCB. */
function fitDrawing({left, right, bottom, top}) {
  const size = 1000000, border = 15 * size, footer = 45 * size;
  const sizes = [["A4", 297, 210], ["A3", 420, 297], ["A2", 594, 420],
    ["A1", 841, 594], ["A0", 1189, 841]];
  if (!Number.isFinite(left)) return {page: '(paper "A4")', offset: [0, 0]};
  const neededW = Math.ceil((right - left + 2 * border) / size);
  const neededH = Math.ceil((top - bottom + border + footer) / size);
  const standard = sizes.find(([, w, h]) => w >= neededW && h >= neededH);
  // The KiCad PCB editor accepts custom paper up to 48 inches on either axis.
  const maxPage = 1219.2;
  const [name, w, h] = standard || ["User", Math.min(neededW, maxPage), Math.min(neededH, maxPage)];
  const page = "(paper " + quote(name) + (standard ? "" : " " + w + " " + h) + ")";
  const width = w * size, height = h * size;
  if (left >= border && right <= width - border && top <= -border && bottom >= footer - height) {
    return {page, offset: [0, 0]};
  }
  const dx = Math.round((width - left - right) / 2);
  const dy = Math.round((footer - border - height - top - bottom) / 2);
  return {page, offset: [dx, dy], oversized: w < neededW || h < neededH};
}

function boardRing(ctx, ring) {
  return ctx.measure || ctx.offset ? ring.map(ctx.world) : ring;
}

function boardLayers(rows) {
  // Layer rows reflect the physical order. Old exports may only have project_meta.
  const copper = data(rows, "layer").filter(row => Number(row.is_conductor) === 1)
    .sort((a, b) => Number(a.conductor_index) - Number(b.conductor_index));
  const meta = data(rows, "project_meta").find(row => row.key === "layer_count");
  const activeStack = data(rows, "layer_stack_template").find(row => Number(row.is_current) === 1);
  const count = Math.max(2, copper.length || Number(activeStack && activeStack.conductor_count) ||
    Number(meta && meta.value) || 2);
  if (count > 32) throw new Error("KiCad board format supports at most 32 copper layers");
  // KiCad requires an even copper count. Insert any spare layer before B.Cu.
  const last = count + count % 2 - 1;
  const stack = Array.from({length: last + 1}, (_, i) => i === 0 ? "F.Cu" : i === last ? "B.Cu" : "In" + i + ".Cu");
  const layers = new Map();
  for (let i = 0; i < count; i++) {
    layers.set(copper[i] && copper[i].layer_id || String(i), stack[i === count - 1 ? last : i]);
  }
  const technical = [
    [1003, 34, "B.Paste"], [1002, 35, "F.Paste"], [1005, 36, "B.SilkS"],
    [1004, 37, "F.SilkS"], [1001, 38, "B.Mask"], [1000, 39, "F.Mask"],
    [6000, 40, "Dwgs.User"], [6001, 41, "Cmts.User"], [3000, 44, "Edge.Cuts"],
    [2001, 46, "B.CrtYd"], [2000, 47, "F.CrtYd"], [2003, 48, "B.Fab"], [2002, 49, "F.Fab"],
  ];
  for (const [id, , name] of technical) layers.set(String(id), name);
  const defs = stack.map((name, i) => "(" + (i === last ? 31 : i) + " " + quote(name) + " signal)");
  defs.push(...technical.map(([, id, name]) => "(" + id + " " + quote(name) + " user)"));
  return {layers, stack, count, definitions: "(layers " + defs.join(" ") + ")"};
}

function netTable(rows) {
  const names = new Map();
  const ids = new Map();
  for (const row of data(rows, "constraint_net")) {
    if (!row.netname || !row.id || row.id === "0") continue;
    if (!names.has(row.netname)) names.set(row.netname, { id: names.size + 1, name: row.netname });
    ids.set(row.id, names.get(row.netname));
  }
  return { names, ids, declarations: Array.from(names.values(), n => "(net " + n.id + " " + quote(n.name) + ")") };
}

function layerOf(ctx, id) {
  return ctx.layers.get(id || "0");
}

function netOf(ctx, row, parent) {
  const id = (parent && parent.net_id) || row.net_id;
  const named = row.net_name || (parent && parent.net_name);
  return ctx.nets.ids.get(id) || ctx.nets.names.get(named) || {id: 0, name: ""};
}

/** Decode a native segment in board DBU. KiCad-imported traces can store a mid point. */
function edge(row, suffix, source) {
  const field = name => row[name + suffix] == null ? row[name] : row[name + suffix];
  const a = point(field("x1"), field("y1"));
  const b = point(field("x2"), field("y2"));
  const center = point(field("cx"), field("cy"));
  const kind = Number(row.segment_type || 1);
  const extra = json(row.extra_json || row.raw_geom_json);
  const radius = Number(field("radius")) || Math.hypot(a[0] - center[0], a[1] - center[1]);
  if (kind === 1) return {a, b, kind};
  // KiCad source tracks and Altium tracks have used arc midpoints in the center columns.
  const centerError = Math.max(...[a, b].map(p => Math.abs(Math.hypot(p[0] - center[0], p[1] - center[1]) - radius)));
  if (kind === 2 && source === "trace" && Number(field("radius")) > 0 && centerError > 3 && !equal(a, b)) {
    return {a, b, kind, mid: center};
  }
  if (kind === 2 || (kind === 3 && radius && equal(a, b))) {
    const start = Math.atan2(a[1] - center[1], a[0] - center[0]);
    let sweep = Number(row.sweep_angle_deg || 0) * Math.PI / 180;
    if (!sweep) {
      sweep = Math.atan2(b[1] - center[1], b[0] - center[0]) - start;
      if (Number(row.clockwise)) { while (sweep >= 0) sweep -= 2 * Math.PI; }
      else { while (sweep <= 0) sweep += 2 * Math.PI; }
    }
    const sample = t => point(center[0] + radius * Math.cos(start + sweep * t),
      center[1] + radius * Math.sin(start + sweep * t));
    // Only polygon rings need chords. Limit their sagitta to 1 micrometer,
    // while short arc edges on older boards frequently need no subdivision.
    const angleStep = Math.min(Math.PI / 2, 2 * Math.acos(Math.max(-1, 1 - 1000 / radius)));
    const steps = Math.max(1, Math.ceil(Math.abs(sweep) / angleStep));
    return {a, b, kind: 2, mid: sample(0.5), center, sample, steps};
  }
  if (kind === 3 && source === "graphic") {
    // GraphicPath stores circles as center and rim, unlike full arc contours.
    return {a: b, b, center: a, kind: 2};
  }
  if (kind === 4 || kind === 5) {
    const second = extra.control2 || extra.c2 || {x: extra.c2x, y: extra.c2y};
    const control = [Number(second.x == null ? second.X : second.x), Number(second.y == null ? second.Y : second.y)];
    const c1 = kind === 4 ? a.map((v, i) => (v + 2 * center[i]) / 3) : center;
    const c2 = kind === 4 ? b.map((v, i) => (v + 2 * center[i]) / 3) : control;
    if (c2.every(Number.isFinite)) {
      const sample = t => a.map((v, i) => {
        const u = 1 - t;
        return u ** 3 * v + 3 * u * u * t * c1[i] + 3 * u * t * t * c2[i] + t ** 3 * b[i];
      });
      return {a, b, kind: 3, controls: [c1, c2], sample};
    }
  }
  return {a, b, kind: 1};
}

function ringFromEdges(edges) {
  const ring = [];
  for (const e of edges) {
    ring.push(e.a);
    if (!e.sample) continue;
    // KiCad polygon rings are linear. Keep curves native elsewhere.
    const steps = e.steps || 24;
    for (let i = 1; i < steps; i++) ring.push(e.sample(i / steps));
  }
  while (ring.length > 1 && equal(ring[0], ring[ring.length - 1])) ring.pop();
  return ring;
}

/** KiCad filled outlines encode holes with a zero-width cut in the exterior. */
function cutHoles(outer, holes) {
  if (!holes.length) return outer;
  const leftmost = hole => hole.reduce((i, p, j) => p[0] < hole[i][0] ? j : i, 0);
  const ordered = holes.map(hole => ({hole, start: leftmost(hole)}));
  ordered.sort((a, b) => a.hole[a.start][0] - b.hole[b.start][0]);

  // Index each boundary edge by Y bands. A cut only needs edges that cross its scanline.
  // This also avoids rebuilding the outer contour for every thermal relief in large fills.
  let minY = Infinity, maxY = -Infinity;
  for (const [, y] of outer) { minY = Math.min(y, minY); maxY = Math.max(y, maxY); }
  const bins = Array.from({length: 256}, () => []);
  const bin = y => Math.min(bins.length - 1, Math.max(0, Math.floor((y - minY) / (maxY - minY + 1) * bins.length)));
  const register = ring => ring.map((a, i) => {
    const b = ring[(i + 1) % ring.length];
    const segment = {a, b, cuts: []};
    if (a[1] !== b[1]) {
      const end = bin(Math.max(a[1], b[1]));
      for (let j = bin(Math.min(a[1], b[1])); j <= end; j++) bins[j].push(segment);
    }
    return segment;
  });
  const exterior = register(outer);
  for (const {hole, start} of ordered) {
    const [x, y] = hole[start];
    let hit, best = -Infinity, along = 0;
    for (const segment of bins[bin(y)]) {
      const {a, b} = segment;
      if ((a[1] > y) === (b[1] > y)) continue;
      const t = (y - a[1]) / (b[1] - a[1]);
      const across = a[0] + t * (b[0] - a[0]);
      if (across <= x && across > best) { hit = segment; best = across; along = t; }
    }
    if (!hit) throw new Error("Cannot attach an interior contour to its exterior");
    hit.cuts.push({along, p: [best, y], inside: register(hole.slice(start).concat(hole.slice(0, start)))});
  }

  // Each hole is attached once, to the exterior or a hole farther left.
  // Visit that tree iteratively so even a long row of pads cannot exhaust the call stack.
  const ring = [];
  const append = p => { if (!ring.length || !equal(ring[ring.length - 1], p)) ring.push(p); };
  const pending = [...exterior].reverse();
  while (pending.length) {
    const next = pending.pop();
    if (Array.isArray(next)) { append(next); continue; }
    append(next.a);
    next.cuts.sort((a, b) => b.along - a.along);
    for (const cut of next.cuts) {
      pending.push(cut.p, cut.inside[0].a);
      for (let i = cut.inside.length - 1; i >= 0; i--) pending.push(cut.inside[i]);
      pending.push(cut.p);
    }
  }
  if (ring.length > 1 && equal(ring[0], ring[ring.length - 1])) ring.pop();
  return ring;
}

/** Include stroke width and the circle extrema that lie on the emitted arc. */
function measureEdge(measure, e, width) {
  if (!measure) return;
  const padding = Math.max(0, width) / 2;
  measure(e.a, padding);
  measure(e.b, padding);
  if (e.controls) for (const p of e.controls) measure(p, padding);
  if (e.kind === 2 && e.center && equal(e.a, e.b)) {
    measure(e.center, Math.hypot(e.a[0] - e.center[0], e.a[1] - e.center[1]) + padding);
    return;
  }
  if (!e.mid) return;
  measure(e.mid, padding);
  // Use the same three points written to KiCad, even for rows storing a midpoint
  // in the center fields. Relative coordinates avoid loss at large board offsets.
  const [ax, ay] = e.a;
  const bx = e.mid[0] - ax, by = e.mid[1] - ay;
  const cx = e.b[0] - ax, cy = e.b[1] - ay;
  const d = 2 * (bx * cy - by * cx);
  if (!d) return;
  const b2 = bx * bx + by * by, c2 = cx * cx + cy * cy;
  const x = ax + (cy * b2 - by * c2) / d, y = ay + (bx * c2 - cx * b2) / d;
  const radius = Math.hypot(ax - x, ay - y);
  const turn = Math.PI * 2;
  const angle = p => Math.atan2(p[1] - y, p[0] - x);
  const start = angle(e.a);
  const fromStart = a => (a - start + turn) % turn;
  const end = fromStart(angle(e.b));
  const counterclockwise = fromStart(angle(e.mid)) <= end;
  for (const [dx, dy, a] of [[1, 0, 0], [0, 1, Math.PI / 2], [-1, 0, Math.PI], [0, -1, -Math.PI / 2]]) {
    const delta = fromStart(a);
    if (counterclockwise ? delta <= end : delta >= end) measure([x + dx * radius, y + dy * radius], padding);
  }
}

function lineLike(e, prefix, tail, transform) {
  const p = transform || (p => p);
  if (e.kind === 2 && e.mid && !equal(e.a, e.b)) {
    return "(" + prefix + "arc (start " + xy(p(e.a)) + ") (mid " + xy(p(e.mid)) + ") (end " + xy(p(e.b)) + ") " + tail + ")";
  }
  if (e.kind === 2 && e.center && prefix) {
    return "(" + prefix + "circle (center " + xy(p(e.center)) + ") (end " + xy(p(e.a)) + ") (fill none) " + tail + ")";
  }
  if (e.controls && prefix) {
    return "(" + prefix + "curve " + pointList([e.a, ...e.controls, e.b].map(p)) + " " + tail + ")";
  }
  return "(" + (prefix ? prefix + "line" : "segment") + " (start " + xy(p(e.a)) + ") (end " + xy(p(e.b)) + ") " + tail + ")";
}

const stroke = (width, layer) => "(stroke (width " + mm(width) + ") (type solid)) (layer " + quote(layer) + ")";

function exportTracks(ctx, rows) {
  const paths = byId(data(rows, "trace_path"));
  return flattenMap(data(rows, "trace_segment"), row => {
    const path = paths.get(ctx.parents.get(row.id) || row.trace_path_id);
    const layer = layerOf(ctx, row.layer_id || (path && path.layer_id));
    const width = Number(row.width_mm || (path && path.width_mm));
    if (!layer || width <= 0) return "";
    const e = edge(row, "_mm", "trace");
    measureEdge(ctx.measure, e, width);
    if (layer.slice(-3) !== ".Cu") return lineLike(e, "gr_", stroke(width, layer), ctx.world);
    const tail = "(width " + mm(width) + ") (layer " + quote(layer) + ") (net " + netOf(ctx, row, path).id + ")";
    if (!e.controls) return lineLike(e, "", tail, ctx.world);
    // KiCad has no Bézier track type. Preserve the net using connected chords.
    const vertices = ringFromEdges([e]).concat([e.b]);
    return vertices.slice(1).map((b, i) => lineLike({a: vertices[i], b}, "", tail, ctx.world));
  });
}

function exportVias(ctx, rows) {
  return data(rows, "via").map(row => {
    const [pads, drill] = stackGeometry(ctx, row.padstackdef_id || row.padstack_def_id);
    const diameter = Math.max(...pads.filter(p => Number(p.pad_use_type) === 1).map(p => Number(p.diameter_mm || p.width_mm)),
      Number(row.bbox_max_x) - Number(row.bbox_min_x) || 0);
    const hole = Number(drill && drill.diameter_mm);
    const start = layerOf(ctx, row.layer_from_id), end = layerOf(ctx, row.layer_to_id);
    if (!(diameter > 0 && hole > 0 && start && end && start !== end)) {
      ctx.notes.add("Vias without a circular padstack and a valid copper span were omitted.");
      return "";
    }
    const through = (start === "F.Cu" && end === "B.Cu") || (start === "B.Cu" && end === "F.Cu");
    const type = Number(row.ismicro) ? " micro" : through ? "" : " blind";
    const isTented = (value, face) => value == null || value === ""
      ? ctx.defaultTenting.includes(face) : Number(value) === 1;
    const front = isTented(row.is_tented_top, "front");
    const back = isTented(row.is_tented_bottom, "back");
    const followsBoard = front === ctx.defaultTenting.includes("front") &&
      back === ctx.defaultTenting.includes("back");
    // In a via override an omitted side inherits the board setting.
    const override = followsBoard ? "" :
      " (tenting (front " + (front ? "yes" : "no") + ") (back " + (back ? "yes" : "no") + "))";
    const center = point(row.x_mm, row.y_mm);
    if (ctx.measure) ctx.measure(center, diameter / 2);
    return "(via" + type + " " + at(ctx.world(center)) + " (size " + mm(diameter) + ") (drill " +
      mm(hole) + ") (layers " + quote(start) + " " + quote(end) + ") (net " + netOf(ctx, row).id + ")" + override + ")";
  });
}

function stackGeometry(ctx, id) {
  return [ctx.pads.get(id) || [], ctx.drills.get(id)];
}

/** Board XY is reflected once. KiCad footprint-local XY then undoes the instance rotation. */
function localPoint(owner, p) {
  const t = Number(owner.angle_deg || 0) * Math.PI / 180;
  const x = p[0] - Number(owner.x_mm || 0), y = p[1] - Number(owner.y_mm || 0);
  return [x * Math.cos(t) - y * Math.sin(t), x * Math.sin(t) + y * Math.cos(t)];
}

function padShape(pad) {
  const name = (pad.shape_class || "").toLowerCase();
  if (/^round(ed_?)?rect(angle)?$/.test(name)) return "roundrect";
  if (name === "oval" || name === "obround") return "oval";
  if (["polygon", "shapesymbol", "shape_symbol", "custom"].includes(name)) return "custom";
  return ["rect", "rect", "circle", "roundrect", "oval", "custom"][Number(pad.geometry_type)] || "rect";
}

function padDimensions(row) {
  const w = Number(row.width_mm || row.diameter_mm) || 0;
  return [w, Number(row.height_mm || row.diameter_mm) || w];
}

function encodePadShape(ctx, shapeRow, hole, pinNumber) {
  let shape = padShape(shapeRow);
  let [w, h] = padDimensions(shapeRow);
  if (!(w > 0 && h > 0)) throw new Error("Pad has invalid dimensions: " + pinNumber);
  let round = "", primitives = "";
  if (shape === "roundrect") {
    const ratio = Math.min(0.5, Math.max(0, Number(shapeRow.corner_radius_mm) / Math.min(w, h) || 0));
    if (ratio) round = " (roundrect_rratio " + ratio.toFixed(10) + ")";
    else shape = "rect";
  }
  if (shape === "custom") {
    const rings = (ctx.padContours.get(shapeRow.id) || []).map(c => {
      const e = sortedEdges(ctx.padSegments.get(c.id), "", "pad");
      return {hole: Number(c.contour_type) === 2, points: ringFromEdges(e)};
    }).filter(r => r.points.length >= 3);
    if (!rings.length) {
      // Early KiCad exports saved local polygon vertices in millimeters.
      const legacy = json(shapeRow.raw_geom_json);
      if (legacy.kicadShape === "custom" && Array.isArray(legacy.pts) &&
          legacy.pts.length >= 3 && legacy.pts.every(p => p.length === 2 && p.every(Number.isFinite))) {
        rings.push({hole: false, points: legacy.pts.map(([x, y]) => point(x * 1e6, y * 1e6))});
      }
      // Older Allegro projects saved edge annotations on the ending DBU point.
      if (legacy.source === "allegro_fig_shape" && Array.isArray(legacy.outline) &&
          legacy.outline.length >= 3 && legacy.outline.every(p => Number.isFinite(p.x) && Number.isFinite(p.y))) {
        const vertices = legacy.outline;
        const edges = vertices.map((from, i) => {
          const to = vertices[(i + 1) % vertices.length];
          return edge({x1: from.x, y1: from.y, x2: to.x, y2: to.y, cx: to.cx, cy: to.cy,
            radius: to.radius, clockwise: to.clockwise ? 1 : 0, segment_type: to.arc ? 2 : 1}, "", "pad");
        });
        rings.push({hole: false, points: ringFromEdges(edges)});
      }
    }
    primitives = rings.filter(r => !r.hole).map(r => "(gr_poly " +
      pointList(cutHoles(r.points, rings.filter(holeRing => holeRing.hole).map(holeRing => holeRing.points))) +
      " (width 0) (fill yes))").join(" ");
    if (!primitives) throw new Error("Custom pad is missing its outline: " + pinNumber);
    // Anchor is deliberately small. The explicit outline defines the physical copper.
    w = h = Math.min(w, h, Math.max(hole, 1000));
    primitives = " (options (clearance outline) (anchor circle)) (primitives " + primitives + ")";
  }
  return { shape, size: "(size " + mm(w) + " " + mm(h) + ")", details: round + primitives };
}

/** Keep standard openings on the electrical pad when its shape produces the
 * authored opening. An independent aperture carries any remaining geometry. */
function matchingAperture(ctx, copper, opening, layer) {
  const [w, h] = padDimensions(copper);
  const [openW, openH] = padDimensions(opening);
  const similar = (a, b) => Math.abs(a - b) <= 2;
  if ((Number(copper.offset_x_mm) || 0) !== (Number(opening.offset_x_mm) || 0) ||
      (Number(copper.offset_y_mm) || 0) !== (Number(opening.offset_y_mm) || 0)) return false;
  const grow = layer.slice(-5) === ".Mask" ? ctx.maskClearance : 0;
  const shape = padShape(copper);
  if (shape === "custom") return false;
  const radius = Number(copper.corner_radius_mm || 0);
  // KiCad rounds square corners when a positive mask clearance expands them.
  const expectedShape = shape === "rect" && grow > 0 ? "roundrect" : shape;
  const expectedRadius = expectedShape === "roundrect" ? Math.max(0, radius + grow) : 0;
  return similar(w + 2 * grow, openW) && similar(h + 2 * grow, openH) &&
    expectedShape === padShape(opening) && similar(expectedRadius, Number(opening.corner_radius_mm || 0));
}

function exportPad(ctx, owner, pin) {
  const def = ctx.pinDefs.get(pin.symbol_pin_def_id);
  if (!def) return [];
  const stack = ctx.stacks.get(def.padstack_def_id) || {};
  const [pads, drill] = stackGeometry(ctx, def.padstack_def_id);
  const side = Number(owner.is_mirrored) ? "B" : "F";
  const copper = pads.filter(g => Number(g.pad_use_type) === 1 && /[.]Cu$/.test(layerOf(ctx, g.layer_id) || ""));
  const p = copper.find(g => layerOf(ctx, g.layer_id) === side + ".Cu") || copper[0];
  const hole = Number(drill && drill.diameter_mm || 0);
  const slot = hole && Number(drill.slot_width_mm) > 0 && Number(drill.slot_height_mm) > 0;
  const mechanical = Number(pin.is_mechanical) || Number(def.is_mechanical);
  const nonPlated = hole && (Number(stack.drill_type) === 2 || mechanical);
  const drillW = slot ? Number(drill.slot_width_mm) : hole;
  const drillH = slot ? Number(drill.slot_height_mm) : hole;
  const name = nonPlated ? "" : def.pin_number;
  const angle = -Number(owner.angle_deg || 0) - Number(def.rotation_deg || 0);
  const location = localPoint(owner, point(pin.abs_x_mm, pin.abs_y_mm));
  const shapeRow = p || {geometry_type: slot ? 4 : 2, width_mm: drillW, height_mm: drillH};
  const offsetX = Number(shapeRow.offset_x_mm) || 0, offsetY = Number(shapeRow.offset_y_mm) || 0;
  const copperLayers = Array.from(new Set(copper.map(g => layerOf(ctx, g.layer_id))));
  const layers = hole && ctx.stack.every(layer => copperLayers.includes(layer)) ? ["*.Cu"] : copperLayers;
  const apertures = [];
  const tech = pads.filter(g => [1, 2].includes(Number(g.pad_use_type)) &&
    /[.](Mask|Paste|SilkS)$/.test(layerOf(ctx, g.layer_id) || ""));
  if (ctx.measure && (p || hole || tech.length)) {
    const padCenter = point(pin.abs_x_mm, pin.abs_y_mm);
    for (const geometry of [shapeRow, ...tech]) {
      const [w, h] = padDimensions(geometry);
      const offset = point(geometry.offset_x_mm, geometry.offset_y_mm);
      ctx.measure(padCenter, Math.hypot(w, h) / 2 + Math.hypot(...offset));
    }
  }
  for (const opening of tech) {
    const layer = layerOf(ctx, opening.layer_id);
    const [w, h] = padDimensions(opening);
    if (!(w > 0 && h > 0)) continue;
    if ((p || hole) && matchingAperture(ctx, shapeRow, opening, layer)) {
      if (!layers.includes(layer)) layers.push(layer);
      continue;
    }
    // A fabrication-layer-only pad retains asymmetrical or custom apertures
    // without adding copper, acquiring a net, or reapplying the board clearance.
    const spec = encodePadShape(ctx, opening, hole, def.pin_number);
    const off = point(opening.offset_x_mm, opening.offset_y_mm);
    const radians = Number(def.rotation_deg || 0) * Math.PI / 180;
    const center = [location[0] + off[0] * Math.cos(radians) + off[1] * Math.sin(radians),
      location[1] - off[0] * Math.sin(radians) + off[1] * Math.cos(radians)];
    apertures.push('(pad "" smd ' + spec.shape + " " + at(center, angle) + " " + spec.size +
      " (layers " + quote(layer) + ")" + spec.details + ")");
  }
  if (!p && !hole) {
    if (!apertures.length) ctx.notes.add("Pins without pad geometry were omitted.");
    return apertures;
  }
  if (!tech.length && !ctx.kicadImported) {
    if (hole) {
      if (!layers.length) layers.push("*.Cu");
      layers.push("*.Mask");
    } else {
      const face = layerOf(ctx, p.layer_id) === "B.Cu" ? "B" : layerOf(ctx, p.layer_id) === "F.Cu" ? "F" : side;
      layers.push(face + ".Mask", face + ".Paste");
    }
  }
  const spec = encodePadShape(ctx, shapeRow, hole, def.pin_number);
  const offsetToken = offsetX || offsetY ? " (offset " + xy([offsetX, offsetY]) + ")" : "";
  // KiCad stores the pad-shape offset under drill even for SMD pads. A
  // drill clause containing only an offset does not add a hole.
  const drillSize = slot ? " oval " + mm(drillW) + " " + mm(drillH) : hole ? " " + mm(hole) : "";
  const drillToken = drillSize || offsetToken ? " (drill" + drillSize + offsetToken + ")" : "";
  const net = netOf(ctx, pin);
  const type = nonPlated ? "np_thru_hole" : hole ? "thru_hole" : "smd";
  const primary = "(pad " + quote(name) + " " + type + " " + spec.shape + " " + at(location, angle) +
    " " + spec.size + drillToken + " (layers " + layers.map(quote).join(" ") + ")" +
    (net.id && !nonPlated ? " (net " + net.id + " " + quote(net.name) + ")" : "") + spec.details + ")";
  return [primary].concat(apertures);
}

function sortedEdges(segments, suffix, source) {
  return (segments || []).slice().sort((a, b) => Number(a.seq_no) - Number(b.seq_no))
    .map(row => edge(row, suffix, source));
}

function labelText(row, extra) {
  const height = Number(extra.sizeYMm) * 1e6 || Number(row.font_size_mm) || Number(row.text_height_mm) || 1000000;
  const width = Number(extra.sizeXMm || extra.charWidthMm) * 1e6 || height;
  const thickness = Number(row.stroke_width_mm) || 150000;
  const horizontal = extra.hAlign || row.text_align;
  const vertical = extra.vAlign || row.text_baseline;
  const justify = [horizontal === "left" || horizontal === "right" ? horizontal : "",
    vertical === "top" || vertical === "bottom" ? vertical : "",
    Number(row.is_mirrored) || extra.kicadMirror ? "mirror" : ""].filter(Boolean).join(" ");
  const face = extra.kicadFace || (Number(row.is_use_ttfonts) ? row.font_family : "");
  return "(effects (font" + (face ? " (face " + quote(face) + ")" : "") + " (size " + mm(height) + " " + mm(width) + ") (thickness " + mm(thickness) + ")" +
    (Number(row.is_bold) ? " bold" : "") + (Number(row.is_italic) ? " italic" : "") + ")" +
    (justify ? " (justify " + justify + ")" : "") + ")";
}

/** Restore a board text block only while the editable HQ labels still agree.
 * Any line edit, removal or relative move falls back to the current HQ labels. */
function joinedBoardLabels(ctx, rows) {
  const blocks = new Map();
  for (const row of rows) {
    const extra = json(row.properties_json);
    const block = extra.kicadBlock;
    if (!block || !block.id || ownerOf(ctx, row.id)) continue;
    const [x, y] = point(row.origin_x_mm, row.origin_y_mm);
    const entry = { row, block, style: labelText(row, extra), anchor: [x + block.dx, y + block.dy] };
    if (!blocks.has(block.id)) blocks.set(block.id, []);
    blocks.get(block.id).push(entry);
  }

  const joined = new Map();
  for (const entries of blocks.values()) {
    const head = entries.find(item => item.row.id === item.block.id);
    if (!head || typeof head.block.text !== "string" || entries.length !== head.block.count) continue;
    const valid = entries.every(({row, block, style, anchor}) =>
      Number.isFinite(block.dx) && Number.isFinite(block.dy) && equal(anchor, head.anchor) &&
      row.text === block.line && row.layer_id === head.row.layer_id && row.rotation_deg === head.row.rotation_deg &&
      row.is_inverted === head.row.is_inverted && style === head.style);
    if (!valid) continue;
    for (const {row} of entries) joined.set(row.id, row.id === head.row.id ? head : null);
  }
  return joined;
}

/** Group owned shapes inside their footprint so KiCad moves them with the component. */
function graphics(ctx, rows) {
  const items = [];
  const paths = group(data(rows, "graphic_path_segment"), row => row.graphic_path_id || ctx.parents.get(row.id));
  const areaContours = group(data(rows, "area_figure_contour"), row => row.area_figure_id);
  const areaSegments = group(data(rows, "area_figure_segment"), row => row.contour_id);
  const outlineEdges = new Set();
  const outlineCircles = [];
  const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const duplicatesCircle = edges => edges.length && outlineCircles.some(circle =>
    edges.every(e => e.kind === 2 && e.center && distance(e.center, circle.center) <= 2 &&
      [e.a, e.b].every(p => Math.abs(distance(p, circle.center) - circle.radius) <= 2)));
  const renderEdge = (e, prefix, layer, tail, p, width) => {
    if (layer === "Edge.Cuts" && prefix === "gr_") {
      // Imports can retain both source strokes and an equivalent editable outline.
      // Their outline segments may have opposite windings, so key undirected edges.
      const ends = [xy(e.a), xy(e.b)].sort();
      const key = [e.kind, ...ends, e.mid ? xy(e.mid) : ""].join("/");
      if (outlineEdges.has(key)) return "";
      outlineEdges.add(key);
    }
    measureEdge(ctx.measure, e, width);
    return lineLike(e, prefix, tail, p);
  };
  const target = (row, make) => {
    const layer = layerOf(ctx, row.layer_id);
    if (!layer) {
      if (Number(row.layer_id) !== 3001 && Number(row.layer_id) !== 3002) ctx.notes.add("Graphics on HQ-only layers were omitted.");
      return;
    }
    const owner = ownerOf(ctx, row.id);
    if (owner && owner.placed_flag === "0") return;
    const p = owner ? coordinate => {
      if (ctx.measure) ctx.measure(coordinate);
      return localPoint(owner, coordinate);
    } : ctx.world;
    const output = make(owner ? "fp_" : "gr_", layer, p, owner);
    if (owner) ctx.footprintItems.get(owner.id).push(...output);
    else items.push(...output);
  };
  for (const row of data(rows, "graphic_path")) target(row, (prefix, layer, p) =>
    sortedEdges(paths.get(row.id), "_mm", "graphic").map(e => {
      if (prefix === "gr_" && layer === "Edge.Cuts" && e.kind === 2 && e.center && equal(e.a, e.b)) {
        outlineCircles.push({center: e.center, radius: distance(e.a, e.center)});
      }
      const width = Number(row.line_width_mm) || 50000;
      return renderEdge(e, prefix, layer, stroke(width, layer), p, width);
    }));
  for (const row of data(rows, "area_figure")) {
    const contours = areaContours.get(row.id) || [];
    const rings = contours.map(c => ({hole: Number(c.contour_type) === 2,
      edges: sortedEdges(areaSegments.get(c.id), "", "area")}));
    if (Number(row.layer_id) >= 5000 && Number(row.layer_id) < 6000) {
      items.push(...keepout(ctx, row, rings));
      continue;
    }
    target(row, (prefix, layer, p) => {
      const width = Number(row.line_width_mm) || (layer === "Edge.Cuts" ? 50000 : 0);
      const tail = stroke(width, layer);
      const fill = Number(row.is_filled) !== 0 && layer !== "Edge.Cuts";
      if (!contours.length && Number(row.geometry_type) === 2) {
        const c = point(row.origin_x_mm, row.origin_y_mm);
        const radius = Number(row.diameter_mm || row.width_mm) / 2;
        if (ctx.measure) ctx.measure(c, radius + width / 2);
        return ["(" + prefix + "circle (center " + xy(p(c)) + ") (end " +
          xy(p([c[0] + radius, c[1]])) + ") " + tail +
          " (fill " + (fill ? "solid" : "none") + "))"];
      }
      if (!fill) return flattenMap(rings, r => {
        // HQ's editable outline may split the same imported circle into several arcs.
        const editableOutline = prefix === "gr_" && layer === "Edge.Cuts" &&
          /^(BoardOutline$|kicad_board_outline_)/.test(row.figure_name || "");
        return editableOutline && duplicatesCircle(r.edges)
          ? [] : r.edges.map(e => renderEdge(e, prefix, layer, tail, p, width));
      });
      const holes = rings.filter(r => r.hole).map(r => ringFromEdges(r.edges)).filter(r => r.length > 2);
      return rings.filter(r => !r.hole).map(r => ringFromEdges(r.edges)).filter(r => r.length > 2)
        .map(ring => "(" + prefix + "poly " + pointList(cutHoles(ring, holes.slice()).map(p)) + " " + tail + " (fill solid))");
    });
  }
  const labels = data(rows, "graphic_label");
  const joined = joinedBoardLabels(ctx, labels);
  for (const row of labels) target(row, (prefix, layer, p, owner) => {
    const block = joined.get(row.id);
    if (block === null || (!block && !row.text)) return [];
    const property = owner && Number(row.is_designator) ? "Reference" : owner && Number(row.is_comment) ? "Value" : "";
    const key = property ? "property " + quote(property) : prefix + "text" + (owner ? " user" : "");
    const extra = json(row.properties_json);
    // Both importers add half a turn for HQ's mirrored text convention.
    const angle = Number(row.rotation_deg || 0) - (extra.kicadMirror ? 180 : 0);
    const knockout = Number(row.is_inverted) ? " knockout" : "";
    const anchor = block ? block.anchor : point(row.origin_x_mm, row.origin_y_mm);
    const content = block ? block.block.text : row.text;
    if (ctx.measure) {
      const lines = content.split("\n");
      const height = Number(row.font_size_mm || row.text_height_mm) || 1000000;
      const widest = lines.reduce((length, line) => Math.max(length, line.length), 0);
      const approximateWidth = widest * (Number(extra.charWidthMm) * 1e6 || height);
      ctx.measure(anchor, Math.hypot(Math.max(Number(row.text_width_mm) || 0, approximateWidth),
        lines.length * Math.max(height, Number(row.line_gap) || 0)));
    }
    const position = p(anchor);
    const placement = at(position, angle);
    // HQ stores the drawn footprint angle. Prevent KiCad from flipping an
    // already laid-out label a second time on load.
    const upright = owner && (angle <= -90 || angle > 90) ? placement.slice(0, -1) + " unlocked)" : placement;
    return ["(" + key + " " + quote(content) + " " + upright +
      " (layer " + quote(layer) + knockout + ") " + labelText(row, extra) + ")"];
  });
  return items;
}

function keepout(ctx, row, rings) {
  const options = json(row.raw_geom_json || row.properties_json);
  const names = String(row.usage_raw || "").split(",").map(name => name.trim());
  const chosen = ctx.stack.filter(name => names.includes(name));
  const layers = chosen.length === 1 ? "(layer " + quote(chosen[0]) + ")" :
    "(layers " + (chosen.length ? chosen : ctx.stack).map(quote).join(" ") + ")";
  const settings = new Map(String(options.keepoutRules || "").split(";").map(entry => entry.split("=")));
  const permissions = ["tracks", "vias", "pads", "copperpour", "footprints"].map(key =>
    "(" + key + " " + (settings.get(key) === "allowed" ? "allowed" : "not_allowed") + ")");
  return rings.filter(r => !r.hole).map(r => ringFromEdges(r.edges)).filter(r => r.length >= 3)
    .map(ring => "(zone (net 0) (net_name \"\") " + layers + " (hatch edge 0.5) (keepout " +
      permissions.join(" ") + ") (polygon " + pointList(boardRing(ctx, ring)) + "))");
}

function exportFootprints(ctx, rows) {
  const assigned = new Map();
  const free = [];
  for (const pin of data(rows, "component_pin")) {
    const owner = ownerOf(ctx, pin.id);
    if (owner) {
      if (!assigned.has(owner.id)) assigned.set(owner.id, []);
      assigned.get(owner.id).push(pin);
    } else free.push(pin);
  }
  const fps = [];
  for (const owner of ctx.components.values()) {
    if (owner.placed_flag === "0") continue;
    const side = Number(owner.is_mirrored) ? "B" : "F";
    const items = ctx.footprintItems.get(owner.id);
    for (const [name, text] of [["Reference", owner.refdes || "REF**"], ["Value", owner.instance_name || ""]]) {
      if (!items.some(item => item.startsWith("(property " + quote(name) + " "))) {
        items.unshift("(property " + quote(name) + " " + quote(text) + " (at 0 0) (layer " +
          quote(side + ".Fab") + ") (effects (font (size 1 1) (thickness 0.15)) hide))");
      }
    }
    for (const pin of assigned.get(owner.id) || []) items.push(...exportPad(ctx, owner, pin));
    fps.push("(footprint " + quote(owner.package_name || "HQPCB:Footprint") + " (layer " + quote(side + ".Cu") + ") " +
      at(ctx.world(point(owner.x_mm, owner.y_mm)), -Number(owner.angle_deg || 0)) + "\n    " + items.join("\n    ") + "\n  )");
  }
  for (const pin of free) {
    const owner = {x_mm: pin.abs_x_mm, y_mm: pin.abs_y_mm, is_mirrored: layerOf(ctx, pin.layer_from_id) === "B.Cu" ? "1" : "0"};
    const pads = exportPad(ctx, owner, pin);
    if (pads.length) fps.push("(footprint \"HQPCB:Standalone_Pad\" (layer " + quote(Number(owner.is_mirrored) ? "B.Cu" : "F.Cu") +
      ") " + at(ctx.world(point(owner.x_mm, owner.y_mm))) + " " + pads.join(" ") + ")");
  }
  return fps;
}

function zoneFragment(contours, points, segments) {
  const rings = (contours || []).map(row => ({
    hole: Number(row.contour_type) === 2,
    ring: points[row.id] || ringFromEdges(sortedEdges(segments.get(row.id), "", "copper")),
  })).filter(r => r.ring.length >= 3);
  const holes = rings.filter(r => r.hole).map(r => r.ring);
  return rings.filter(r => !r.hole).map(r => cutHoles(r.ring, holes.slice()));
}

function zoneSettings(row, filled) {
  const settings = json(row.raw_geom_json || row.properties_json);
  const source = settings.source_kicad || {};
  const list = value => Array.isArray(value) ? value : [];
  const connect = list(source.connect_pads);
  const fill = list(source.fill);
  const hatch = list(source.hatch);
  const number = (value, fallback) => value != null && Number.isFinite(Number(value)) ? Number(value) : fallback;
  const entry = (expr, key) => expr.find(part => Array.isArray(part) && part[0] === key);
  const value = (expr, key, fallback) => number((entry(expr, key) || [])[1], fallback);
  const priority = Math.max(0, Math.trunc(number(list(settings.priority)[0], 0)));
  const connection = ["yes", "no", "thru_hole_only"].includes(connect[1]) ? " " + connect[1] : "";
  const fillTokens = ["thermal_gap", "thermal_bridge_width"].map(key =>
    "(" + key + " " + value(fill, key, 0.2) + ")");
  const options = settings.fill_options_json ? json(settings.fill_options_json) : settings.fill_options || settings;
  const smoothing = options.smooth_mode ?? entry(fill, "smoothing")?.[1];
  const radius = number(options.smooth_radius_mm, value(fill, "radius", 0));
  if ((smoothing === "fillet" || smoothing === "chamfer") && radius > 0)
    fillTokens.push("(smoothing " + smoothing + ")", "(radius " + radius + ")");
  for (const key of ["hatch_thickness", "hatch_gap", "hatch_orientation", "hatch_smoothing_level", "hatch_smoothing_value"]) {
    if (entry(fill, key)) fillTokens.push("(" + key + " " + value(fill, key, 0) + ")");
  }
  const mode = (entry(fill, "mode") || [])[1] === "hatch" ? " (mode hatch)" : "";
  return "(hatch " + (["none", "edge", "full"].includes(hatch[1]) ? hatch[1] : "edge") + " " + number(hatch[2], 0.5) + ")" +
    (priority ? " (priority " + priority + ")" : "") +
    " (connect_pads" + connection + " (clearance " + value(connect, "clearance", 0.2) + "))" +
    " (min_thickness " + number(list(settings.min_thickness)[0], 0.1) + ")" +
    " (fill" + (filled ? " yes" : "") + mode + " " + fillTokens.join(" ") + ")";
}

function exportZones(ctx, rows, points) {
  const versioned = group(data(rows, "copper_pour_geometry"), row => row.pour_id);
  const regions = group(data(rows, "copper_pour_region"), row => row.geometry_id);
  const contours = group(data(rows, "copper_pour_contour"), row => row.region_id);
  const segments = group(data(rows, "copper_pour_segment"), row => row.contour_id);
  const legacy = group(data(rows, "copper_pour_region"), row => row.pour_id);
  const outlines = entries => flattenMap(entries || [], r => zoneFragment(contours.get(r.id), points, segments));
  return flattenMap(data(rows, "copper_pour"), row => {
    const layer = layerOf(ctx, row.layer_id);
    if (!layer || layer.slice(-3) !== ".Cu") return [];
    const records = versioned.get(row.id) || [];
    const base = records.find(r => (r.geom_role || "").toUpperCase() === "BASE");
    const actual = records.find(r => (r.geom_role || "").toUpperCase() === "ACTUAL" &&
      Number(r.fill_state) === 2 && base && Number(r.source_rev) === Number(base.source_rev));
    const legacyRings = outlines(legacy.get(row.id));
    const boundary = base ? outlines(regions.get(base.id)) : legacyRings;
    const fill = actual ? outlines(regions.get(actual.id)) : !base && Number(row.is_filled) ? legacyRings : [];
    const net = netOf(ctx, row);
    if (!boundary.length) {
      ctx.notes.add("Copper pours without an exportable boundary were omitted.");
      return [];
    }
    // Cached HQ polygons already contain the full outline. KiCad otherwise adds a
    // stroke of min_thickness when reading a zone without the format marker.
    return boundary.map((ring, i) => "(zone (net " + net.id + ") (net_name " + quote(net.name) +
      ") (layer " + quote(layer) + ") " + zoneSettings(row, fill.length > 0) + " (polygon " +
      pointList(boardRing(ctx, ring)) + ")" + (i === 0 && fill.length ? " (filled_areas_thickness no)" +
        fill.map(r => " (filled_polygon (layer " + quote(layer) + ") " + pointList(boardRing(ctx, r)) + ")").join("") : "") + ")");
  });
}

/**
 * Export plain table rows (64-bit IDs are strings). Packed copper rings, if
 * present, are previously decoded by the platform's standard geometry reader.
 */
function exportKicadBoard(rows, copperPoints) {
  const stack = boardLayers(rows);
  const globals = new Map(data(rows, "global").map(row => [row.key, row.value]));
  const setup = plotSetup(globals);
  const components = byId(data(rows, "component_instance"));
  // QJSEngine and Node share the serializer. Avoid object spread in the embedded engine.
  const ctx = Object.assign({}, stack, { components, defaultTenting: setup.defaultTenting,
    maskClearance: setup.maskClearance * 1e6, kicadImported: setup.kicadImported, nets: netTable(rows), parents: objectParents(rows), notes: new Set(),
    pinDefs: byId(data(rows, "symbol_pin_def")), stacks: byId(data(rows, "padstack_def")),
    padContours: group(data(rows, "pad_geometry_contour"), r => r.pad_geometry_id),
    padSegments: group(data(rows, "pad_geometry_contour_segment"), r => r.contour_id),
  });
  ctx.pads = group(data(rows, "pad_geometry"), r => r.padstack_def_id || ctx.parents.get(r.id));
  ctx.drills = new Map(data(rows, "drill_geometry").map(r => [r.padstack_def_id || ctx.parents.get(r.id), r]));
  const material = data(rows, "layer_stack").filter(r => !/mask|paste|silk/i.test(r.layer_type || ""));
  const thickness = material.reduce((sum, r) => sum + (Number(r.thickness) || 0), 0) || 1.6;
  const writeGeometry = () => {
    ctx.footprintItems = new Map(Array.from(components.keys(), id => [id, []]));
    const boardGraphics = graphics(ctx, rows);
    return boardGraphics.concat(exportFootprints(ctx, rows), exportTracks(ctx, rows),
      exportVias(ctx, rows), exportZones(ctx, rows, copperPoints || {}));
  };
  // A KiCad round trip retains its source coordinate system for absolute Gerber comparisons.
  const measurement = setup.kicadImported ? null : drawingBounds();
  ctx.measure = measurement && measurement.include;
  ctx.world = coordinate => {
    if (ctx.measure) ctx.measure(coordinate);
    return coordinate;
  };
  let geometry = writeGeometry();
  const placement = measurement ? fitDrawing(measurement.bounds) : {page: '(paper "A4")', offset: [0, 0]};
  let settings = setup.section;
  if (placement.oversized) ctx.notes.add("Drawing exceeds KiCad's maximum paper size.");
  if (placement.offset.some(Boolean)) {
    ctx.measure = null;
    ctx.offset = placement.offset;
    ctx.world = ([x, y]) => [x + ctx.offset[0], y + ctx.offset[1]];
    geometry = writeGeometry();
    // Give fabrication jobs a reference back to the original HQ coordinate system.
    settings = settings.slice(0, -1) + " (aux_axis_origin " + xy(ctx.offset) + "))";
  }
  const sections = ["(general (thickness " + Number(thickness.toFixed(6)) + "))", placement.page, titleBlock(globals),
    stack.definitions, settings, ...ctx.nets.declarations].concat(geometry);
  // Keep large boards in chunks through publication, avoiding a single engine-sized string.
  const chunks = ['(kicad_pcb (version 20240108) (generator "hqpcb")\n'];
  for (const section of sections) if (section) chunks.push("  " + section + "\n");
  chunks.push(")\n");
  return { chunks, notes: Array.from(ctx.notes) };
}

if (typeof module !== "undefined") module.exports = { exportKicadBoard, kicadExportTables };
