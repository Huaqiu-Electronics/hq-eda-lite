/** convertKicadPcbToHqpcbx: load → merge pro → padRules → flip → skeleton → push → atomic write. */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BoardEdit } from "../board/boardEdit";
import { sectionChunks } from "../board/sections";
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
import { manufacturingSections } from "./write/copper";
import { pushKicadToBoard } from "./write/push";
import { normalizePatternedFills, splitDashedRectangles } from "./write/strokeDash";

import { gerberRefill, withZoneSource, type RefillZones } from "./refillZones";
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

/** 制造导入：有同名工程时按工程重铺再导出。`refillZones: false` 才保留源板缓存。 */
export function convertKicadForGerber(options: ConvertOpts): ImportStats {
  return convertBoard(options, "gerber");
}

/** 编辑导入只在显式请求时重铺。制造导出在有同名工程时默认重铺。 */
function zoneRefill(options: ConvertOpts, purpose: "edit" | "gerber"): RefillZones | undefined {
  return purpose === "gerber" ? gerberRefill(options.kicadPath, options.refillZones) : options.refillZones;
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
  }, purpose);
  // 编辑预览与制片都从持久化标签读字。翻转坐标前按同一封装的焊盘号解析网络变量。
  normalizePlotText(board);
  // 编辑工程同样需要网格实体。交点与孔依赖原始板坐标，在翻转 Y 前展开一次。
  expandHatching(board);
  if (purpose === "gerber") normalizePatternedFills(board);
  // 两种导入均在翻转坐标、规范化矩形角序前拆分虚线，保留旋转后的起笔点。
  splitDashedRectangles(board);
  if (purpose === "gerber") normalizeMaskPolygons(board);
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
  // 制造文件与 V5 共用正式铜段列。编辑工程仍使用自身的铺铜服务表。
  const edit = new BoardEdit(purpose === "gerber" ? manufacturingSections(skeleton) : skeleton);
  const stats = pushKicadToBoard(board, edit, purpose);
  // 超大板正式表可能超出 V8 单字符串上限，逐块写入同一临时文件。
  const sections = edit.toSections();

  fs.mkdirSync(path.dirname(hqpcbxPath), { recursive: true });
  const tmp = hqpcbxPath + "." + randomUUID() + ".tmp";
  try {
    const fd = fs.openSync(tmp, "wx");
    try {
      let first = true;
      for (const text of sectionChunks(sections)) {
        if (!first) fs.writeFileSync(fd, sections.newline, "utf8");
        fs.writeFileSync(fd, text, "utf8");
        first = false;
      }
    } finally {
      fs.closeSync(fd);
    }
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
