/** Placed 16.6 vias (AllegroNative16::pads via half). Shares PadReader with pins. */

import type { NativeIndex } from "./objects.js";
import type { PadReader } from "./padScan.js";
import { readVias17 } from "./viaScan17.js";
import { kViaMirrorSpan } from "./scanLimits.js";
import { AllegroImportError, type AllegroBoard, type AllegroVia } from "./types.js";
import { mirrorViaSpan } from "./viaMirror.js";

export function readVias(
  index: NativeIndex | null,
  board: AllegroBoard,
  reader: PadReader | null,
  data?: Buffer,
): AllegroVia[] {
  if (!board.segLayout16 && data) {
    return readVias17(board, data);
  }
  if (!index || !reader) return [];
  const viaRecs = index.records.get(0x33);
  const keys = viaRecs ? [...viaRecs.keys()].sort((a, b) => a - b) : [];
  const vias: AllegroVia[] = [];
  let definitionVias = 0;
  for (const key of keys) {
    const at = index.find(0x33, key);
    if (at < 0 || index.find(0x1c, index.word(at + 36)) < 0) continue;
    const branch = index.word(at + 12);
    if (index.find(0x2b, branch) >= 0) {
      definitionVias++;
      continue;
    }
    if (branch !== 0 && index.find(4, branch) < 0) {
      throw new AllegroImportError(`16.6 过孔网络引用缺失：key=${key} branch=${branch}`);
    }
    const via: AllegroVia = {
      sourceKey: key,
      xMm: board.units.rawToMm(index.word(at + 24) | 0),
      yMm: board.units.rawToMm(index.word(at + 28) | 0),
      sizeMm: 0.45,
      drillMm: 0.2,
      padKey: index.word(at + 36),
      stackName: "",
      netName: index.netName(branch),
      layerFromIndex: -1,
      layerToIndex: -1,
      layerGeometries: [],
    };
    let geom;
    try {
      geom = reader.read(via.padKey);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AllegroImportError(`16.6 过孔 padstack 无法解释：key=${via.padKey} ${message}`);
    }
    via.drillMm = geom.drillMm;
    via.sizeMm = Math.max(geom.xMm, geom.yMm);
    const stackAt = index.find(0x1c, via.padKey);
    via.stackName = stackAt < 0 ? "" : (index.names.get(index.word(stackAt + 12)) ?? "");
    for (const layer of geom.layers) {
      // Keep copper layers (with clearSize) plus tech mask/paste (−1…−4).
      via.layerGeometries.push(layer);
      if (layer.layerIndex < 0) continue;
      if (via.layerFromIndex < 0) via.layerFromIndex = layer.layerIndex;
      via.layerToIndex = layer.layerIndex;
    }
    // byte3 不是 subclass：bit 0x20 表示该实例按层叠对侧使用 padstack 跨度。
    if ((index.data[at + 3]! & kViaMirrorSpan) !== 0) {
      mirrorViaSpan(via, board.copperCount);
    }
    vias.push(via);
  }
  board.notes.push(`vias16: explicit placed=${vias.length} definition_only=${definitionVias}`);
  return vias;
}
