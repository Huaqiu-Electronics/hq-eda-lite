#!/usr/bin/env node
/**
 * 将运行期静态资源拷入 dist/，使 node dist/bin/hqpcb-lite.js 自包含。
 * 拷贝：web、pcbview（若有）、plugins（若有）、samples、openapi.json
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LITE_ROOT = path.resolve(__dirname, "..");
const DIST = path.join(LITE_ROOT, "dist");

/**
 * @param {string} src
 * @param {string} dst
 */
function copyDir(src, dst) {
  fs.cpSync(src, dst, {
    recursive: true,
    force: true,
    filter: (p) => {
      const base = path.basename(p);
      if (base === "node_modules" || base === ".cache" || base === "__pycache__") {
        return false;
      }
      if (base === "Debug" || base === "Release") return false;
      return true;
    },
  });
}

function main() {
  if (!fs.existsSync(DIST)) {
    console.error("dist/ missing — run tsc first");
    process.exit(1);
  }

  const jobs = [
    { name: "web", required: true },
    { name: "pcbview", required: false },
    { name: "plugins", required: false },
    { name: "samples", required: false },
  ];

  for (const job of jobs) {
    const src = path.join(LITE_ROOT, job.name);
    const dst = path.join(DIST, job.name);
    if (!fs.existsSync(src)) {
      if (job.required) {
        console.error("missing required " + src);
        process.exit(2);
      }
      console.log("  skip (missing): " + job.name);
      continue;
    }
    fs.rmSync(dst, { recursive: true, force: true });
    copyDir(src, dst);
    console.log("  ok " + job.name + " -> dist/" + job.name);
  }

  const openapi = path.join(LITE_ROOT, "openapi.json");
  if (fs.existsSync(openapi)) {
    fs.copyFileSync(openapi, path.join(DIST, "openapi.json"));
    console.log("  ok openapi.json");
  }

  // libgerbv Node addon：index.js + 当前平台 prebuild（含 Windows DLL）
  const addonRoot = path.join(LITE_ROOT, "native", "gerbv-node");
  const addonDstDir = path.join(DIST, "native", "gerbv-node");
  const platformKey = process.platform + "-" + process.arch;
  const indexSrc = path.join(addonRoot, "index.js");
  const prebuildSrc = path.join(addonRoot, "prebuilds", platformKey);
  const buildNode = path.join(addonRoot, "build", "gerbv_node.node");

  if (fs.existsSync(indexSrc)) {
    fs.mkdirSync(addonDstDir, { recursive: true });
    fs.copyFileSync(indexSrc, path.join(addonDstDir, "index.js"));
    console.log("  ok native/gerbv-node/index.js");

    if (fs.existsSync(prebuildSrc)) {
      const dstPre = path.join(addonDstDir, "prebuilds", platformKey);
      fs.rmSync(dstPre, { recursive: true, force: true });
      fs.cpSync(prebuildSrc, dstPre, { recursive: true });
      console.log("  ok native/gerbv-node/prebuilds/" + platformKey);
    } else if (fs.existsSync(buildNode)) {
      // 未 pack 时退回 build/ → 写成当前平台 prebuild 布局，index.js 可加载
      const dstPre = path.join(addonDstDir, "prebuilds", platformKey);
      fs.mkdirSync(dstPre, { recursive: true });
      fs.copyFileSync(buildNode, path.join(dstPre, "gerbv_node.node"));
      console.log("  ok native/gerbv-node/prebuilds/" + platformKey + " (from build/)");
    } else {
      console.warn(
        "  warn: no prebuild/" +
          platformKey +
          " or build/gerbv_node.node (run npm run build:native)"
      );
    }
  } else {
    console.warn("  warn: missing " + indexSrc);
  }

  // dist 可作为运行根：有 web/pcbview，供 liteRoot() 识别
  const stamp = {
    generatedBy: "scripts/copy-runtime-assets.mjs",
    at: new Date().toISOString(),
  };
  fs.writeFileSync(
    path.join(DIST, "RUNTIME_ASSETS.json"),
    JSON.stringify(stamp, null, 2) + "\n"
  );
  console.log("runtime assets copied into dist/");
}

main();
