/**
 * 工程 → libgerbv 几何 → Gerber/Excellon zip（无光绘对话框）。
 * 导出参数见 gerberExportProfile：有工程时默认 auto（按表推断），可显式 kicad/altium/allegro。
 */
import path from "path";
import { loadProject, type ProjectTables } from "../../orm";
import { projectToGerberFiles } from "./toGerbv";
import {
  resolveGerberExportProfile,
  type GerberExportOptions,
} from "./gerberExportProfile";

export interface GerberExportResult {
  zip: Buffer;
  fileCount: number;
  fileNames: string[];
  circuitJsonCount: number;
  /** 实际使用的厂商参数集 id（已 resolve） */
  vendor?: string;
}

/**
 * @param boardPath .hqpcbx / .hqpcb
 * @param workingProject 可选已加载工程（会话草稿）
 * @param opts 厂商参数集；缺省 auto（无工程时 kicad）
 */
async function exportGerberZip(
  boardPath: string,
  workingProject?: ProjectTables,
  opts?: GerberExportOptions,
): Promise<GerberExportResult> {
  const abs = path.resolve(boardPath);
  const proj = workingProject ?? loadProject(abs);
  const profile = resolveGerberExportProfile(opts, proj);
  const { files } = projectToGerberFiles(proj, opts);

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
    vendor: profile.vendor,
  };
}

export { exportGerberZip };
export type { GerberExportOptions };
