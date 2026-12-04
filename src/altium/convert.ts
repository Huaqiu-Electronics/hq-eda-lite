/** convertAltiumPcbToHqpcbx: load → skeleton → push → atomic write. */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BoardEdit } from "../board/boardEdit.js";
import { buildEmptyHqpcbx } from "../kicad/skeleton.js";
import type { ImportStats } from "../kicad/types.js";
import { isAltiumPcbDoc, loadAltiumBoard } from "./scan.js";
import { buildNetMaps } from "./write/context.js";
import { pushAltiumToBoard } from "./write/push.js";

export type ConvertAltiumOpts = {
  pcbPath: string;
  hqpcbxPath: string;
  overwrite?: boolean;
};

export function convertAltiumPcbToHqpcbx(
  options: ConvertAltiumOpts,
): ImportStats {
  const pcbPath = path.resolve(options.pcbPath);
  const hqpcbxPath = path.resolve(options.hqpcbxPath);
  if (path.extname(hqpcbxPath).toLowerCase() !== ".hqpcbx") {
    throw new Error("output must be .hqpcbx: " + hqpcbxPath);
  }
  if (!options.overwrite && fs.existsSync(hqpcbxPath)) {
    throw new Error("output exists (pass overwrite: true): " + hqpcbxPath);
  }
  if (!isAltiumPcbDoc(pcbPath)) {
    throw new Error("not an Altium .PcbDoc: " + pcbPath);
  }

  const board = loadAltiumBoard(pcbPath);
  const skeleton = buildEmptyHqpcbx(board.copperCount);
  const edit = new BoardEdit(skeleton);
  const stats = pushAltiumToBoard(board, edit);
  const data = edit.serialize();

  fs.mkdirSync(path.dirname(hqpcbxPath), { recursive: true });
  const tmp = hqpcbxPath + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, data, { encoding: "utf8", flag: "wx" });
    fs.renameSync(tmp, hqpcbxPath);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }

  stats.layerCount = board.copperCount;
  stats.netCount = buildNetMaps(board).netIdByName.size;
  stats.outputPath = hqpcbxPath;
  stats.notes.push("wrote " + hqpcbxPath);
  return stats;
}