/** convertKicadPcbToHqpcbx: load → merge pro → padRules → flip → skeleton → push → atomic write. */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BoardEdit } from "../board/boardEdit";
import { expandHatching } from "./hatching";
import { normalizePlotText } from "./plotText";
import { restoreLegacyZoneContacts } from "./legacyZoneContacts";
import { flipKicadBoardYToHq } from "./flip";
import { normalizeMaskPolygons } from "./maskPolygon";
import { applyPadRules } from "./padRules";
import { isKicadPcbFile, mergeKicadPro, resolveKicadPair } from "./pro";
import { loadKicadBoardFile } from "./scan";
import { buildEmptyHqpcbx } from "./skeleton";
import type { ImportStats } from "./types";
import { reverseStrokeRingWithArcs, strokeRingPts } from "./write/graphics";
import { pushKicadToBoard } from "./write/push";
import { splitDashedRectangles } from "./write/strokeDash";

import { hasKicadProject, withZoneSource, type RefillZones } from "./refillZones";
import { materializeMissingZoneFills } from "./fillMissingZones";

export type ConvertOpts = {
  /** 使用源板同名工程，或显式给出对应版本的工程和规则。 */
  refillZones?: RefillZones;
  kicadPath: string;
  hqpcbxPath: string;
  overwrite?: boolean;
};

export type ConvertOptions = ConvertOpts;

export function convertKicadPcbToHqpcbx(options: ConvertOpts): ImportStats {
  return convertBoard(options, "edit");
}

/** 制造导入按源工程重铺铜区，禁止导出时按宿主铺铜参数重建热桥。 */
export function convertKicadForGerber(options: ConvertOpts): ImportStats {
  return convertBoard(options, "gerber");
}

/** 制造导入在源工程可用时重铺；编辑导入仍只在显式请求时重铺。 */
function zoneRefill(options: ConvertOpts, purpose: "edit" | "gerber"): RefillZones | undefined {
  if (options.refillZones !== undefined) return options.refillZones;
  if (purpose === "gerber" && hasKicadProject(options.kicadPath)) return true;
  return undefined;
}

/** 两种用途共享解析、单位转换、段表写入及原子发布。 */
function convertBoard(options: ConvertOpts, purpose: "edit" | "gerber"): ImportStats {
  const kicadPath = path.resolve(options.kicadPath);
  const hqpcbxPath = path.resolve(options.hqpcbxPath);
  if (path.extname(hqpcbxPath).toLowerCase() !== ".hqpcbx") {
    throw new Error("output must be .hqpcbx: " + hqpcbxPath);
  }
  if (!options.overwrite && fs.existsSync(hqpcbxPath)) {
    throw new Error("output exists (pass overwrite: true): " + hqpcbxPath);
  }

  // 只在源板读取阶段切换填充来源。两种输入共用解析、坐标转换和正式几何表。
  const refillZones = zoneRefill(options, purpose);
  const { board, projectName } = withZoneSource(kicadPath, refillZones, file => {
    const pair = resolveKicadPair(file);
    if (!isKicadPcbFile(pair.pcbPath)) {
      throw new Error("not a .kicad_pcb file: " + pair.pcbPath);
    }
    const parsed = loadKicadBoardFile(pair.pcbPath);
    if (pair.proPath) mergeKicadPro(pair.proPath, parsed);
    applyPadRules(parsed, pair.pcbPath);
    // 全量重铺已替换缓存。默认导入只补齐文件里完全没有 filled_polygon 的启用铜区。
    if (!refillZones) materializeMissingZoneFills(parsed, pair.pcbPath);
    return { board: parsed, projectName: pair.proPath && path.basename(pair.proPath) };
  });
  if (purpose === "gerber") {
    normalizePlotText(board);
    expandHatching(board);
    splitDashedRectangles(board);
    normalizeMaskPolygons(board);
  }
  flipKicadBoardYToHq(board);
  if (purpose === "gerber") restoreLegacyZoneContacts(board);
  // 锡膏 fp_rect/gr_rect：Y 翻转后绕向与 KiCad PlotRect 相反（040）。
  // 底阻焊同（054 B Mask 6×3）；顶阻焊金标为反 PlotRect，勿强制（否则 F Mask 1px）。
  // Edge.Cuts fromRect：直角翻转后同 PlotRect（0011）；圆角需再反环（0936 G02↔G03）。
  // 勿动 fp_poly（011）。
  for (const poly of board.polys) {
    if (
      poly.fromRect &&
      (/paste/i.test(poly.layer) || /b\.mask/i.test(poly.layer))
    ) {
      poly.pts = strokeRingPts(poly.pts);
    } else if (poly.fromRect && /edge\.cuts/i.test(poly.layer)) {
      if (poly.pts.some((p) => p.isArc)) {
        poly.pts = reverseStrokeRingWithArcs(poly.pts);
      } else {
        poly.pts = strokeRingPts(poly.pts);
      }
    }
  }

  const skeleton = buildEmptyHqpcbx(board.copperCount);
  const edit = new BoardEdit(skeleton);
  const stats = pushKicadToBoard(board, edit, purpose);
  const data = edit.serialize();

  fs.mkdirSync(path.dirname(hqpcbxPath), { recursive: true });
  const tmp = hqpcbxPath + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, data, { encoding: "utf8", flag: "wx" });
    fs.renameSync(tmp, hqpcbxPath);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }

  stats.layerCount = board.copperCount;
  stats.netCount = board.nets.filter((n) => n.name).length;
  stats.outputPath = hqpcbxPath;
  if (projectName) stats.notes.push("merged " + projectName);
  if (refillZones) stats.notes.push("refilled zones with KiCad");
  stats.notes.push("wrote " + hqpcbxPath);
  return stats;
}
