/**
 * 加载 libgerbv Node addon（efa/gerbv 核心 + N-API）。
 * 经 native/gerbv-node/index.js 解析 prebuilds/<platform>-<arch> 或 build/。
 */
import fs from "fs";
import path from "path";

export type GerbvImage = unknown;

export interface GerbvNative {
  createImage(): GerbvImage;
  addLine(
    image: GerbvImage,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    widthInch: number
  ): void;
  addFlashCircle(image: GerbvImage, x: number, y: number, diamInch: number): void;
  addRect(
    image: GerbvImage,
    x: number,
    y: number,
    widthInch: number,
    heightInch: number
  ): void;
  exportRs274x(image: GerbvImage): Buffer;
  exportDrill(image: GerbvImage): Buffer;
  backend: string;
}

let cached: GerbvNative | null = null;

/**
 * 候选包根：dist/native/gerbv-node、源码树 native/gerbv-node。
 */
function packageRoots(): string[] {
  return [
    path.join(__dirname, "..", "..", "native", "gerbv-node"),
    path.join(__dirname, "..", "..", "..", "native", "gerbv-node"),
  ];
}

/**
 * 解析可 require 的入口（index.js）或裸 .node（兼容旧拷贝）。
 */
function resolveEntry(): string {
  for (const root of packageRoots()) {
    const indexJs = path.join(root, "index.js");
    if (fs.existsSync(indexJs)) return indexJs;
  }
  const key = process.platform + "-" + process.arch;
  const bare: string[] = [];
  for (const root of packageRoots()) {
    bare.push(
      path.join(root, "prebuilds", key, "gerbv_node.node"),
      path.join(root, "gerbv_node.node"),
      path.join(root, "build", "gerbv_node.node")
    );
  }
  for (const p of bare) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(
    "gerbv-node not found; run: npm run build:native  (see lite/native/gerbv-node/README.md)"
  );
}

/** @returns {GerbvNative} */
function loadGerbvNative(): GerbvNative {
  if (cached) return cached;
  const entry = resolveEntry();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  cached = require(entry) as GerbvNative;
  return cached!;
}

/** @deprecated 保留导出供调试；优先用 loadGerbvNative。 */
function resolveAddonPath(): string {
  return resolveEntry();
}

export { loadGerbvNative, resolveAddonPath };
