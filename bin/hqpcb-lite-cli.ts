#!/usr/bin/env node
/**
 * hqpcb-lite CLI — 纯离线，不启 HTTP、不依赖已启动的 server。
 *
 * 两种写法均支持：
 *   hqpcb-lite-cli altium-html --in Board.PcbDoc --out preview.html --overwrite
 *   hqpcb-lite-cli altium-html Board.PcbDoc preview.html -f
 *   hqpcb-lite-cli gerber-html ./Gerbers preview.html --theme dark
 *   hqpcb-lite-cli gerber-html --in Board.gerbers.zip --out preview.html --json
 *
 * npm 传参请加 `--`，否则 `--in` 会被 npm 吃掉；此时可用位置参数：
 *   npm run cli -- altium-html --in Board.PcbDoc --out 1.html --overwrite
 *   npm run cli altium-html Board.PcbDoc 1.html -f
 */
import {
  convertAltiumToHtml,
  convertGerberToHtml,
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

import { exportDsnFile, importSesFile } from "../src/cli/specctra";
import { exportProjectToKicad } from "../src/kicad/exportProject";

function usage(exit = 1): never {
  process.stderr.write(
    "usage: hqpcb-lite-cli <command> [flags|positional]\n" +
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
      "  gerber-html    Gerber 文件（含同目录图层）、目录或 ZIP → 单文件 HTML\n" +
      "  hqpcbx-png     已有 .hqpcbx → PNG（不生成）\n" +
      "  hqpcb-kicad    .hqpcb / .hqpcbx → .kicad_pcb\n" +
      "  hqpcbx-gerber  已有 .hqpcbx → Gerber ZIP（不生成）\n" +
      "  export-dsn     .hqpcb / .hqpcbx / .kicad_pcb → .dsn（别名 hqpcb-dsn / hqpcbx-dsn / kicad-dsn）\n" +
      "  import-ses     --in Board.hqpcbx --ses Route.ses --out Routed.hqpcbx\n" +
      "  ses-hqpcbx     --in Route.ses --hqpcbx Board.hqpcbx --out Routed.hqpcbx\n" +
      "  help           显示本帮助\n" +
      "\n" +
      "input/output（两种模式兼容）:\n" +
      "  flags:      --in PATH --out PATH\n" +
      "  positional: <in> <out>\n" +
      "  short:      -i PATH -o PATH\n" +
      "\n" +
      "  # flag 模式\n" +
      "  hqpcb-lite-cli altium-html --in Board.PcbDoc --out 1.html --overwrite\n" +
      "  # 位置参数（npm 未加 -- 时 --in 会被吞掉，用这个）\n" +
      "  hqpcb-lite-cli altium-html Board.PcbDoc 1.html -f\n" +
      "  npm run cli -- altium-html --in Board.PcbDoc --out 1.html --overwrite\n" +
      "  npm run cli altium-html Board.PcbDoc 1.html -f\n" +
      "\n" +
      "common flags:\n" +
      "  --in/-i PATH        输入（CAD 或 .hqpcbx；亦接受 --pcb / --pcbdoc）\n" +
      "  --out/-o PATH       输出路径\n" +
      "  --hqpcbx PATH       已有/中间 .hqpcbx；若文件已存在则默认跳过生成\n" +
      "  --refill-zones      KiCad 导入时重铺，需 KICAD_PYTHON，可传 --kicad-project FILE 和 --kicad-rules FILE\n" +
      "  --kicad-silk-text saved|redraw  kicad-gerber 重铺时使用有效的板级和封装丝印轮廓或重绘（默认）\n" +
      "  --kicad-plot-date YYYY-MM-DD  kicad-gerber 重铺时指定 CURRENT_DATE\n" +
      "  --no-refill-zones   制造导出保留源板 filled_polygon，不按工程重铺\n" +
      "  --skip-hqpcbx       强制跳过 CAD→hqpcbx（需已有工程）\n" +
      "  --no-skip-hqpcbx    强制从 CAD 重新生成（即使 --hqpcbx 已存在）\n" +
      "  --keep-hqpcbx       保留生成的中间 hqpcbx\n" +
      "  --no-keep-hqpcbx    生成结束后删除中间 hqpcbx\n" +
      "  --overwrite/-f/-y   覆盖已存在输出 / 中间 hqpcbx\n" +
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

const BOOL_LONG = new Set([
  "overwrite",
  "keep-hqpcbx",
  "no-keep-hqpcbx",
  "refill-zones",
  "no-refill-zones",
  "skip-hqpcbx",
  "no-skip-hqpcbx",
  "json",
]);

const BOOL_SHORT: Record<string, string> = {
  f: "overwrite",
  y: "overwrite",
};

const VALUE_SHORT: Record<string, string> = {
  i: "in",
  o: "out",
};

function parseFlags(argv: string[]): { cmd: string; flags: FlagMap } {
  if (!argv.length) usage();
  const cmd = String(argv[0] || "").trim().toLowerCase();
  const flags: FlagMap = {};
  const positional: string[] = [];

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") usage(0);

    // long: --key / --key=value
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = (eq >= 0 ? a.slice(2, eq) : a.slice(2)).toLowerCase();
      if ((key === "refill-zones" || key === "no-refill-zones") && eq >= 0)
        throw new Error("use --" + key + " without a value");
      if (BOOL_LONG.has(key)) {
        flags[key] = true;
        continue;
      }
      let val: string | undefined;
      if (eq >= 0) val = a.slice(eq + 1);
      else {
        val = argv[++i];
        if (val == null || val.startsWith("-")) {
          process.stderr.write("missing value for --" + key + "\n");
          usage();
        }
      }
      flags[key] = val;
      continue;
    }

    // short: -f / -i PATH / -o=PATH / -ifo...
    if (a.startsWith("-") && a.length > 1) {
      const body = a.slice(1);
      // -iPATH or -o=PATH
      if (body.length > 1 && (body[0] === "i" || body[0] === "o")) {
        const sk = body[0];
        const rest = body[1] === "=" ? body.slice(2) : body.slice(1);
        const long = VALUE_SHORT[sk];
        if (rest) {
          flags[long] = rest;
          continue;
        }
      }
      // clustered shorts: -fy
      let consumedValue = false;
      for (let c = 0; c < body.length; c++) {
        const ch = body[c];
        if (BOOL_SHORT[ch]) {
          flags[BOOL_SHORT[ch]] = true;
          continue;
        }
        if (VALUE_SHORT[ch]) {
          const long = VALUE_SHORT[ch];
          const inline = body.slice(c + 1);
          if (inline.startsWith("=")) {
            flags[long] = inline.slice(1);
            consumedValue = true;
            break;
          }
          if (inline.length) {
            flags[long] = inline;
            consumedValue = true;
            break;
          }
          const val = argv[++i];
          if (val == null || val.startsWith("-")) {
            process.stderr.write("missing value for -" + ch + "\n");
            usage();
          }
          flags[long] = val;
          consumedValue = true;
          break;
        }
        process.stderr.write("unknown flag: -" + ch + "\n");
        usage();
      }
      if (consumedValue) continue;
      continue;
    }

    // positional: in, out, optional "overwrite"
    const low = a.toLowerCase();
    if (low === "overwrite" || low === "--overwrite") {
      flags.overwrite = true;
      continue;
    }
    positional.push(a);
  }

  if (!flags.in && !flags.pcb && !flags.pcbdoc && positional[0]) {
    flags.in = positional[0];
  }
  if (!flags.out && positional[1]) {
    flags.out = positional[1];
  }
  if (positional[2]) {
    const t = String(positional[2]).toLowerCase();
    if (t === "overwrite" || t === "force" || t === "-f") flags.overwrite = true;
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

/**
 * html/png/gerber：
 * - --no-skip-hqpcbx → false（强制生成）
 * - --skip-hqpcbx → true（强制跳过）
 * - 默认 undefined（有现成 hqpcbx 则 skip，CAD 则生成）
 */
function skipHqpcbxFlag(flags: FlagMap): boolean | undefined {
  if (flags["no-skip-hqpcbx"]) return false;
  if (flags["skip-hqpcbx"]) return true;
  return undefined;
}

function requireInOut(cmd: string, flags: FlagMap): { inn: string; out: string } {
  const inn = inputPath(flags);
  const out = String(flags.out || "").trim();
  const hq = String(flags.hqpcbx || "").trim();
  if ((!inn && !hq) || !out) {
    process.stderr.write(
      cmd +
        " requires input and --out\n" +
        "  flags:      --in PATH --out PATH\n" +
        "  positional: " +
        cmd +
        " <in> <out> [-f]\n" +
        "  npm:        npm run cli -- " +
        cmd +
        " --in PATH --out PATH\n" +
        "         or:  npm run cli " +
        cmd +
        " PATH OUT -f\n"
    );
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
    overwrite: !!(flags.overwrite || flags.f || flags.y),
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
    overwrite: !!(flags.overwrite || flags.f || flags.y),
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

function wantOverwrite(flags: FlagMap): boolean {
  return !!(flags.overwrite || flags.f || flags.y);
}

/**
 * 解析 KiCad 导入方式。在创建缓存工程或打开输出 ZIP 前拒绝矛盾参数。
 * 返回 false 时显式保留板内填充；undefined 让制造命令按同名工程自动决定。
 * 显式作业日期使用 YYYY-MM-DD，保持作业所在地的公历日，不经 UTC 换算。
 * 日期合法性由两端共享的重铺脚本检查，命令行只校验是否允许指定该选项。
 */
function kicadRefillOptions(cmd: string, flags: FlagMap) {
  // 只有从 KiCad 源板生成工程或制造文件的命令可以重铺。
  if (flags["refill-zones"] && flags["no-refill-zones"])
    throw new Error("use only one of --refill-zones or --no-refill-zones");
  // 日期影响文字的实际占铜边界，不能用于编辑导入或已缓存的制造副本。
  const plotDate = flags["kicad-plot-date"] as string | undefined;
  if (plotDate !== undefined && (cmd !== "kicad-gerber" || flags["no-refill-zones"] || !plotDate))
    throw new Error("--kicad-plot-date requires kicad-gerber with a date and refill");
  // 丝印缓存属于制造输入，编辑导入必须保留原文字。
  const silkText = flags["kicad-silk-text"] as "redraw" | "saved" | undefined;
  if (silkText !== undefined && (cmd !== "kicad-gerber" || flags["no-refill-zones"] ||
      (silkText !== "saved" && silkText !== "redraw")))
    throw new Error("--kicad-silk-text requires kicad-gerber, saved or redraw, and refill");
  const refillZones = flags["no-refill-zones"] ? false : (flags["refill-zones"] || plotDate || silkText) ? {
    silkText,
    plotDate,
    project: flags["kicad-project"] as string | undefined,
    rules: flags["kicad-rules"] as string | undefined,
  } : undefined;
  if (refillZones && !["kicad-hqpcbx", "kicad-gerber"].includes(cmd))
    throw new Error("--refill-zones requires kicad-hqpcbx or kicad-gerber");
  if (flags["no-refill-zones"] && !["kicad-hqpcbx", "kicad-gerber"].includes(cmd))
    throw new Error("--no-refill-zones requires kicad-hqpcbx or kicad-gerber");
  // 空文件名不能触发同名工程查找，否则可能误用另一份设计规则。
  for (const key of ["kicad-project", "kicad-rules"]) {
    if (key in flags && (refillZones === false || !flags[key]))
      throw new Error("--" + key + " requires a file and refill");
  }

  return refillZones;
}

async function main() {
  const { cmd, flags } = parseFlags(process.argv.slice(2));
  if (cmd === "help" || cmd === "-h" || cmd === "--help") usage(0);

  // 只把已校验的重铺输入传给 KiCad 命令，其他格式沿用各自的转换入口。
  const refillZones = kicadRefillOptions(cmd, flags);

  // 制造文件没有工程中间态，结果按已加载和跳过的图层报告。
  if (cmd === "gerber-html") {
    const { inn, out } = requireInOut(cmd, flags);
    // 只传查看器参数，避免将中间工程路径、插件或项目保存选项传给光绘解析器。
    const { lang, theme, title, overwrite } = htmlOpts(flags);
    const result = await convertGerberToHtml({ input: inn, out, lang, theme, title, overwrite });
    // 自动化调用从 skipped 读取未绘制的文件；交互调用在标准错误逐项提示。
    if (flags.json) process.stdout.write(JSON.stringify({ ok: true, ...result }) + "\n");
    else {
      for (const skipped of result.skipped) process.stderr.write("skipped " + skipped + "\n");
      process.stderr.write(`ok html=${result.output} layers=${result.layerCount} bytes=${result.bytes}\n`);
    }
    return;
  }

  if (cmd === "altium-hqpcbx") {
    const { inn, out } = requireInOut(cmd, flags);
    const result = convertAltiumToHqpcbx({
      pcb: inn,
      out,
      overwrite: wantOverwrite(flags),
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
      refillZones,
      pcb: inn,
      out,
      overwrite: wantOverwrite(flags),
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
      refillZones,
      pcb: inn,
      out,
      ...midOpts(flags),
      ...(vendor ? { vendor } : {}),
    });
    printOk(flags, result, "gerber");
    return;
  }

  // SES 只追加到指定工程，沿用其他转换命令的显式输出和覆盖保护。
  if (["export-dsn", "hqpcb-dsn", "hqpcbx-dsn", "kicad-dsn", "import-ses", "ses-hqpcbx"].includes(cmd)) {
    const { inn, out } = requireInOut(cmd, flags);
    const opts = { ...midOpts(flags), input: inn, output: out };
    const result = cmd === "import-ses" || cmd === "ses-hqpcbx"
      ? importSesFile({ ...opts, ses: String(flags.ses || "").trim() })
      : exportDsnFile(opts);
    if (flags.json) process.stdout.write(JSON.stringify({ ok: true, command: cmd, ...result }) + "\n");
    else {
      process.stderr.write(`ok ${cmd}=${result.output} bytes=${result.bytes}\n`);
      if ("wireCount" in result) {
        process.stderr.write(`wires=${result.wireCount} segments=${result.segmentCount} vias=${result.viaCount} inferred=${result.inferredViaCount}\n`);
        if (result.unboundNets.length) process.stderr.write("unbound nets: " + result.unboundNets.join(", ") + "\n");
      }
    }
    return;
  }

  if (cmd === "hqpcb-kicad" || cmd === "hqpcbx-kicad") {
    const { inn, out } = requireInOut(cmd, flags);
    const result = exportProjectToKicad({ input: inn, output: out, overwrite: wantOverwrite(flags) });
    // Match the other commands by keeping machine output on stdout.
    if (flags.json) process.stdout.write(JSON.stringify({ ok: true, command: cmd, ...result }) + "\n");
    else {
      process.stderr.write("ok kicad=" + result.output + " bytes=" + result.bytes + "\n");
      for (const note of result.notes) process.stderr.write(note + "\n");
    }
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
