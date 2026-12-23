/**
 * 16.6 padstacks, FIG_SHAPE rings, and placed pin instances
 * (AllegroPad16 + AllegroPadFig + AllegroNative16::pin/pads).
 */

import { readFigures } from "./padFigures16.js";
import { readThermalFigures } from "./thermalFigures16.js";
import { DEG, type NativeIndex } from "./objects.js";
import {
  AllegroImportError,
  emptyPt,
  type AllegroBoard,
  type AllegroPad,
  type AllegroPadGeom,
  type AllegroPadLayer,
  type AllegroPt,
} from "./types.js";
import type { AllegroUnits } from "./units.js";

function emptyGeom(): AllegroPadGeom {
  return {
    xMm: 0,
    yMm: 0,
    drillMm: 0,
    figType: 0,
    hasCopper: false,
    layers: [],
    keepUnusedInternal: false,
  };
}

/** Build a local FIG ring for regular pad primitives shifted by (dx,dy). */
function regularOutline(
  figType: number,
  sizeXMm: number,
  sizeYMm: number,
  dx: number,
  dy: number,
): AllegroPt[] {
  const hx = sizeXMm * 0.5;
  const hy = sizeYMm * 0.5;
  const pt = (x: number, y: number): AllegroPt => {
    const p = emptyPt();
    p.xMm = x;
    p.yMm = y;
    return p;
  };
  const arcTo = (x: number, y: number, cx: number, cy: number, radiusMm: number): AllegroPt => {
    const p = pt(x, y);
    p.isArc = true;
    p.cxMm = cx;
    p.cyMm = cy;
    p.radiusMm = radiusMm;
    p.clockwise = false;
    return p;
  };
  // 对齐 V5 writeShiftedRing：圆/等轴长圆用四段四分弧，禁止 16 边折线。
  if (figType === 2 || (figType === 11 && Math.abs(hx - hy) < 1e-4)) {
    const r = hx;
    return [
      arcTo(dx + r, dy, dx, dy, r),
      arcTo(dx, dy + r, dx, dy, r),
      arcTo(dx - r, dy, dx, dy, r),
      arcTo(dx, dy - r, dx, dy, r),
    ];
  }
  // type=11 长圆：直边 + 两端半圆。type=6 是 FIG_RECTANGLE，走下方矩形。
  if (figType === 11) {
    const radius = Math.min(hx, hy);
    const half = Math.max(hx, hy) - radius;
    const ring: AllegroPt[] = [
      arcTo(-half, -radius, -half, 0, radius),
      pt(half, -radius),
      arcTo(half, radius, half, 0, radius),
      pt(-half, radius),
    ];
    for (const point of ring) {
      if (hy > hx) {
        const x = point.xMm;
        const y = point.yMm;
        const cx = point.cxMm;
        const cy = point.cyMm;
        point.xMm = -y;
        point.yMm = x;
        point.cxMm = -cy;
        point.cyMm = cx;
      }
      point.xMm += dx;
      point.yMm += dy;
      point.cxMm += dx;
      point.cyMm += dy;
    }
    return ring;
  }
  // Rectangle / square / type=6
  return [
    pt(dx - hx, dy - hy),
    pt(dx + hx, dy - hy),
    pt(dx + hx, dy + hy),
    pt(dx - hx, dy + hy),
  ];
}

export interface PadReader {
  read(stackKey: number): AllegroPadGeom;
}

export function createPadReader(index: NativeIndex, units: AllegroUnits): PadReader {
  const offsets: number[] = [];
  const stacks = index.records.get(0x1c);
  if (stacks) {
    for (const key of stacks.keys()) {
      const at = index.find(0x1c, key);
      if (at >= 0) offsets.push(at);
    }
  }
  // Native16 fixed tech slots before copper floor (docs §9.6): SM/PM at 0/4/5/6.
  const kTechSlotToRole: ReadonlyArray<[number, number]> = [
    [0, -1], // Soldermask_Top
    [4, -2], // Soldermask_Bottom
    [5, -3], // Pastemask_Top
    [6, -4], // Pastemask_Bottom
  ];
  /**
   * Native16 槽表布局由文件 magic 决定，禁止按 Regular/AntiPad 尺寸关系打分。
   * 16.2/16.3（0x1302/0x130c）：表基址 +0x70，regular 从槽 11 起。
   * 16.5/16.6（0x1310/0x1315）：表基址 +0x74，regular 从槽 12 起。
   */
  function padTableLayout(): { base: number; copperStart: number } {
    const magic = index.word(0) & 0xffffff00;
    if (magic === 0x00130200 || magic === 0x00130c00) {
      return { base: 0x70, copperStart: 11 };
    }
    return { base: 0x74, copperStart: 12 };
  }

  const figKeys = new Set<number>();
  for (const at of offsets) {
    const count = index.word(at + 48) >>> 16;
    if (count < 1 || count > 256) continue;
    const { base, copperStart } = padTableLayout();
    for (let layer = 0; layer < count; layer++) {
      const slotAt = at + base + (copperStart + layer * 3) * 28;
      if (index.word(slotAt) === 22 && index.word(slotAt + 20)) {
        figKeys.add(index.word(slotAt + 20));
      }
    }
    for (const [slotIndex] of kTechSlotToRole) {
      const slotAt = at + base + slotIndex * 28;
      if (index.word(slotAt) === 22 && index.word(slotAt + 20)) {
        figKeys.add(index.word(slotAt + 20));
      }
    }
  }
  const figures = readFigures(index.data, figKeys, units);
  const thermals = readThermalFigures(index.data, units, index.objectStart);
  const cache = new Map<number, AllegroPadGeom>();

  function slot(at: number, layer: AllegroPadLayer): void {
    const type = index.word(at) & 255;
    if (type === 0) return;
    layer.figType = type;
    layer.sourceFigType = type;
    layer.sizeXMm = units.rawToMm(index.word(at + 4) | 0);
    layer.sizeYMm = units.rawToMm(index.word(at + 8) | 0);
    const dx = units.rawToMm(index.word(at + 12) | 0);
    const dy = units.rawToMm(index.word(at + 16) | 0);
    if (type === 22) {
      const outline = (figures.get(index.word(at + 20)) ?? []).map((point) => ({ ...point }));
      // FIG 局部坐标与金标 MACRO 同向，槽 dx/dy 直接加到轮廓。
      for (const point of outline) {
        point.xMm += dx;
        point.yMm += dy;
        if (point.isArc) {
          point.cxMm += dx;
          point.cyMm += dy;
        }
      }
      layer.outline = outline;
      if (outline.length >= 3) return;
    } else if (
      (type === 2 || type === 3 || type === 5 || type === 6 || type === 11 || type === 12) &&
      layer.sizeXMm > 0 &&
      layer.sizeYMm > 0
    ) {
      if (type === 12) layer.figType = 11;
      else if (type === 3) {
        layer.figType = Math.abs(layer.sizeXMm - layer.sizeYMm) < 1e-4 ? 2 : 5;
      }
      // 金标对偏置圆/长圆/矩形仍闪原生光圈；偏移写入 pad_geometry，不烘焙轮廓。
      layer.offsetXMm = dx;
      layer.offsetYMm = dy;
      return;
    }
    // Empty-size / unknown type (pre-16.6 padstack layouts often misalign as
    // type 56/76/80/…): vacant slot — keep converting the rest of the board.
    // Must clear sizes too (match AllegroPad16 soft-skip); leftover DBU→mm from
    // misaligned words becomes board-scale rect flashes (e.g. 19 BOTTOM ~46m).
    layer.figType = 0;
    layer.sizeXMm = 0;
    layer.sizeYMm = 0;
    layer.outline = [];
    return;
  }

  /** Tech openings may be ~0.025 mm; skip quietly when empty or unreadable. */
  function tryTechSlot(at: number, layerIndex: number): AllegroPadLayer | null {
    const type = index.word(at) & 255;
    if (type === 0) return null;
    const sizeXMm = units.rawToMm(Math.abs(index.word(at + 4) | 0));
    const sizeYMm = units.rawToMm(Math.abs(index.word(at + 8) | 0));
    const dx = units.rawToMm(index.word(at + 12) | 0);
    const dy = units.rawToMm(index.word(at + 16) | 0);
    const layer: AllegroPadLayer = {
      layerIndex,
      sizeXMm,
      sizeYMm,
      figType: type,
      sourceFigType: type,
      outline: [],
    };
    if (type === 22) {
      const outline = (figures.get(index.word(at + 20)) ?? []).map((point) => ({ ...point }));
      const dx = units.rawToMm(index.word(at + 12) | 0);
      const dy = units.rawToMm(index.word(at + 16) | 0);
      // 与铜 FIG 相同：局部坐标与金标 MACRO 同向，槽 dx/dy 直接写入。
      for (const point of outline) {
        point.xMm += dx;
        point.yMm += dy;
        if (point.isArc) {
          point.cxMm += dx;
          point.cyMm += dy;
        }
      }
      layer.outline = outline;
      if (outline.length < 3) return null;
      return layer;
    }
    if (
      !(type === 2 || type === 3 || type === 5 || type === 6 || type === 11 || type === 12) ||
      sizeXMm < 0.001 ||
      sizeYMm < 0.001
    ) {
      return null;
    }
    if (type === 12) layer.figType = 11;
    else if (type === 3) {
      layer.figType = Math.abs(sizeXMm - sizeYMm) < 1e-4 ? 2 : 5;
    }
    // 工艺槽局部偏移与铜槽同一规则：写入 offset，金标仍闪原生光圈。
    layer.offsetXMm = dx;
    layer.offsetYMm = dy;
    return layer;
  }

  function readAt(at: number): AllegroPadGeom {
    const count = index.word(at + 48) >>> 16;
    const { base, copperStart } = padTableLayout();
    const end = at + base + (copperStart - 2 + count * 3) * 28 - 4;
    if (at < 0 || count < 1 || count > 256 || end > index.data.length) {
      return emptyGeom();
    }
    // PADSTACK head 高字节 = 绝对起始铜层（VIA8C16_L7_TO_L10→6；L3_L10→2）。
    // 槽表仅存 count 层相对几何；禁把盲孔/底侧栈重映射成 0…n−1（TOP 过闪共性）。
    const startLayer = index.word(at) >>> 24;
    const result = emptyGeom();
    result.drillMm = units.rawToMm(index.word(at + 16) | 0);
    // 16.x padstack +43：1=不抑制未连接内层盘，2=允许抑制。与 30 金标 unused 闪盘逐栈对齐。
    result.keepUnusedInternal = at + 43 < index.data.length && index.data[at + 43] === 1;
    for (let layerIndex = 0; layerIndex < count; layerIndex++) {
      const absLayer = startLayer + layerIndex;
      const layer: AllegroPadLayer = {
        layerIndex: absLayer,
        sizeXMm: 0,
        sizeYMm: 0,
        figType: 0,
        outline: [],
      };
      const baseOff = copperStart + layerIndex * 3;
      slot(at + base + baseOff * 28, layer);
      // Native16 导体三槽依次为 AntiPad、Thermal、Regular。
      // 末层 Regular +24 已是下一条记录，不能再向后读取避让或热槽。
      const clearProbe: AllegroPadLayer = {
        layerIndex: absLayer,
        sizeXMm: 0,
        sizeYMm: 0,
        figType: 0,
        outline: [],
      };
      slot(at + base + (baseOff - 2) * 28, clearProbe);
      // 负片上的避让由独立源槽定义，可以小于普通焊盘。
      if (clearProbe.figType === 2 || clearProbe.figType === 11) {
        layer.antipad = { fig: clearProbe.figType, w: clearProbe.sizeXMm, h: clearProbe.sizeYMm,
          x: clearProbe.offsetXMm ?? 0, y: clearProbe.offsetYMm ?? 0 };
      }
      if (
        clearProbe.figType !== 0 &&
        clearProbe.sizeXMm > 0.05 &&
        clearProbe.sizeXMm < 20 &&
        clearProbe.sizeYMm > 0.05 &&
        clearProbe.sizeYMm < 20 &&
        Math.max(clearProbe.sizeXMm, clearProbe.sizeYMm) >=
          Math.max(layer.sizeXMm, layer.sizeYMm) - 1e-6
      ) {
        layer.clearSizeXMm = clearProbe.sizeXMm;
        layer.clearSizeYMm = clearProbe.sizeYMm;
      }
      // 热符号名键在类型字前 4 字节，几何引用在其后 20 字节。
      const thermAt = at + base + (baseOff - 1) * 28;
      const thermType = index.word(thermAt) & 255;
      const tx = units.rawToMm(index.word(thermAt + 4) | 0);
      const ty = units.rawToMm(index.word(thermAt + 8) | 0);
      if (thermType && tx > 0 && ty > 0) {
        layer.thermalSizeXMm = tx;
        layer.thermalSizeYMm = ty;
        if (thermType === 23) {
          const key = index.word(thermAt + 20);
          const rings = thermals(key, index.word(thermAt - 4));
          // 普通槽类型前的名称键与热槽及 FDEF 三者相同，仍须核实制片声明。
          const name = index.word(thermAt + 24);
          if (rings && name && name === index.word(thermAt - 4)) layer.regularFlashName = index.names.get(name);
          if (rings) layer.thermal = {
            key, rings, x: units.rawToMm(index.word(thermAt + 12) | 0),
            y: units.rawToMm(index.word(thermAt + 16) | 0),
          };
        }
      }
      const hasRegular = layer.figType !== 0;
      const hasClear =
        (layer.clearSizeXMm ?? 0) > 0.05 && (layer.clearSizeYMm ?? 0) > 0.05;
      const hasThermal =
        (layer.thermalSizeXMm ?? 0) > 0.01 && (layer.thermalSizeYMm ?? 0) > 0.01;
      if (!hasRegular && !hasClear && !hasThermal) continue;
      if (!result.hasCopper && hasRegular) {
        result.xMm = layer.sizeXMm;
        result.yMm = layer.sizeYMm;
        result.figType = layer.figType;
      }
      if (hasRegular || hasClear || hasThermal) result.hasCopper = true;
      result.layers.push(layer);
    }
    for (const [slotIndex, role] of kTechSlotToRole) {
      const tech = tryTechSlot(at + base + slotIndex * 28, role);
      if (tech) result.layers.push(tech);
    }
    // Pre-16.6 / misaligned stacks may yield no readable copper — empty geom,
    // caller still places the pin (drill/copper may come from other layers later).
    return result;
  }

  return {
    read(stackKey: number): AllegroPadGeom {
      const hit = cache.get(stackKey);
      if (hit) return hit;
      const at = index.find(0x1c, stackKey);
      if (at < 0) return emptyGeom();
      const geom = readAt(at);
      cache.set(stackKey, geom);
      return geom;
    },
  };
}

function blankPad(): AllegroPad {
  return {
    refdes: "",
    number: "",
    xMm: 0,
    yMm: 0,
    sizeXMm: 0,
    sizeYMm: 0,
    drillMm: 0,
    figType: 0,
    layerGeometries: [],
    hasCopper: true,
    keepUnusedInternal: false,
    stackName: "",
    netName: "",
    sourcePinKey: 0,
    sourceDefKey: 0,
    sourceInstKey: 0,
    boardLevel: false,
    isMechanical: false,
    angleDeg: 0,
    onBottom: false,
    ownerName: "",
  };
}

function readPin(
  index: NativeIndex,
  at: number,
  place: number,
  board: AllegroBoard,
): AllegroPad {
  const def = index.find(0x0d, index.word(at + 32));
  const stack = def < 0 ? -1 : index.find(0x1c, index.word(def + 24));
  if (def < 0 || stack < 0) {
    throw new AllegroImportError(
      `16.6 引脚引用缺失或歧义：instance=${index.word(at + 4)} pin=${index.word(at + 32)}`,
    );
  }
  const branch = index.word(at + 12);
  // Missing/ambiguous BRANCH→NET is soft: pin still places; net name may be empty.
  const pad = blankPad();
  pad.sourcePinKey = index.word(def + 4);
  pad.sourceInstKey = index.word(place + 4);
  pad.sourceDefKey = index.owners.get(pad.sourceInstKey) ?? 0;
  pad.number = index.names.get(index.word(def + 8)) ?? "";
  pad.xMm = board.units.rawToMm(index.word(def + 16) | 0);
  pad.yMm = board.units.rawToMm(index.word(def + 20) | 0);
  pad.angleDeg = (index.word(def + 36) | 0) / 1000;
  pad.stackName = index.names.get(index.word(stack + 12)) ?? "";
  pad.netName = index.netName(branch);
  const comp = index.find(7, index.word(place + 12));
  if (comp >= 0 && index.word(comp + 12) === pad.sourceInstKey) {
    pad.refdes = index.names.get(index.word(comp + 20)) ?? "";
  }
  pad.boardLevel = !pad.refdes;
  pad.isMechanical = !pad.number;
  if (pad.boardLevel) {
    const mirror = (index.word(place) >>> 16) === 1;
    const angle = (index.word(place + 24) | 0) / 1000;
    const rad = angle * DEG;
    const x = mirror ? -pad.xMm : pad.xMm;
    const y = pad.yMm;
    pad.xMm =
      board.units.rawToMm(index.word(place + 28) | 0) + x * Math.cos(rad) - y * Math.sin(rad);
    pad.yMm =
      board.units.rawToMm(index.word(place + 32) | 0) + x * Math.sin(rad) + y * Math.cos(rad);
    pad.angleDeg = angle + (mirror ? -pad.angleDeg : pad.angleDeg);
    pad.onBottom = mirror;
    const defAt = index.find(0x2b, pad.sourceDefKey);
    pad.ownerName = defAt < 0 ? "" : (index.names.get(index.word(defAt + 8)) ?? "");
  }
  return pad;
}

function pasteSquare(dx: number, dy: number, half: number): AllegroPadLayer {
  const outline: AllegroPt[] = [];
  for (const [x, y] of [
    [dx - half, dy - half],
    [dx + half, dy - half],
    [dx + half, dy + half],
    [dx - half, dy + half],
    [dx - half, dy - half],
  ] as const) {
    const pt = emptyPt();
    pt.xMm = x;
    pt.yMm = y;
    outline.push(pt);
  }
  return {
    layerIndex: -3,
    sizeXMm: half * 2,
    sizeYMm: half * 2,
    figType: 22,
    outline,
    syntheticPaste: true,
  };
}

/**
 * Cadence named multi-flash paste when tech slot is empty:
 * - `S315P4S130` → 3.15 pad, 2×2 of 1.30
 * - `R40_120P2S40` → 0.40×1.20 pad, 2 of 0.40 along long axis
 */
function expandNamedPasteArray(layers: AllegroPadLayer[], stackName: string): AllegroPadLayer[] {
  if (layers.some((l) => l.layerIndex === -3 || l.layerIndex === -4)) return layers;
  const name = stackName.trim();
  const sq = /^S(\d+)P(\d+)S(\d+)$/i.exec(name);
  const rect = /^R(\d+)_(\d+)P(\d+)S(\d+)$/i.exec(name);
  const out = layers.slice();
  if (sq) {
    const pasteCount = Number(sq[2]);
    const pasteMm = Number(sq[3]) / 100;
    const padMm = Number(sq[1]) / 100;
    if (pasteCount !== 4 || !(pasteMm > 0.05 && padMm > 2 * pasteMm)) return layers;
    // 2×2：开窗间距约 0.3 mm（样板 03 金标中心距 1.6 = 1.3+0.3）。
    const between = Math.min(0.3, Math.max(0.05, padMm - 2 * pasteMm));
    const off = pasteMm / 2 + between / 2;
    const half = pasteMm / 2;
    for (const [dx, dy] of [
      [-off, -off],
      [-off, off],
      [off, off],
      [off, -off],
    ] as const) {
      out.push(pasteSquare(dx, dy, half));
    }
    return out;
  }
  if (rect) {
    const pasteCount = Number(rect[3]);
    const pasteMm = Number(rect[4]) / 100;
    const padW = Number(rect[1]) / 100;
    const padH = Number(rect[2]) / 100;
    if (pasteCount !== 2 || !(pasteMm > 0.05)) return layers;
    const alongY = padH >= padW;
    const span = alongY ? padH : padW;
    if (!(span > 2 * pasteMm)) return layers;
    const between = Math.max(0.05, span - 2 * pasteMm);
    const off = pasteMm / 2 + between / 2;
    const half = pasteMm / 2;
    const offsets = alongY
      ? ([
          [0, -off],
          [0, off],
        ] as const)
      : ([
          [-off, 0],
          [off, 0],
        ] as const);
    for (const [dx, dy] of offsets) out.push(pasteSquare(dx, dy, half));
    return out;
  }
  // 样板 03：U554_* 等热焊盘铜 FIG22 有、钢网槽空 → 克隆到 Paste_Top。
  // 金标膏略小于铜（XOR 曾 file2 多 ~3.4/盘）→ 轮廓相对质心缩到 ~85%。
  const cu = layers.find(
    (l) => l.layerIndex >= 0 && l.figType === 22 && (l.outline?.length ?? 0) >= 3,
  );
  if (cu) {
    let cx = 0;
    let cy = 0;
    for (const p of cu.outline) {
      cx += p.xMm;
      cy += p.yMm;
    }
    cx /= cu.outline.length;
    cy /= cu.outline.length;
    const scale = 0.85;
    const outline = cu.outline.map((p) => {
      const q = emptyPt();
      q.xMm = cx + (p.xMm - cx) * scale;
      q.yMm = cy + (p.yMm - cy) * scale;
      return q;
    });
    out.push({
      layerIndex: -3,
      sizeXMm: cu.sizeXMm * scale,
      sizeYMm: cu.sizeYMm * scale,
      figType: 22,
      outline,
      syntheticPaste: true,
    });
    return out;
  }
  return layers;
}

export function readPins(index: NativeIndex, board: AllegroBoard, reader: PadReader): AllegroPad[] {
  const result: AllegroPad[] = [];
  let openChains = 0;
  const keys = [...index.owners.keys()].sort((a, b) => a - b);
  for (const key of keys) {
    const place = index.find(0x2d, key);
    if (place < 0) continue;
    let current = index.word(place + 40);
    const seen = new Set<number>();
    while (current !== 0 && current !== key && !seen.has(current)) {
      const at = index.find(0x32, current);
      if (at < 0 || index.word(at + 24) !== key) break;
      seen.add(current);
      const pad = readPin(index, at, place, board);
      const defAt = index.find(0x0d, index.word(at + 32));
      const stackKey = defAt >= 0 ? index.word(defAt + 24) : 0;
      const geom = reader.read(stackKey);
      pad.sizeXMm = geom.xMm;
      pad.sizeYMm = geom.yMm;
      pad.drillMm = geom.drillMm;
      pad.figType = geom.figType;
      pad.hasCopper = geom.hasCopper;
      pad.keepUnusedInternal = !!geom.keepUnusedInternal;
      pad.layerGeometries = expandNamedPasteArray(geom.layers, pad.stackName);
      result.push(pad);
      current = index.word(at + 20);
    }
    if (current !== 0 && current !== key) openChains++;
  }
  board.notes.push(
    `pads16: explicit pins=${result.length}` +
      (openChains ? ` soft_skip open_chains=${openChains}` : ""),
  );
  return result;
}
