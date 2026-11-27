/**
 * 工程 → circuit-json → Gerber/Excellon zip（无光绘对话框）。
 */
import path from "path";
import { loadProject } from "../../orm";
import { projectToCircuitJson } from "./toCircuitJson";

export interface GerberExportResult {
  zip: Buffer;
  fileCount: number;
  fileNames: string[];
  circuitJsonCount: number;
}

/**
 * 动态加载 ESM 包（lite 为 CJS）。
 * @returns {Promise<{convertCircuitJsonToGerberFiles: Function, JSZip: any}>}
 */
async function loadGerberDeps() {
  const gerberMod = await import("circuit-json-to-gerber");
  const jszipMod = await import("jszip");
  const convert =
    gerberMod.convertCircuitJsonToGerberFiles ||
    (gerberMod as any).default?.convertCircuitJsonToGerberFiles;
  if (typeof convert !== "function") {
    throw new Error("circuit-json-to-gerber: convertCircuitJsonToGerberFiles missing");
  }
  const JSZip = (jszipMod as any).default || jszipMod;
  return { convertCircuitJsonToGerberFiles: convert, JSZip };
}

/**
 * @param {string} boardPath .hqpcbx / .hqpcb
 * @returns {Promise<GerberExportResult>}
 */
async function exportGerberZip(boardPath: string): Promise<GerberExportResult> {
  const abs = path.resolve(boardPath);
  const proj = loadProject(abs);
  const circuitJson = projectToCircuitJson(proj);
  if (!circuitJson.length) {
    throw new Error("gerber: empty circuit-json from " + abs);
  }

  const { convertCircuitJsonToGerberFiles, JSZip } = await loadGerberDeps();
  const files = convertCircuitJsonToGerberFiles(circuitJson) as Record<
    string,
    string
  >;
  const names = Object.keys(files || {});
  if (!names.length) {
    throw new Error("gerber: converter returned no files");
  }

  const zip = new JSZip();
  const base = path.basename(abs, path.extname(abs)) || "board";
  const folder = zip.folder(base) || zip;
  for (const name of names) {
    folder.file(name, String(files[name] ?? ""));
  }
  // 调试用：附带 circuit-json 快照（小工程可接受）
  folder.file("_circuit.json", JSON.stringify(circuitJson, null, 2));

  const buf = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
  });
  return {
    zip: Buffer.from(buf),
    fileCount: names.length,
    fileNames: names,
    circuitJsonCount: circuitJson.length,
  };
}

export { exportGerberZip, loadGerberDeps };
