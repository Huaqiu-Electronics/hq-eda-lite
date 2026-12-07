/** convertKicadPcbToHqpcbx: load → merge pro → padRules → flip → skeleton → push → atomic write. */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BoardEdit } from "../board/boardEdit";
import { flipKicadBoardYToHq } from "./flip";
import { applyPadRules } from "./padRules";
import { isKicadPcbFile, mergeKicadPro, resolveKicadPair } from "./pro";
import { loadKicadBoardFile } from "./scan";
import { buildEmptyHqpcbx } from "./skeleton";
import type { ImportStats } from "./types";
import { strokeRingPts } from "./write/graphics";
import { pushKicadToBoard } from "./write/push";

export type ConvertOpts = {
  kicadPath: string;
  hqpcbxPath: string;
  overwrite?: boolean;
};

export type ConvertOptions = ConvertOpts;

export function convertKicadPcbToHqpcbx(options: ConvertOpts): ImportStats {
  const kicadPath = path.resolve(options.kicadPath);
  const hqpcbxPath = path.resolve(options.hqpcbxPath);
  if (path.extname(hqpcbxPath).toLowerCase() !== ".hqpcbx") {
    throw new Error("output must be .hqpcbx: " + hqpcbxPath);
  }
  if (!options.overwrite && fs.existsSync(hqpcbxPath)) {
    throw new Error("output exists (pass overwrite: true): " + hqpcbxPath);
  }

  const pair = resolveKicadPair(kicadPath);
  if (!isKicadPcbFile(pair.pcbPath)) {
    throw new Error("not a .kicad_pcb file: " + pair.pcbPath);
  }
  const board = loadKicadBoardFile(pair.pcbPath);
  if (pair.proPath) mergeKicadPro(pair.proPath, board);
  applyPadRules(board, pair.pcbPath);
  flipKicadBoardYToHq(board);
  // 锡膏 fp_rect/gr_rect：Y 翻转后绕向与 KiCad PlotRect 相反（040）；
  // 在此统一成 TL→TR→BR→BL，描边与 G36 共用。勿动 fp_poly（011）。
  for (const poly of board.polys) {
    if (poly.fromRect && /paste/i.test(poly.layer)) {
      poly.pts = strokeRingPts(poly.pts);
    }
  }

  const skeleton = buildEmptyHqpcbx(board.copperCount);
  const edit = new BoardEdit(skeleton);
  const stats = pushKicadToBoard(board, edit);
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
  if (pair.proPath) stats.notes.push("merged " + path.basename(pair.proPath));
  stats.notes.push("wrote " + hqpcbxPath);
  return stats;
}
