/**
 * HQSch scene gzip 缓存（会话版本或文件 mtime + theme 命中）。
 */
import { currentSchDocument } from "../session/schDocument";
import fs from "fs";
import { hqschSceneToGzip, loadHqschScene } from "./fromHqsch";

class SchSceneCache {
  map: Map<string, { version: number | symbol; gzip: Buffer }>;

  constructor() {
    this.map = new Map();
  }

  clear() {
    this.map.clear();
  }

  /**
   * @param absSch 绝对路径
   * @param mtimeMs 文件 mtime
   * @param theme light | dark
   */
  getOrBuild(
    absSch: string,
    mtimeMs: number,
    theme: "light" | "dark" = "light"
  ): Buffer {
    const key = absSch + "::" + theme;
    const version = currentSchDocument(absSch)?.revision ?? mtimeMs;
    const hit = this.map.get(key);
    if (hit && hit.version === version && hit.gzip && hit.gzip.length) {
      return hit.gzip;
    }
    if (!fs.existsSync(absSch)) {
      throw new Error("HQSch not found: " + absSch);
    }
    const doc = loadHqschScene(absSch, { dark: theme === "dark" });
    const gzip = hqschSceneToGzip(doc);
    this.map.set(key, { version, gzip });
    return gzip;
  }
}

export { SchSceneCache };
