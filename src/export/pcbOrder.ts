import { createHash } from "node:crypto";
import type { ProjectTables } from "../../orm";
import { conductorLayers } from "../board/layerSpan";
import { viaDrillDiameters } from "../board/objectViews";
import { projectToGerberFiles } from "./toGerbv";
import { buildCopperFileNameMap } from "./gerbvCommon";
import { resolveGerberExportProfile } from "./gerberExportProfile";

const mm = (value: string) => Number(value) / 1e6;
const positive = (n: number) => Number.isFinite(n) && n > 0;

// Physical stack entries can be saved as dimensions, e.g. "35 μm" or "30mil".
const THICKNESS_RE = /^\s*([+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:e[+-]?\d+)?)\s*(mm|mil|um|\u00b5m|\u03bcm|in)?\s*$/i;
const CONDUCTOR_RE = /^(?:conductor|signal|plane)$/i;
const DIELECTRIC_RE = /\b(?:dielectric|core|prepreg|substrate|insulator)\b/i;
const FR4_RE = /(?:^|[^a-z0-9])fr[-\s]?4(?![0-9])/i;
const OUTER_OZ = [1, 2, 3, 4];
const INNER_OZ = [0.5, 1, 2, 3, 4];
const MM_PER_OZ = 0.0347;

export function parseThicknessMm(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  if (typeof raw !== 'string') return undefined;
  const m = THICKNESS_RE.exec(raw);
  if (!m) return undefined;
  const num = Number(m[1]!.replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = (m[2] || 'mm').toLowerCase();
  const mm = unit === 'mm' ? num
    : unit === 'mil' ? num * 0.0254
    : unit === 'in' ? num * 25.4
    : num / 1000;
  return Number.isFinite(mm) && mm > 0 ? mm : undefined;
}

function nearestOz(mm: number, choices: number[]) {
  const oz = mm / MM_PER_OZ;
  let best = choices[0]!;
  let bestDiff = Math.abs(best - oz);
  for (let i = 1; i < choices.length; i += 1) {
    const diff = Math.abs(choices[i]! - oz);
    if (diff < bestDiff) { best = choices[i]!; bestDiff = diff; }
  }
  return best;
}

export function pcbOrderFacts(project: ProjectTables) {
  const conductors = conductorLayers(project);
  const layers = conductors.length;
  if (![1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20].includes(layers)) throw Error("无法确定受支持的铜层数");
  const areas = project.rows("area_figure");
  const outlines = areas.filter(r => r.figure_name === "board_outline" || r.figure_type === "3");
  if (outlines.length !== 1) throw Error("需要一个完整、明确的 PCB 板框");
  const outline = outlines[0]!;
  // HqOrderForm::boardSizeMm reads the geometry, not the cached box or drawing sheet.
  const contourIds = new Set(project.rows("area_figure_contour")
    .filter(c => c.area_figure_id === outline.id).map(c => c.id));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const include = (x: number, y: number) => {
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  };
  for (const s of project.rows("area_figure_segment")) {
    if (!contourIds.has(s.contour_id)) continue;
    const ax = Number(s.x1), ay = Number(s.y1), bx = Number(s.x2), by = Number(s.y2);
    include(ax, ay);
    include(bx, by);
    if (s.segment_type !== "2") continue;
    // Native AD arcs can extend far beyond their endpoints. Only the
    // cardinal points on the directed sweep belong to the board profile.
    const cx = Number(s.cx), cy = Number(s.cy), radius = Number(s.radius);
    if (!positive(radius) || !Number.isFinite(cx) || !Number.isFinite(cy))
      throw Error("板框尺寸无效，无法确定圆弧参数");
    const start = Math.atan2(ay - cy, ax - cx);
    const turn = 2 * Math.PI;
    const direction = s.clockwise === "1" ? -1 : 1;
    const offset = (angle: number) => ((angle - start) * direction + turn) % turn;
    const sweep = ax === bx && ay === by ? turn : offset(Math.atan2(by - cy, bx - cx));
    for (const [x, y] of [[1, 0], [0, 1], [-1, 0], [0, -1]] as const) {
      if (offset(Math.atan2(y, x)) <= sweep) include(cx + radius * x, cy + radius * y);
    }
  }
  const scale = x1 - x0 >= 1000 ? 1e6 : 1;
  // Remove nanometre-scale conversion noise from nominal dimensions only.
  const dimension = (span: number) => {
    const value = span / scale;
    const rounded = Math.round(value * 1000) / 1000;
    return rounded > 0 && Math.abs(value - rounded) < 0.00001 ? rounded : value;
  };
  const widthMm = contourIds.size ? dimension(x1 - x0) : mm(outline.width_mm);
  const heightMm = contourIds.size ? dimension(y1 - y0) : mm(outline.height_mm);
  if (!positive(widthMm) || !positive(heightMm)) throw Error("板框尺寸无效");
  if (areas.some(r => r.figure_name === "board_cutout" &&
    (mm(r.width_mm) > widthMm + 0.001 || mm(r.height_mm) > heightMm + 0.001))) {
    throw Error("开槽超出板框，旧文件可能将叠层区域误作板框，请从原始 PcbDoc 重新导入");
  }

  const templates = project.rows("layer_stack_template");
  const template = templates.find(r => r.is_current === "1") ?? templates[0];
  const rows = project.rows("layer_stack");
  const physical = (row: typeof rows[number]) => /^physical$/i.test(row.page_name?.trim());
  const v5 = rows.filter(r => r.template_id === "0" && physical(r));
  const current = rows.filter(r => !template || r.template_id === template.id);
  const stack = (v5.length ? v5 : current.some(physical) ? current.filter(physical) : current.filter(r => !r.page_name?.trim()))
    .sort((a, b) => Number(a.ordinal) - Number(b.ordinal));
  const copper = stack.filter(r => CONDUCTOR_RE.test(r.layer_type.trim()));
  const insulation = stack.filter(r => DIELECTRIC_RE.test(r.layer_type));
  if (copper.length && copper.length !== layers) throw Error("叠层与绘图铜层数量不一致");
  const meta = new Map(project.rows("project_meta").map(r => [r.key, r.value]));
  const derived = meta.get("altium_stack_defaults") || "";
  const warnings: string[] = [];
  if (template?.template_key === "altium_import" && !meta.has("altium_stack_defaults"))
    warnings.push("旧 AD 转换文件的叠层可能含导入默认值，请核对板厚、铜厚");
  const complete = !derived && copper.length === layers && insulation.length >= layers - 1 &&
    [...copper, ...insulation].every(r => positive((parseThicknessMm(r.thickness) ?? 0)));
  const thicknessMm = complete
    ? Number(stack.reduce((sum, r) => sum + (parseThicknessMm(r.thickness) ?? 0), 0).toFixed(6)) : undefined;
  const materials = [...new Map(insulation.map(r => (r.material || "").trim()).filter(Boolean)
    .map(m => [m.toLowerCase(), m])).values()];
  if (materials.some(m => !FR4_RE.test(m)) || template?.fpc_enabled === "1")
    warnings.push("叠层有特殊材料或软板区域，常规 FR-4 表单无法完整表达，请在华秋核实工艺后再提交");
  const weight = (rows: typeof copper, tiers: number[]) => {
    const values = rows.map(r => (parseThicknessMm(r.thickness) ?? 0));
    if (derived.includes("copper") || !values.length || !values.every(positive)) return undefined;
    if (new Set(values).size > 1) warnings.push("同组铜厚不一致，按最厚层匹配铜重，请核对");
    return nearestOz(Math.max(...values), tiers);
  };
  let minTrackMm: number | undefined;
  for (const table of ["trace_segment", "trace_path"]) {
    for (const row of project.rows(table)) {
      const w = Number(row.width_mm) >= 1000 ? mm(row.width_mm) : Number(row.width_mm);
      if (positive(w) && conductors.includes(row.layer_id || "0")) minTrackMm = Math.min(w, minTrackMm ?? Infinity);
    }
    if (minTrackMm !== undefined) break;
  }
  let minViaDrillMm: number | undefined;
  const drills = viaDrillDiameters(project);
  for (const via of project.rows("via")) {
    if (via.is_blind_buried === "1" || via.ismicro === "1") throw Error("盲埋孔或微孔板请使用专用工艺下单");
    const d = drills.get(via.padstackdef_id);
    if (!d || !positive(d)) throw Error("存在无法识别孔径的过孔");
    minViaDrillMm = Math.min(d, minViaDrillMm ?? Infinity);
  }
  return {
    layers, widthMm, heightMm, thicknessMm, minTrackMm, minViaDrillMm,
    outerOz: weight(copper.filter((_, i) => !i || i === layers - 1), OUTER_OZ),
    innerOz: weight(copper.slice(1, -1), INNER_OZ),
    materials, warnings,
  };
}

// Only plots for bare-board fabrication. Map plane/signal filenames back to
// physical sequence so a mixed stack cannot silently reorder inner layers.
export function pcbOrderPackage(project: ProjectTables, includeData: boolean) {
  const facts = pcbOrderFacts(project);
  const { vendor } = resolveGerberExportProfile({}, project);
  const layers = conductorLayers(project);
  const names = buildCopperFileNameMap(project, layers, vendor);
  const allowed = new Map([
    ["BoardOutline.GKO", "board.gm1"], ["Soldermask_Top.GBR", "board.gts"],
    ["Soldermask_Bottom.GBR", "board.gbs"], ["SilkTop.GTO", "board.gto"], ["SilkBottom.GBO", "board.gbo"],
  ]);
  layers.forEach((id, i) => {
    const source = names.get(Number(id)) ?? (layers.length === 1 ? "CopperTop.GTL" : "");
    allowed.set(source, "board." + (i === 0 ? "gtl" : i === layers.length - 1 ? "gbl" : "g" + i));
  });
  const hash = createHash("sha256").update(JSON.stringify(facts));
  const files = [];
  for (const plot of projectToGerberFiles(project).files) {
    const name = allowed.get(plot.name) ?? (/^Drill(_NPTH)?\.TXT$/i.test(plot.name) ? plot.name.slice(0, -4) + ".drl" : "");
    if (!name) {
      if (/^(Copper|Drill)/i.test(plot.name)) throw Error("存在无法匹配的铜层或钻孔跨度");
      continue;
    }
    hash.update(JSON.stringify([name, plot.data.length])).update(plot.data);
    files.push({ name, bytes: plot.data.length, ...(includeData ? { data: plot.data.toString("base64") } : {}) });
  }
  if (facts.minViaDrillMm && !files.some(f => f.name === "Drill.drl")) throw Error("缺少金属化钻孔文件");
  return { facts, files, digest: hash.digest("hex") };
}
