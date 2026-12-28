import fs from "node:fs";
import path from "node:path";
import { loadProject } from "../../orm";
import { BoardEdit } from "../board/boardEdit";
import { importSes, parseSes } from "../board/ses";
import { exportDsn } from "../export/dsn";
import { prepareHqpcbx, type ConvertCommonOpts } from "./convert";
import { absPath, assertOverwrite, ensureExt, writeAtomicFile } from "./util";

type Options = ConvertCommonOpts & { input: string; output: string };

/** KiCad 输入沿用其他离线导出的中间工程策略，已有华秋工程直接读取。 */
export function exportDsnFile(opts: Options) {
  const source = absPath(opts.input);
  const output = ensureExt(opts.output, ".dsn", "output");
  assertOverwrite(output, opts.overwrite);
  const isKicad = path.extname(source).toLowerCase() === ".kicad_pcb";
  // 强制重新生成时，已有中间文件也必须得到覆盖授权，不能因清理临时文件误删。
  if (isKicad && opts.hqpcbx && opts.skipHqpcbx === false)
    assertOverwrite(opts.hqpcbx, opts.overwrite, "hqpcbx");
  const prepared = isKicad
    ? prepareHqpcbx({ ...opts, pcb: source, cad: "kicad", prefix: "kicad-dsn" })
    : undefined;
  try {
    const board = prepared?.mid.path ?? source;
    const data = exportDsn(loadProject(board));
    writeAtomicFile(output, data, !!opts.overwrite);
    return { source, output, bytes: Buffer.byteLength(data),
      hqpcbx: prepared?.mid.keep ? board : undefined };
  } finally {
    prepared?.mid.cleanup();
  }
}

/** 直接编辑内存副本；整批几何和对象树成功序列化后，才原子发布目标文件。 */
export function importSesFile(opts: Options & { ses?: string }) {
  // 同时支持以板为输入的 --ses 和以 SES 为输入的 --hqpcbx。
  const sesInput = path.extname(opts.input).toLowerCase() === ".ses";
  if (sesInput && !opts.hqpcbx) throw new Error("SES input requires --hqpcbx Board.hqpcbx");
  if (!sesInput && !opts.ses) throw new Error("board input requires --ses Route.ses");
  const source = ensureExt(sesInput ? opts.hqpcbx : opts.input, ".hqpcbx", "board");
  const ses = ensureExt(sesInput ? opts.input : opts.ses, ".ses", "SES");
  const output = ensureExt(opts.output, ".hqpcbx", "output");
  assertOverwrite(output, opts.overwrite);
  const routes = parseSes(fs.readFileSync(ses, "utf8"));
  const board = new BoardEdit(fs.readFileSync(source, "utf8"));
  const counts = importSes(board, routes);
  const data = board.serialize();
  writeAtomicFile(output, data, !!opts.overwrite);
  return { source, ses, output, bytes: Buffer.byteLength(data), ...counts };
}
