/**
 * 工程 → libgerbv 几何 → Gerber/Excellon zip（无光绘对话框）。
 */
import path from "path";
import { loadProject, type ProjectTables } from "../../orm";
import { projectToGerberFiles } from "./toGerbv";

export interface GerberExportResult {
  zip: Buffer;
  fileCount: number;
  fileNames: string[];
  circuitJsonCount: number;
}

/**
 * @param {string} boardPath .hqpcbx / .hqpcb
 * @returns {Promise<GerberExportResult>}
 */
async function exportGerberZip(boardPath: string, workingProject?: ProjectTables): Promise<GerberExportResult> {
  const abs = path.resolve(boardPath);
  const proj = workingProject ?? loadProject(abs);
  const { files } = projectToGerberFiles(proj);

  const jszipMod = await import("jszip");
  const JSZip = (jszipMod as { default?: unknown }).default || jszipMod;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const zip = new (JSZip as any)();
  const base = path.basename(abs, path.extname(abs)) || "board";
  const folder = zip.folder(base) || zip;
  for (const f of files) {
    folder.file(f.name, f.data);
  }

  const buf = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
  });
  return {
    zip: Buffer.from(buf),
    fileCount: files.length,
    fileNames: files.map((f) => f.name),
    circuitJsonCount: 0,
  };
}

export { exportGerberZip };
