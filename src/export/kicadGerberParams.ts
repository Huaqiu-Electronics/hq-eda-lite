/**
 * 从 HQPCBX（及可选 sibling .kicad_pcb）加载 KiCad Gerber 参数，
 * 并投影到 GerberExportProfile overrides（精度 / mask 合并等）。
 */
import fs from "node:fs";
import path from "node:path";
import type { ProjectTables } from "../../orm";
import {
  DEFAULT_KICAD_PCB_PLOT_PARAMS,
  kicadPlotParamsFromGlobalRows,
  parseKicadPcbPlotParams,
  type KicadPcbPlotParams,
} from "../kicad/pcbPlotParams";
import { parseKicadSexpr, child } from "../kicad/sexp";
import {
  resolveGerberExportProfile,
  type GerberExportOptions,
  type GerberExportProfile,
} from "./gerberExportProfile";

/** 与 toGerbv 历史路径一致：hqpcbx 旁 / 样板目录下的 .kicad_pcb。 */
export function resolveSiblingKicadPcb(hqpcbxPath: string): string | null {
  if (!hqpcbxPath) return null;
  const candidates = [
    hqpcbxPath.replace(/\.hqpcbx$/i, ".kicad_pcb"),
    hqpcbxPath.replace(/(\.lite)?\.hqpcbx$/i, ".kicad_pcb"),
  ];
  const base = path.basename(hqpcbxPath).replace(/(\.lite)?\.hqpcbx$/i, "");
  const dir = path.dirname(hqpcbxPath);
  candidates.push(path.join(dir, base + ".kicad_pcb"));
  candidates.push(
    path.join(dir, "..", "..", "temp-samples", "kicad", base, base + ".kicad_pcb"),
  );
  candidates.push(
    path.join(dir, "..", "..", "..", "temp-samples", "kicad", base, base + ".kicad_pcb"),
  );
  // Kicad_400/_dual_work/<板>/ → ../../<板>/*.kicad_pcb
  const board = path.basename(dir);
  const altDir = path.join(dir, "..", "..", board);
  if (fs.existsSync(altDir)) {
    try {
      for (const name of fs.readdirSync(altDir)) {
        if (name.endsWith(".kicad_pcb")) candidates.push(path.join(altDir, name));
      }
    } catch {
      /* ignore */
    }
  }
  for (const p of candidates) {
    if (p !== hqpcbxPath && fs.existsSync(p)) return p;
  }
  return null;
}

function plotParamsFromPcbFile(pcbPath: string): KicadPcbPlotParams | null {
  try {
    const text = fs.readFileSync(pcbPath, "utf8");
    const root = parseKicadSexpr(text);
    const setup = child(root, "setup");
    if (!setup) return null;
    return parseKicadPcbPlotParams(setup);
  } catch {
    return null;
  }
}

/**
 * 优先 HQPCBX global（导入时写入）；若缺关键键再回落 sibling .kicad_pcb。
 */
export function loadKicadGerberParams(proj: ProjectTables): KicadPcbPlotParams {
  let fromGlobal = DEFAULT_KICAD_PCB_PLOT_PARAMS;
  try {
    fromGlobal = kicadPlotParamsFromGlobalRows(proj.rows("global"));
  } catch {
    /* 无 global */
  }
  // 已有 min_width / subtractmask / aux / 显式 gerberprecision → 视为入库成功。
  const hasStored =
    fromGlobal.solderMaskMinWidthMm > 0 ||
    fromGlobal.subtractMaskFromSilk ||
    fromGlobal.viasOnMask ||
    fromGlobal.hasViaTenting ||
    fromGlobal.useAuxOrigin ||
    fromGlobal.hasGerberPrecision;
  if (hasStored) return fromGlobal;

  const src = String((proj as { path?: string }).path || "");
  const pcb = resolveSiblingKicadPcb(src);
  if (!pcb) return fromGlobal;
  const fromFile = plotParamsFromPcbFile(pcb);
  return fromFile ?? fromGlobal;
}

/** 将 KiCad 光绘参数叠到厂商 profile（默认仍是 kicad 套）。 */
export function applyKicadPlotToProfile(
  profile: GerberExportProfile,
  plot: KicadPcbPlotParams,
): GerberExportProfile {
  return {
    ...profile,
    mergeMaskMinWidth: plot.solderMaskMinWidthMm > 0,
    // disableapertmacros=yes 时勿再折叠圆角宏（与 Pcbnew 一致保留 AM）。
    collapseFullRoundRectToOval:
      plot.disableApertureMacros ? false : profile.collapseFullRoundRectToOval,
    image: {
      ...profile.image,
      // 仅板文件显式 gerberprecision 时覆盖；否则保持套内默认 6。
      // splitFullCircles 等 image 行为开关保留厂商套默认，不由 pcbplotparams 改写。
      precision: plot.hasGerberPrecision
        ? plot.gerberPrecision
        : profile.image.precision,
    },
    sample: { ...profile.sample },
    font: { ...profile.font },
  };
}

/**
 * Gerber 数值原点。
 *
 * KiCad 10 随包金标：即使 `(useauxorigin yes)`，坐标仍是板绝对系（Y 翻转后）；
 * `%TF.SameCoordinates,PXxPYy*%` 只标识辅助原点，不把数值改成相对 aux。
 * 对数值再减 aux 会与同目录 Gerber 整板错位（0368/0340/0418 等大面积 XOR）。
 * `useauxorigin` / `aux_axis_origin` 仍入库供元数据；此处不平移几何。
 */
export function plotOriginFromKicadParams(_plot: KicadPcbPlotParams): {
  originX: number;
  originY: number;
} {
  return { originX: 0, originY: 0 };
}

/**
 * 解析导出选项：厂商套 + 工程内 KiCad pcbplotparams 覆盖。
 * `opts.skipKicadPlotParams` 为 true 时只用厂商默认套（调试用）。
 */
export function resolveExportWithKicadPlot(
  proj: ProjectTables,
  opts?: GerberExportOptions & { skipKicadPlotParams?: boolean },
): {
  profile: GerberExportProfile;
  plot: KicadPcbPlotParams;
  exportOpts: GerberExportOptions;
} {
  let profile = resolveGerberExportProfile(opts, proj);
  const plot = loadKicadGerberParams(proj);
  // 仅 kicad 套叠板内 pcbplotparams；altium/allegro 保持各自采样口径。
  if (!opts?.skipKicadPlotParams && profile.vendor === "kicad") {
    profile = applyKicadPlotToProfile(profile, plot);
  }
  return { profile, plot, exportOpts: opts || {} };
}
