/** 从在线查看器的 ESM 入口生成离线 HTML 随包脚本。无需在用户机器上安装 esbuild。 */
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../pcbview/", import.meta.url));
await build({
  absWorkingDir: root,
  // 将入口按浏览器模块处理，避免继承 Lite 服务端 package.json 的 CommonJS 类型。
  stdin: {
    contents: readFileSync(new URL("../pcbview/boot.js", import.meta.url), "utf8"),
    resolveDir: root,
    sourcefile: "boot.mjs",
  },
  bundle: true,
  platform: "browser",
  format: "iife",
  outfile: "viewer.iife.js",
  alias: {
    three: "./webview/vendor/three/three.module.js",
    "three/examples/jsm/controls/OrbitControls.js": "./webview/vendor/three/examples/jsm/controls/OrbitControls.js",
  },
  // 单文件 HTML 没有 worker 模块 URL，rnLocHost 在该环境回退到主线程。
  logOverride: { "empty-import-meta": "silent" },
});
