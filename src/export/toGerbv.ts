/**
 * hqpcb ProjectTables → libgerbv 几何（按层写出 RS-274X / Drill）。
 * 坐标：ORM 为 mm/DBU；libgerbv create_* 为 inch。
 */
import { cellInt, cellNum } from "../../orm";
import type { ProjectTables } from "../../orm";
import { loadGerbvNative, type GerbvImage } from "./gerbvNative";

const MM_TO_DBU = 1e6;
const MM_TO_INCH = 1 / 25.4;

function mm(v: number): number {
  return v / MM_TO_DBU;
}

function inch(mmVal: number): number {
  return mmVal * MM_TO_INCH;
}

export interface GerberLayerFile {
  name: string;
  data: Buffer;
}

export interface GerberFromProject {
  files: GerberLayerFile[];
}

type LayerKind = "copper" | "silk" | "outline" | "mask" | "other";

function classifyLayer(
  lid: number,
  meta: Map<number, { conductor: boolean; group: string; name: string }>
): LayerKind {
  if (lid === 3000) return "outline";
  const m = meta.get(lid);
  if (m?.conductor) return "copper";
  const g = (m?.group || "").toLowerCase();
  if (g.includes("silk")) return "silk";
  if (g.includes("mask") || g.includes("solder")) return "mask";
  if (lid === 1004 || lid === 1005) return "silk";
  return "other";
}

function layerFileName(kind: LayerKind, lid: number, name: string): string {
  const safe = String(name || "L" + lid).replace(/[^\w.-]+/g, "_");
  if (kind === "outline") return "BoardOutline.GKO";
  if (kind === "silk") return lid === 1005 ? "SilkBottom.GBO" : "SilkTop.GTO";
  if (kind === "copper") {
    if (lid === 0) return "CopperTop.GTL";
    if (lid === 1) return "CopperBottom.GBL";
    return `Copper${safe}.G${lid}`;
  }
  return `${safe}.GBR`;
}

/**
 * @param {ProjectTables} proj
 * @returns {GerberFromProject}
 */
function projectToGerberFiles(proj: ProjectTables): GerberFromProject {
  const gerbv = loadGerbvNative();
  const meta = new Map<number, { conductor: boolean; group: string; name: string }>();
  for (const row of proj.rows("layer")) {
    const lid = cellInt(row, "layer_id");
    meta.set(lid, {
      conductor: cellInt(row, "is_conductor") !== 0,
      group: String(row.layer_group || ""),
      name: String(row.logical_layer_name || row.cad_layer_name || "L" + lid),
    });
  }

  /** layer_id → image */
  const images = new Map<number, GerbvImage>();
  const ensure = (lid: number): GerbvImage => {
    let img = images.get(lid);
    if (!img) {
      img = gerbv.createImage();
      images.set(lid, img);
    }
    return img!;
  };

  // traces
  for (const row of proj.rows("trace_segment")) {
    const lid = cellInt(row, "layer_id");
    const w = Math.max(0.05, mm(cellNum(row, "width_mm")) || 0.2);
    gerbv.addLine(
      ensure(lid),
      inch(mm(cellNum(row, "x1_mm"))),
      inch(mm(cellNum(row, "y1_mm"))),
      inch(mm(cellNum(row, "x2_mm"))),
      inch(mm(cellNum(row, "y2_mm"))),
      inch(w)
    );
  }

  // pads（矩形 → gerbv rectangle；原点左下）
  const pinDefs = new Map<number, { w: number; h: number }>();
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
    pinDefs.set(pid, { w: wMm, h: hMm });
  }
  for (const row of proj.rows("component_pin")) {
    const def = pinDefs.get(cellInt(row, "symbol_pin_def_id")) || { w: 0.5, h: 0.5 };
    const lid = cellInt(row, "layer_from_id");
    const cx = mm(cellNum(row, "abs_x_mm"));
    const cy = mm(cellNum(row, "abs_y_mm"));
    gerbv.addRect(
      ensure(lid),
      inch(cx - def.w / 2),
      inch(cy - def.h / 2),
      inch(def.w),
      inch(def.h)
    );
  }

  // vias → 各铜层 flash + drill 图
  const drillImg = gerbv.createImage();
  let hasDrill = false;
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
    const from = cellInt(row, "layer_from_id");
    const to = cellInt(row, "layer_to_id", 1);
    for (const lid of new Set([from, to, 0, 1])) {
      if (!meta.has(lid) && lid !== from && lid !== to) continue;
      gerbv.addFlashCircle(ensure(lid), inch(x), inch(y), inch(outer));
    }
    gerbv.addFlashCircle(drillImg, inch(x), inch(y), inch(hole));
    hasDrill = true;
  }

  // silk / outline strokes
  const pathMeta = new Map<number, { layer: number; width: number }>();
  for (const row of proj.rows("graphic_path")) {
    pathMeta.set(cellInt(row, "id"), {
      layer: cellInt(row, "layer_id"),
      width: Math.max(0.05, mm(cellNum(row, "line_width_mm", 100000)) || 0.15),
    });
  }
  for (const row of proj.rows("graphic_path_segment")) {
    const m = pathMeta.get(cellInt(row, "graphic_path_id")) || {
      layer: 1004,
      width: 0.15,
    };
    gerbv.addLine(
      ensure(m.layer),
      inch(mm(cellNum(row, "x1_mm"))),
      inch(mm(cellNum(row, "y1_mm"))),
      inch(mm(cellNum(row, "x2_mm"))),
      inch(mm(cellNum(row, "y2_mm"))),
      inch(m.width)
    );
  }

  // board outline from area_figure board kind if present（轮廓折线粗略：bbox 矩形）
  for (const row of proj.rows("area_figure")) {
    if (cellInt(row, "figure_type", -1) !== 0 && cellInt(row, "layer_id") !== 3000) {
      // 仅处理板框层
    }
    const lid = cellInt(row, "layer_id");
    if (lid !== 3000 && classifyLayer(lid, meta) !== "outline") continue;
    const ox = mm(cellNum(row, "origin_x_mm"));
    const oy = mm(cellNum(row, "origin_y_mm"));
    const w = mm(cellNum(row, "width_mm"));
    const h = mm(cellNum(row, "height_mm"));
    if (w <= 0 || h <= 0) continue;
    const img = ensure(3000);
    const stroke = inch(0.1);
    gerbv.addLine(img, inch(ox), inch(oy), inch(ox + w), inch(oy), stroke);
    gerbv.addLine(img, inch(ox + w), inch(oy), inch(ox + w), inch(oy + h), stroke);
    gerbv.addLine(img, inch(ox + w), inch(oy + h), inch(ox), inch(oy + h), stroke);
    gerbv.addLine(img, inch(ox), inch(oy + h), inch(ox), inch(oy), stroke);
  }

  const files: GerberLayerFile[] = [];
  for (const [lid, img] of images) {
    const m = meta.get(lid) || {
      conductor: false,
      group: "",
      name: "L" + lid,
    };
    const kind = classifyLayer(lid, meta);
    if (kind === "other" && lid !== 3000) {
      // 仍导出，避免丢层
    }
    const buf = gerbv.exportRs274x(img);
    if (!buf || !buf.length) continue;
    files.push({
      name: layerFileName(kind, lid, m.name),
      data: Buffer.from(buf),
    });
  }

  if (hasDrill) {
    const buf = gerbv.exportDrill(drillImg);
    if (buf && buf.length) {
      files.push({ name: "Drill.TXT", data: Buffer.from(buf) });
    }
  }

  if (!files.length) {
    throw new Error("gerbv: no geometry exported from project");
  }
  return { files };
}

export { projectToGerberFiles, inch, mm };
