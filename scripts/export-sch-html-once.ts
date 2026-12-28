/**
 * 离线导出单一 HQSch HTML（不启 HTTP）。
 * 用法: npx tsx scripts/export-sch-html-once.ts <input.HQSch> [out.html]
 */
import fs from "node:fs";
import path from "node:path";
import { packSingleHtml } from "../src/export/singleHtml";
import {
  resolveAssetsDir,
  resolvePluginsRoot,
  resolveSchviewDir,
} from "../src/infra/paths";
import { SchSceneCache } from "../src/sch/cache";

const inPath = path.resolve(process.argv[2] || "");
if (!inPath || !fs.existsSync(inPath)) {
  console.error("Usage: tsx scripts/export-sch-html-once.ts <file.HQSch> [out.html]");
  process.exit(1);
}
const base = path.basename(inPath, path.extname(inPath));
const outPath = path.resolve(
  process.argv[3] ||
    path.join(path.dirname(inPath), base + ".sch.html")
);
const st = fs.statSync(inPath);
const cache = new SchSceneCache();
const lightGz = cache.getOrBuild(inPath, st.mtimeMs, "light");
const darkGz = cache.getOrBuild(inPath, st.mtimeMs, "dark");
const packed = packSingleHtml(inPath, lightGz, {
  theme: "light",
  lang: "zh",
  title: base,
  schviewRoot: resolveSchviewDir(),
  pluginsRoot: resolvePluginsRoot(),
  pcbAssetsRoot: resolveAssetsDir(),
  schSceneGzByTheme: { light: lightGz, dark: darkGz },
});
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, packed.html, "utf8");
console.log(JSON.stringify({ ok: true, path: outPath, bytes: packed.bytes }));