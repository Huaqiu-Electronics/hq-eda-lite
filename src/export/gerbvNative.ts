/**
 * 加载 js-gerbv（libgerbv Node N-API；仓库 Huaqiu-Electronics/js-gerbv）。
 */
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
 * @returns js-gerbv 导出对象
 */
function loadGerbvNative(): GerbvNative {
  if (cached) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = require("js-gerbv") as GerbvNative;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      "js-gerbv not available (" +
        msg +
        "). Run: npm install && npm run build:native  " +
        "(https://github.com/Huaqiu-Electronics/js-gerbv)"
    );
  }
  return cached!;
}

/**
 * 调试用：返回已加载 addon 路径（若模块暴露 __addonPath）。
 */
function resolveAddonPath(): string {
  const mod = loadGerbvNative() as GerbvNative & { __addonPath?: string };
  return mod.__addonPath || require.resolve("js-gerbv");
}

export { loadGerbvNative, resolveAddonPath };
