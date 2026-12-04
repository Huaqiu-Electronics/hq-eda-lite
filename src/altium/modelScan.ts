/** Models OLE streams (mirrors AltiumModelScan.cpp). */

import type { AltiumModel } from "./types.js";
import type { AltiumCfb } from "./cfb.js";
import { parseProps, rd32 } from "./util.js";

function auToMm(au: number): number {
  return (au / 10000.0) * 0.0254;
}

function normModelId(raw: string): string {
  let id = raw.trim();
  if (id.startsWith("{") && id.endsWith("}")) id = id.slice(1, -1);
  return id.toUpperCase();
}

export function parseAltiumModels(cfb: AltiumCfb, models: AltiumModel[], notes: string[] | null): void {
  models.length = 0;
  const data = cfb.stream("Models/Data");
  if (!data.length) {
    if (notes) notes.push("3D：无 Models/Data，跳过嵌入 STEP。");
    return;
  }
  let pos = 0;
  let index = 0;
  let withPayload = 0;
  while (pos + 4 <= data.length) {
    const len = rd32(data, pos);
    if (len === 0 || pos + 4 + len > data.length) break;
    const body = data.subarray(pos + 4, pos + 4 + len);
    pos += 4 + len;
    const nul = body.indexOf(0);
    const text = body.toString("latin1", 0, nul >= 0 ? nul : body.length);
    const props = parseProps(text);
    const model: AltiumModel = {
      id: normModelId(props.get("ID") ?? ""),
      name: (props.get("NAME") ?? "").trim(),
      rotXDeg: Number.parseFloat(props.get("ROTX") ?? "0"),
      rotYDeg: Number.parseFloat(props.get("ROTY") ?? "0"),
      rotZDeg: Number.parseFloat(props.get("ROTZ") ?? "0"),
      dzMm: auToMm(Number.parseFloat(props.get("DZ") ?? "0")),
      checksum: Number.parseInt(props.get("CHECKSUM") ?? "0", 10) >>> 0,
      streamIndex: index,
      zlibStep: Buffer.alloc(0),
    };
    const zlib = cfb.stream(`Models/${index}`);
    if (zlib.length > 0 && zlib[0] === 0x78) {
      model.zlibStep = zlib;
      withPayload++;
    }
    if (model.id || model.name) models.push(model);
    index++;
  }
  if (notes) notes.push(`3D：解析 Models ${models.length} 条（含压缩 STEP ${withPayload}）。`);
}