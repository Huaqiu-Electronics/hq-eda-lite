import path from "node:path";
import { Worker } from "node:worker_threads";
import render = require("gerber-to-svg/render");
import type { FilmSet } from "./files";

// 与 V5 GerberWindow::nextColor 保持同一循环色板。
const colors = ["#dc2828", "#28b450", "#3278dc", "#dcb428", "#28c8c8", "#c850c8", "#f08c28"];

/** 各层统一用毫米表示左下角和尺寸，SVG 内仍使用源文件坐标。 */
interface Bounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface FilmInfo extends Bounds {
  name: string;
  drill: boolean;
  /** Allegro 钻孔图例的文字与表格可在缩小时按一像素显示。 */
  drillLegend?: boolean;
  color: string;
  unit: "mm" | "in";
  format: string;
  notes: string[];
}

export interface Film extends FilmInfo {
  svg: string;
  negative?: boolean;
}

export interface GerberDocument {
  title: string;
  layers: Film[];
  active: number;
  skipped: string[];
}

// 负片在整组文件解析完成后再合成，正片及钻孔不需要二次渲染。
type Drawing = { svg: string } | { defs: string; artwork: string };
type PlotResult = Omit<FilmInfo, "name" | "color"> & Drawing | { error: string };
type PlottedFilm = FilmInfo & Drawing;

// NCLEGEND 与孔位符号同片时仍是说明图。若声明了铜层等制造数据，按实际笔宽绘制。
function isDrillLegend(data: Buffer) {
  const header = data.toString("latin1", 0, 8192).split("%", 1)[0];
  let legend = false;
  for (const [, layer] of header.matchAll(/^G0?4[ \t]+Layer:[ \t]*([^*\r\n]+)\*/gim)) {
    if (!/^(?:MANUFACTURING|BOARD GEOMETRY|DRAWING FORMAT)\//i.test(layer)) return false;
    if (/^MANUFACTURING\/(?:NCLEGEND|NCDRILL_LEGEND)(?:-|$)/i.test(layer.trim())) legend = true;
  }
  return legend;
}

/** IPNEG 反转整个图像平面。用整组图层的共同包围盒限定预览，显隐切换不会改变曝光范围。 */
function exposureBounds(films: PlottedFilm[]): Bounds {
  const x = Math.min(...films.map(f => f.x));
  const y = Math.min(...films.map(f => f.y));
  const w = Math.max(...films.map(f => f.x + f.w)) - x;
  const h = Math.max(...films.map(f => f.y + f.h)) - y;
  // 只有负片时留出可见的底色，避免单个矩形闪光恰好清空整个预览。
  const margin = films.some(f => "svg" in f && !f.drill) ? 0 : Math.min(w, h) * 0.05;
  return { x: x - margin, y: y - margin, w: w + margin * 2, h: h + margin * 2 };
}

/** 将合成后的正片当作黑色遮罩。白底保留层色，曝光处变透明，LPC 清出的孔恢复层色。 */
function renderFilm(film: PlottedFilm, bounds: Bounds): Film {
  if ("svg" in film) return film;
  const { defs, artwork, ...info } = film;
  // gerber-to-svg 按源单位的千分之一保存坐标。复用它的渲染器，只在最外层翻转一次 Y。
  const mmPerUnit = film.unit === "in" ? 25.4 : 1;
  const [x, y, w, h] = [bounds.x, bounds.y, bounds.w, bounds.h].map(v => v / mmPerUnit * 1000);
  const box = `x="${x}" y="${y}" width="${w}" height="${h}"`;
  const mask = `<mask id="film-ipneg" maskUnits="userSpaceOnUse" ${box}>` +
    `<rect ${box} fill="#fff"/><g fill="#000" stroke="#000">${artwork}</g></mask>`;
  const svg = render({
    viewBox: [x, y, w, h], width: w / 1000, height: h / 1000, units: film.unit,
    defs: [defs, mask], layer: [`<rect ${box} mask="url(#film-ipneg)"/>`],
  }, { color: film.color });
  return { ...info, ...bounds, negative: true, svg };
}

/** 逐层处理，避免整包同时展开。仅传当前文件，线程复用解析模块，不复用坐标或光圈状态。 */
function plot(worker: Worker, data: Buffer, drill: boolean, color: string) {
  return new Promise<PlotResult>((resolve, reject) => {
    const timer = setTimeout(() => fail(Error("解析 Gerber 图层超时")), 60_000);
    function clear() {
      clearTimeout(timer);
      worker.off("message", done);
      worker.off("error", fail);
    }
    function done(result: PlotResult) { clear(); resolve(result); }
    function fail(error: Error) { clear(); reject(error); }
    worker.once("error", fail).once("message", done);
    worker.postMessage({ data, drill, color });
  });
}

export async function plotGerber(set: FilmSet): Promise<GerberDocument> {
  let worker: Worker | undefined;
  const films: PlottedFilm[] = [];
  const skipped: string[] = [];
  let bytes = 0;
  try {
    for (const file of set.files) {
      const drill = /\.(?:drl|ncd|xln|nc|txt)$/i.test(file.name);
      const color = colors[films.length % colors.length];
      // 文件读取完成后再启动线程，确保加载解析器失败也能通过本次请求返回。
      const data = await file.read();
      worker ??= new Worker(path.join(__dirname, "plotWorker.js"), {
        resourceLimits: { maxOldGenerationSizeMb: 768 },
      });
      const result = await plot(worker, data, drill, color);
      if ("error" in result) {
        // 不能用相邻层的成功掩盖用户明确选中的坏文件。
        const reason = file.name + " — " + result.error;
        if (file.name === set.selected) throw Error(reason);
        skipped.push(reason);
        continue;
      }
      bytes += "svg" in result ? Buffer.byteLength(result.svg)
        : Buffer.byteLength(result.defs) + Buffer.byteLength(result.artwork);
      if (bytes > 192 * 1024 * 1024) throw Error("Gerber 预览数据过大，请减少图层");
      // 仅标记正片。保留原始 SVG，避免预览笔宽进入几何导出或清除蒙版。
      if ("svg" in result && !result.drill && isDrillLegend(data)) result.drillLegend = true;
      films.push({ name: file.name, color, ...result });
    }
  } finally {
    await worker?.terminate();
  }
  if (!films.length) throw Error("没有可预览的 Gerber 图层。 " + skipped.slice(0, 3).join(" / "));
  const bounds = exposureBounds(films);
  const layers = films.map(f => renderFilm(f, bounds));
  const active = Math.max(0, layers.findIndex(l => l.name === set.selected));
  return { title: set.title, layers, active, skipped };
}
