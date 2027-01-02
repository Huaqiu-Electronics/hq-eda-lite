/** convertAllegroBrdToHqpcbx: load → skeleton → push → atomic write. No HQPCB_CLI. */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BoardEdit } from "../board/boardEdit.js";
import { sectionChunks } from "../board/sections.js";
import { buildEmptyHqpcbx } from "../kicad/skeleton.js";
import type { ImportStats } from "../kicad/types.js";
import { applyAllegroColorsToEdit, buildAllegroLayerColors } from "./colors.js";
import { buildNetMaps } from "./write/context.js";
import { isAllegroBrdFile, loadAllegroBoard } from "./scan.js";
import { loadPair172 } from "./pair172.js";
import { writeModels } from "./write/models.js";
import { pushAllegroToBoard } from "./write/push.js";

export type ConvertAllegroOpts = {
  brdPath: string;
  hqpcbxPath: string;
  overwrite?: boolean;
  /** 经核验的 25.1 升版与 17.2 制片回执。默认仅导入当前文件。 */
  compatibilityReceipt?: string;
};

export function convertAllegroBrdToHqpcbx(options: ConvertAllegroOpts): ImportStats {
  const brdPath = path.resolve(options.brdPath);
  const hqpcbxPath = path.resolve(options.hqpcbxPath);
  if (path.extname(hqpcbxPath).toLowerCase() !== ".hqpcbx") {
    throw new Error("output must be .hqpcbx: " + hqpcbxPath);
  }
  if (!options.overwrite && fs.existsSync(hqpcbxPath)) {
    throw new Error("output exists (pass overwrite: true): " + hqpcbxPath);
  }
  if (!isAllegroBrdFile(brdPath)) {
    throw new Error("not an Allegro .brd: " + brdPath);
  }
  const board = options.compatibilityReceipt ? loadPair172(brdPath, options.compatibilityReceipt) : loadAllegroBoard(brdPath);
  const skeleton = buildEmptyHqpcbx(board.copperCount);
  const edit = new BoardEdit(skeleton);
  const brdBytes = fs.readFileSync(brdPath);
  const layerColors = buildAllegroLayerColors(brdBytes, board.copperCount);
  if (layerColors) {
    const styled = applyAllegroColorsToEdit(edit, layerColors);
    board.notes.push(...layerColors.notes);
    board.notes.push(`allegro colors: styled ${styled} layer_configuration rows`);
  } else {
    board.notes.push("allegro colors: palette missing; kept skeleton defaults");
  }
  const stats = pushAllegroToBoard(board, edit);
  // 与源板的封装名称匹配，绝不改写 2D 所用的封装名。
  writeModels(edit, brdBytes);
  // 超大板（AR0477 52MB brd → 740MB 文本）超出 V8 单字符串上限，逐块写入。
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
