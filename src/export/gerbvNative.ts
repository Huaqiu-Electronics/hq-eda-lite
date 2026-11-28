/**
 * 加载 @huaqiu/js-gerbv（npm 已发布；含 darwin-arm64 / win32-x64 prebuild）。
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

const PKG = "@huaqiu/js-gerbv";

let cached: GerbvNative | null = null;

/**
 * @returns @huaqiu/js-gerbv 导出对象
 */
function loadGerbvNative(): GerbvNative {
  if (cached) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = require(PKG) as GerbvNative;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      PKG +
        " not available (" +
        msg +
        "). Run: npm install  (https://www.npmjs.com/package/@huaqiu/js-gerbv)"
    );
  }
  return cached!;
}

/**
 * 调试用：返回已加载 addon 路径（若模块暴露 __addonPath）。
 */
function resolveAddonPath(): string {
  const mod = loadGerbvNative() as GerbvNative & { __addonPath?: string };
  return mod.__addonPath || require.resolve(PKG);
}

export { loadGerbvNative, resolveAddonPath };
