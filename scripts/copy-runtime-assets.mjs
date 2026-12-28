#!/usr/bin/env node
/**
 * 将运行期静态资源 + 精简生产依赖装入 dist/，使 dist 可单独拷走运行：
 *   cd dist && node bin/hqpcb-lite.js
 *   cd dist && npm start
 *   cd dist && ./hqpcb-lite-cli help
 * Windows: dist\hqpcb-lite.cmd / dist\hqpcb-lite-cli.cmd
 *
 * 不拷贝 samples/。字典脚本 HQPCBLite_Table_Initialization.sql 拷入 dist/orm/generated/。
 * 另拷：skills/、client/（含 requirements.txt）、assets/、fonts/。
 * 瘦身：不跑完整 npm install；按需从 lite/node_modules 拷贝并裁剪。
 *   @turf/turf → 仅 turf.min.js（不展开其百余子包）；跳过冗余 jsts 源码包
 *   去掉 *.map / *.d.ts；occt wasm 默认 gzip
 *   PCB_DIST_PREBUILDS=all|current|win32-x64,darwin-arm64  （默认 current）
 *   PCB_DIST_OCCT=0  去掉 pcbview/webview/vendor/occt（默认保留 gzip）
 */
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { createRequire } from "module";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LITE_ROOT = path.resolve(__dirname, "..");
const DIST = path.join(LITE_ROOT, "dist");
const requireFromLite = createRequire(path.join(LITE_ROOT, "package.json"));

/**
 * @param {string} src
 * @param {string} dst
 * @param {(p: string) => boolean} [extraFilter]
 */
function copyDir(src, dst, extraFilter) {
  fs.cpSync(src, dst, {
    recursive: true,
    force: true,
    filter: (p) => {
      const base = path.basename(p);
      if (base === "node_modules" || base === ".cache" || base === "__pycache__") {
        return false;
      }
      if (base === "Debug" || base === "Release") return false;
      if (extraFilter && !extraFilter(p)) return false;
      return true;
    },
  });
}

/**
 * @returns {{ name: string, version: string, dependencies: Record<string, string>, engines?: object, description?: string }}
 */
function readLitePkg() {
  return JSON.parse(
    fs.readFileSync(path.join(LITE_ROOT, "package.json"), "utf8")
  );
}

/** 写入 dist/package.json，便于独立 npm start / 依赖解析。 */
function writeDistPackageJson() {
  const src = readLitePkg();
  const distPkg = {
    name: src.name,
    version: src.version,
    private: true,
    description: (src.description || "") + " (dist runtime)",
    type: "commonjs",
    bin: {
      "hqpcb-lite": "./bin/hqpcb-lite.js",
      "hqpcb-lite-cli": "./bin/hqpcb-lite-cli.js",
    },
    main: "./src/app/index.js",
    scripts: {
      start: "node bin/hqpcb-lite.js",
      cli: "node bin/hqpcb-lite-cli.js",
    },
    engines: src.engines,
    dependencies: src.dependencies || {},
  };
  fs.writeFileSync(
    path.join(DIST, "package.json"),
    JSON.stringify(distPkg, null, 2) + "\n"
  );
  console.log("  ok package.json");
}

/**
 * Windows / Unix 根目录启动器（避免 `node bin` 误用）。
 * @param {string} name 入口名（hqpcb-lite / hqpcb-lite-cli）
 */
function writeOneLauncher(name) {
  const jsRel = `bin/${name}.js`;
  const cmd = `@echo off\r\nnode "%~dp0bin\\${name}.js" %*\r\n`;
  fs.writeFileSync(path.join(DIST, `${name}.cmd`), cmd);
  const sh = `#!/usr/bin/env bash
set -euo pipefail
exec node "$(cd "$(dirname "$0")" && pwd)/bin/${name}.js" "$@"
`;
  const shPath = path.join(DIST, name);
  fs.writeFileSync(shPath, sh);
  try {
    fs.chmodSync(shPath, 0o755);
  } catch {
    /* Windows 可能无 chmod */
  }
  fs.writeFileSync(
    path.join(DIST, `${name}.js`),
    `#!/usr/bin/env node\nrequire("./${jsRel}");\n`
  );
}

/** Windows / Unix 根目录启动器（服务 + 离线 CLI）。 */
function writeLaunchers() {
  writeOneLauncher("hqpcb-lite");
  writeOneLauncher("hqpcb-lite-cli");
  console.log(
    "  ok hqpcb-lite[.cmd|.js] / hqpcb-lite-cli[.cmd|.js]"
  );
}

/** @returns {Set<string>|null} null = keep all */
function prebuildKeysWanted() {
  const raw = String(process.env.PCB_DIST_PREBUILDS || "current").trim();
  if (!raw || raw === "current") {
    return new Set([process.platform + "-" + process.arch]);
  }
  if (raw === "all") return null;
  return new Set(
    raw
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

/**
 * @param {string} name
 * @param {string} [fromDir]
 * @returns {string}
 */
function resolvePkgRoot(name, fromDir) {
  const req = fromDir
    ? createRequire(path.join(fromDir, "package.json"))
    : requireFromLite;
  // 部分包 exports 禁止 package.json subpath，先直读 node_modules
  const scoped = name.startsWith("@");
  const candidates = [];
  if (fromDir) {
    candidates.push(path.join(fromDir, "node_modules", ...name.split("/")));
  }
  candidates.push(path.join(LITE_ROOT, "node_modules", ...name.split("/")));
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "package.json"))) return c;
  }
  try {
    const main = req.resolve(name);
    let dir = path.dirname(main);
    for (let i = 0; i < 8; i++) {
      if (fs.existsSync(path.join(dir, "package.json"))) {
        try {
          const pkg = JSON.parse(
            fs.readFileSync(path.join(dir, "package.json"), "utf8")
          );
          if (pkg.name === name) return dir;
        } catch {
          /* continue */
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* fallthrough */
  }
  throw new Error("cannot resolve " + name);
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function listPkgDeps(dir) {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8")
    );
    return Object.keys(pkg.dependencies || {});
  } catch {
    return [];
  }
}

/**
 * @param {string[]} roots
 * @returns {Map<string, string>}
 */
function collectProdClosure(roots) {
  /** @type {Map<string, string>} */
  const out = new Map();
  // jsts：@turf/jsts 自带 dist/jsts.min.js，无需再 vendor 完整源码包
  const skip = new Set(["node-addon-api", "node-api-headers", "jsts"]);
  // @turf/turf：用 turf.min.js 单文件，不展开其 dependency 闭包
  const noExpand = new Set(["@turf/turf"]);
  /** @type {{ name: string, from?: string }[]} */
  const queue = roots.map((name) => ({ name }));
  while (queue.length) {
    const item = queue.pop();
    if (!item || !item.name || out.has(item.name) || skip.has(item.name)) continue;
    let root;
    try {
      root = resolvePkgRoot(item.name, item.from);
    } catch {
      console.warn("  warn: unresolved " + item.name);
      continue;
    }
    out.set(item.name, root);
    if (noExpand.has(item.name)) continue;
    for (const dep of listPkgDeps(root)) {
      if (!out.has(dep) && !skip.has(dep)) {
        queue.push({ name: dep, from: root });
      }
    }
  }
  return out;
}

/**
 * @param {string} srcRoot
 * @param {string} dstRoot
 * @param {(abs: string, rel: string) => boolean} keep
 */
function copyPkgFiltered(srcRoot, dstRoot, keep) {
  fs.mkdirSync(dstRoot, { recursive: true });
  const walk = (rel) => {
    const abs = rel ? path.join(srcRoot, rel) : srcRoot;
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      if (rel && !keep(abs, rel)) return;
      if (rel) fs.mkdirSync(path.join(dstRoot, rel), { recursive: true });
      for (const name of fs.readdirSync(abs)) {
        walk(rel ? path.join(rel, name) : name);
      }
      return;
    }
    if (!keep(abs, rel)) return;
    const out = path.join(dstRoot, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(abs, out);
  };
  walk("");
}

/**
 * @param {string} name
 * @param {string} srcRoot
 * @param {string} dstRoot
 * @param {Set<string>|null} prebuilds
 */
function copyOnePkg(name, srcRoot, dstRoot, prebuilds) {
  if (name === "swagger-ui-dist") {
    const keep = new Set([
      "package.json",
      "index.js",
      "swagger-ui.css",
      "swagger-ui-bundle.js",
      "swagger-ui-standalone-preset.js",
      "favicon-16x16.png",
      "favicon-32x32.png",
    ]);
    copyPkgFiltered(srcRoot, dstRoot, (_abs, rel) => keep.has(rel));
    return;
  }

  // js-gerbv / 业务侧 require('@turf/turf')：单文件 UMD，避免拉齐百余 @turf/* 子包
  if (name === "@turf/turf") {
    const minSrc = path.join(srcRoot, "turf.min.js");
    if (!fs.existsSync(minSrc)) {
      throw new Error("@turf/turf missing turf.min.js — cannot slim-vendor");
    }
    fs.mkdirSync(dstRoot, { recursive: true });
    fs.copyFileSync(minSrc, path.join(dstRoot, "turf.min.js"));
    const license = path.join(srcRoot, "LICENSE");
    if (fs.existsSync(license)) {
      fs.copyFileSync(license, path.join(dstRoot, "LICENSE"));
    }
    const srcPkg = JSON.parse(
      fs.readFileSync(path.join(srcRoot, "package.json"), "utf8")
    );
    // 不可带 "type":"module"，否则 turf.min.js 的 UMD 在 require 下导出为空
    const slimPkg = {
      name: srcPkg.name,
      version: srcPkg.version,
      description: srcPkg.description,
      license: srcPkg.license,
      main: "./turf.min.js",
      browser: "./turf.min.js",
    };
    fs.writeFileSync(
      path.join(dstRoot, "package.json"),
      JSON.stringify(slimPkg, null, 2) + "\n"
    );
    return;
  }

  if (name === "@huaqiu/js-gerbv") {
    copyPkgFiltered(srcRoot, dstRoot, (_abs, rel) => {
      if (!rel) return true;
      const top = rel.split(path.sep)[0];
      // Altium TTF 合成粗体依赖 scripts/ft-glyph-outline（AD003 Open Sans）。
      const keepScript =
        top === "scripts" &&
        /^(ft-glyph-outline|ct-glyph-outline|ft-bitmap-outline|ft-kicad-outline)$/.test(
          rel.split(path.sep)[1] || "",
        );
      if (keepScript) return true;
      if (
        top === "src" ||
        top === "scripts" ||
        top === "examples" ||
        top === "include" ||
        top === "CMakeLists.txt" ||
        top === "vcpkg.json" ||
        top === "README.md"
      ) {
        return false;
      }
      if (top === "prebuilds") {
        if (prebuilds == null) return true;
        const parts = rel.split(path.sep);
        if (parts.length === 1) return true;
        return prebuilds.has(parts[1]);
      }
      return true;
    });
    // npm 包常无已编译探针；从源码树 / lite node_modules 强制补齐，避免 AD003→~11.92。
    const probeNames = [
      "ft-glyph-outline",
      "ct-glyph-outline",
      "ft-bitmap-outline",
      "ft-kicad-outline",
    ];
    const probeSrcDirs = [
      path.join(srcRoot, "scripts"),
      path.join(LITE_ROOT, "node_modules", "@huaqiu", "js-gerbv", "scripts"),
      path.resolve(LITE_ROOT, "..", "..", "js-gerbv", "scripts"),
      path.resolve(LITE_ROOT, "..", "js-gerbv", "scripts"),
    ];
    const dstScripts = path.join(dstRoot, "scripts");
    fs.mkdirSync(dstScripts, { recursive: true });
    for (const probe of probeNames) {
      const dst = path.join(dstScripts, probe);
      if (fs.existsSync(dst)) continue;
      for (const dir of probeSrcDirs) {
        const src = path.join(dir, probe);
        if (fs.existsSync(src) && fs.statSync(src).isFile()) {
          fs.copyFileSync(src, dst);
          try {
            fs.chmodSync(dst, 0o755);
          } catch {
            /* ignore */
          }
          console.log("  ok js-gerbv probe " + probe);
          break;
        }
      }
    }
    // Allegro stick 须 Cadence 行宽（fixedAdvanceCadence）。dist/node_modules
    // 优先于 lite/node_modules 被 toGerbv resolve；WIP 删行宽 → 丝印/装配 XOR~26。
    // 优先仓库旁 huaqiu/js-gerbv（HEAD 含 Cadence）；PCB_V5/js-gerbv 或 WIP 删行宽时跳过。
    const cadenceCandidates = [
      path.resolve(LITE_ROOT, "..", "..", "js-gerbv", "lib", "add-text.js"),
      path.resolve(LITE_ROOT, "..", "js-gerbv", "lib", "add-text.js"),
      path.join(LITE_ROOT, "node_modules", "@huaqiu", "js-gerbv", "lib", "add-text.js"),
    ];
    const cadenceDst = path.join(dstRoot, "lib", "add-text.js");
    let cadenceOk = false;
    for (const src of cadenceCandidates) {
      if (!fs.existsSync(src)) continue;
      const body = fs.readFileSync(src, "utf8");
      if (!body.includes("fixedAdvanceCadence")) continue;
      const sourceLib = path.dirname(src);
      const targetLib = path.dirname(cadenceDst);
      const glyphFiles = ["hershey-newstroke.json"];
      // AD 笔画进给与字形共用同一张表，随当前排版实现一起打包。
      if (body.includes("./altium-stroke-fonts.json")) glyphFiles.push("altium-stroke-fonts.json");
      // 设备轮廓与排版器必须来自同一份 js-gerbv。
      if (body.includes("./altium-device-outline.js")) glyphFiles.push("altium-device-outline.js");
      // 完整 Newstroke 表随依赖它的渲染器一起复制，兼容只带基础表的发布包。
      if (body.includes("./kicad-newstroke.js")) {
        glyphFiles.push("kicad-newstroke.js", "kicad-newstroke.txt.gz", "kicad-newstroke.NOTICE");
      }
      if (!glyphFiles.every((name) => fs.existsSync(path.join(sourceLib, name)))) continue;
      fs.mkdirSync(targetLib, { recursive: true });
      for (const name of glyphFiles) {
        fs.copyFileSync(path.join(sourceLib, name), path.join(targetLib, name));
      }
      fs.copyFileSync(src, cadenceDst);
      console.log("  ok js-gerbv add-text and Newstroke ← " + sourceLib);
      cadenceOk = true;
      break;
    }
    if (!cadenceOk) {
      console.warn(
        "  warn: Cadence fixedAdvanceCadence missing — Allegro stick XOR~26 until restore",
      );
    }
    // 旁路仓库 js-gerbv 的 backend（ROTATEDRECTD / RoundRect 等），避免 npm 包覆盖 WIP。
    const gerbvRepoLib = [
      path.resolve(LITE_ROOT, "..", "..", "js-gerbv", "lib"),
      path.resolve(LITE_ROOT, "..", "js-gerbv", "lib"),
    ].find((p) => fs.existsSync(path.join(p, "backend", "export-rs274x.js")));
    if (gerbvRepoLib) {
      const backendFiles = [
        // 只供显式调用的 AD 板框兼容验收，默认出片不加载。
        "altium-profile-comparison.js",
        "backend/export-rs274x.js",
        // 多轮廓光圈的预览与 RS-274X 使用相同的正式外环。
        "backend/export-png.js",
        "backend/image.js",
        "backend/index.js",
        // Mask zone 中等孔数 cut-in（CUTIN_HOLE_LIMIT）；勿被 npm 包旧值覆盖
        "fill-holes.js",
      ];
      for (const rel of backendFiles) {
        const src = path.join(gerbvRepoLib, rel);
        const dst = path.join(dstRoot, "lib", rel);
        if (!fs.existsSync(src)) continue;
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
      const idxSrc = path.join(path.dirname(gerbvRepoLib), "index.js");
      if (fs.existsSync(idxSrc)) {
        fs.copyFileSync(idxSrc, path.join(dstRoot, "index.js"));
      }
      console.log("  ok js-gerbv backend ← " + gerbvRepoLib);
    }
    return;
  }

  if (name === "opentype.js") {
    const keepFile = path.join("dist", "opentype.js");
    copyPkgFiltered(srcRoot, dstRoot, (_abs, rel) => {
      if (!rel) return true;
      if (rel === "package.json" || rel === "LICENSE") return true;
      if (rel === "dist") return true; // 需进入目录才能拷文件
      if (rel === keepFile) return true;
      return false;
    });
    return;
  }

  const hasCjs = fs.existsSync(path.join(srcRoot, "dist", "cjs"));
  copyPkgFiltered(srcRoot, dstRoot, (abs, rel) => {
    if (!rel) return true;
    const base = path.basename(abs);
    const norm = rel.split(path.sep).join("/");
    if (base.endsWith(".map")) return false;
    if (base.endsWith(".d.ts") || base.endsWith(".d.cts")) return false;
    if (base === "test" || base === "tests" || base === "__tests__") return false;
    if (
      base === "docs" ||
      base === "doc" ||
      base === "example" ||
      base === "examples" ||
      base === ".github"
    ) {
      return false;
    }
    if (/^(readme|changelog|changes)(\.|$)/i.test(base)) return false;
    // Node 用 lib/；浏览器打包不需要
    if (name === "pngjs" && norm === "browser.js") return false;
    if (name === "jszip" && (norm === "dist" || norm.startsWith("dist/"))) return false;
    if (name === "pako" && (norm === "dist" || norm.startsWith("dist/"))) return false;
    if (/\.umd(\.min)?\.js$/.test(base)) return false;
    if (hasCjs && (norm === "dist/esm" || norm.startsWith("dist/esm/"))) return false;
    return true;
  });
}

/** 从 lite/node_modules 精简拷贝到 dist/node_modules。 */
function vendorProdDeps() {
  const nm = path.join(DIST, "node_modules");
  fs.rmSync(nm, { recursive: true, force: true });
  fs.rmSync(path.join(DIST, "package-lock.json"), { force: true });

  const litePkg = readLitePkg();
  const roots = Object.keys(litePkg.dependencies || {});
  const prebuilds = prebuildKeysWanted();
  const closure = collectProdClosure(roots);

  for (const [name, srcRoot] of closure) {
    const dstRoot = path.join(nm, ...name.split("/"));
    copyOnePkg(name, srcRoot, dstRoot, prebuilds);
  }

  const keys =
    prebuilds == null ? "all" : [...prebuilds].join(",") || "(none)";
  console.log(
    "  ok node_modules (vendored, " +
      closure.size +
      " pkgs; gerbv prebuilds=" +
      keys +
      ")"
  );
}

/**
 * @param {string} p
 * @returns {boolean}
 */
function pcbviewFilter(p) {
  // 默认保留 occt；PCB_DIST_OCCT=0 时去掉以瘦身
  if (String(process.env.PCB_DIST_OCCT || "1").trim() === "0") {
    const norm = p.split(path.sep).join("/");
    if (norm.includes("/webview/vendor/occt")) return false;
  }
  return true;
}

/**
 * Python client：去掉缓存。
 * @param {string} p
 * @returns {boolean}
 */
function clientPythonFilter(p) {
  const parts = p.split(path.sep);
  if (parts.includes("__pycache__")) return false;
  if (path.basename(p).endsWith(".pyc") || path.basename(p).endsWith(".pyo")) {
    return false;
  }
  return true;
}

/**
 * 保留设置菜单加载的 ConstraintsDemo 和层显示 dock 加载的 LeftPanelDemo。
 * Qt 原生 .qml / hqpcb_qml_dialog / qml/ 不进 dist（Web 只用 .hqml，与 singleHtml PLUGIN_SKIP_DIRS 对齐）。
 * @param {string} p
 * @returns {boolean}
 */
function pluginsFilter(p) {
  const parts = p.split(path.sep);
  if (parts.includes("hqpcb_qml_dialog") || parts.includes("qml")) {
    return false;
  }
  if (path.basename(p).toLowerCase().endsWith(".qml")) {
    return false;
  }
  return true;
}

/** occt-import-js.wasm → .wasm.gz（约 7.7M→3.0M）；加载侧优先 fetch gzip。 */
function gzipOcctWasm() {
  if (String(process.env.PCB_DIST_OCCT || "1").trim() === "0") return;
  const dir = path.join(DIST, "pcbview", "webview", "vendor", "occt");
  const wasm = path.join(dir, "occt-import-js.wasm");
  if (!fs.existsSync(wasm)) return;
  const raw = fs.readFileSync(wasm);
  const gz = zlib.gzipSync(raw, { level: 9 });
  fs.writeFileSync(wasm + ".gz", gz);
  fs.rmSync(wasm);
  console.log(
    "  ok occt wasm gzip " + fmtMb(raw.length) + " → " + fmtMb(gz.length)
  );
}

/** 去掉 tsc 产物与 vendor 旁路的 *.map / *.d.ts（运行不需要）。 */
function stripDistDevArtifacts() {
  let n = 0;
  let bytes = 0;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) {
        walk(p);
        continue;
      }
      if (
        ent.name.endsWith(".map") ||
        ent.name.endsWith(".d.ts") ||
        ent.name.endsWith(".d.cts")
      ) {
        try {
          bytes += fs.statSync(p).size;
        } catch {
          /* ignore */
        }
        fs.rmSync(p, { force: true });
        n++;
      }
    }
  };
  walk(DIST);
  if (n) {
    console.log("  ok stripped " + n + " map/dts (" + fmtMb(bytes) + ")");
  }
}

/**
 * @param {string} dir
 * @returns {number}
 */
function dirBytes(dir) {
  let total = 0;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else {
        try {
          total += fs.statSync(p).size;
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(dir);
  return total;
}

/**
 * @param {number} n
 * @returns {string}
 */
function fmtMb(n) {
  return (n / (1024 * 1024)).toFixed(1) + "M";
}

function main() {
  if (!fs.existsSync(DIST)) {
    console.error("dist/ missing — run tsc first");
    process.exit(1);
  }

  const staleSamples = path.join(DIST, "samples");
  if (fs.existsSync(staleSamples)) {
    fs.rmSync(staleSamples, { recursive: true, force: true });
    console.log("  removed dist/samples");
  }
  fs.rmSync(path.join(DIST, "vendor"), { recursive: true, force: true });

  const jobs = [
    { name: "web", required: true },
    { name: "pcbview", required: false, filter: pcbviewFilter },
    { name: "schview", required: false },
    { name: "plugins", required: false, filter: pluginsFilter },
    // AI Agent skills（源码 lite/skills → dist/skills）
    { name: "skills", required: false },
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
    copyDir(src, dst, job.filter);
    console.log("  ok " + job.name + " -> dist/" + job.name);
  }

  // 兜底：src/service 下原生 JS（如 ConstraintsService.js）须出现在 dist，供已编译 index 引用。
  const serviceSrc = path.join(LITE_ROOT, "src", "service");
  const serviceDst = path.join(DIST, "src", "service");
  if (fs.existsSync(serviceSrc)) {
    fs.mkdirSync(serviceDst, { recursive: true });
    for (const name of fs.readdirSync(serviceSrc)) {
      if (!name.endsWith(".js")) continue;
      fs.copyFileSync(path.join(serviceSrc, name), path.join(serviceDst, name));
      console.log("  ok src/service/" + name);
    }
    // DRC 子目录（src/service/drc/*.js）。
    const drcSrc = path.join(serviceSrc, "drc");
    if (fs.existsSync(drcSrc)) {
      const drcDst = path.join(serviceDst, "drc");
      fs.mkdirSync(drcDst, { recursive: true });
      for (const name of fs.readdirSync(drcSrc)) {
        if (!name.endsWith(".js")) continue;
        fs.copyFileSync(path.join(drcSrc, name), path.join(drcDst, name));
        console.log("  ok src/service/drc/" + name);
      }
    }
  }

  // KiCad import skeleton asset (read at runtime from dist/src/kicad/assets)
  const kicadAssetsSrc = path.join(LITE_ROOT, "src", "kicad", "assets");
  const kicadAssetsDst = path.join(DIST, "src", "kicad", "assets");
  if (fs.existsSync(kicadAssetsSrc)) {
    fs.mkdirSync(kicadAssetsDst, { recursive: true });
    for (const name of fs.readdirSync(kicadAssetsSrc)) {
      if (!name.endsWith(".hqpcbx") && name !== "refill_zones.py" && name !== "fill_missing_zones.py") continue;
      fs.copyFileSync(
        path.join(kicadAssetsSrc, name),
        path.join(kicadAssetsDst, name),
      );
      console.log("  ok src/kicad/assets/" + name);
    }
  }

  const kicadVendorSrc = path.join(LITE_ROOT, "src", "kicadToVenus", "vendor");
  const kicadVendorDst = path.join(DIST, "src", "kicadToVenus", "vendor");
  if (fs.existsSync(kicadVendorSrc)) {
    fs.rmSync(kicadVendorDst, { recursive: true, force: true });
    copyDir(
      kicadVendorSrc,
      kicadVendorDst,
      (p) => !p.endsWith(".d.ts") && !p.endsWith(".d.cts") && !p.endsWith(".map")
    );
    console.log("  ok src/kicadToVenus/vendor -> dist/src/kicadToVenus/vendor");
  }

  // Python REST client + hqpcbx 验证器 + Pip requirements（skills / Agent 从 dist 单独运行）
  const clientSrc = path.join(LITE_ROOT, "client");
  const clientDst = path.join(DIST, "client");
  if (fs.existsSync(clientSrc)) {
    fs.rmSync(clientDst, { recursive: true, force: true });
    copyDir(clientSrc, clientDst, clientPythonFilter);
    console.log("  ok client/ -> dist/client/ (python + requirements.txt)");
  } else {
    console.log("  skip (missing): client/");
  }

  // 捆绑字体：Gerber/PNG 文本（Inconsolata 等）+ OpenSans
  for (const name of ["assets", "fonts"]) {
    const src = path.join(LITE_ROOT, name);
    const dst = path.join(DIST, name);
    if (!fs.existsSync(src)) {
      console.log("  skip (missing): " + name);
      continue;
    }
    fs.rmSync(dst, { recursive: true, force: true });
    copyDir(src, dst);
    console.log("  ok " + name + " -> dist/" + name);
  }

  const openapi = path.join(LITE_ROOT, "openapi.json");
  if (fs.existsSync(openapi)) {
    fs.copyFileSync(openapi, path.join(DIST, "openapi.json"));
    console.log("  ok openapi.json");
  }

  // 发布包文档：以 dist 根为读者视角（packaging/dist-root → dist/）
  const distDocs = path.join(LITE_ROOT, "packaging", "dist-root");
  for (const doc of ["README.md", "RELEASE_NOTES.md"]) {
    const src = path.join(distDocs, doc);
    if (!fs.existsSync(src)) {
      console.warn("  warn: missing packaging/dist-root/" + doc);
      continue;
    }
    fs.copyFileSync(src, path.join(DIST, doc));
    console.log("  ok " + doc + " (from packaging/dist-root)");
  }

  const dictName = "HQPCBLite_Table_Initialization.sql";
  const dictSrc = path.join(LITE_ROOT, "orm", "generated", dictName);
  const dictDstDir = path.join(DIST, "orm", "generated");
  if (!fs.existsSync(dictSrc)) {
    console.error("missing dictionary script " + dictSrc);
    process.exit(2);
  }
  fs.mkdirSync(dictDstDir, { recursive: true });
  fs.copyFileSync(dictSrc, path.join(dictDstDir, dictName));
  console.log("  ok orm/generated/" + dictName);

  writeDistPackageJson();
  writeLaunchers();
  vendorProdDeps();
  gzipOcctWasm();
  stripDistDevArtifacts();

  try {
    const requireFromDist = createRequire(path.join(DIST, "package.json"));
    const gerbv = requireFromDist("@huaqiu/js-gerbv");
    const ver = requireFromDist("@huaqiu/js-gerbv/package.json").version;
    if (gerbv && gerbv.backend === "pure-js") {
      console.log("  ok @huaqiu/js-gerbv@" + ver + " (pure-js)");
    } else {
      const pkgRoot = path.dirname(
        requireFromDist.resolve("@huaqiu/js-gerbv/package.json")
      );
      const key = process.platform + "-" + process.arch;
      const nodePath = path.join(pkgRoot, "prebuilds", key, "gerbv_node.node");
      if (fs.existsSync(nodePath)) {
        console.log("  ok @huaqiu/js-gerbv@" + ver + " prebuild " + key);
      } else {
        console.warn(
          "  warn: @huaqiu/js-gerbv missing prebuild for " +
            key +
            " — set PCB_DIST_PREBUILDS=all or GERBV_FORCE_BUILD=1 npm run build:native"
        );
      }
    }
  } catch {
    console.warn("  warn: @huaqiu/js-gerbv not vendored");
  }

  const occtOn = String(process.env.PCB_DIST_OCCT || "1").trim() !== "0";
  const stamp = {
    generatedBy: "scripts/copy-runtime-assets.mjs",
    at: new Date().toISOString(),
    standalone: true,
    slim: true,
    prebuilds: String(process.env.PCB_DIST_PREBUILDS || "current"),
    occt: occtOn,
    occtWasm: occtOn ? "occt-import-js.wasm.gz" : null,
    turf: "turf.min.js",
    client: fs.existsSync(path.join(DIST, "client", "python")),
    skills: fs.existsSync(path.join(DIST, "skills")),
    assets: fs.existsSync(path.join(DIST, "assets")),
    fonts: fs.existsSync(path.join(DIST, "fonts")),
    run: {
      unix: "cd dist && node bin/hqpcb-lite.js",
      windows: "cd dist && node .\\bin\\hqpcb-lite.js   (or hqpcb-lite.cmd)",
      cliUnix: "cd dist && ./hqpcb-lite-cli help",
      cliWindows: "cd dist && hqpcb-lite-cli.cmd help   (or node hqpcb-lite-cli.js)",
      python: "PYTHONPATH=client/python python3 -c 'from hqpcb_lite import HqpcbLiteClient'",
    },
  };
  fs.writeFileSync(
    path.join(DIST, "RUNTIME_ASSETS.json"),
    JSON.stringify(stamp, null, 2) + "\n"
  );

  const bytes = dirBytes(DIST);
  console.log(
    "runtime assets copied into dist/ (standalone slim, ~" + fmtMb(bytes) + ")"
  );
}

main();
