/** Dimensions6 (mirrors AltiumDimScan.cpp). */

import { appendCenterDimension, appendCopperDimension } from "./copperDimension.js";
import type { AltiumBoard, AltiumDim } from "./types.js";
import { altiumLayerFromName } from "./primScan.js";
import { parseLenMm, parseProps, rd32 } from "./util.js";

export function parseAltiumDims(data: Buffer, dims: AltiumDim[], notes: string[] | null, board?: AltiumBoard): void {
  if (!data.length) return;
  let pos = 0;
  let skipped = 0;
  while (pos + 6 <= data.length) {
    pos += 2;
    if (pos + 4 > data.length) break;
    const len = rd32(data, pos);
    pos += 4;
    if (len === 0 || pos + len > data.length) break;
    let payload = data.subarray(pos, pos + len);
    pos += len;
    const z = payload.indexOf(0);
    if (z >= 0) payload = payload.subarray(0, z);
    const props = parseProps(payload.toString("latin1"));
    if (props.size === 0) {
      skipped++;
      continue;
    }
    // 铜片标注投影到实体线和普通文字，不能再同时写一条参考点连线。
    if (board && appendCopperDimension(board, props)) continue;
    // 中心标注只有一个参考点，必须在线性标注的双端点检查之前转换。
    if (board && appendCenterDimension(board, props)) continue;
    const kind = Number.parseInt(props.get("DIMENSIONKIND") ?? "1", 10);
    if (kind !== 1 && kind !== 9) {
      skipped++;
      continue;
    }
    const refs = Number.parseInt(props.get("REFERENCES_COUNT") ?? "0", 10);
    if (refs < 2) {
      skipped++;
      continue;
    }
    let altiumLayer = altiumLayerFromName(props.get("LAYER") ?? "");
    if (altiumLayer <= 0) altiumLayer = altiumLayerFromName(props.get("LAYER_V7") ?? "");
    if (altiumLayer <= 0) altiumLayer = 72;
    const dim: AltiumDim = {
      kind,
      altiumLayer,
      ref0XMm: parseLenMm(props.get("REFERENCE0POINTX") ?? ""),
      ref0YMm: parseLenMm(props.get("REFERENCE0POINTY") ?? ""),
      ref1XMm: parseLenMm(props.get("REFERENCE1POINTX") ?? ""),
      ref1YMm: parseLenMm(props.get("REFERENCE1POINTY") ?? ""),
      textXMm: parseLenMm(props.get("TEXT1X") ?? ""),
      textYMm: parseLenMm(props.get("TEXT1Y") ?? ""),
      heightMm: 1,
      lineWidthMm: 0.25,
      prefix: props.get("TEXTPREFIX") ?? "",
      suffix: props.get("TEXTSUFFIX") ?? "",
      label: "",
    };
    if (Math.abs(dim.textXMm) < 1e-12 && Math.abs(dim.textYMm) < 1e-12) {
      dim.textXMm = 0.5 * (dim.ref0XMm + dim.ref1XMm);
      dim.textYMm = 0.5 * (dim.ref0YMm + dim.ref1YMm);
    }
    dim.heightMm = parseLenMm(props.get("TEXTHEIGHT") ?? "");
    if (dim.heightMm <= 0) dim.heightMm = 1;
    dim.lineWidthMm = parseLenMm(props.get("LINEWIDTH") ?? "");
    if (dim.lineWidthMm <= 0) dim.lineWidthMm = 0.25;
    const dx = dim.ref1XMm - dim.ref0XMm;
    const dy = dim.ref1YMm - dim.ref0YMm;
    const dist = Math.sqrt(dx * dx + dy * dy);
    dim.label = dim.prefix + dist.toFixed(2) + dim.suffix;
    dims.push(dim);
  }
  if (skipped > 0 && notes) notes.push(`Dimensions6 跳过 ${skipped} 条。`);
}