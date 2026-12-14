/**
 * High-level entry: convert an Altium `.SchDoc` (single or hierarchical multi-sheet)
 * or `.PrjPcb` project into an `.HQSch` file.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { designToHqsch } from "../../kicad/sch/writeHqsch.js";
import { buildHqDesignFromAltium } from "./build.js";
import { loadAltiumSchProject } from "./parse.js";
import type { AltiumSchImportStats } from "./types.js";

export type ConvertAltiumSchOpts = {
  /** Input `.SchDoc` or `.PrjPcb` path. */
  schDoc: string;
  /** Output `.HQSch` (`.hqsch`) path. */
  hqsch: string;
  overwrite?: boolean;
};

export function convertAltiumSchToHqsch(options: ConvertAltiumSchOpts): AltiumSchImportStats {
  const inputPath = path.resolve(options.schDoc);
  const hqsch = path.resolve(options.hqsch);

  const inExt = path.extname(inputPath).toLowerCase();
  if (inExt !== ".schdoc" && inExt !== ".prjpcb") {
    throw new Error("Altium schematic input must end with .SchDoc or .PrjPcb: " + inputPath);
  }
  if (path.extname(hqsch).toLowerCase() !== ".hqsch") {
    throw new Error("output must end with .hqsch: " + hqsch);
  }
  if (!options.overwrite && fs.existsSync(hqsch)) {
    throw new Error("output exists (pass overwrite: true): " + hqsch);
  }
  if (!fs.existsSync(inputPath)) {
    throw new Error("Altium schematic not found: " + inputPath);
  }

  const project = loadAltiumSchProject(inputPath);
  const design = buildHqDesignFromAltium(project);
  const text = designToHqsch(design, hqsch);

  fs.mkdirSync(path.dirname(hqsch), { recursive: true });
  const tmp = `${hqsch}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8" });
    if (options.overwrite) {
      fs.renameSync(tmp, hqsch);
    } else {
      // Publish atomically without replacing an output created by another process.
      try {
        fs.linkSync(tmp, hqsch);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error("output exists (pass overwrite: true): " + hqsch);
        }
        throw err;
      }
    }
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
  if (project.missingSheets.length) {
    notes.push("missing sub-sheets: " + project.missingSheets.join(", "));
  }
  const occurrences = design.schematics.flatMap(s => s.page.occurrences ?? []);
  const annotated = occurrences.reduce((n, o) => n + o.references.size, 0);
  if (annotated) notes.push("physical designators applied: " + annotated);
  const missing = design.schematics.filter(s => (s.page.occurrences?.length ?? 0) > 1)
    .reduce((sum, { page }) => sum + page.occurrences!.reduce((n, o) => n + page.parts.length - o.references.size, 0), 0);
  if (missing) notes.push("repeated component instances without physical annotation: " + missing);
  if (project.docs.some(doc => doc.harnessConnectors.length)) {
    notes.push("signal harness members resolved from sheet connections and entry names");
  }

  return {
    outputPath: hqsch,
    schematics: design.schematics.length,
    pages: occurrences.length,
    parts,
    wires,
    buses,
    namedNets: design.namedNets,
    skippedImages: design.skippedImages,
    missingSheets: project.missingSheets,
    notes,
  };
}
