import fs from "fs";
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

  const design = json.board?.design_settings || json.design_settings || {};
  const s = board.setup || emptySetup();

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

  fillIf(s.hasClearance, ["min_clearance", "copper_edge_clearance"], (n) => {
    s.hasClearance = true;
    s.clearanceMm = n;
  });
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
  fillIf(s.hasEdgeClearance, ["min_copper_edge_clearance"], (n) => {
    s.hasEdgeClearance = true;
    s.edgeClearanceMm = n;
  });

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

  // Board-level diff_pair_dimensions → fill Default class DP width/gap if missing.
  const dims = design.diff_pair_dimensions;
  if (Array.isArray(dims) && dims.length) {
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
