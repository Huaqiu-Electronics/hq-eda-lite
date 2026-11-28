#!/usr/bin/env node
/**
 * 将运行期静态资源拷入 dist/，使 node dist/bin/hqpcb-lite.js 自包含。
 * 拷贝：web、pcbview（若有）、plugins（若有）、samples、openapi.json
 */
import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LITE_ROOT = path.resolve(__dirname, "..");
const DIST = path.join(LITE_ROOT, "dist");
const requireFromLite = createRequire(path.join(LITE_ROOT, "package.json"));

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

  // js-gerbv：运行期 require('js-gerbv')；此处仅检查 addon 是否已编
  try {
    const pkgRoot = path.dirname(requireFromLite.resolve("js-gerbv/package.json"));
    const key = process.platform + "-" + process.arch;
    const nodePath = path.join(pkgRoot, "prebuilds", key, "gerbv_node.node");
    if (fs.existsSync(nodePath)) {
      console.log("  ok js-gerbv prebuild " + key);
    } else if (fs.existsSync(path.join(pkgRoot, "build", "gerbv_node.node"))) {
      console.log("  ok js-gerbv build/gerbv_node.node (pack optional)");
    } else {
      console.warn("  warn: js-gerbv addon missing — run npm run build:native");
    }
  } catch {
    console.warn("  warn: js-gerbv not installed");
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
