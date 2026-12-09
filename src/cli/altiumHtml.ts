/**
 * 兼容入口：Altium → HTML 已并入 convert.ts。
 */
import {
  convertAltiumToHtml,
  type ConvertResult,
  type HtmlConvertOpts,
} from "./convert.js";

export type AltiumHtmlOpts = HtmlConvertOpts & {
  /** @deprecated 使用 pcb；CLI 仍接受 --in / --pcbdoc */
  pcbdoc: string;
  out: string;
};

export type AltiumHtmlResult = {
  ok: true;
  pcbdoc: string;
  hqpcbx: string;
  html: string;
  bytes: number;
  theme: "light" | "dark";
  lang: "zh" | "en";
  keptHqpcbx: boolean;
  stats: ConvertResult["stats"];
};

/** Altium PcbDoc → hqpcbx → packSingleHtml → 写盘（兼容入口：默认从 CAD 生成）。 */
export function convertAltiumPcbToHtml(opts: AltiumHtmlOpts): AltiumHtmlResult {
  const r = convertAltiumToHtml({
    pcb: opts.pcbdoc,
    out: opts.out,
    hqpcbx: opts.hqpcbx,
    keepHqpcbx: opts.keepHqpcbx,
    // 旧 API 语义：从 PcbDoc 转换，除非调用方显式 skip
    skipHqpcbx: opts.skipHqpcbx === true ? true : false,
    overwrite: opts.overwrite,
    theme: opts.theme,
    lang: opts.lang,
    title: opts.title,
    assets: opts.assets,
    plugins: opts.plugins,
    schview: opts.schview,
  });
  return {
    ok: true,
    pcbdoc: r.source,
    hqpcbx: r.hqpcbx,
    html: r.output,
    bytes: r.bytes,
    theme: r.theme || "light",
    lang: r.lang || "zh",
    keptHqpcbx: r.keptHqpcbx,
    stats: r.stats,
  };
}

export {
  convertAltiumToHtml,
  convertAltiumToHqpcbx,
  convertHqpcbxToGerber,
  convertHqpcbxToHtml,
  convertHqpcbxToPng,
  convertKicadToHtml,
  convertKicadToHqpcbx,
  convertKicadToPng,
  convertKicadToGerber,
} from "./convert.js";
