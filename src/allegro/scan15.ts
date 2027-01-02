/** Allegro 14.2/15 object reader. Record type is header byte 1 = v16 type << 2. */

import { isLayout142 } from "./layout25.js";
import { i32, u32 } from "./buf.js";
import { emptyPt, type AllegroBoard, type AllegroGfx, type AllegroPad, type AllegroPadLayer, type AllegroPoly, type AllegroPt, type AllegroSeg, type AllegroVia } from "./types.js";

type Rec = { type: number; at: number };

const FLAG = new Set([0, 4, 0x10, 0x14]);

function rawMm(board: AllegroBoard, raw: number): number {
  return board.units.rawToMm(raw);
}

/** 类型字节左移两位的记录允许同键候选，不能用最后一个位置覆盖之前的实体。 */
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

function find(index: Map<number, Rec[]>, key: number, types: number[], valid?: (at: number) => boolean): number {
  if (!key) return -1;
  const list = index.get(key);
  if (!list) return -1;
  // 指针值也会落在字符串和坐标内。按调用者提供的条件检查所有同键候选。
  const hit = list.find((r) => types.includes(r.type) && (!valid || valid(r.at)));
  return hit ? hit.at : -1;
}

/** 旧布局的段键可在其他对象的字段中出现，按反向引用和完整记录长度消歧。 */
function segmentAt(data: Buffer, index: Map<number, Rec[]>, key: number, owner: number): number {
  if (!owner) return -1;
  return find(index, key, [0x54, 0x58, 0x5c, 0x04], at =>
    at + (data[at + 1] === 4 ? 0x34 : 0x28) <= data.length && u32(data, at + 12) === owner);
}

/** 轮廓从首段起点开始，保留每个后续终点的方向和线宽。 */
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
    const at = segmentAt(data, index, key, owner);
    if (at < 0) break;
    const arc = data[at + 1] === 0x04;
    const pt = emptyPt();
    pt.xMm = rawMm(board, i32(data, at + 0x20));
    pt.yMm = rawMm(board, i32(data, at + 0x24));
    pt.widthMm = rawMm(board, u32(data, at + 0x10));
    if (!pts.length) {
      const start = emptyPt();
      start.xMm = rawMm(board, i32(data, at + 0x18));
      start.yMm = rawMm(board, i32(data, at + 0x1c));
      start.widthMm = pt.widthMm;
      pts.push(start);
    }
    if (arc) {
      // 旧版圆心和半径仍是整数坐标，不使用 16.x 的双精度三元组。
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

/** 15.5 和 15.6 的工艺层槽每项 28 字节，层号是栈的局部面。 */
function processLayout15(magic: number): boolean {
  const family = magic & 0xffffff00;
  return family === 0x120a00 || family === 0x120f00;
}

function processSlots(data: Buffer, at: number, board: AllegroBoard): AllegroPadLayer[] {
  const slots: AllegroPadLayer[] = [];
  if (!processLayout15(board.magic)) return slots;
  // 这四个槽都位于已校验的外层铜槽之前。跳过中间的钻孔、避让等槽。
  for (const [offset, layerIndex] of [[112, -1], [224, -2], [252, -3], [280, -4]] as const) {
    const pos = at + offset;
    const sourceFigType = i32(data, pos);
    const sizeXMm = rawMm(board, i32(data, pos + 4));
    const sizeYMm = rawMm(board, i32(data, pos + 8));
    // 仅接收有完整尺寸的居中标准图元。自定义轮廓不能用包围盒代替。
    if (![2, 5, 6, 11, 12].includes(sourceFigType) || i32(data, pos + 12) || i32(data, pos + 16)) continue;
    if (!(sizeXMm > 0 && sizeXMm < 50 && sizeYMm > 0 && sizeYMm < 50)) continue;
    slots.push({ layerIndex, sizeXMm, sizeYMm, sourceFigType,
      figType: sourceFigType === 12 ? 11 : sourceFigType, outline: [] });
  }
  return slots;
}

function readPadstacks(data: Buffer, start: number, names: Map<number, string>, board: AllegroBoard) {
  const stacks = new Map<number, { name: string; drillMm: number; sizeXMm: number; sizeYMm: number; figType: number; tech: AllegroPadLayer[] }>();
  const inline = isLayout142(board.magic);
  // 14.2 的栈名在记录内。每个层槽 28 字节，外层铜位于阻焊和钢网之后。
  const copper = inline ? 0x19c : 0x1a4;
  for (let at = start; at + copper + 12 <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 1] !== 0x70 || data[at + 2] || data[at + 3]) continue;
    const key = u32(data, at + 4);
    if (!key || stacks.has(key)) continue;
    // 铜面尺寸直接来自栈，禁止使用工艺开窗减固定余量估计。
    const shape = u32(data, at + copper);
    const w = rawMm(board, i32(data, at + copper + 4));
    const h = rawMm(board, i32(data, at + copper + 8)) || w;
    if (!shape || !(w > 0) || !(h > 0)) continue;
    // 方形与圆形即使等宽高，也必须保留各自在铜层上的轮廓。
    stacks.set(key, {
      name: inline ? data.toString("latin1", at + 12, at + 32).split("\0")[0]! : names.get(u32(data, at + 12)) ?? "",
      drillMm: rawMm(board, u32(data, at + (inline ? 0x20 : 0x10))),
      sizeXMm: w, sizeYMm: h, figType: shape, tech: processSlots(data, at, board),
    });
  }
  return stacks;
}

function indexPinStacks(data: Buffer, start: number, stacks: Map<number, unknown>): Map<number, number> {
  const pins = new Map<number, number>();
  for (let at = start; at + 0x38 <= data.length; at += 4) {
    // PIN_DEF 引用位于 +0x34，之前的零字段不能作为独立记录头。
    if (data[at + 1] !== 0x34 || !FLAG.has(data[at]!)) continue;
    const key = u32(data, at + 4);
    const stack = u32(data, at + 0x34);
    if (key && stacks.has(stack)) pins.set(key, stack);
  }
  return pins;
}

/** 由实例引脚解析 PIN_DEF，再查共享焊盘栈。 */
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
  // 封装库内的走线和铜皮使用局部坐标，不应与板上放置实例叠加。
  const isDefinition = (key: number) => find(index, key, [0xac], p => (u32(data, p) >>> 16) <= 15) >= 0;
  const instances = new Set<number>();
  const pads: AllegroPad[] = [];
  const segs: AllegroSeg[] = [];
  const vias: AllegroVia[] = [];
  const pours: AllegroPoly[] = [];
  const outlines: AllegroPoly[] = [];
  const gfx: AllegroGfx[] = [];

  for (let at = objectStart; at + 0x28 <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 1] !== 0xb4) continue;
    if (u32(data, at) >>> 16 > 1) continue;
    const inst = u32(data, at + 4);
    if (!inst) continue;
    // 没有引脚的实例也能拥有封装丝印。
    instances.add(inst);
    const rotation = i32(data, at + 12) / 1000;
    const oblique = rotation % 90 !== 0;
    const onBottom = data[at + 2] === 1;
    let key = u32(data, at + 0x24);
    const seen = new Set<number>();
    while (key && key !== inst && !seen.has(key)) {
      seen.add(key);
      // 先过滤再选键，否则同键的伪记录会截断整排 BGA 焊盘。
      const padAt = find(index, key, [0xc8, 0xca], p =>
        p + 0x48 <= data.length && u32(data, p + 0x14) === inst);
      if (padAt < 0) break;
      const x1 = i32(data, padAt + 0x38), y1 = i32(data, padAt + 0x3c);
      const x2 = i32(data, padAt + 0x40), y2 = i32(data, padAt + 0x44);
      const stack = padstackForPad(data, pinStacks, stacks, padAt);
      // 栈给出原始铜宽高，板上的包围盒只用于识别横竖轴互换，不能作为铜尺寸。
      const swap = !!stack && !oblique && (stack.sizeXMm - stack.sizeYMm) * (Math.abs(x2 - x1) - Math.abs(y2 - y1)) < 0;
      const sizeX = stack ? (swap ? stack.sizeYMm : stack.sizeXMm) : Math.abs(rawMm(board, x2 - x1));
      const sizeY = stack ? (swap ? stack.sizeXMm : stack.sizeYMm) : Math.abs(rawMm(board, y2 - y1));
      const drillMm = stack?.drillMm ?? 0;
      if (sizeX > 0 && sizeY > 0 && sizeX < 50 && sizeY < 50) {
        const figType = stack?.figType ?? (Math.abs(sizeX - sizeY) <= Math.max(sizeX, sizeY) * 0.05 ? 2 : 6);
        const layers = drillMm > 0.01
          ? [0, Math.max(0, board.copperCount - 1)]
          : [0]; // 单面栈保持局部起层，写库时由 onBottom 投影一次。
        pads.push({
          refdes: "",
          number: "",
          xMm: rawMm(board, (x1 + x2) / 2),
          yMm: rawMm(board, (y1 + y2) / 2),
          sizeXMm: sizeX,
          sizeYMm: sizeY,
          drillMm,
          figType,
          // 与铜面同步换轴。写库时统一处理底面，避免改动共享栈。
          layerGeometries: [
            ...[...new Set(layers)].map(layerIndex => ({
              layerIndex, sizeXMm: sizeX, sizeYMm: sizeY, figType, outline: [],
            })),
            ...(stack?.tech ?? []).map(g => swap ? { ...g, sizeXMm: g.sizeYMm, sizeYMm: g.sizeXMm } : { ...g }),
          ],
          hasCopper: true,
          stackName: stack?.name ?? "",
          netName: "",
          sourcePinKey: key,
          sourceDefKey: inst,
          sourceInstKey: inst,
          boardLevel: true,
          isMechanical: false,
          // 斜放时包围盒不再区分局部宽高轴，保留实例角度和原铜栈尺寸。
          angleDeg: oblique ? rotation : 0,
          onBottom,
          ownerName: "",
        });
      }
      key = u32(data, padAt + 0x10);
    }
  }

  for (let at = objectStart; at + 0x30 <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 2] !== 6) continue;
    // ETCH 铜线可来自走线 PATH，也可来自已放置封装内的独立 LINE。
    const type = data[at + 1];
    if (type !== 0x14 && type !== 0x50) continue;
    const layer = data[at + 3]!;
    if (layer >= board.copperCount || isDefinition(u32(data, at + 12))) continue;
    const owner = u32(data, at + 4);
    // 走线的路径键和网络链接键属于不同的对象链。
    const net = type === 0x14 ? netName(data, index, names, u32(data, at + 0x0c)) : "";
    // LINE 首段偏移不同，后续段仍须逐一验证所属对象。
    let key = u32(data, at + (type === 0x50 ? 0x10 : 0x24));
    const seen = new Set<number>();
    while (key && key !== owner && !seen.has(key)) {
      seen.add(key);
      const sat = segmentAt(data, index, key, owner);
      if (sat < 0) break;
      const arc = data[sat + 1] === 0x04;
      segs.push({
        x1Mm: rawMm(board, i32(data, sat + 0x18)),
        y1Mm: rawMm(board, i32(data, sat + 0x1c)),
        x2Mm: rawMm(board, i32(data, sat + 0x20)),
        y2Mm: rawMm(board, i32(data, sat + 0x24)),
        // 直线和弧线宽都在 +0x10。
        widthMm: rawMm(board, u32(data, sat + 0x10)),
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
    // 过孔与器件引脚共用铜栈。旧格式不存在无归属的独立 VIA 图形。
    // 封装定义中的局部孔没有板级包围盒，放置后的孔另有独立记录。
    if (i32(data, at + 0x3c) <= i32(data, at + 0x34) || i32(data, at + 0x40) <= i32(data, at + 0x38)) continue;
    const stack = stacks.get(u32(data, at + 0x20));
    if (!stack) continue;
    const size = stack.sizeXMm;
    vias.push({
      sourceKey: u32(data, at + 4),
      xMm: rawMm(board, i32(data, at + 0x14)),
      yMm: rawMm(board, i32(data, at + 0x18)),
      sizeMm: size,
      drillMm: stack.drillMm,
      padKey: u32(data, at + 0x20),
      stackName: stack.name,
      netName: netName(data, index, names, u32(data, at + 0x0c)),
      layerFromIndex: 0,
      layerToIndex: Math.max(0, board.copperCount - 1),
      // 旧版 VIA 用一份铜槽贯穿整栈。一旦声明工艺槽，写库就按逐层定义处理，
      // 必须同时保留原来的跨层铜环，否则仅有开窗的栈会被解释为无铜孔。
      layerGeometries: stack.tech.length ? [
        ...Array.from({ length: board.copperCount }, (_, layerIndex) => ({
          layerIndex, figType: stack.figType, sizeXMm: stack.sizeXMm, sizeYMm: stack.sizeYMm, outline: [],
        })),
        ...stack.tech.map(g => ({ ...g })),
      ] : [],
    });
  }

  for (let at = objectStart; at + 0x30 <= data.length; at += 4) {
    if (!FLAG.has(data[at]!) || data[at + 1] !== 0xa0) continue;
    const kind = data[at + 2]!, layer = data[at + 3]!;
    const parent = u32(data, at + 12);
    // 板级 SHAPE 的归属键在文件头 +0x54。封装还允许板上实例，排除未放置的库定义。
    if (kind === 6) {
      if (layer >= board.copperCount || isDefinition(parent)) continue;
    } else {
      if (!processLayout15(board.magic) || !parent || u32(data, at + 0x24) !== 1) continue;
      const global = parent === u32(data, 0x54);
      const mask = kind === 1 && global && (layer === 0xee || layer === 0xed);
      const pkg = kind === 9 && (global || instances.has(parent)) && [0xf4, 0xf3, 0xed, 0xec].includes(layer);
      if (!mask && !pkg) continue;
    }
    const owner = u32(data, at + 4);
    const pts = chainPoints(data, index, board, u32(data, at + 0x1c), owner);
    if (pts.length < 3) continue;
    const holes: AllegroPt[][] = [];
    let voidKey = u32(data, at + 0x18);
    const seen = new Set<number>();
    // 内环回指外轮廓，组成内环的段则回指 VOID 自己。
    while (voidKey && voidKey !== owner && !seen.has(voidKey)) {
      seen.add(voidKey);
      const vat = find(index, voidKey, [0xd0], v => v + 0x14 <= data.length && u32(data, v + 12) === owner);
      if (vat < 0) break;
      const hole = chainPoints(data, index, board, u32(data, vat + 0x10), voidKey);
      if (hole.length >= 3) holes.push(hole);
      voidKey = u32(data, vat + 8);
    }
    // BOARD 的 ED 是底阻焊，PACKAGE 的 ED 是顶钢网。实填轮廓保留自己的内环。
    if (kind !== 6) {
      gfx.push({ layerIndex: 0, pts, holes, widthMm: 0, closed: true, filled: true,
        use: kind === 9 && layer <= 0xed ? "pastemask" : "soldermask",
        onBottom: kind === 1 ? layer === 0xed : layer === 0xf3 || layer === 0xec });
      continue;
    }
    pours.push({ layerIndex: layer, netName: "", pts, holes, sourceKey: owner });
  }

  const legacy = isLayout142(board.magic);
  // 板框和封装线的子类号仅在各自的 class 中有效。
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
    // 只读取属于板上放置的 PACKAGE_GEOMETRY，避免封装定义的局部坐标进入画布。
    if (!instances.has(u32(data, at + 12))) continue;
    if (legacy ? sub !== 0x77 && sub !== 0x76 : sub !== 0xf7 && sub !== 0xf6) continue;
    const owner = u32(data, at + 4);
    const pts = chainPoints(data, index, board, u32(data, at + 0x10), owner);
    if (pts.length < 2) continue;
    gfx.push({
      layerIndex: 0,
      pts,
      use: "silk",
      onBottom: sub === (legacy ? 0x76 : 0xf6),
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
    `allegro${isLayout142(board.magic) ? '14.2' : '15'}: pads=${pads.length} segs=${segs.length} vias=${vias.length} pours=${pours.length} outlines=${outlines.length} gfx=${gfx.length}`,
  );
}
