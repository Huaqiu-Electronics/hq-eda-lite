import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { buildHqDesign } from "./build";
import { loadKicadSchProject } from "./parse";
import type { SchImportStats } from "./types";
import { designToHqsch } from "./writeHqsch";

export type ConvertSchOpts = {
  kicadSch: string;
  hqsch: string;
  overwrite?: boolean;
};

export function convertKicadSchToHqsch(options: ConvertSchOpts): SchImportStats {
  const kicadSch = path.resolve(options.kicadSch);
  const hqsch = path.resolve(options.hqsch);
  if (path.extname(kicadSch).toLowerCase() !== ".kicad_sch") {
    throw new Error("kicad path must end with .kicad_sch: " + kicadSch);
  }
  if (path.extname(hqsch).toLowerCase() !== ".hqsch") {
    throw new Error("output must be .hqsch: " + hqsch);
  }
  if (!options.overwrite && fs.existsSync(hqsch)) {
    throw new Error("output exists (pass overwrite: true): " + hqsch);
  }
  if (!fs.existsSync(kicadSch)) {
    throw new Error("kicad schematic not found: " + kicadSch);
  }

  const files = loadKicadSchProject(kicadSch);
  const design = buildHqDesign(files, kicadSch);
  const text = designToHqsch(design, hqsch);
  fs.mkdirSync(path.dirname(hqsch), { recursive: true });
  const tmp = hqsch + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8" });
    fs.renameSync(tmp, hqsch);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* tmp already renamed */
    }
  }

  let parts = 0;
  let wires = 0;
  let buses = 0;
  for (const sch of design.schematics) {
    parts += sch.page.parts.length;
    wires += sch.page.wires.length;
    buses += sch.page.buses.length;
  }
  const notes: string[] = ["wrote " + hqsch];
  if (design.skippedImages) notes.push("skipped images: " + design.skippedImages);
  if (design.skippedTables) notes.push("skipped tables: " + design.skippedTables);
  return {
    outputPath: hqsch,
    schematics: design.schematics.length,
    pages: design.schematics.length,
    parts,
    wires,
    buses,
    namedNets: design.namedNets,
    skippedImages: design.skippedImages,
    skippedTables: design.skippedTables,
    notes,
  };
}
