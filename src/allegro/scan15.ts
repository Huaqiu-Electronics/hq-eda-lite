/** Allegro 15 object reader. Record type is header byte 1 = v16 type << 2. */

import { i32, u32 } from "./buf.js";
import { emptyPt, type AllegroBoard, type AllegroGfx, type AllegroPad, type AllegroPoly, type AllegroPt, type AllegroSeg, type AllegroVia } from "./types.js";

type Rec = { type: number; at: number };

const FLAG = new Set([0, 4, 0x10, 0x14]);

function rawMm(board: AllegroBoard, raw: number): number {
  return board.units.rawToMm(raw);
}

function indexRecords(data: Buffer, start: number): Map<number, Rec[]> {
  const index = new Map<number, Rec[]>();
  for (let at = start; at + 8 <= data.length; at += 4) {
    if (!FLAG.has(data[at]!)) continue;
    const type = data[at + 1]!;
    const key = u32(data, at + 4);
    if (!key) continue;
    const list = index.get(key);
    if (list) list.push({ type, at });
    else index.set(key, [{ type, at }]);
  }
  return index;
}

function find(index: Map<number, Rec[]>, key: number, types: number[]): number {
  if (!key) return -1;
  const list = index.get(key);
  if (!list) return -1;
  const hit = list.find((r) => types.includes(r.type));
  return hit ? hit.at : -1;
}

function chainPoints(
  data: Buffer,
  index: Map<number, Rec[]>,
  board: AllegroBoard,
  first: number,
  owner: number,
): AllegroPt[] {
  const pts: AllegroPt[] = [];
  const seen = new Set<number>();
  let key = first;
  while (key && key !== owner && !seen.has(key)) {
    seen.add(key);
    const at = find(index, key, [0x54, 0x58, 0x5c, 0x04]);
    if (at < 0) break;
    const arc = data[at + 1] === 0x04;
    const pt = emptyPt();
    pt.xMm = rawMm(board, i32(data, at + (arc ? 0x20 : 0x20)));
    pt.yMm = rawMm(board, i32(data, at + (arc ? 0x24 : 0x24)));
    pt.widthMm = rawMm(board, u32(data, at + (arc ? 0x14 : 0x10)));
    if (!pts.length) {
      const start = emptyPt();
      start.xMm = rawMm(board, i32(data, at + 0x18));
      start.yMm = rawMm(board, i32(data, at + 0x1c));
      start.widthMm = pt.widthMm;
      pts.push(start);
    }
    if (arc) {
      const radius = Math.abs(rawMm(board, i32(data, at + 0x30)));
      const chord = Math.hypot(pt.xMm - (pts.at(-1)?.xMm ?? pt.xMm), pt.yMm - (pts.at(-1)?.yMm ?? pt.yMm));
      if (radius > 0 && radius < 1000 && (chord === 0 || radius < Math.max(chord * 20, 50))) {
        pt.isArc = true;
        pt.cxMm = rawMm(board, i32(data, at + 0x28));
        pt.cyMm = rawMm(board, i32(data, at + 0x2c));
        pt.radiusMm = radius;
        pt.clockwise = (data[at + 3]! & 0x40) !== 0;
      }
    }
    pts.push(pt);
    key = u32(data, at + 8);
  }
  return pts;
}

function readPadstacks(data: Buffer, start: number, names: Map<number, string>, board: AllegroBoard) {
  const stacks = new Map<number, { name: string; drillMm: number; sizeXMm: number; sizeYMm: number; figType: number }>();
  for (let at = start; at + 0xd0 <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 1] !== 0x70 || data[at + 2] || data[at + 3]) continue;
    const key = u32(data, at + 4);
    if (!key || stacks.has(key)) continue;
    const drillMm = rawMm(board, u32(data, at + 0x10));
    const copperShape = u32(data, at + 0xc4);
    let w = rawMm(board, u32(data, at + 0xc8));
    let h = rawMm(board, u32(data, at + 0xcc)) || w;
    let shape = copperShape;
    if (!(w > 0)) {
      shape = u32(data, at + 0x54);
      w = rawMm(board, u32(data, at + 0x58));
      h = rawMm(board, u32(data, at + 0x5c)) || w;
      // SMD slots store the mask-expanded copper; gold copper is 6 mil smaller.
      if (drillMm <= 0 && w > 0.2 && h > 0.2) {
        w -= 0.1524;
        h -= 0.1524;
      }
    }
    if (!(w > 0) || !(h > 0)) continue;
    const best = { sizeXMm: w, sizeYMm: h, figType: shape === 2 || Math.abs(w - h) < 1e-6 ? 2 : 6 };
    stacks.set(key, {
      name: names.get(u32(data, at + 0x0c)) ?? "",
      drillMm,
      ...best,
    });
  }
  return stacks;
}

function indexPinStacks(data: Buffer, start: number, stacks: Map<number, unknown>): Map<number, number> {
  const pins = new Map<number, number>();
  for (let at = start; at + 0x14 <= data.length; at += 4) {
    if (u32(data, at) !== 0) continue;
    const key = u32(data, at + 4);
    const stack = u32(data, at + 0x10);
    if (key && stacks.has(stack)) pins.set(key, stack);
  }
  return pins;
}

function padstackForPad(
  data: Buffer,
  pinStacks: Map<number, number>,
  stacks: ReturnType<typeof readPadstacks>,
  padAt: number,
) {
  const stack = pinStacks.get(u32(data, padAt + 0x1c));
  return stack ? stacks.get(stack) : undefined;
}

function netName(data: Buffer, index: Map<number, Rec[]>, names: Map<number, string>, assignKey: number): string {
  const assign = find(index, assignKey, [0x10]);
  if (assign < 0) return "";
  const net = find(index, u32(data, assign + 0x0c), [0x6c]) >= 0
    ? find(index, u32(data, assign + 0x0c), [0x6c])
    : find(index, u32(data, assign + 0x08), [0x6c]);
  if (net < 0) return "";
  return names.get(u32(data, net + 0x0c)) ?? "";
}

export function loadAllegro15(
  data: Buffer,
  objectStart: number,
  names: Map<number, string>,
  board: AllegroBoard,
): void {
  const index = indexRecords(data, objectStart);
  const stacks = readPadstacks(data, objectStart, names, board);
  const pinStacks = indexPinStacks(data, objectStart, stacks);
  const pads: AllegroPad[] = [];
  const segs: AllegroSeg[] = [];
  const vias: AllegroVia[] = [];
  const pours: AllegroPoly[] = [];
  const outlines: AllegroPoly[] = [];
  const gfx: AllegroGfx[] = [];

  for (let at = objectStart; at + 0x28 <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 1] !== 0xb4) continue;
    const inst = u32(data, at + 4);
    const onBottom = data[at + 2] === 1;
    let key = u32(data, at + 0x24);
    const seen = new Set<number>();
    while (key && key !== inst && !seen.has(key)) {
      seen.add(key);
      const padAt = find(index, key, [0xc8, 0xca]);
      if (padAt < 0) break;
      const x1 = i32(data, padAt + 0x38), y1 = i32(data, padAt + 0x3c);
      const x2 = i32(data, padAt + 0x40), y2 = i32(data, padAt + 0x44);
      const stack = padstackForPad(data, pinStacks, stacks, padAt);
      const sizeX = stack?.sizeXMm || Math.abs(rawMm(board, x2 - x1));
      const sizeY = stack?.sizeYMm || Math.abs(rawMm(board, y2 - y1));
      const drillMm = stack?.drillMm ?? 0;
      if (sizeX > 0 && sizeY > 0 && sizeX < 50 && sizeY < 50) {
        const figType = stack?.figType ?? (Math.abs(sizeX - sizeY) <= Math.max(sizeX, sizeY) * 0.05 ? 2 : 6);
        const layers = drillMm > 0.01
          ? [0, Math.max(0, board.copperCount - 1)]
          : [onBottom ? Math.max(0, board.copperCount - 1) : 0];
        pads.push({
          refdes: "",
          number: "",
          xMm: rawMm(board, (x1 + x2) / 2),
          yMm: rawMm(board, (y1 + y2) / 2),
          sizeXMm: sizeX,
          sizeYMm: sizeY,
          drillMm,
          figType,
          layerGeometries: [...new Set(layers)].map((layerIndex) => ({
            layerIndex, sizeXMm: sizeX, sizeYMm: sizeY, figType, outline: [],
          })),
          hasCopper: true,
          stackName: stack?.name ?? "",
          netName: "",
          sourcePinKey: key,
          sourceDefKey: inst,
          sourceInstKey: inst,
          boardLevel: true,
          isMechanical: false,
          angleDeg: 0,
          onBottom,
          ownerName: "",
        });
      }
      key = u32(data, padAt + 0x10);
    }
  }

  for (let at = objectStart; at + 0x30 <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 1] !== 0x14 || data[at + 2] !== 6) continue;
    const layer = data[at + 3]!;
    if (layer >= board.copperCount) continue;
    const owner = u32(data, at + 4);
    const net = netName(data, index, names, u32(data, at + 0x0c));
    let key = u32(data, at + 0x24);
    const seen = new Set<number>();
    while (key && key !== owner && !seen.has(key)) {
      seen.add(key);
      const sat = find(index, key, [0x54, 0x58, 0x5c, 0x04]);
      if (sat < 0) break;
      const arc = data[sat + 1] === 0x04;
      segs.push({
        x1Mm: rawMm(board, i32(data, sat + 0x18)),
        y1Mm: rawMm(board, i32(data, sat + 0x1c)),
        x2Mm: rawMm(board, i32(data, sat + 0x20)),
        y2Mm: rawMm(board, i32(data, sat + 0x24)),
        widthMm: rawMm(board, u32(data, sat + (arc ? 0x14 : 0x10))),
        layerIndex: layer,
        netName: net,
        isArc: arc,
        cxMm: arc ? rawMm(board, i32(data, sat + 0x28)) : 0,
        cyMm: arc ? rawMm(board, i32(data, sat + 0x2c)) : 0,
        radiusMm: arc ? Math.abs(rawMm(board, i32(data, sat + 0x30))) : 0,
        clockwise: arc && (data[sat + 3]! & 0x40) !== 0,
        sourceKey: key,
        sourcePathKey: owner,
      });
      key = u32(data, sat + 8);
    }
  }

  for (let at = objectStart; at + 0x44 <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 1] !== 0xcc || data[at + 2] !== 0x12) continue;
    const stack = stacks.get(u32(data, at + 0x20));
    const size = stack?.sizeXMm || Math.abs(rawMm(board, i32(data, at + 0x3c) - i32(data, at + 0x34)));
    if (!(size > 0)) continue;
    vias.push({
      sourceKey: u32(data, at + 4),
      xMm: rawMm(board, i32(data, at + 0x14)),
      yMm: rawMm(board, i32(data, at + 0x18)),
      sizeMm: size,
      drillMm: stack?.drillMm ?? 0,
      padKey: u32(data, at + 0x20),
      stackName: stack?.name ?? "",
      netName: netName(data, index, names, u32(data, at + 0x0c)),
      layerFromIndex: 0,
      layerToIndex: Math.max(0, board.copperCount - 1),
      layerGeometries: [],
    });
  }

  for (let at = objectStart; at + 0x30 <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 1] !== 0xa0 || data[at + 2] !== 6) continue;
    const layer = data[at + 3]!;
    if (layer >= board.copperCount) continue;
    const owner = u32(data, at + 4);
    const pts = chainPoints(data, index, board, u32(data, at + 0x1c), owner);
    if (pts.length < 3) continue;
    const holes: AllegroPt[][] = [];
    let voidKey = u32(data, at + 0x18);
    const seen = new Set<number>();
    while (voidKey && !seen.has(voidKey)) {
      seen.add(voidKey);
      const vat = find(index, voidKey, [0xd0]);
      if (vat < 0) break;
      const hole = chainPoints(data, index, board, u32(data, vat + 0x10), voidKey);
      if (hole.length >= 3) holes.push(hole);
      voidKey = u32(data, vat + 8);
    }
    pours.push({ layerIndex: layer, netName: "", pts, holes, sourceKey: owner });
  }

  const outlineFirst: { pts: AllegroPt[]; width: number }[] = [];
  for (let at = objectStart; at + 0x1c <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 1] !== 0x50 || data[at + 2] !== 1) continue;
    const sub = data[at + 3]!;
    const owner = u32(data, at + 4);
    const pts = chainPoints(data, index, board, u32(data, at + 0x10), owner);
    if (pts.length < 2) continue;
    if (sub === 0xfd || sub === 0xea) {
      outlineFirst.push({ pts, width: pts[0]?.widthMm ?? 0 });
      continue;
    }
    if (sub === 0xf1 || sub === 0xf0) {
      gfx.push({
        layerIndex: 0,
        pts,
        use: "silk",
        onBottom: sub === 0xf0,
        widthMm: pts[1]?.widthMm || 0.15,
        closed: false,
      });
    }
  }
  if (outlineFirst.length) {
    const best = outlineFirst.sort((a, b) => b.pts.length - a.pts.length)[0]!;
    outlines.push({ layerIndex: 0, netName: "", pts: best.pts, holes: [], lineWidthMm: best.width });
  }

  for (let at = objectStart; at + 0x1c <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 1] !== 0x50 || data[at + 2] !== 9) continue;
    const sub = data[at + 3]!;
    if (sub !== 0xf7 && sub !== 0xf6 && sub !== 0xfd && sub !== 0xfc) continue;
    const owner = u32(data, at + 4);
    const pts = chainPoints(data, index, board, u32(data, at + 0x10), owner);
    if (pts.length < 2) continue;
    gfx.push({
      layerIndex: 0,
      pts,
      use: "silk",
      onBottom: sub === 0xf6 || sub === 0xfc,
      widthMm: pts[1]?.widthMm || 0.15,
      closed: false,
    });
  }

  board.pads = pads;
  board.segs = segs;
  board.vias = vias;
  board.pours = pours;
  board.outlines = outlines;
  board.gfx = gfx;
  board.notes.push(
    `allegro15: pads=${pads.length} segs=${segs.length} vias=${vias.length} pours=${pours.length} outlines=${outlines.length} gfx=${gfx.length}`,
  );
}
