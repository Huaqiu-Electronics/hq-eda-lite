/**
 * @file drcBoard.js
 * @brief 新版 DRC 统一几何装载层：与铺铜引擎对齐有效 ACTUAL 铜面、零长走线、解析圆弧、异形过孔、独立焊盘与槽孔。
 */

"use strict";

const { copperSpan } = require("../../board/layerSpan");
const { pinGeometry } = require("../../board/pinGeometry");
const { viaPadDiametersByLayer } = require("../../board/objectViews");
const { copperSlots, copperRules } = require("./drcCopper");
const { copperStacks } = require("../copper/padStacks");
const { ConstraintsService } = require("../ConstraintsService");
const { DesignRuleService, DesignRuleObjectType } = require("../DesignRuleService");
const { ObjectRuleService } = require("../ObjectRuleService");
const { ObjectService } = require("../ObjectService");
const { compileSpacing, adMetadata } = require("./adSpacing");
const { shapeBox } = require("./drcGeometry");
const {
  capShape,
  polyShape,
  effectiveTrack,
  trackShape,
  graphicSegmentShape,
  graphicCircleShape,
  trackLengthDbu,
  padShape,
  drillShape,
  segmentsToRing,
} = require("./drcShapes");

const MM = 1e6;

function item(kind, id, layers, shape, net = 0, ruleType = 0, ref = "") {
  return {
    kind,
    id,
    layers,
    shape,
    net,
    ruleType,
    ref,
    ...shapeBox(shape),
    frame: undefined,
    stack: "",
    owner: "",
    polygonName: "",
    width: 0,
    length: 0,
    angle: 0,
    from: NaN,
    to: NaN,
    policy: "",
  };
}

function json(text) {
  try {
    return (text && JSON.parse(text)) || {};
  } catch {
    return {};
  }
}

// 旧工程没有来源信息，无法从相交或笔宽推断组合，仍按独立对象检查。
function applySilkSource(stroke, row, segments) {
  const source = json(row.raw_geom_json).altiumSilk;
  const u = source?.unionIndex;
  const c = source?.componentIndex;
  if (!source || typeof source !== "object" || Array.isArray(source) ||
      (u !== undefined && !(Number.isInteger(u) && u > 0 && u <= 0x7fffffff)) ||
      (c !== undefined && !(Number.isInteger(c) && c >= 0 && c < 0xffff))) {
    stroke.missingSilkSource = true;
    return;
  }
  if (u !== undefined) {
    stroke.silkUnion = "AD:" + row.layer_id + ":" + (c ?? "free") + ":" + u;
  } else if (c !== undefined && segments.length === 1 && +row.source_shape_type !== 4) {
    const s = segments[0];
    stroke.silkComponent = row.layer_id + ":" + c;
    stroke.silkEnds = [[+s.x1_mm, +s.y1_mm], [+s.x2_mm, +s.y2_mm]];
    stroke.silkLine = row.usage_raw === "altium" && +s.segment_type === 1;
  }
}

function isRuleRemovedEmptyCopper(geom, regionCount) {
  if (!geom || regionCount > 0 || !geom.diagnostic) return false;
  const diag = json(geom.diagnostic);
  return diag.empty_cause === "rule_removed" && diag.ok !== false;
}

function group(list, key) {
  const map = new Map();
  for (const value of list) {
    const k = key(value);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(value);
  }
  return map;
}

function box(x, y, w, h, angle = 0) {
  return padShape({ shape: "rect", x, y, w, h, angle }, false);
}

class Board {
  // Object IDs routinely exceed Number.MAX_SAFE_INTEGER. Preserve database keys as strings.
  rows(name) {
    if (!this.tables.has(name)) return [];
    if (!this.cache.has(name)) {
      const query = this.db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"');
      query.setReadBigInts(true);
      this.cache.set(
        name,
        query.all().map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([key, v]) => [key, v == null || v instanceof Uint8Array ? "" : String(v)]),
          ),
        ),
      );
    }
    return this.cache.get(name);
  }

  constructor(db, ids) {
    this.db = db;
    this.cache = new Map();
    this.tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name)),
    );
    this.design = new DesignRuleService(db);
    this.rules = new ObjectRuleService({
      db,
      constraintsService: new ConstraintsService(db),
      designRuleService: this.design,
      objectService: new ObjectService(db),
    });
    Object.assign(this, adMetadata(this));
    this.parent = new Map();
    this.conductors = [];
    this.precisionPours = [];
    this.openings = [];
    this.holes = [];
    this.regions = [];
    this.components = [];
    this.silk = [];
    this.warnings = new Set();
    if (!this.order.length) this.warnings.add("缺少导电层定义");
    this.adSpacing = undefined;

    const metaAd = this.rows("project_meta").find((r) => r.key === "altium_clearance_rules");
    if (metaAd && metaAd.value) {
      try {
        const parsed = JSON.parse(metaAd.value);
        if (!Array.isArray(parsed)) {
          this.warnings.add("altium_clearance_rules 格式无效");
        } else if (parsed.length) {
          this.adSpacing = compileSpacing(parsed);
        }
      } catch {
        this.warnings.add("altium_clearance_rules 解析失败");
      }
    }

    if (ids.includes("singleNodeNet") && !this.tables.has("netlist") && !this.tables.has("component_pin")) {
      this.warnings.add("缺少网表和引脚数据");
    }
    const nodes = this.rows("object_node");
    const objects = new Map(nodes.map((n) => [n.id, n.object_id]));
    for (const n of nodes) this.parent.set(n.object_id, objects.get(n.parent_node_id));

    const needs = (...keys) => keys.some((key) => ids.includes(key));
    if (
      needs(
        "trackWidth",
        "trackLength",
        "differentNet",
        "unconnectedNet",
        "antenna",
        "isolatedCopper",
        "routeKeepin",
        "routeKeepout",
        "boardOutline",
        "cutout",
        "hole",
        "cavity",
      )
    ) {
      this.tracks();
    }
    if (ids.some(id => copperRules.has(id))) this.copper();
    if (ids.some((id) => !["trackWidth", "trackLength", "singleNodeNet", "componentAngle"].includes(id))) {
      this.pads();
    }
    if (
      ids.some((id) =>
        /^(component|route|boardOutline|cutout|cavity|.*[sS]ilkscreen|missingRefDes|refDesCrossing)/.test(id),
      )
    ) {
      this.artwork();
    }
  }

  tracks() {
    if (!this.tables.has("trace_segment")) {
      this.warnings.add("缺少走线数据表");
      return;
    }
    const paths = new Map(this.rows("trace_path").map((p) => [p.id, p]));
    for (const segment of this.rows("trace_segment")) {
      const path = paths.get(this.parent.get(segment.id));
      const s = effectiveTrack(segment, path);
      const shape = trackShape(s);
      if (!shape || s.layer_id == null || s.layer_id === "" || +s.layer_id === -1) {
        this.warnings.add("跳过无效走线");
        continue;
      }
      const raw = json(s.raw_geom_json);
      const pathNet = +path?.net_id;
      const net = pathNet > 0 ? pathNet : +raw.netId || 0;
      if (net && !this.names.has(net) && raw.net) this.names.set(net, String(raw.net));
      const a = item("Track", s.id, [+s.layer_id], shape, net, DesignRuleObjectType.eTrack);
      a.width = +s.width_mm / MM;
      a.length = trackLengthDbu(shape) / MM;
      this.conductors.push(a);
    }
  }

  copper() {
    if (!this.tables.has("copper_pour")) return;
    const pours = this.rows("copper_pour");
    if (!pours.length) return;

    const { actual, precision } = copperSlots(this.db);
    const usable = pours.filter(pour => {
      const roles = precision.get(pour.id);
      if (!roles) return true;
      this.precisionPours.push({ id: pour.id, roles, layer: +pour.layer_id, net: +pour.net_id || 0 });
      return false;
    });
    if (!usable.length) return;
    if (this.tables.has("copper_pour_geometry") && this.tables.has("copper_pour_region")) {
      const regionsByGeom = group(this.rows("copper_pour_region"), (r) => r.geometry_id);
      const contoursByRegion = group(this.rows("copper_pour_contour"), (c) => c.region_id);
      // 正式工程和编辑草稿均按 contour_id 建索引。逐环读取避免同时保留
      // 整张线段表、字符串副本和点列。缺少索引的旧工程仍只扫描一次。
      const indexed = this.tables.has("copper_pour_segment") && this.db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_copper_segment_contour'",
      ).get();
      const query = indexed && this.db.prepare("SELECT * FROM copper_pour_segment WHERE contour_id=? ORDER BY seq_no,id");
      if (query) query.setReadBigInts(true);
      const segsByContour = query ? undefined : group(this.rows("copper_pour_segment"), (s) => s.contour_id);
      const bySeq = (a, b) => (+a.seq_no || 0) - (+b.seq_no || 0);
      for (const pour of usable) {
        const geom = actual.get(pour.id);
        if (!geom) {
          this.warnings.add("部分铺铜缺少有效填充，需重新铺铜");
          continue;
        }
        const regions = (regionsByGeom.get(geom.id) || []).sort(bySeq);
        let i = 0;
        for (const region of regions) {
          const contours = (contoursByRegion.get(region.id) || []).sort(bySeq);
          const outers = [];
          const holes = [];
          for (const c of contours) {
            const segs = query ? query.iterate(c.id) : (segsByContour.get(c.id) || []).sort(bySeq);
            const ring = segmentsToRing(segs);
            if (!ring) continue;
            if (+c.contour_type === 2) holes.push(ring);
            else outers.push(ring);
          }
          if (!outers.length) continue;
          const a = item(
            "Copper",
            pour.id,
            [+pour.layer_id],
            polyShape(outers, holes),
            +pour.net_id,
            DesignRuleObjectType.eCopper,
          );
          a.owner = String(i++);
          a.polygonName = String(pour.figure_name || "");
          this.conductors.push(a);
        }
        if (!i && !isRuleRemovedEmptyCopper(geom, regions.length)) {
          this.warnings.add("部分铺铜缺少有效填充，需重新铺铜");
        }
      }
      return;
    }

    // 兼容无 copper_pour_geometry 的极简旧表。
    const objects = new ObjectService(this.db);
    for (const pour of usable) {
      const regions = objects.getPtOfCopperId(pour.id, this.db) || [];
      let i = 0;
      for (const region of regions) {
        const outer = segmentsToRing(region.vecOutlines || []);
        if (!outer) continue;
        const holes = (region.vecHoles || []).map(segmentsToRing).filter(Boolean);
        const a = item(
          "Copper",
          pour.id,
          [+pour.layer_id],
          polyShape([outer], holes),
          +pour.net_id,
          DesignRuleObjectType.eCopper,
        );
        a.owner = String(i++);
        a.polygonName = String(pour.figure_name || "");
        this.conductors.push(a);
      }
      if (!i) this.warnings.add("部分铺铜缺少有效填充，需重新铺铜");
    }
  }

  pads() {
    const padRows = this.rows("pad_geometry");
    const pins = pinGeometry({
      rows: (name) =>
        name !== "pad_geometry"
          ? this.rows(name)
          : padRows.map((row) =>
              +row.pad_use_type === 2 && [1000, 1001, 1002, 1003].includes(+row.layer_id)
                ? { ...row, pad_use_type: "1" }
                : row,
            ),
    });
    const defs = new Map(this.rows("padstack_def").map((r) => [r.id, r]));
    const stacks = new Map(this.rows("padstack_def").map((r) => [r.id, r.padstack_name]));
    const diameters = viaPadDiametersByLayer(this);
    const layerStrings = this.order.map(String);
    const span = (from, to) => copperSpan(layerStrings, from, to).map(Number);

    // 钻孔/槽孔索引（对齐 copper/padStacks.ts drillAt）。
    const drillByStack = new Map();
    for (const d of this.rows("drill_geometry")) {
      const stack = this.parent.get(d.id);
      if (!stack) continue;
      if (!drillByStack.has(stack)) drillByStack.set(stack, []);
      drillByStack.get(stack).push(d);
    }

    // 复用铺铜侧焊盘栈投影（支持各层真实非圆过孔铜盘与独立焊盘 free_pad）。
    let stackProjection = null;
    try {
      stackProjection = copperStacks(this, layerStrings);
    } catch {
      stackProjection = null;
    }

    for (const r of this.rows("via")) {
      const layers = span(r.layer_from_id, r.layer_to_id);
      const x = +r.x_mm;
      const y = +r.y_mm;
      const stack = r.padstackdef_id;
      const def = defs.get(stack);
      const axis = +r.rotation_deg || 0;
      const mirror = +r.mirror_type || 0;
      const sign = mirror === 1 || mirror === 2 ? -1 : 1;
      const holeAngle = -axis - sign * (+def?.hole_rotation_deg || 0);

      const drillRows = drillByStack.get(stack);
      let hShape = null;
      if (drillRows && drillRows.length === 1) {
        hShape = drillShape(drillRows[0], x, y, holeAngle);
      }
      if (!hShape) {
        const hole = pins.holes.get(stack);
        if (hole) hShape = capShape(x, y, x, y, hole / 2);
      }
      if (hShape) {
        const h = item("Hole", r.id, layers, hShape, +r.net_id, DesignRuleObjectType.eHole);
        h.owner = "Via";
        this.holes.push(h);
      }

      if (+r.is_mechanical) continue;
      const type = +r.ismicro
        ? DesignRuleObjectType.eMicroVia
        : +r.is_blind_buried
          ? DesignRuleObjectType.eBBVia
          : +r.is_test_point
            ? DesignRuleObjectType.eTestVia
            : DesignRuleObjectType.eThroughVia;

      for (const layer of layers) {
        let shape = null;
        let frame = null;
        if (stackProjection) {
          try {
            const proj = stackProjection.via(r, String(layer));
            if (proj?.pad) {
              shape = padShape(proj.pad, false);
              if (shape) {
                frame = {
                  x: proj.pad.x,
                  y: proj.pad.y,
                  w: proj.pad.w,
                  h: proj.pad.h,
                  angle: (+proj.pad.angle * Math.PI) / 180,
                  rectangular: ["rect", "square", "oval", "rounded_rectangle"].includes(proj.pad.shape),
                };
              }
            }
          } catch {
            shape = null;
          }
        }
        if (!shape) {
          const d =
            diameters.get(stack)?.get(String(layer)) ||
            Math.max(+r.bbox_max_x - +r.bbox_min_x, +r.bbox_max_y - +r.bbox_min_y);
          if (!(d > 0)) {
            this.warnings.add("部分过孔缺少焊盘尺寸");
            continue;
          }
          shape = capShape(x, y, x, y, d / 2);
          frame = { x, y, w: d, h: d, angle: 0, rectangular: false };
        }
        const a = item("Via", r.id, [layer], shape, +r.net_id, type);
        a.frame = frame;
        a.stack = stacks.get(stack) || r.via_name;
        this.conductors.push(a);
      }
    }

    for (const pin of this.rows("component_pin")) {
      let p;
      try {
        p = pins.projectPin(pin);
      } catch {
        continue;
      }
      if (p.owner && !+p.owner.placed_flag) continue;
      const ref = p.owner?.refdes || "";
      const stackId = p.def?.padstack_def_id || pin.padstackdef_id || p.def?.id;
      const def = p.def || defs.get(stackId);
      const axis = +pin.rotation_deg || +p.owner?.angle_deg || 0;
      const mirror = +p.owner?.is_mirrored ? -1 : 1;
      const holeAngle = -axis - mirror * (+def?.hole_rotation_deg || 0);
      const drillRows = stackId ? drillByStack.get(stackId) : null;
      let pinHoleShape = null;
      if (drillRows && drillRows.length === 1) {
        pinHoleShape = drillShape(drillRows[0], p.holeX, p.holeY, holeAngle);
      }
      if (!pinHoleShape && p.hole) {
        pinHoleShape = capShape(p.holeX, p.holeY, p.holeX, p.holeY, p.hole / 2);
        if (p.slot) this.warnings.add("槽孔缺少完整槽尺寸，按最大外径估算");
      }
      if (pinHoleShape) {
        const h = item(
          "Hole",
          pin.id,
          span(pin.layer_from_id, pin.layer_to_id),
          pinHoleShape,
          +pin.net_id,
          DesignRuleObjectType.eHole,
          ref,
        );
        h.owner = "Pin";
        this.holes.push(h);
      }

      if (+pin.is_mechanical || +p.def?.is_mechanical) continue;
      if (!p.pads.length) this.warnings.add("部分引脚缺少可投影的焊盘");
      const type = +pin.is_test_point
        ? DesignRuleObjectType.eTestPin
        : +p.def?.padstack_object_type === 1
          ? DesignRuleObjectType.eSmdPin
          : DesignRuleObjectType.eThroughPin;
      for (const pad of p.pads) {
        const layer = +pad.layer;
        const shape = padShape(pad, p.isKicad);
        if (!shape) continue;
        const kind = this.order.includes(layer)
          ? "Pin"
          : [1000, 1001].includes(layer)
            ? "Solder"
            : [1002, 1003].includes(layer)
              ? "Paste"
              : "";
        if (!kind) continue;
        const a = item(kind, pin.id, [layer], shape, +pin.net_id, type, ref);
        a.frame = {
          x: pad.x,
          y: pad.y,
          w: pad.w,
          h: pad.h,
          angle: ((p.isKicad && !pad.isFpt ? -pad.angle : pad.angle) * Math.PI) / 180,
          rectangular: ["rect", "square", "oval", "rounded_rectangle"].includes(pad.shape),
        };
        a.stack = stacks.get(p.def?.padstack_def_id);
        a.owner = p.owner?.id;
        (kind === "Pin" ? this.conductors : this.openings).push(a);
      }
    }

    // 独立焊盘 free_pad（与铺铜引擎保持一致）。
    if (this.tables.has("free_pad") && stackProjection) {
      for (const layer of this.order) {
        let freePads;
        try {
          freePads = stackProjection.freePads(String(layer));
        } catch {
          this.warnings.add("部分独立焊盘缺少完整层映射或轮廓");
          continue;
        }
        for (const fp of freePads) {
          const shape = padShape(fp.pad, false);
          if (!shape) continue;
          const a = item(
            "Pin",
            fp.id,
            [layer],
            shape,
            +fp.net || 0,
            DesignRuleObjectType.eSmdPin,
            "",
          );
          a.frame = {
            x: fp.pad.x,
            y: fp.pad.y,
            w: fp.pad.w,
            h: fp.pad.h,
            angle: (+fp.pad.angle * Math.PI) / 180,
            rectangular: ["rect", "square", "oval", "rounded_rectangle"].includes(fp.pad.shape),
          };
          a.owner = "free_pad:" + fp.id;
          this.conductors.push(a);
        }
      }
    }
  }

  artwork() {
    const outlines = group(this.rows("area_figure_contour"), (r) => r.area_figure_id);
    const edges = group(this.rows("area_figure_segment"), (r) => r.contour_id);
    const placed = new Map();
    const bySeq = (a, b) => +a.seq_no - +b.seq_no;
    for (const f of this.rows("area_figure")) {
      const layer = +f.layer_id;
      const type = +f.figure_type;
      const kind =
        layer === 3012
          ? "Cavity"
          : layer === 4002
            ? "Height"
            : layer === 4001
              ? "Footprint Keepin"
              : layer === 4000 || type === 1
                ? "Route Keepin"
                : type === 2 || (layer >= 5000 && layer < 6000)
                  ? "Keepout"
                  : type === 3 || layer === 3000
                    ? "Board"
                    : [2000, 2001].includes(layer) || type === 5
                      ? "Component"
                      : [1004, 1005].includes(layer)
                        ? "Silk"
                        : "";
      if (!kind) continue;
      const rings = [];
      const holes = [];
      for (const c of outlines.get(f.id) || []) {
        const ring = segmentsToRing((edges.get(c.id) || []).sort(bySeq));
        if (ring) (+c.contour_type === 2 ? holes : rings).push(ring);
      }
      if (kind === "Board") {
        holes.forEach((h, i) => {
          const cut = item("Cutout", f.id, [], polyShape([h]));
          cut.owner = String(i);
          this.regions.push(cut);
        });
      }
      const w = +f.width_mm;
      const h = +f.height_mm;
      const x = +f.origin_x_mm;
      const y = +f.origin_y_mm;
      const shape = rings.length
        ? polyShape(rings, kind === "Board" ? [] : holes)
        : +f.diameter_mm > 0
          ? capShape(x, y, x, y, +f.diameter_mm / 2)
          : w > 0 && h > 0
            ? box(x + w / 2, y + h / 2, w, h, +f.rotation_deg)
            : null;
      if (!shape) {
        this.warnings.add(kind + " 缺少有效轮廓");
        continue;
      }
      const a = item(kind, f.id, [layer], shape);
      const raw = json(f.raw_geom_json);
      if (kind === "Height") {
        a.from = Number(raw.fromMm ?? raw.from);
        a.to = Number(raw.toMm ?? raw.to);
      }
      if (kind === "Keepout") {
        const rect = raw.keepoutRect;
        a.policy =
          rect?.version === 1
            ? "tracks=" +
              !!rect.route +
              ";vias=" +
              !!rect.via +
              ";copperpour=" +
              !!rect.copper +
              ";footprints=" +
              !!rect.footprint
            : String(raw.keepoutRules || "");
        a.layers = this.order.includes(layer)
          ? [layer]
          : this.order.filter((l, i) =>
              (f.usage_raw || "")
                .split(",")
                .some((s) =>
                  [
                    this.layers.get(l),
                    i === 0 ? "F.Cu" : i === this.order.length - 1 ? "B.Cu" : "In" + i + ".Cu",
                  ].includes(s.trim()),
                ),
            );
      }
      if (kind === "Silk") this.silk.push(a);
      else if (kind === "Component") placed.set(this.parent.get(f.id), a);
      else this.regions.push(a);
    }
    const defs = new Map(this.rows("symbol_def").map((r) => [r.id, r]));
    const pinsByComp = group(
      this.conductors.filter((a) => a.kind === "Pin"),
      (a) => a.owner,
    );
    for (const r of this.rows("component_instance")) {
      if (!+r.placed_flag) continue;
      const def = defs.get(r.symbol_def_id);
      const x = +r.x_mm;
      const y = +r.y_mm;
      const angle = +r.angle_deg || 0;
      let shape = placed.get(r.id)?.shape;
      if (!shape && def && +def.bbox_max_x > +def.bbox_min_x && +def.bbox_max_y > +def.bbox_min_y) {
        const dx = ((+def.bbox_max_x + +def.bbox_min_x) / 2) * (+r.is_mirrored ? -1 : 1);
        const dy = (+def.bbox_max_y + +def.bbox_min_y) / 2;
        const rad = (angle * Math.PI) / 180;
        shape = box(
          x + dx * Math.cos(rad) - dy * Math.sin(rad),
          y + dx * Math.sin(rad) + dy * Math.cos(rad),
          +def.bbox_max_x - +def.bbox_min_x,
          +def.bbox_max_y - +def.bbox_min_y,
          angle,
        );
      }
      const compPins = pinsByComp.get(r.id);
      if (!shape && compPins?.length) {
        const x0 = Math.min(...compPins.map((p) => p.minX));
        const y0 = Math.min(...compPins.map((p) => p.minY));
        const x1 = Math.max(...compPins.map((p) => p.maxX));
        const y1 = Math.max(...compPins.map((p) => p.maxY));
        shape = box((x0 + x1) / 2, (y0 + y1) / 2, x1 - x0, y1 - y0);
      }
      const a = item(
        "Component",
        r.id,
        [+r.is_mirrored ? 2001 : 2000],
        shape || capShape(x, y, x, y, 0),
        0,
        0,
        r.refdes,
      );
      if (!placed.has(r.id)) a.policy = shape ? "器件外形按包围框估算" : "器件缺少外形";
      a.angle = angle;
      const raw = json(r.custom_attr_raw);
      a.from = Number(raw.fromMm ?? raw.heightFrom);
      a.to = Number(raw.toMm ?? raw.heightTo);
      this.components.push(a);
    }
    for (const r of this.rows("graphic_label")) {
      if (![1004, 1005].includes(+r.layer_id) || !r.text?.trim()) continue;
      const w = +r.box_width_mm || +r.text_width_mm;
      const h = +r.box_height_mm || +r.text_height_mm || +r.font_size_mm;
      const x = +r.box_width_mm ? +r.box_left_mm : +r.origin_x_mm;
      const y = +r.box_height_mm ? +r.box_bottom_mm : +r.origin_y_mm - h;
      const shape = box(x + w / 2, y + h / 2, w, h, +r.rotation_deg);
      const a = item(
        "Text",
        r.id,
        [+r.layer_id],
        shape || capShape(x, y, x, y, 0),
        0,
        0,
        +r.is_designator ? r.text : "",
      );
      this.silk.push(a);
    }
    for (const table of ["graphic_path", "line_figure"]) {
      const segments = group(this.rows(table + "_segment"), (s) => s[table + "_id"]);
      for (const r of this.rows(table)) {
        if (![1004, 1005].includes(+r.layer_id)) continue;
        const segs = (segments.get(r.id) || []).slice().sort(bySeq);
        const parts =
          table === "graphic_path" && +r.source_shape_type === 4
            ? graphicCircleShape(r, segs)?.parts || []
            : segs.flatMap((s) => graphicSegmentShape({ ...s, width_mm: r.line_width_mm })?.parts || []);
        if (!parts.length) continue;
        const stroke = item("Silk", r.id, [+r.layer_id], { parts });
        if (table === "graphic_path" && (r.usage_raw === "altium" || r.usage_raw === "altium_arc")) {
          applySilkSource(stroke, r, segs);
        }
        this.silk.push(stroke);
      }
    }
  }
}

module.exports = { Board, MM, item, json, group, box };
