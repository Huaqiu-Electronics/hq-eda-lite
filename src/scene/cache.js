/**
 * Scene gzip 缓存：ORM 投影（.hqpcbx/.hqpcb）或 pcbview-extract（.hqpcb 可选旁路）。
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { loadProject } = require("../../orm");
const { projectToSceneGzip } = require("./fromProject");
const { resolveExtractBin } = require("../infra/paths");

class SceneCache {
  constructor() {
    /** @type {Map<string,{mtimeMs:number,gzip:Buffer}>} */
    this.map = new Map();
  }

  clear() {
    this.map.clear();
  }

  /**
   * @param {string} absBoard
   * @param {number} mtimeMs
   * @returns {Buffer}
   */
  getOrExtract(absBoard, mtimeMs) {
    const hit = this.map.get(absBoard);
    if (hit && hit.mtimeMs === mtimeMs && hit.gzip && hit.gzip.length) {
      return hit.gzip;
    }
    const ext = path.extname(absBoard).toLowerCase();
    let gzip;
    if (ext === ".hqpcbx") {
      // 纯 Node ORM → Scene
      gzip = projectToSceneGzip(loadProject(absBoard));
    } else if (ext === ".hqpcb") {
      // 优先 ORM（node:sqlite）；失败再旁路 extract
      try {
        gzip = projectToSceneGzip(loadProject(absBoard));
      } catch (e) {
        process.stderr.write(
          "hqpcb-lite: ORM hqpcb scene fallback to extract: " +
            (e && e.message ? e.message : e) +
            "\n"
        );
        gzip = this.extractHqpcb(absBoard);
      }
    } else {
      throw new Error("unsupported board ext: " + ext);
    }
    this.map.set(absBoard, { mtimeMs, gzip });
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

module.exports = { SceneCache };
