import fs from "fs";
import { resolveBoardText } from "./boardText";
import path from "path";
import type { KicadBoard, KicadNetClass, KicadViaSize } from "./types";
import { emptySetup } from "./types";
import { isKicadPcbText } from "./sexp";

export type KicadPathPair = { pcbPath: string; proPath: string };

export function isKicadPcbFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== ".kicad_pcb") return false;
  try {
    const head = fs.readFileSync(filePath, "utf8").slice(0, 64);
    return /\(\s*kicad_pcb\b/.test(head) || isKicadPcbText(head);
  } catch {
    return false;
  }
}

export function isKicadProFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".kicad_pro" || ext === ".pro";
}

/** Resolve pcb↔pro sibling paths from either side. */
export function resolveKicadPair(sourcePath: string): KicadPathPair {
  const abs = path.resolve(sourcePath);
  if (!fs.existsSync(abs)) throw new Error("KiCad file not found: " + abs);
  if (isKicadPcbFile(abs)) {
    // 现代项目与旧工程共存时，优先选同名的 JSON 工程文件。
    const base = abs.replace(/\.kicad_pcb$/i, "");
    const candidates = [base + ".kicad_pro", base + ".pro"];
    const pro = candidates.find((p) => fs.existsSync(p)) || "";
    return { pcbPath: abs, proPath: pro };
  }
  if (isKicadProFile(abs)) {
    const base = abs.replace(/\.kicad_pro$/i, "").replace(/\.pro$/i, "");
    const pcb = base + ".kicad_pcb";
    if (!fs.existsSync(pcb)) {
      throw new Error("paired .kicad_pcb not found for " + abs);
    }
    return { pcbPath: pcb, proPath: abs };
  }
  throw new Error("not a KiCad PCB/project file: " + abs);
}

function asNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) {
    return Number(v);
  }
  return null;
}

/** Merge .kicad_pro net_settings / design_settings into board DTO. */
export function mergeKicadPro(proPath: string, board: KicadBoard) {
  if (!proPath || !fs.existsSync(proPath)) return;
  let json: any;
  try {
    json = JSON.parse(fs.readFileSync(proPath, "utf8"));
  } catch (e: any) {
    throw new Error("invalid .kicad_pro JSON: " + (e?.message || e));
  }

  // 板属性（含显式空串）优先。工程提供后备值，封装字段留到所属实例解析。
  const vars = json.text_variables;
  if (vars && typeof vars === "object" && !Array.isArray(vars)) {
    const project = new Map<string, string>();
    for (const [key, value] of Object.entries(vars)) {
      if (typeof value === "string" && !Object.prototype.hasOwnProperty.call(board.sheet.textVars, key))
        project.set(key, value);
    }
    if (project.size) {
      board.sheet.textVars = { ...Object.fromEntries(project), ...board.sheet.textVars };
      // 扫描已处理旧式上划线和板级变量，只展开仍引用工程变量的正文。
      for (const text of board.texts) {
        if (text.ownerRef || !text.text.includes("${")) continue;
        if (Array.from(text.text.matchAll(/\$\{([^{}]*)\}/g)).some(m => m[1] && project.has(m[1])))
          text.text = resolveBoardText(text.text, board.sheet, board.sourcePath);
      }
    }
  }

  const design = json.board?.design_settings || json.design_settings || {};
  const s = board.setup || emptySetup();
  // BOARD_DESIGN_SETTINGS 声明的有效范围为 0.0001 至 1 mm。
  const maxError = design.rules?.max_error;
  if (typeof maxError === "number" && maxError >= 0.0001 && maxError <= 1) {
    s.maxErrorIu = Math.round(maxError * 1e6);
  }
  // 新工程将制造下限放在 rules 内，旧工程把同名字段放在 design_settings 下。
  // 板边距离不能用作网络间距，PCB 中明确写出的设置优先。
  function projectSpacing(keys: string[]) {
    for (const source of [design.rules, design]) {
      for (const key of keys) {
        if (source?.[key] == null) continue;
        const mm = asNum(source[key]);
        if (mm == null || mm < 0 || mm > 2147.483647)
          throw new Error(`KiCad 工程 ${key} 间距无效`);
        return mm;
      }
    }
    return undefined;
  }

  // 兼容旧版平铺字段，首个可解析的别名生效，数值 0 也算已设置。
  const fillIf = (
    has: boolean,
    keys: string[],
    apply: (n: number) => void,
  ) => {
    if (has) return;
    for (const k of keys) {
      const n = asNum(design[k]);
      if (n != null) {
        apply(n);
        return;
      }
    }
  };

  // 明确的工程最小间距也约束网类，不把板边值混入 Default。
  const minimum = projectSpacing(["min_clearance"]);
  if (minimum != null) {
    s.hasClearance = true;
    s.clearanceMm = Math.max(s.clearanceMm, minimum);
  }
  fillIf(s.hasWidth, ["first_track_width", "track_width"], (n) => {
    s.hasWidth = true;
    s.traceWidthMm = n;
  });
  fillIf(s.hasViaDia, ["via_diameter"], (n) => {
    s.hasViaDia = true;
    s.viaDiaMm = n;
  });
  fillIf(s.hasViaDrill, ["via_drill"], (n) => {
    s.hasViaDrill = true;
    s.viaDrillMm = n;
  });
  fillIf(s.hasMinTrack, ["min_track_width"], (n) => {
    s.hasMinTrack = true;
    s.minTrackMm = n;
  });
  fillIf(s.hasHoleToHole, ["min_hole_to_hole"], (n) => {
    s.hasHoleToHole = true;
    s.holeToHoleMm = n;
  });
  // 板边与导体之间的最小距离独立于网类和 zone。
  if (!s.hasEdgeClearance) {
    const edge = projectSpacing(["min_copper_edge_clearance", "copper_edge_clearance"]);
    if (edge != null) {
      s.hasEdgeClearance = true;
      s.edgeClearanceMm = edge;
    }
  }

  if (Array.isArray(design.track_widths)) {
    for (const w of design.track_widths) {
      const n = asNum(w);
      if (n != null && n > 0) s.trackWidths.push(n);
    }
  }
  const pushVia = (arr: any[], dest: KicadViaSize[]) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const dia = asNum(item.diameter ?? item.dia);
      const drill = asNum(item.drill);
      dest.push({
        hasDia: dia != null,
        diaMm: dia ?? 0,
        hasDrill: drill != null,
        drillMm: drill ?? 0,
      });
    }
  };
  pushVia(design.via_dimensions, s.viaSizes);
  pushVia(design.microvia_dimensions, s.microViaSizes);
  board.setup = s;

  // Merge net classes from pro when PCB has none; always allow DP dim fill below.
  const hadClasses = board.netClasses.length > 0;
  const netSettings = json.net_settings || {};
  const classes = netSettings.classes || [];
  if (!hadClasses && Array.isArray(classes)) {
    // 同一网类可由多个匹配式选中，后续按实际网名去重。
    const patternMap = new Map<string, string[]>();
    if (Array.isArray(netSettings.netclass_patterns)) {
      for (const p of netSettings.netclass_patterns) {
        const nc = String(p.netclass || p.class || "");
        const pat = String(p.pattern || "");
        if (!nc || !pat) continue;
        if (!patternMap.has(nc)) patternMap.set(nc, []);
        patternMap.get(nc)!.push(pat);
      }
    }

    for (const c of classes) {
      if (!c || typeof c !== "object") continue;
      // 非法间距不能转成零间距进入规则矩阵。
      if (c.clearance != null && (asNum(c.clearance) == null || Number(c.clearance) < 0))
        throw new Error("KiCad 工程网类间距无效");
      const nc: KicadNetClass = {
        name: String(c.name || ""),
        hasClearance: c.clearance != null,
        clearanceMm: asNum(c.clearance) ?? 0,
        hasWidth: c.track_width != null || c.trace_width != null,
        traceWidthMm: asNum(c.track_width ?? c.trace_width) ?? 0,
        hasViaDia: c.via_diameter != null || c.via_dia != null,
        viaDiaMm: asNum(c.via_diameter ?? c.via_dia) ?? 0,
        hasViaDrill: c.via_drill != null,
        viaDrillMm: asNum(c.via_drill) ?? 0,
        hasDpWidth: c.diff_pair_width != null,
        dpWidthMm: asNum(c.diff_pair_width) ?? 0,
        hasDpGap: c.diff_pair_gap != null,
        dpGapMm: asNum(c.diff_pair_gap) ?? 0,
        hasDpViaGap: c.diff_pair_via_gap != null,
        dpViaGapMm: asNum(c.diff_pair_via_gap) ?? 0,
        hasMicroDia: c.microvia_diameter != null,
        microDiaMm: asNum(c.microvia_diameter) ?? 0,
        hasMicroDrill: c.microvia_drill != null,
        microDrillMm: asNum(c.microvia_drill) ?? 0,
        netNames: [],
      };
      if (!nc.name) continue;
      // 精确指定与通配规则可同时存在，均需映射到对应的网络行。
      const assignments =
        netSettings.netclass_assignments || netSettings.assignments;
      if (assignments && typeof assignments === "object") {
        for (const [netName, cls] of Object.entries(assignments)) {
          if (String(cls) === nc.name) nc.netNames.push(String(netName));
        }
      }
      const pats = patternMap.get(nc.name) || [];
      for (const pat of pats) {
        const re = new RegExp(
          "^" +
            pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") +
            "$",
        );
        for (const net of board.nets) {
          if (net.name && re.test(net.name) && !nc.netNames.includes(net.name)) {
            nc.netNames.push(net.name);
          }
        }
      }
      board.netClasses.push(nc);
    }
  }

  // 只抬升工程明确限制的网类；没有独立值的网类继续继承默认矩阵。
  if (minimum != null) {
    for (const nc of board.netClasses) {
      if (nc.hasClearance) nc.clearanceMm = Math.max(nc.clearanceMm, minimum);
    }
  }

  // Board-level diff_pair_dimensions → fill Default class DP width/gap if missing.
  const dims = design.diff_pair_dimensions;
  if (Array.isArray(dims) && dims.length) {
    // 首组差分尺寸只用于补齐 Default 中缺失的默认宽度与间距。
    const first = dims[0];
    const w = asNum(first?.width);
    const g = asNum(first?.gap);
    let def = board.netClasses.find((c) => c.name === "Default");
    if (!def) {
      def = {
        name: "Default",
        hasClearance: false,
        clearanceMm: 0,
        hasWidth: false,
        traceWidthMm: 0,
        hasViaDia: false,
        viaDiaMm: 0,
        hasViaDrill: false,
        viaDrillMm: 0,
        hasDpWidth: false,
        dpWidthMm: 0,
        hasDpGap: false,
        dpGapMm: 0,
        hasDpViaGap: false,
        dpViaGapMm: 0,
        hasMicroDia: false,
        microDiaMm: 0,
        hasMicroDrill: false,
        microDrillMm: 0,
        netNames: [],
      };
      board.netClasses.push(def);
    }
    if (!def.hasDpWidth && w != null && w > 0) {
      def.hasDpWidth = true;
      def.dpWidthMm = w;
    }
    if (!def.hasDpGap && g != null && g > 0) {
      def.hasDpGap = true;
      def.dpGapMm = g;
    }
  }
}
