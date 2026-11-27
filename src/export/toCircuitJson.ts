/**
 * hqpcb ProjectTables → circuit-json（供 circuit-json-to-gerber）。
 * 列访问经 orm cell*；层映射基于 layer / layer_stack 元数据。
 */
import { cellInt, cellNum, getTableMeta } from "../../orm";
import type { ProjectTables } from "../../orm";

const MM_TO_DBU = 1e6;
const BOARD_LAYER = 3000;

/** circuit-json 铜层名。 */
type CuLayer =
  | "top"
  | "bottom"
  | "inner1"
  | "inner2"
  | "inner3"
  | "inner4"
  | "inner5"
  | "inner6"
  | "inner7"
  | "inner8";

type SilkLayer = "top" | "bottom";

/** @param {number} v DBU → mm */
function mm(v: number): number {
  return v / MM_TO_DBU;
}

/**
 * 校验 ORM 表存在于字典 stub（缺表不抛，仅跳过）。
 * @param {string} table
 */
function knownTable(table: string): boolean {
  return !!getTableMeta(table);
}

/**
 * 由 layer / layer_stack 建 layer_id → circuit-json layer 映射。
 * @param {ProjectTables} proj
 */
function buildLayerMaps(proj: ProjectTables) {
  /** @type {Map<number, {name:string, group:string, conductor:boolean, index:number}>} */
  const meta = new Map();
  for (const row of proj.rows("layer")) {
    const lid = cellInt(row, "layer_id");
    meta.set(lid, {
      name: String(row.logical_layer_name || row.cad_layer_name || "Layer" + lid),
      group: String(row.layer_group || ""),
      conductor: cellInt(row, "is_conductor") !== 0,
      index: cellInt(row, "conductor_index", -1),
    });
  }

  const conductors = [...meta.entries()]
    .filter(([, m]) => m.conductor)
    .sort((a, b) => {
      const ia = a[1].index >= 0 ? a[1].index : a[0];
      const ib = b[1].index >= 0 ? b[1].index : b[0];
      return ia - ib;
    });

  /** @type {Map<number, CuLayer>} */
  const copper = new Map();
  const n = conductors.length;
  conductors.forEach(([lid], i) => {
    if (n === 1) {
      copper.set(lid, "top");
      return;
    }
    if (i === 0) {
      copper.set(lid, "top");
      return;
    }
    if (i === n - 1) {
      copper.set(lid, "bottom");
      return;
    }
    const innerIdx = Math.min(8, i);
    copper.set(lid, ("inner" + innerIdx) as CuLayer);
  });

  // 无 conductor 标记时：0→top，1→bottom
  if (copper.size === 0) {
    copper.set(0, "top");
    copper.set(1, "bottom");
  }

  /**
   * @param {number} lid
   * @returns {CuLayer}
   */
  function toCopper(lid: number): CuLayer {
    if (copper.has(lid)) return copper.get(lid)!;
    if (lid === 0) return "top";
    if (lid === 1) return "bottom";
    return "top";
  }

  /**
   * @param {number} lid
   * @returns {SilkLayer}
   */
  function toSilk(lid: number): SilkLayer {
    const m = meta.get(lid);
    const name = (m?.name || "").toLowerCase();
    const group = (m?.group || "").toLowerCase();
    if (
      name.includes("bot") ||
      name.includes("bottom") ||
      group.includes("bot") ||
      lid === 1
    ) {
      return "bottom";
    }
    return "top";
  }

  return {
    meta,
    copper,
    numLayers: Math.max(2, copper.size || 2),
    toCopper,
    toSilk,
  };
}

/**
 * 板框轮廓点（mm）。
 * @param {ProjectTables} proj
 * @returns {{points:{x:number,y:number}[], center:{x:number,y:number}, width:number, height:number}}
 */
function extractBoardOutline(proj: ProjectTables) {
  /** @type {Map<number, any>} */
  const areaFigs = new Map();
  for (const row of proj.rows("area_figure")) {
    const fid = cellInt(row, "id");
    if (!fid) continue;
    areaFigs.set(fid, {
      figure_type: cellInt(row, "figure_type", -1),
      name: String(row.figure_name || ""),
      geometry_type: cellInt(row, "geometry_type"),
      layer_id: cellInt(row, "layer_id"),
      ox: cellNum(row, "origin_x_mm"),
      oy: cellNum(row, "origin_y_mm"),
      width: cellNum(row, "width_mm"),
      height: cellNum(row, "height_mm"),
    });
  }
  /** @type {Map<number, number>} */
  const contourToFig = new Map();
  for (const row of proj.rows("area_figure_contour")) {
    const cid = cellInt(row, "id");
    const figId = cellInt(row, "area_figure_id");
    if (cid && figId) contourToFig.set(cid, figId);
  }
  /** @type {Map<number, any[]>} */
  const segsByContour = new Map();
  for (const row of proj.rows("area_figure_segment")) {
    const cid = cellInt(row, "contour_id");
    if (!cid) continue;
    if (!segsByContour.has(cid)) segsByContour.set(cid, []);
    segsByContour.get(cid)!.push({
      seq: cellInt(row, "seq_no"),
      x1: cellNum(row, "x1"),
      y1: cellNum(row, "y1"),
      x2: cellNum(row, "x2"),
      y2: cellNum(row, "y2"),
    });
  }

  for (const [cid, figId] of contourToFig) {
    const fig = areaFigs.get(figId);
    if (!fig) continue;
    const n = String(fig.name || "").toLowerCase();
    const isBoard =
      fig.figure_type === 3 ||
      fig.layer_id === BOARD_LAYER ||
      n.includes("outline") ||
      n.includes("board");
    if (!isBoard) continue;
    const segs = (segsByContour.get(cid) || []).slice().sort((a, b) => a.seq - b.seq);
    if (segs.length < 1) continue;
    /** @type {{x:number,y:number}[]} */
    const points = [];
    for (const s of segs) {
      if (!points.length) points.push({ x: mm(s.x1), y: mm(s.y1) });
      points.push({ x: mm(s.x2), y: mm(s.y2) });
    }
    if (points.length >= 3) {
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (const p of points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      return {
        points,
        center: { x: (minX + maxX) / 2, y: (minY + maxY) / 2 },
        width: Math.max(0.1, maxX - minX),
        height: Math.max(0.1, maxY - minY),
      };
    }
  }

  // bbox 兜底：走线/过孔包围
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  const bump = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const row of proj.rows("trace_segment")) {
    bump(mm(cellNum(row, "x1_mm")), mm(cellNum(row, "y1_mm")));
    bump(mm(cellNum(row, "x2_mm")), mm(cellNum(row, "y2_mm")));
  }
  for (const row of proj.rows("via")) {
    bump(mm(cellNum(row, "x_mm")), mm(cellNum(row, "y_mm")));
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 10;
    maxY = 10;
  }
  const pad = 1;
  minX -= pad;
  minY -= pad;
  maxX += pad;
  maxY += pad;
  return {
    points: [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
    ],
    center: { x: (minX + maxX) / 2, y: (minY + maxY) / 2 },
    width: Math.max(0.1, maxX - minX),
    height: Math.max(0.1, maxY - minY),
  };
}

/**
 * @param {ProjectTables} proj
 * @returns {any[]} circuit-json elements
 */
function projectToCircuitJson(proj: ProjectTables): any[] {
  for (const t of [
    "layer",
    "trace_segment",
    "via",
    "area_figure",
  ]) {
    if (!knownTable(t)) {
      // stub 缺失时仍尽量继续
    }
  }

  const layers = buildLayerMaps(proj);
  const outline = extractBoardOutline(proj);
  /** @type {any[]} */
  const out = [];

  out.push({
    type: "pcb_board",
    pcb_board_id: "pcb_board_hqpcb",
    center: outline.center,
    width: outline.width,
    height: outline.height,
    thickness: 1.6,
    num_layers: layers.numLayers,
    material: "fr4",
    shape: "polygon",
    outline: outline.points,
  });

  // 丝印挂靠用假元件（circuit-json silkscreen 要求 pcb_component_id）
  out.push({
    type: "source_component",
    source_component_id: "source_component_board_silk",
    name: "BOARD_SILK",
  });
  out.push({
    type: "pcb_component",
    pcb_component_id: "pcb_component_board_silk",
    source_component_id: "source_component_board_silk",
    center: outline.center,
    layer: "top",
    rotation: 0,
    width: outline.width,
    height: outline.height,
  });

  let ti = 0;
  for (const row of proj.rows("trace_segment")) {
    const x1 = mm(cellNum(row, "x1_mm"));
    const y1 = mm(cellNum(row, "y1_mm"));
    const x2 = mm(cellNum(row, "x2_mm"));
    const y2 = mm(cellNum(row, "y2_mm"));
    const w = Math.max(0.05, mm(cellNum(row, "width_mm")) || 0.2);
    const lid = cellInt(row, "layer_id");
    const layer = layers.toCopper(lid);
    ti += 1;
    out.push({
      type: "pcb_trace",
      pcb_trace_id: "pcb_trace_" + ti,
      route: [
        { route_type: "wire", x: x1, y: y1, width: w, layer },
        { route_type: "wire", x: x2, y: y2, width: w, layer },
      ],
    });
  }

  let vi = 0;
  for (const row of proj.rows("via")) {
    const x = mm(cellNum(row, "x_mm"));
    const y = mm(cellNum(row, "y_mm"));
    const minX = cellNum(row, "bbox_min_x");
    const minY = cellNum(row, "bbox_min_y");
    const maxX = cellNum(row, "bbox_max_x");
    const maxY = cellNum(row, "bbox_max_y");
    const dx = Math.abs(maxX - minX);
    const dy = Math.abs(maxY - minY);
    const outer = Math.max(0.2, mm(dx > 0 && dy > 0 ? Math.max(dx, dy) : 400000));
    const hole = Math.max(0.1, outer * 0.45);
    const from = layers.toCopper(cellInt(row, "layer_from_id"));
    const to = layers.toCopper(cellInt(row, "layer_to_id", 1));
    const layerSet = new Set<CuLayer>([from, to, "top", "bottom"]);
    vi += 1;
    out.push({
      type: "pcb_via",
      pcb_via_id: "pcb_via_" + vi,
      x,
      y,
      outer_diameter: outer,
      hole_diameter: hole,
      layers: [...layerSet],
      from_layer: from,
      to_layer: to,
      tented_on_top: cellInt(row, "is_tented_top") !== 0,
      tented_on_bottom: cellInt(row, "is_tented_bottom") !== 0,
    });
  }

  /** @type {Map<number, {w:number,h:number,pin:string,name:string}>} */
  const pinDefs = new Map();
  for (const row of proj.rows("symbol_pin_def")) {
    const pid = cellInt(row, "id");
    if (!pid) continue;
    let wMm = 0.5;
    let hMm = 0.5;
    try {
      const raw = row.raw_pin_obj || "";
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && Number(obj.widthMm) > 0) wMm = Number(obj.widthMm);
        if (obj && Number(obj.heightMm) > 0) hMm = Number(obj.heightMm);
      }
    } catch (_) {}
    pinDefs.set(pid, {
      w: wMm,
      h: hMm,
      pin: String(row.pin_number || ""),
      name: String(row.pin_name || ""),
    });
  }

  let pi = 0;
  for (const row of proj.rows("component_pin")) {
    const def = pinDefs.get(cellInt(row, "symbol_pin_def_id")) || {
      w: 0.5,
      h: 0.5,
      pin: "",
      name: "",
    };
    const lid = cellInt(row, "layer_from_id");
    pi += 1;
    out.push({
      type: "pcb_smtpad",
      shape: "rect",
      pcb_smtpad_id: "pcb_smtpad_" + pi,
      x: mm(cellNum(row, "abs_x_mm")),
      y: mm(cellNum(row, "abs_y_mm")),
      width: def.w,
      height: def.h,
      layer: layers.toCopper(lid),
      port_hints: def.pin ? [def.pin] : undefined,
    });
  }

  let ci = 0;
  for (const row of proj.rows("copper_pour")) {
    const minX = mm(cellNum(row, "min_x"));
    const minY = mm(cellNum(row, "min_y"));
    const maxX = mm(cellNum(row, "max_x"));
    const maxY = mm(cellNum(row, "max_y"));
    if (Math.abs(maxX - minX) <= 0 && Math.abs(maxY - minY) <= 0) continue;
    ci += 1;
    out.push({
      type: "pcb_copper_pour",
      pcb_copper_pour_id: "pcb_copper_pour_" + ci,
      shape: "polygon",
      layer: layers.toCopper(cellInt(row, "layer_id")),
      covered_with_solder_mask: false,
      points: [
        { x: minX, y: minY },
        { x: maxX, y: minY },
        { x: maxX, y: maxY },
        { x: minX, y: maxY },
      ],
    });
  }

  /** @type {Map<number, {layer:number, width:number}>} */
  const pathMeta = new Map();
  for (const row of proj.rows("graphic_path")) {
    pathMeta.set(cellInt(row, "id"), {
      layer: cellInt(row, "layer_id"),
      width: Math.max(0.05, mm(cellNum(row, "line_width_mm", 100000)) || 0.15),
    });
  }
  let si = 0;
  for (const row of proj.rows("graphic_path_segment")) {
    const meta = pathMeta.get(cellInt(row, "graphic_path_id")) || {
      layer: 1004,
      width: 0.15,
    };
    si += 1;
    out.push({
      type: "pcb_silkscreen_line",
      pcb_silkscreen_line_id: "pcb_silkscreen_line_" + si,
      pcb_component_id: "pcb_component_board_silk",
      layer: layers.toSilk(meta.layer),
      stroke_width: meta.width,
      x1: mm(cellNum(row, "x1_mm")),
      y1: mm(cellNum(row, "y1_mm")),
      x2: mm(cellNum(row, "x2_mm")),
      y2: mm(cellNum(row, "y2_mm")),
    });
  }

  let li = 0;
  for (const row of proj.rows("graphic_label")) {
    const text = String(row.text || "").trim();
    if (!text) continue;
    li += 1;
    out.push({
      type: "pcb_silkscreen_text",
      pcb_silkscreen_text_id: "pcb_silkscreen_text_" + li,
      pcb_component_id: "pcb_component_board_silk",
      layer: layers.toSilk(cellInt(row, "layer_id")),
      text,
      font: "tscircuit2024",
      font_size: Math.max(
        0.4,
        mm(Math.max(cellNum(row, "font_size_mm"), cellNum(row, "text_height_mm"))) || 1
      ),
      anchor_position: {
        x: mm(cellNum(row, "origin_x_mm")),
        y: mm(cellNum(row, "origin_y_mm")),
      },
      anchor_alignment: "center",
    });
  }

  return out;
}

export { projectToCircuitJson, buildLayerMaps, extractBoardOutline, mm };
