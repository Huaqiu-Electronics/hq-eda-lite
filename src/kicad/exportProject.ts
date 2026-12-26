/** Offline export of a saved HQPCB design to an editable KiCad PCB. */
import fs from "node:fs";
import path from "node:path";
import { loadProject } from "../../orm";
import { decodeCopperRing } from "../board/copper/storedGeometry";
import { absPath, assertOverwrite, ensureExt, writeAtomicFile } from "../cli/util";
import { exportKicadBoard, kicadExportTables } from "./exportBoard";

export function exportProjectToKicad(options: { input: string; output: string; overwrite?: boolean }) {
  const input = absPath(options.input);
  if (!/\.(hqpcbx|hqpcb)$/i.test(input)) throw new Error("Expected .hqpcbx or .hqpcb input");
  const output = ensureExt(options.output, ".kicad_pcb", "output");
  assertOverwrite(output, options.overwrite, "KiCad output");
  if (!fs.statSync(input).isFile()) throw new Error("Input must be a PCB design file");

  // The loader supports both HQ formats and retains typed row IDs as strings.
  const project = loadProject(input);
  const rows = Object.fromEntries(kicadExportTables().map(table => [table, project.rows(table)]));
  if (!rows.layer.length && !rows.project_meta.length) throw new Error("No HQPCB design tables found");

  const packed: Record<string, [number, number][]> = {};
  for (const row of rows.copper_pour_contour) {
    if (!row.ring_data?.replace(/^\\b/, "").trim()) continue;
    const ring = decodeCopperRing(row.ring_data);
    if (!ring) throw new Error("Invalid copper contour: " + row.id);
    packed[row.id] = ring.xs.map((x, i) => [x, ring.ys[i]]);
  }

  const { chunks, notes } = exportKicadBoard(rows, packed);
  writeAtomicFile(output, chunks, options.overwrite === true);
  const bytes = chunks.reduce((total, part) => total + Buffer.byteLength(part), 0);
  return { input, output, bytes, notes };
}
