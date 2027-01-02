/** 17.x byte-scan vias (ScanTracks::scanVias). */

import { i32, u32 } from "./buf.js";
import { bottomDrillMask172, drillMaskLayers172, indexPadstackOffsets, indexPadstackRefs, readPadGeom17, resolvePadstackOffset } from "./padGeom17.js";
import { readFiguresForPad } from "./padFig17.js";
import { readThermalFigures } from "./thermalFigures16.js";
import { readStringTable } from "./strings.js";
import {
  kClassVia,
  kKeyMax,
  kTrackBranchOff,
  kTypeVia,
  kViaMirrorSpan,
  kViaSize,
  viaSubclassInRange,
} from "./scanLimits.js";
import { mirrorViaSpan } from "./viaMirror.js";
import { inBoard, makeBoardBox, makeViaLayout } from "./scanLayout.js";
import type { AllegroBoard, AllegroVia } from "./types.js";

export function readVias17(board: AllegroBoard, data: Buffer): AllegroVia[] {
  const box = makeBoardBox(board);
  const viaLay = makeViaLayout(false);
  const netByKey = new Map<number, string>();
  for (const net of board.nets) {
    if (net.key && net.name.trim()) netByKey.set(net.key, net.name.trim());
  }
  const netByBranch = new Map<number, string>();
  for (let i = 0; i + 64 <= data.length; i++) {
    if (data[i] !== 0x04) continue;
    // 与 scanBranches17 一致：BRANCH class/subclass 须为 0，滤幽灵键。
    if (data[i + 2] !== 0 || data[i + 3] !== 0) continue;
    const key = u32(data, i + 4);
    if (!key || netByBranch.has(key)) continue;
    const name = netByKey.get(u32(data, i + 12)) ?? netByKey.get(u32(data, i + 8)) ?? "";
    if (name) netByBranch.set(key, name);
  }

  const padOffByKey = indexPadstackOffsets(data);
  const padRefByKey = indexPadstackRefs(data);
  const figures = readFiguresForPad(data, new Set(), board.units, false);
  const strings = board.plotNegByLayer?.some(Boolean) ? readStringTable(data) : undefined;
  const thermals = strings ? readThermalFigures(data, board.units, strings.objectStart, 4) : undefined;

  const vias: AllegroVia[] = [];
  let definitionVias = 0;
  let unresolvedPads = 0;
  // 17.2 对象按四字节存放，不能从相邻两个键的中间拼出过孔。
  const step = board.magic === 0x140400 ? 4 : 1;
  for (let i = 0; i + kViaSize <= data.length; i += step) {
    // Native16 accepts via flags <= 2. 17.2 artwork includes flag==2 vias
    // (ScanTracks' flags==0 filter drops them; they are real copper flashes).
    if (data[i] !== kTypeVia || data[i + 1]! > 2) continue;
    if (data[i + 2] !== kClassVia) continue;
    const subclass = data[i + 3]!;
    // bit7=属性位：144/128/176 等仍是板级过孔（14 金标少闪 ~340×C0.559）。
    if (!viaSubclassInRange(subclass)) continue;
    // 与 ETCH 及 Native16 的 VIA 一致。+12 是直接父键，+8 只是同链下一项。
    const owner = u32(data, i + 12);
    if (owner && board.fpDefKeys.has(owner)) {
      definitionVias++;
      continue;
    }
    const key = u32(data, i + 4);
    const pad = u32(data, i + viaLay.padOff);
    const x = i32(data, i + viaLay.xOff);
    const y = i32(data, i + viaLay.yOff);
    if (key === 0 || key > kKeyMax || pad === 0 || pad > kKeyMax) continue;
    if (!inBoard(x, y, box)) continue;
    // 16.6 已要求 VIA 指向真实 0x1c。17.2 若栈键无法回指，不能用默认 0.45/0.2 造盘。
    const padOff = resolvePadstackOffset(data, pad, key, padOffByKey, padRefByKey);
    if (padOff === undefined) {
      unresolvedPads++;
      continue;
    }

    const via: AllegroVia = {
      sourceKey: key,
      xMm: board.units.rawToMm(x),
      yMm: board.units.rawToMm(y),
      sizeMm: 0.45,
      drillMm: 0.2,
      padKey: pad,
      stackName: "",
      netName: "",
      layerFromIndex: -1,
      layerToIndex: -1,
      layerGeometries: [],
    };
    if (strings) via.stackName = (strings.names.get(u32(data, padOff + 12)) ?? "").trim();
    const geom = readPadGeom17(data, padOff, board.units, board.copperCount, figures, thermals);
    if (geom) {
      via.sizeMm = Math.max(geom.xMm, geom.yMm);
      if (geom.drillMm > 0.01) via.drillMm = geom.drillMm;
      // 实例引用优先核验所属 VIA，直接定义不得被同号引用改变。
      const ref=padOffByKey.has(pad) ? -1 : padRefByKey.get(pad) ?? -1;
      const opening=bottomDrillMask172(data,board,ref,padOff,key);
      for (const layer of drillMaskLayers172(geom.layers,opening)) {
        via.layerGeometries.push(layer);
        if (layer.layerIndex < 0) continue;
        if (via.layerFromIndex < 0) via.layerFromIndex = layer.layerIndex;
        via.layerToIndex = layer.layerIndex;
      }
    }
    const linkOffs = [kTrackBranchOff, 24, 28, 32, 20, 16];
    for (const off of linkOffs) {
      const link = u32(data, i + off);
      via.netName = netByBranch.get(link) ?? netByKey.get(link) ?? "";
      if (via.netName) break;
    }
    if ((subclass & kViaMirrorSpan) !== 0) {
      mirrorViaSpan(via, board.copperCount);
    }
    vias.push(via);
  }
  board.notes.push(`vias17: explicit placed=${vias.length} definition_only=${definitionVias} unresolved_pad=${unresolvedPads}`);
  return vias;
}
