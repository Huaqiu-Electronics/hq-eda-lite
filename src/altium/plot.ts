import fs from "node:fs";
import path from "node:path";
import { isAltiumAsciiPcbDoc } from "./scan.js";

/** 仅按工程的 Document/OutputGroup 绑定制片选项。其它文档及输出器的配置无效。 */
export function plotSettings(text: string, document: string) {
  const name = document.toLowerCase();
  let bound = false, found = false, suppressMid = true, gridNm = 0;
  for (const section of text.toLowerCase().split(/\n(?=\[)/)) {
    const [title, ...lines] = section.split(/\r?\n/);
    const fields = new Map<string, string>();
    for (const line of lines) {
      // 配置值还包含其它等号，保留完整的 GerberView 字段。
      const pos = line.indexOf("=");
      if (pos > 0) fields.set(line.slice(0, pos).trim(), line.slice(pos + 1).trim());
    }
    if (/^\[document\d+\]$/.test(title!.trim()) && fields.get("documentpath") === name) bound = true;
    if (!/^\[outputgroup\d+\]$/.test(title!.trim())) continue;
    for (const [key, value] of fields) {
      const match = /^configuration(\d+)_item\d+$/.exec(key);
      if (!match || fields.get("outputtype" + match[1]) !== "gerber") continue;
      const target = fields.get("outputdocumentpath" + match[1]);
      if (target && target !== name) continue;
      const tokens = value.split("|");
      if (!tokens.includes("record=gerberview")) continue;
      // 各制片选项独立取交集。缺项、重复或冲突不能授权删盘或指定步长。
      const option = (key: string) => {
        const values = tokens.filter(t => t.startsWith(key + "="));
        return values.length === 1 ? values[0]!.slice(key.length + 1) : undefined;
      };
      if (option("includeunconnectedmidlayerpads") !== "false") suppressMid = false;
      // 1 英寸 = 25400000 纳米，只有明确的相对原点配置才能应用于图纸坐标。
      const digits = option("numberofdecimals");
      const step = option("gerberunit") === "imperial" && option("originposition") === "relative"
        ? digits === "5" ? 254 : digits === "4" ? 2540 : digits === "3" ? 25400 : 0
        : 0;
      gridNm = !found || gridNm === step ? step : 0;
      found = true;
    }
  }
  return bound && found ? { suppressMid, gridNm } : { suppressMid: false, gridNm: 0 };
}

export function suppressMidPads(text: string, document: string): boolean {
  return plotSettings(text, document).suppressMid;
}

/** 同名工程优先。ConvertPcbToAscii 的 _ASCII 副本只共享制片配置，不读取原始二进制。 */
export function projectPlotSettings(source: string) {
  if (!source) return { suppressMid: false, gridNm: 0 };
  const { dir, name } = path.parse(source);
  let base = name;
  const project = () => path.join(dir, base + ".PrjPcb");
  if (!fs.existsSync(project()) && /_ASCII$/i.test(name) && isAltiumAsciiPcbDoc(source)) {
    base = name.slice(0, -6);
  }
  if (!fs.existsSync(project())) return { suppressMid: false, gridNm: 0 };
  return plotSettings(fs.readFileSync(project(), "utf8"), base + ".PcbDoc");
}

export function projectSuppressMid(source: string): boolean {
  return projectPlotSettings(source).suppressMid;
}
