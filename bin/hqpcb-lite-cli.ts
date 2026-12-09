#!/usr/bin/env node
/**
 * hqpcb-lite CLI — 纯离线，不启 HTTP、不依赖已启动的 server。
 *
 *   hqpcb-lite-cli hqpcbx-html --in Board.hqpcbx --out preview.html
 *   hqpcb-lite-cli altium-html --in Board.PcbDoc --out preview.html --no-skip-hqpcbx
 */
import {
  convertAltiumToHtml,
  convertAltiumToHqpcbx,
  convertHqpcbxToGerber,
  convertHqpcbxToHtml,
  convertHqpcbxToPng,
  convertKicadToGerber,
  convertKicadToHtml,
  convertKicadToHqpcbx,
  convertKicadToPng,
  type ConvertResult,
} from "../src/cli/convert";

function usage(exit = 1): never {
  process.stderr.write(
    "usage: hqpcb-lite-cli <command> [flags]\n" +
      "\n" +
      "offline only — does NOT start or require hqpcb-lite HTTP server\n" +
      "\n" +
      "commands:\n" +
      "  altium-hqpcbx  Altium .PcbDoc → .hqpcbx\n" +
      "  altium-html    Altium .PcbDoc → 单一自包含 HTML（经 .hqpcbx）\n" +
      "  kicad-hqpcbx   KiCad .kicad_pcb → .hqpcbx\n" +
      "  kicad-html     KiCad .kicad_pcb → 单一自包含 HTML（经 .hqpcbx）\n" +
      "  kicad-png      KiCad .kicad_pcb → PNG（经 .hqpcbx）\n" +
      "  kicad-gerber   KiCad .kicad_pcb → Gerber ZIP（经 .hqpcbx）\n" +
      "  hqpcbx-html    已有 .hqpcbx → HTML（不生成）\n" +
      "  hqpcbx-png     已有 .hqpcbx → PNG（不生成）\n" +
      "  hqpcbx-gerber  已有 .hqpcbx → Gerber ZIP（不生成）\n" +
      "  help           显示本帮助\n" +
      "\n" +
      "common flags:\n" +
      "  --in PATH           输入（CAD 或 .hqpcbx；亦接受 --pcb / --pcbdoc）\n" +
      "  --out PATH          输出路径\n" +
      "  --hqpcbx PATH       已有/中间 .hqpcbx（html/png/gerber 默认用此文件，不重新生成）\n" +
      "  --skip-hqpcbx       跳过 CAD→hqpcbx（html/png/gerber **默认已开启**）\n" +
      "  --no-skip-hqpcbx    从 CAD --in 重新生成 hqpcbx（再导出）\n" +
      "  --keep-hqpcbx       保留生成的中间 hqpcbx（仅 --no-skip-hqpcbx 时有意义）\n" +
      "  --no-keep-hqpcbx    生成结束后删除中间 hqpcbx\n" +
      "  --overwrite         覆盖已存在输出 / 中间 hqpcbx\n" +
      "  --json              成功时 stdout 打 JSON\n" +
      "\n" +
      "html flags (*-html):\n" +
      "  --theme light|dark  默认 light\n" +
      "  --lang zh|en        默认 zh\n" +
      "  --title TEXT        HTML 标题\n" +
      "  --assets DIR        pcbview 资源根\n" +
      "  --plugins DIR       plugins 根\n" +
      "  --schview DIR       schview 根\n" +
      "\n" +
      "png flags (*-png):\n" +
      "  --width N           像素宽\n" +
      "  --height N          像素高\n" +
      "  --scale N           相对默认画布倍率\n" +
      "  --dpi N             DPI（优先于 scale/width）\n" +
      "  --padding N         边距像素\n" +
      "  --background HEX    背景色\n" +
      "\n" +
      "gerber flags (*-gerber):\n" +
      "  --vendor auto|kicad|altium|allegro   光绘参数集（默认 auto）\n"
  );
  process.exit(exit);
}

type FlagMap = Record<string, string | boolean>;

function parseFlags(argv: string[]): { cmd: string; flags: FlagMap } {
  if (!argv.length) usage();
  const cmd = String(argv[0] || "").trim().toLowerCase();
  const flags: FlagMap = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") usage(0);
    if (!a.startsWith("--")) {
      process.stderr.write("unknown arg: " + a + "\n");
      usage();
    }
    const key = a.slice(2);
    const boolKeys = new Set([
      "overwrite",
      "keep-hqpcbx",
      "no-keep-hqpcbx",
      "skip-hqpcbx",
      "no-skip-hqpcbx",
      "json",
    ]);
    if (boolKeys.has(key)) {
      flags[key] = true;
      continue;
    }
    const val = argv[++i];
    if (val == null || val.startsWith("--")) {
      process.stderr.write("missing value for --" + key + "\n");
      usage();
    }
    flags[key] = val;
  }
  return { cmd, flags };
}

function inputPath(flags: FlagMap): string {
  return String(flags.in || flags.pcb || flags.pcbdoc || "").trim();
}

function keepHqpcbxFlag(flags: FlagMap): boolean | undefined {
  if (flags["keep-hqpcbx"]) return true;
  if (flags["no-keep-hqpcbx"]) return false;
  return undefined;
}

/** html/png/gerber：默认 skip；仅 --no-skip-hqpcbx 为 false。 */
function skipHqpcbxFlag(flags: FlagMap): boolean {
  if (flags["no-skip-hqpcbx"]) return false;
  return true;
}

function requireInOut(cmd: string, flags: FlagMap): { inn: string; out: string } {
  const inn = inputPath(flags);
  const out = String(flags.out || "").trim();
  // skip 时允许 --hqpcbx 代替 --in
  const hq = String(flags.hqpcbx || "").trim();
  if ((!inn && !hq) || !out) {
    process.stderr.write(cmd + " requires --in (or --hqpcbx) and --out\n");
    usage();
  }
  return { inn: inn || hq, out };
}

function printOk(flags: FlagMap, result: ConvertResult, kind: string): void {
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          command: kind,
          source: result.source,
          hqpcbx: result.hqpcbx,
          output: result.output,
          bytes: result.bytes,
          keptHqpcbx: result.keptHqpcbx,
          skippedHqpcbx: result.skippedHqpcbx,
          theme: result.theme,
          lang: result.lang,
          extra: result.extra,
          stats: {
            layerCount: result.stats.layerCount,
            netCount: result.stats.netCount,
            trackSegs: result.stats.trackSegs,
            viaWritten: result.stats.viaWritten,
            placeWritten: result.stats.placeWritten,
            padWritten: result.stats.padWritten,
            pourWritten: result.stats.pourWritten,
            outputPath: result.stats.outputPath,
            notes: result.stats.notes,
          },
        },
        null,
        2
      ) + "\n"
    );
    return;
  }
  process.stderr.write(
    "ok " +
      kind +
      "=" +
      result.output +
      " bytes=" +
      result.bytes +
      (result.skippedHqpcbx ? " skipped-hqpcbx" : "") +
      " hqpcbx=" +
      (result.keptHqpcbx ? result.hqpcbx : "(temp removed)") +
      "\n"
  );
}

function htmlOpts(flags: FlagMap) {
  return {
    hqpcbx: String(flags.hqpcbx || "").trim() || undefined,
    keepHqpcbx: keepHqpcbxFlag(flags),
    skipHqpcbx: skipHqpcbxFlag(flags),
    overwrite: !!flags.overwrite,
    theme: (String(flags.theme || "light").toLowerCase() === "dark"
      ? "dark"
      : "light") as "light" | "dark",
    lang: (String(flags.lang || "zh").toLowerCase() === "en" ? "en" : "zh") as
      | "zh"
      | "en",
    title: String(flags.title || "").trim() || undefined,
    assets: String(flags.assets || "").trim() || undefined,
    plugins: String(flags.plugins || "").trim() || undefined,
    schview: String(flags.schview || "").trim() || undefined,
  };
}

function midOpts(flags: FlagMap) {
  return {
    hqpcbx: String(flags.hqpcbx || "").trim() || undefined,
    keepHqpcbx: keepHqpcbxFlag(flags),
    skipHqpcbx: skipHqpcbxFlag(flags),
    overwrite: !!flags.overwrite,
  };
}

function numFlag(flags: FlagMap, key: string): number | undefined {
  const raw = flags[key];
  if (raw == null || raw === true) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function pngOpts(flags: FlagMap) {
  return {
    ...midOpts(flags),
    width: numFlag(flags, "width"),
    height: numFlag(flags, "height"),
    scale: numFlag(flags, "scale"),
    dpi: numFlag(flags, "dpi"),
    padding: numFlag(flags, "padding"),
    background: String(flags.background || "").trim() || undefined,
  };
}

function gerberVendor(flags: FlagMap) {
  const vendorRaw = String(flags.vendor || "").trim().toLowerCase();
  return vendorRaw === "kicad" ||
    vendorRaw === "altium" ||
    vendorRaw === "allegro" ||
    vendorRaw === "auto"
    ? vendorRaw
    : undefined;
}

async function main() {
  const { cmd, flags } = parseFlags(process.argv.slice(2));
  if (cmd === "help" || cmd === "-h" || cmd === "--help") usage(0);

  if (cmd === "altium-hqpcbx") {
    const { inn, out } = requireInOut(cmd, flags);
    // 生成命令：默认不 skip；仅显式 --skip-hqpcbx 时复制已有
    const result = convertAltiumToHqpcbx({
      pcb: inn,
      out,
      overwrite: !!flags.overwrite,
      skipHqpcbx: !!flags["skip-hqpcbx"] && !flags["no-skip-hqpcbx"],
    });
    printOk(flags, result, "hqpcbx");
    return;
  }

  if (cmd === "altium-html") {
    const { inn, out } = requireInOut(cmd, flags);
    const result = convertAltiumToHtml({
      pcb: inn,
      out,
      ...htmlOpts(flags),
    });
    printOk(flags, result, "html");
    return;
  }

  if (cmd === "kicad-hqpcbx") {
    const { inn, out } = requireInOut(cmd, flags);
    const result = convertKicadToHqpcbx({
      pcb: inn,
      out,
      overwrite: !!flags.overwrite,
      skipHqpcbx: !!flags["skip-hqpcbx"] && !flags["no-skip-hqpcbx"],
    });
    printOk(flags, result, "hqpcbx");
    return;
  }

  if (cmd === "kicad-html") {
    const { inn, out } = requireInOut(cmd, flags);
    const result = convertKicadToHtml({
      pcb: inn,
      out,
      ...htmlOpts(flags),
    });
    printOk(flags, result, "html");
    return;
  }

  if (cmd === "kicad-png") {
    const { inn, out } = requireInOut(cmd, flags);
    const result = convertKicadToPng({
      pcb: inn,
      out,
      ...pngOpts(flags),
    });
    printOk(flags, result, "png");
    return;
  }

  if (cmd === "kicad-gerber") {
    const { inn, out } = requireInOut(cmd, flags);
    const vendor = gerberVendor(flags);
    const result = await convertKicadToGerber({
      pcb: inn,
      out,
      ...midOpts(flags),
      ...(vendor ? { vendor } : {}),
    });
    printOk(flags, result, "gerber");
    return;
  }

  if (cmd === "hqpcbx-html") {
    const { inn, out } = requireInOut(cmd, flags);
    const result = convertHqpcbxToHtml({
      pcb: inn,
      out,
      ...htmlOpts(flags),
      skipHqpcbx: true,
    });
    printOk(flags, result, "html");
    return;
  }

  if (cmd === "hqpcbx-png") {
    const { inn, out } = requireInOut(cmd, flags);
    const result = convertHqpcbxToPng({
      pcb: inn,
      out,
      ...pngOpts(flags),
      skipHqpcbx: true,
    });
    printOk(flags, result, "png");
    return;
  }

  if (cmd === "hqpcbx-gerber") {
    const { inn, out } = requireInOut(cmd, flags);
    const vendor = gerberVendor(flags);
    const result = await convertHqpcbxToGerber({
      pcb: inn,
      out,
      ...midOpts(flags),
      skipHqpcbx: true,
      ...(vendor ? { vendor } : {}),
    });
    printOk(flags, result, "gerber");
    return;
  }

  process.stderr.write("unknown command: " + cmd + "\n");
  usage();
}

main().catch((err) => {
  process.stderr.write(
    "hqpcb-lite-cli: " + (err && err.stack ? err.stack : String(err)) + "\n"
  );
  process.exit(1);
});
