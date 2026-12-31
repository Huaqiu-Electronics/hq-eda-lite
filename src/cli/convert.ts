/**
 * 离线转换流水线（无 HTTP、不启服务）：
 * Altium/KiCad → hqpcbx → HTML / PNG / Gerber
 * Gerber 与 Excellon → 独立的交互式 HTML
 * 已有 .hqpcbx 时可用 --skip-hqpcbx / --in *.hqpcbx 跳过生成。
 */
import fs from "node:fs";
import path from "node:path";
import { convertAltiumPcbToHqpcbx } from "../altium/convert.js";
import type { RefillZones } from "../kicad/refillZones.js";
import { convertKicadForGerber, convertKicadPcbToHqpcbx } from "../kicad/convert.js";
import { gerberRefill } from "../kicad/refillZones.js";
import { emptyStats, type ImportStats } from "../kicad/types.js";
import { packSingleHtml } from "../export/singleHtml.js";
import { packGerberHtml } from "../gerber/html.js";
import { exportProjectPng, type PngExportOpts } from "../export/png.js";
import { exportGerberZip, type GerberExportOptions } from "../export/gerber.js";
import {
  resolveAssetsDir,
  resolvePluginsRoot,
  resolveSchviewDir,
} from "../infra/paths.js";
import { SceneCache } from "../scene/cache.js";
import {
  absPath,
  assertOverwrite,
  ensureExt,
  fileVersionToken,
  resolveIntermediateHqpcbx,
  writeAtomicFile,
} from "./util.js";

export type HtmlPackOpts = {
  theme?: "light" | "dark";
  lang?: "zh" | "en";
  title?: string;
  assets?: string;
  plugins?: string;
  schview?: string;
};

export type ConvertCommonOpts = {
  overwrite?: boolean;
  keepHqpcbx?: boolean;
  /** 中间或已有 .hqpcbx 路径 */
  hqpcbx?: string;
  /**
   * 跳过 CAD→hqpcbx。
   * - true：强制用已有 .hqpcbx
   * - false：强制从 CAD 生成
   * - undefined（默认）：有已有 .hqpcbx 则 skip，否则从 CAD 生成
   */
  skipHqpcbx?: boolean;
};

export type HtmlConvertOpts = ConvertCommonOpts & HtmlPackOpts;

/**
 * Gerber 已是出片结果，直接按物理坐标合成图层，不生成中间工程。
 * input 接受单层路径、同级层目录或单个 ZIP，out 为目标 HTML 文件。
 * 返回实际写入字节数、显示层数和跳过原因；没有可绘制图层时拒绝写盘。
 */
export async function convertGerberToHtml(opts: {
  input: string; out: string; overwrite?: boolean; title?: string; lang?: string; theme?: string;
}) {
  const output = ensureExt(opts.out, ".html", "html");
  // 预检可避免重复解析大板，发布时仍由原子写处理并发创建的同名文件。
  assertOverwrite(output, opts.overwrite, "html");
  const { html, ...result } = await packGerberHtml(opts.input, opts);
  writeAtomicFile(output, html, !!opts.overwrite);
  return { ...result, output };
}

export type PngConvertOpts = ConvertCommonOpts & PngExportOpts;

export type GerberConvertOpts = ConvertCommonOpts & GerberExportOptions & { refillZones?: RefillZones };

export type ConvertResult = {
  ok: true;
  source: string;
  hqpcbx: string;
  output: string;
  bytes: number;
  keptHqpcbx: boolean;
  skippedHqpcbx: boolean;
  stats: ImportStats;
  theme?: "light" | "dark";
  lang?: "zh" | "en";
  extra?: Record<string, unknown>;
};

type CadKind = "altium" | "kicad" | "hqpcbx";

function requireSource(file: string, exts: string[], label: string): string {
  const a = absPath(file);
  if (!fs.existsSync(a) || !fs.statSync(a).isFile()) {
    throw new Error(`${label} not found: ${a}`);
  }
  const got = path.extname(a).toLowerCase();
  const ok = exts.map((e) =>
    e.startsWith(".") ? e.toLowerCase() : "." + e.toLowerCase()
  );
  if (!ok.includes(got)) {
    throw new Error(`${label} must be ${ok.join("|")}: ${a}`);
  }
  return a;
}

function isHqpcbxPath(file: string): boolean {
  return path.extname(absPath(file)).toLowerCase() === ".hqpcbx";
}

function packHtmlFromHqpcbx(opts: {
  hqpcbx: string;
  html: string;
  sourceLabel?: string;
} & HtmlPackOpts): { bytes: number; theme: "light" | "dark"; lang: "zh" | "en" } {
  const hqpcbx = ensureExt(opts.hqpcbx, ".hqpcbx", "hqpcbx");
  const html = ensureExt(opts.html, ".html", "html");
  if (!fs.existsSync(hqpcbx)) throw new Error("hqpcbx not found: " + hqpcbx);

  const scene = new SceneCache();
  const sceneGz = scene.getOrExtract(hqpcbx, fileVersionToken(hqpcbx));
  const theme = opts.theme === "dark" ? "dark" : "light";
  const lang = opts.lang === "en" ? "en" : "zh";
  const pcbAssetsRoot = resolveAssetsDir(opts.assets || "");
  const schviewRoot = opts.schview
    ? path.resolve(opts.schview)
    : resolveSchviewDir();
  const pluginsRoot = resolvePluginsRoot(opts.plugins || "");

  const packed = packSingleHtml(hqpcbx, sceneGz, {
    pcbAssetsRoot,
    schviewRoot,
    pluginsRoot: pluginsRoot || undefined,
    theme,
    lang,
    title:
      opts.title ||
      (opts.sourceLabel
        ? path.basename(opts.sourceLabel, path.extname(opts.sourceLabel))
        : path.basename(html, ".html")) ||
      "Board",
  });

  writeAtomicFile(html, packed.html);
  return { bytes: packed.bytes, theme, lang };
}

type PreparedHqpcbx = {
  source: string;
  mid: ReturnType<typeof resolveIntermediateHqpcbx>;
  stats: ImportStats;
  skipped: boolean;
};

/**
 * 解析并可选生成中间 hqpcbx。
 * 默认：已有 .hqpcbx 则 skip；CAD --in 且无现成工程则生成。
 */
export function prepareHqpcbx(opts: {
  pcb?: string;
  cad: CadKind;
  /** 输出用途由调用链明确指定，已有 HQPCBX 不再经过 CAD 导入。 */
  kicadImport?: typeof convertKicadPcbToHqpcbx;
  hqpcbx?: string;
  keepHqpcbx?: boolean;
  /** true=强制 skip；false=强制生成；undefined=自动 */
  skipHqpcbx?: boolean;
  overwrite?: boolean;
  prefix: string;
}): PreparedHqpcbx {
  const pcbRaw = String(opts.pcb || "").trim();
  const hqpcbxFlag = String(opts.hqpcbx || "").trim();
  const inputIsHqpcbx = pcbRaw ? isHqpcbxPath(pcbRaw) : false;

  const existingCandidate = hqpcbxFlag || (inputIsHqpcbx ? pcbRaw : "");
  const existingUsable =
    !!existingCandidate &&
    isHqpcbxPath(existingCandidate) &&
    fs.existsSync(absPath(existingCandidate));

  let skip: boolean;
  if (opts.cad === "hqpcbx" || inputIsHqpcbx) {
    skip = true;
  } else if (opts.skipHqpcbx === true) {
    skip = true;
  } else if (opts.skipHqpcbx === false) {
    skip = false;
  } else {
    // 默认：有现成 hqpcbx 就跳过，否则从 CAD 生成
    skip = existingUsable;
  }

  if (skip) {
    const existing = existingCandidate;
    if (!existing) {
      throw new Error(
        "skip hqpcbx requires --in file.hqpcbx or --hqpcbx PATH " +
          "(or omit --skip-hqpcbx and pass a CAD --in to generate)"
      );
    }
    const hqpcbx = requireSource(existing, [".hqpcbx"], "hqpcbx");
    const mid = {
      path: hqpcbx,
      keep: true,
      cleanup: () => {},
    };
    const stats = emptyStats();
    stats.outputPath = hqpcbx;
    stats.notes.push("skipped hqpcbx generation; using " + hqpcbx);
    return { source: pcbRaw || hqpcbx, mid, stats, skipped: true };
  }

  if (!pcbRaw) throw new Error("missing --in CAD board path");
  if (opts.cad !== "altium" && opts.cad !== "kicad") {
    throw new Error("cannot generate hqpcbx without altium/kicad source");
  }
  const cadExts =
    opts.cad === "altium" ? [".pcbdoc"] : [".kicad_pcb"];
  const pcb = requireSource(pcbRaw, cadExts, "pcb");
  const mid = resolveIntermediateHqpcbx({
    hqpcbx: hqpcbxFlag || undefined,
    keepHqpcbx: opts.keepHqpcbx,
    prefix: opts.prefix,
  });
  if (mid.keep) assertOverwrite(mid.path, opts.overwrite, "hqpcbx");

  const stats =
    opts.cad === "altium"
      ? convertAltiumPcbToHqpcbx({
          pcbPath: pcb,
          hqpcbxPath: mid.path,
          overwrite: true,
        })
      : (opts.kicadImport ?? convertKicadPcbToHqpcbx)({
          kicadPath: pcb,
          hqpcbxPath: mid.path,
          overwrite: true,
        });

  return { source: pcb, mid, stats, skipped: false };
}

/** Altium .PcbDoc → .hqpcbx（已有 hqpcbx 时 --skip-hqpcbx 则复制/沿用） */
export function convertAltiumToHqpcbx(opts: {
  pcb: string;
  out: string;
  overwrite?: boolean;
  skipHqpcbx?: boolean;
}): ConvertResult {
  const out = ensureExt(opts.out, ".hqpcbx", "hqpcbx");
  if (opts.skipHqpcbx || isHqpcbxPath(opts.pcb)) {
    if (!isHqpcbxPath(opts.pcb)) {
      throw new Error(
        "altium-hqpcbx --skip-hqpcbx needs --in existing.hqpcbx (got CAD file)"
      );
    }
    const src = requireSource(opts.pcb, [".hqpcbx"], "hqpcbx");
    assertOverwrite(out, opts.overwrite, "hqpcbx");
    if (absPath(src) !== absPath(out)) {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.copyFileSync(src, out);
    }
    const stats = emptyStats();
    stats.outputPath = out;
    stats.notes.push("skipped generation; copied " + src);
    return {
      ok: true,
      source: src,
      hqpcbx: out,
      output: out,
      bytes: fs.statSync(out).size,
      keptHqpcbx: true,
      skippedHqpcbx: true,
      stats,
    };
  }
  const pcb = requireSource(opts.pcb, [".pcbdoc"], "pcb");
  assertOverwrite(out, opts.overwrite, "hqpcbx");
  const stats = convertAltiumPcbToHqpcbx({
    pcbPath: pcb,
    hqpcbxPath: out,
    overwrite: true,
  });
  return {
    ok: true,
    source: pcb,
    hqpcbx: out,
    output: out,
    bytes: fs.statSync(out).size,
    keptHqpcbx: true,
    skippedHqpcbx: false,
    stats,
  };
}

/** KiCad .kicad_pcb → .hqpcbx */
export function convertKicadToHqpcbx(opts: {
  refillZones?: RefillZones;
  pcb: string;
  out: string;
  overwrite?: boolean;
  skipHqpcbx?: boolean;
}): ConvertResult {
  const out = ensureExt(opts.out, ".hqpcbx", "hqpcbx");
  if (opts.refillZones && (opts.skipHqpcbx || isHqpcbxPath(opts.pcb))) {
    throw new Error("refill requires KiCad import, incompatible with --skip-hqpcbx");
  }
  if (opts.skipHqpcbx || isHqpcbxPath(opts.pcb)) {
    const src = requireSource(opts.pcb, [".hqpcbx", ".kicad_pcb"], "input");
    if (!isHqpcbxPath(src)) {
      throw new Error(
        "kicad-hqpcbx --skip-hqpcbx needs --in existing.hqpcbx (got CAD file)"
      );
    }
    assertOverwrite(out, opts.overwrite, "hqpcbx");
    if (absPath(src) !== absPath(out)) {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.copyFileSync(src, out);
    }
    const stats = emptyStats();
    stats.outputPath = out;
    stats.notes.push("skipped generation; copied " + src);
    return {
      ok: true,
      source: src,
      hqpcbx: out,
      output: out,
      bytes: fs.statSync(out).size,
      keptHqpcbx: true,
      skippedHqpcbx: true,
      stats,
    };
  }
  const pcb = requireSource(opts.pcb, [".kicad_pcb"], "pcb");
  assertOverwrite(out, opts.overwrite, "hqpcbx");
  const stats = convertKicadPcbToHqpcbx({
    refillZones: opts.refillZones,
    kicadPath: pcb,
    hqpcbxPath: out,
    overwrite: true,
  });
  return {
    ok: true,
    source: pcb,
    hqpcbx: out,
    output: out,
    bytes: fs.statSync(out).size,
    keptHqpcbx: true,
    skippedHqpcbx: false,
    stats,
  };
}

function runHtmlPipeline(
  cad: CadKind,
  opts: { pcb?: string; out: string } & HtmlConvertOpts
): ConvertResult {
  const html = ensureExt(opts.out, ".html", "html");
  assertOverwrite(html, opts.overwrite, "html");
  const prepared = prepareHqpcbx({
    pcb: opts.pcb,
    cad,
    hqpcbx: opts.hqpcbx,
    keepHqpcbx: opts.keepHqpcbx,
    skipHqpcbx: opts.skipHqpcbx,
    overwrite: opts.overwrite,
    prefix:
      cad === "altium"
        ? "hqpcb-lite-altium"
        : cad === "kicad"
          ? "hqpcb-lite-kicad"
          : "hqpcb-lite-hqpcbx",
  });
  try {
    const packed = packHtmlFromHqpcbx({
      hqpcbx: prepared.mid.path,
      html,
      sourceLabel: prepared.source,
      theme: opts.theme,
      lang: opts.lang,
      title: opts.title,
      assets: opts.assets,
      plugins: opts.plugins,
      schview: opts.schview,
    });
    return {
      ok: true,
      source: prepared.source,
      hqpcbx: prepared.mid.path,
      output: html,
      bytes: packed.bytes,
      keptHqpcbx: prepared.mid.keep,
      skippedHqpcbx: prepared.skipped,
      stats: prepared.stats,
      theme: packed.theme,
      lang: packed.lang,
    };
  } finally {
    prepared.mid.cleanup();
  }
}

function runPngPipeline(
  cad: CadKind,
  opts: { pcb?: string; out: string } & PngConvertOpts
): ConvertResult {
  const png = ensureExt(opts.out, ".png", "png");
  assertOverwrite(png, opts.overwrite, "png");
  const prepared = prepareHqpcbx({
    pcb: opts.pcb,
    cad,
    hqpcbx: opts.hqpcbx,
    keepHqpcbx: opts.keepHqpcbx,
    skipHqpcbx: opts.skipHqpcbx,
    overwrite: opts.overwrite,
    prefix: cad === "kicad" ? "hqpcb-lite-kicad" : "hqpcb-lite-hqpcbx",
  });
  try {
    const pngOpts: PngExportOpts = {
      region: opts.region,
      scale: opts.scale,
      dpi: opts.dpi,
      width: opts.width,
      height: opts.height,
      padding: opts.padding,
      background: opts.background,
      layers: opts.layers,
    };
    const result = exportProjectPng(prepared.mid.path, pngOpts);
    writeAtomicFile(png, result.png);
    return {
      ok: true,
      source: prepared.source,
      hqpcbx: prepared.mid.path,
      output: png,
      bytes: result.png.length,
      keptHqpcbx: prepared.mid.keep,
      skippedHqpcbx: prepared.skipped,
      stats: prepared.stats,
      extra: { layerCount: result.layerCount, layers: result.layers },
    };
  } finally {
    prepared.mid.cleanup();
  }
}

async function runGerberPipeline(
  cad: CadKind,
  opts: { pcb?: string; out: string } & GerberConvertOpts
): Promise<ConvertResult> {
  // 重铺必须读源板，不能被同名的旧中间文件短路。
  const refillZones = cad === "kicad" && opts.pcb && !isHqpcbxPath(opts.pcb)
    ? gerberRefill(opts.pcb, opts.refillZones) : opts.refillZones;
  if (refillZones && (cad !== "kicad" || !opts.pcb || isHqpcbxPath(opts.pcb) || opts.skipHqpcbx)) {
    throw new Error("refill requires KiCad import, incompatible with --skip-hqpcbx");
  }
  const zip = ensureExt(opts.out, ".zip", "gerber zip");
  assertOverwrite(zip, opts.overwrite, "gerber zip");
  const prepared = prepareHqpcbx({
    pcb: opts.pcb,
    cad,
    kicadImport: input => convertKicadForGerber({ ...input, refillZones: refillZones ?? false }),
    hqpcbx: opts.hqpcbx,
    keepHqpcbx: opts.keepHqpcbx,
    skipHqpcbx: refillZones ? false : opts.skipHqpcbx,
    overwrite: opts.overwrite,
    prefix: cad === "kicad" ? "hqpcb-lite-kicad" : "hqpcb-lite-hqpcbx",
  });
  try {
    const gerberOpts: GerberExportOptions | undefined =
      opts.vendor != null || opts.overrides != null
        ? { vendor: opts.vendor, overrides: opts.overrides }
        : undefined;
    const result = await exportGerberZip(
      prepared.mid.path,
      undefined,
      gerberOpts
    );
    writeAtomicFile(zip, result.zip);
    return {
      ok: true,
      source: prepared.source,
      hqpcbx: prepared.mid.path,
      output: zip,
      bytes: result.zip.length,
      keptHqpcbx: prepared.mid.keep,
      skippedHqpcbx: prepared.skipped,
      stats: prepared.stats,
      extra: {
        fileCount: result.fileCount,
        fileNames: result.fileNames,
        vendor: result.vendor,
      },
    };
  } finally {
    prepared.mid.cleanup();
  }
}

/** Altium → HTML（有 hqpcbx 则默认 skip，CAD 则生成） */
export function convertAltiumToHtml(
  opts: { pcb: string; out: string } & HtmlConvertOpts
): ConvertResult {
  return runHtmlPipeline("altium", opts);
}

/** KiCad → HTML */
export function convertKicadToHtml(
  opts: { pcb: string; out: string } & HtmlConvertOpts
): ConvertResult {
  return runHtmlPipeline("kicad", opts);
}

/** 已有 .hqpcbx → HTML */
export function convertHqpcbxToHtml(
  opts: { pcb?: string; out: string } & HtmlConvertOpts
): ConvertResult {
  return runHtmlPipeline("hqpcbx", {
    ...opts,
    skipHqpcbx: true,
  });
}

/** KiCad → PNG */
export function convertKicadToPng(
  opts: { pcb: string; out: string } & PngConvertOpts
): ConvertResult {
  return runPngPipeline("kicad", opts);
}

/** 已有 .hqpcbx → PNG */
export function convertHqpcbxToPng(
  opts: { pcb?: string; out: string } & PngConvertOpts
): ConvertResult {
  return runPngPipeline("hqpcbx", { ...opts, skipHqpcbx: true });
}

/** KiCad → Gerber ZIP */
export async function convertKicadToGerber(
  opts: { pcb: string; out: string } & GerberConvertOpts
): Promise<ConvertResult> {
  return runGerberPipeline("kicad", opts);
}

/** 已有 .hqpcbx → Gerber ZIP */
export async function convertHqpcbxToGerber(
  opts: { pcb?: string; out: string } & GerberConvertOpts
): Promise<ConvertResult> {
  return runGerberPipeline("hqpcbx", { ...opts, skipHqpcbx: true });
}
