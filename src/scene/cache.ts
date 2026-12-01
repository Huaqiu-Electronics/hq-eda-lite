/**
 * Scene gzip 缓存：ORM 投影（.hqpcbx/.hqpcb）或 pcbview-extract（.hqpcb 可选旁路）。
 */
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { loadProject } from "../../orm";
import { safeRealpath } from "../board/boardEdit";
import { projectToSceneGzip } from "./fromProject";
import { resolveExtractBin } from "../infra/paths";

class SceneCache {
  map: Map<string, { mtimeMs: number; gzip: Buffer }>;

  constructor() {
    this.map = new Map();
  }

  clear() {
    this.map.clear();
  }

  invalidate(boardPath: string) {
    this.map.delete(safeRealpath(boardPath));
  }

  /**
   * @param {string} absBoard
   * @param {number} mtimeMs
   * @returns {Buffer}
   */
  getOrExtract(absBoard, mtimeMs) {
    const key = safeRealpath(absBoard);
    const hit = this.map.get(key);
    if (hit && hit.mtimeMs === mtimeMs && hit.gzip && hit.gzip.length) {
      return hit.gzip;
    }
    const ext = path.extname(key).toLowerCase();
    let gzip;
    if (ext === ".hqpcbx") {
      // 纯 Node ORM → Scene
      gzip = projectToSceneGzip(loadProject(key));
    } else if (ext === ".hqpcb") {
      // 优先 ORM（node:sqlite）；失败再旁路 extract
      try {
        gzip = projectToSceneGzip(loadProject(key));
      } catch (e) {
        process.stderr.write(
          "hqpcb-lite: ORM hqpcb scene fallback to extract: " +
            (e && e.message ? e.message : e) +
            "\n"
        );
        gzip = this.extractHqpcb(key);
      }
    } else {
      throw new Error("unsupported board ext: " + ext);
    }
    this.map.set(key, { mtimeMs, gzip });
    return gzip;
  }

  /**
   * @param {string} absBoard
   * @returns {Buffer}
   */
  extractHqpcb(absBoard) {
    const bin = resolveExtractBin();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "hqpcb-lite-scene-"));
    try {
      const r = spawnSync(bin, ["-o", outDir, absBoard], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      if (r.status !== 0) {
        const err = (r.stderr || r.stdout || "extract failed").trim();
        throw new Error(err || "pcbview-extract exit " + r.status);
      }
      const gzPath = path.join(outDir, "stream.ndjson.gz");
      if (!fs.existsSync(gzPath)) {
        throw new Error("pcbview-extract did not write stream.ndjson.gz");
      }
      return fs.readFileSync(gzPath);
    } finally {
      try {
        fs.rmSync(outDir, { recursive: true, force: true });
      } catch (_) {}
    }
  }
}

export { SceneCache };
