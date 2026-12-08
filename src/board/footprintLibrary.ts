import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zipStoreFile } from "../kicad/write/models";
import { TableId } from "../kicad/write/ids";
import { convertFootprint } from "../kicadToVenus/index";
import type { BoardEdit, Row } from "./boardEdit";

export interface LocalFootprintMatch {
  path: string;
  kind: "fpt" | "kicad_mod";
}

export interface LoadedFootprintXml {
  fptXml: string;
  name: string;
  sourcePath: string;
  warnings: Array<{ message: string; line?: number; column?: number }>;
}

/** Collect explicit, env-configured, and standard OS footprint library directories. */
export function defaultFootprintSearchDirs(extraDirs: readonly string[] = []): string[] {
  const candidates: string[] = [];
  for (const dir of extraDirs) {
    const trimmed = String(dir ?? "").trim();
    if (trimmed) candidates.push(path.resolve(trimmed));
  }
  for (const envKey of ["PCB_FOOTPRINT_DIRS", "KICAD_FOOTPRINT_DIR", "KICAD_FOOTPRINTS_DIR"]) {
    const raw = String(process.env[envKey] ?? "").trim();
    if (!raw) continue;
    for (const part of raw.split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) candidates.push(path.resolve(trimmed));
    }
  }
  const home = os.homedir();
  const standardDirs = [
    path.join(process.cwd(), ".pcb-workbench", "fpt"),
    path.join(home, "Documents", "KiCad", "10.0", "footprints"),
    path.join(home, "Documents", "KiCad", "9.0", "footprints"),
    path.join(home, "Documents", "KiCad", "8.0", "footprints"),
    "/Applications/KiCad/KiCad.app/Contents/SharedSupport/footprints",
    "/usr/share/kicad/footprints",
  ];
  candidates.push(...standardDirs);

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        unique.push(dir);
      }
    } catch {
      // Ignore inaccessible library paths.
    }
  }
  return unique;
}

function isSafeLibToken(token: string): boolean {
  return Boolean(token) && !token.includes("/") && !token.includes("\\") && !token.includes("..") && !token.includes("\0");
}

function asMatchedFile(candidate: string): LocalFootprintMatch | null {
  try {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return null;
    const ext = path.extname(candidate).toLowerCase();
    if (ext === ".fpt") return { path: candidate, kind: "fpt" };
    if (ext === ".kicad_mod") return { path: candidate, kind: "kicad_mod" };
  } catch {
    // Ignore stat errors.
  }
  return null;
}

/** Resolve an absolute `.fpt`/`.kicad_mod` path, KiCad `Lib:Name`, or bare footprint name. */
export function resolveLocalFootprint(
  specRaw: string,
  extraDirs: readonly string[] = [],
): LocalFootprintMatch | null {
  const spec = String(specRaw ?? "").trim();
  if (!spec || spec.includes("\0")) return null;

  if (path.isAbsolute(spec)) {
    return asMatchedFile(path.normalize(spec));
  }

  const dirs = defaultFootprintSearchDirs(extraDirs);
  const colonIdx = spec.indexOf(":");
  if (colonIdx > 0) {
    const lib = spec.slice(0, colonIdx).trim();
    const fp = spec.slice(colonIdx + 1).trim();
    if (!isSafeLibToken(lib) || !isSafeLibToken(fp)) return null;
    for (const dir of dirs) {
      const prettyDir = lib.endsWith(".pretty") ? lib : `${lib}.pretty`;
      for (const candidate of [
        path.join(dir, prettyDir, `${fp}.kicad_mod`),
        path.join(dir, prettyDir, `${fp}.fpt`),
        path.join(dir, lib, `${fp}.fpt`),
        path.join(dir, `${fp}.fpt`),
      ]) {
        const hit = asMatchedFile(candidate);
        if (hit) return hit;
      }
    }
    return null;
  }

  const clean = spec.replace(/\.(?:fpt|kicad_mod)$/i, "");
  if (!isSafeLibToken(clean)) return null;

  for (const dir of dirs) {
    for (const candidate of [
      path.join(dir, `${clean}.fpt`),
      path.join(dir, `${clean}.kicad_mod`),
    ]) {
      const hit = asMatchedFile(candidate);
      if (hit) return hit;
    }
  }
  for (const dir of dirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.endsWith(".pretty")) continue;
      const hit = asMatchedFile(path.join(dir, ent.name, `${clean}.kicad_mod`));
      if (hit) return hit;
    }
  }
  return null;
}

/** Load a local `.fpt` or `.kicad_mod` file and convert `.kicad_mod` into Venus FPT XML. */
export function loadLocalFootprintXml(
  spec: string,
  extraDirs: readonly string[] = [],
): LoadedFootprintXml | null {
  const match = resolveLocalFootprint(spec, extraDirs);
  if (!match) return null;
  const text = fs.readFileSync(match.path, "utf8");
  const name = path.basename(match.path, path.extname(match.path));
  if (match.kind === "fpt") {
    return { fptXml: text, name, sourcePath: match.path, warnings: [] };
  }
  const conv = convertFootprint(text, { lenient: true, lenientCourtyard: true });
  return { fptXml: conv.xml, name, sourcePath: match.path, warnings: conv.warnings };
}

/** Bake a 3D STEP model into `component_def.step` (deduplicated) and bind `com_def_id`. */
export function attachStepToComponent(
  board: BoardEdit,
  compRow: Row,
  stepBytes: Buffer,
  modelName: string,
): string {
  const zip = zipStoreFile("model.step", stepBytes);
  const encoded = "\\b" + zip.toString("base64") + " ";
  const existing = board.rows("component_def").find((r) => r.step === encoded);
  let defId = existing?.id;
  if (!defId) {
    defId = board.nextId("component_def", TableId.ComponentDef);
    board.table("component_def").add({
      id: defId,
      name: modelName || compRow.package_name || compRow.refdes || "model",
      rx: "0",
      ry: "0",
      rz: "0",
      dx: "0",
      dy: "0",
      dz: "0",
      standoff: "0",
      has_standoff: "0",
      seatZ: "0",
      step: encoded,
    });
  }
  compRow.com_def_id = defId;
  return defId;
}

/** Merge non-empty metadata fields (`value`, `mpn`, `manufacturer`, `datasheet`, `strHtml`) into `custom_attr_raw`. */
export function mergeComponentAttrs(
  compRow: Row,
  attrs: Record<string, string | undefined>,
): void {
  let obj: Record<string, unknown> = {};
  const raw = String(compRow.custom_attr_raw ?? "").trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = {};
    }
  }
  let changed = false;
  for (const [k, v] of Object.entries(attrs)) {
    const trimmed = typeof v === "string" ? v.trim() : "";
    if (!trimmed) continue;
    obj[k] = trimmed;
    changed = true;
  }
  if (changed) {
    compRow.custom_attr_raw = JSON.stringify(obj);
  }
}
