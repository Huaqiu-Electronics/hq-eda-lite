import { isLayout25 } from "./layout25.js";
/**
 * 17.x placed pins (AllegroPadScan.cpp essentials).
 */

import { i32, u32 } from "./buf.js";
import { bottomDrillMask172, drillMaskLayers172, copperBaseForMagic, indexPadstackRefs, readPadGeom17 } from "./padGeom17.js";
import { readPinLinks17 } from "./pinLinks17.js";
import { readFiguresForPad } from "./padFig17.js";
import { readThermalFigures } from "./thermalFigures16.js";
import { readStringTable } from "./strings.js";
import { makeBoardBox } from "./scanLayout.js";
import {
  AllegroImportError,
  type AllegroBoard,
  type AllegroPad,
  type AllegroPt,
} from "./types.js";

/** 与 ScanShapes spanMax 同源：板框跨度×2，下限 1.5e6（勿用固定 5e5 砍掉大封装局部脚）。 */
function pinLocalMax(board: AllegroBoard): number {
  const box = makeBoardBox(board);
  return Math.max(1500000, (box.xMax - box.xMin) * 2, (box.yMax - box.yMin) * 2);
}

const kTypePin = 0x0d;
const kTypePad = 0x1c;
const kTypeSymInst = 0x32;
const kPinSize = 56;
const kSymSize = 80;

interface PinNode {
  number: string;
  x: number;
  y: number;
  /** PIN @+40（25.1 为 +44） 毫度 → 度（图元相对角；90/270 时导出正交闪点须换 W/H）。 */
  angleDeg: number;
  pad: number;
  definition: number;
  next: number;
  keyOff: number;
  /** 实例级底面背钻开窗直径，毫米。共享 PIN 定义没有此值。 */
  drillMaskMm?: number;
}

interface PinLayout {
  xOff: number;
  yOff: number;
  padOff: number;
}

function looksLikePinNum(text: string): boolean {
  const t = text.trim();
  if (t.length > 12) return false;
  return /^[\w+.\-/]+$/.test(t) || t.length === 0;
}

// PIN 索引保留原始记录偏移，网络读取还要回到同一条定义。
function indexPins(
  data: Buffer,
  names: Map<number, string>,
  pads: Set<number>,
  layout: PinLayout,
  localMax: number,
): Map<number, PinNode> {
  const pinByKey = new Map<number, PinNode>();
  for (let i = 0; i + kPinSize <= data.length; i++) {
    if (data[i] !== kTypePin || data[i + 1] !== 0 || data[i + 2]! > 0x20) continue;
    const key = u32(data, i + 4);
    if (key === 0 || pinByKey.has(key)) continue;
    const numId = u32(data, i + 8);
    if (!names.has(numId)) continue;
    const num = names.get(numId) ?? "";
    if (!looksLikePinNum(num)) continue;
    const pad = u32(data, i + layout.padOff);
    if (!pads.has(pad)) continue;
    const x = i32(data, i + layout.xOff);
    const y = i32(data, i + layout.yOff);
    if (Math.abs(x) > localMax || Math.abs(y) > localMax) continue;
    // 25.1 增加 FDEF 引用，相对角随局部原点后移一字，单位仍为毫度。
    const angleRaw = i32(data, i + (isLayout25(u32(data,0)) ? 44 : 40));
    const angleDeg = Math.abs(angleRaw) <= 360000 ? angleRaw / 1000 : 0;
    pinByKey.set(key, {
      number: num.trim(),
      x,
      y,
      angleDeg,
      pad,
      // 17.2 紧凑 PIN 的 +16 是有符号 X，归属来自 0x32 所指的放置实例。
      definition: (u32(data,0)&0xffffff00)===0x140400 ? 0 : u32(data, i + 16),
      next: u32(data, i + 12),
      keyOff: i + 4,
    });
  }
  return pinByKey;
}

function pickPinLayout17(
  data: Buffer,
  names: Map<number, string>,
  pads: Set<number>,
  localMax: number,
): { layout: PinLayout; pinByKey: Map<number, PinNode> } {
  const layout16: PinLayout = { xOff: 16, yOff: 20, padOff: 24 };
  const layout17: PinLayout = { xOff: 20, yOff: 24, padOff: 28 };
  if (isLayout25(u32(data,0))) {
    return { layout: layout17, pinByKey: indexPins(data, names, pads, layout17, localMax) };
  }
  const pin16 = indexPins(data, names, pads, layout16, localMax);
  // 17.2 的栈键固定在 +24，不能让 +28 载荷碰巧命中另一孔栈而切换布局。
  if ((u32(data,0)&0xffffff00)===0x140400) return { layout: layout16, pinByKey: pin16 };
  const pin17 = indexPins(data, names, pads, layout17, localMax);
  const use16 = pin16.size > pin17.size;
  return { layout: use16 ? layout16 : layout17, pinByKey: use16 ? pin16 : pin17 };
}

// 沿 next 键收集同一条引脚链，重复键是停止条件。
function walkPins(start: number, pinByKey: Map<number, PinNode>): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  let key = start;
  while (key !== 0 && !seen.has(key) && pinByKey.has(key) && out.length < 512) {
    seen.add(key);
    out.push(key);
    key = pinByKey.get(key)!.next;
  }
  return out;
}

interface PadSize {
  /** 真实 0x1c 起点，核对实例回指时使用。 */
  stackOffset:number;
  xMm: number;
  yMm: number;
  drillMm: number;
  figType: number;
  layers: AllegroPad["layerGeometries"];
  hasCopper: boolean;
  name: string;
  fromGeom: boolean;
  keepUnusedInternal: boolean;
}

// 先收集各层引用的 FIG，再解析栈，避免重复读取同一异形轮廓。
function indexPadSizes17(
  data: Buffer,
  names: Map<number, string>,
  board: AllegroBoard,
  layout16: boolean,
): Map<number, PadSize> {
  const byKey = new Map<number, PadSize>();
  const nameByKey = new Map<number, string>();
  const byName = new Map<string, PadSize>();
  const copperBase = copperBaseForMagic(board.magic);
  const magicMasked = board.magic & 0xffffff00;
  // 17.2 的 0x0005、0x0105 共用分层普通槽布局。定义须经 PIN 和 SYMBOL 实例引用才会出盘。
  const supported = (mode:number) => mode === 1 || mode === 257 || mode === 321 ||
    (magicMasked === 0x140400 && (mode === 5 || mode === 0x105));
  const techBase = magicMasked >= 0x00150000 ? 0xe0 : 0xc0;
  const layerTotal = Math.max(1, board.copperCount);
  const figures = new Set<number>();
  for (let i = 0; i + 40 <= data.length; i++) {
    if (data[i] !== kTypePad || data[i + 1] !== 0 || data[i + 2]! > 0x20) continue;
    const layerMode = u32(data, i + 32);
    if (!supported(layerMode)) continue;
    const name = (names.get(u32(data, i + 12)) ?? "").trim();
    if (!name) continue;
    // 铜层以 0x90 为步长，工艺角色在独立的 36 字节槽中。
    const geomOffsets: number[] = [];
    for (let layer = 0; layer < layerTotal; layer++) {
      geomOffsets.push(copperBase + layer * 0x90);
    }
    for (let role = 14; role <= 17; role++) {
      geomOffsets.push(techBase + role * 36);
    }
    for (const relative of geomOffsets) {
      const slot = i + relative;
      if (slot + 36 > data.length || i32(data, slot) !== 22) continue;
      const fk = u32(data, slot + 32);
      if (fk) figures.add(fk);
    }
  }
  const figMap = readFiguresForPad(data, figures, board.units, layout16);
  // 全正片也允许普通槽显式引用闪光符号。只有看到相关的槽时才索引 FDEF 及其铜形。
  const negative = !!board.plotNegByLayer?.some(Boolean);
  const flash = board.magic === 0x140400 ? {names, positiveOnly: !negative} : undefined;
  let symbols: ReturnType<typeof readThermalFigures> | undefined;
  const thermals = negative || flash ? (key:number, name:number) => {
    symbols ??= readThermalFigures(data, board.units, readStringTable(data).objectStart, 4);
    return symbols(key,name);
  } : undefined;
  for (let i = 0; i + 40 <= data.length; i++) {
    if (data[i] !== kTypePad || data[i + 1] !== 0 || data[i + 2]! > 0x20) continue;
    const key = u32(data, i + 4);
    const name = (names.get(u32(data, i + 12)) ?? "").trim();
    const layerMode = u32(data, i + 32);
    if (key === 0 || byKey.has(key) || !name || !supported(layerMode)) {
      continue;
    }
    // Slot below the copper floor is a null pad (gold zero circle), not a 0.5 mm stub.
    const size: PadSize = {
      stackOffset:i,
      xMm: 0,
      yMm: 0,
      drillMm: 0,
      figType: 0,
      layers: [],
      hasCopper: false,
      name,
      fromGeom: false,
      // 0x0105 只证实了分层几何，不能据此扩大未连通保盘范围。
      keepUnusedInternal: layerMode === 257,
    };
    nameByKey.set(key, name);
    const geom = readPadGeom17(data, i, board.units, board.copperCount, figMap, thermals, flash);
    if (geom) {
      size.xMm = geom.xMm;
      size.yMm = geom.yMm;
      size.drillMm = geom.drillMm;
      size.figType = geom.figType;
      size.layers = geom.layers;
      size.hasCopper = geom.hasCopper;
      size.fromGeom = true;
      byKey.set(key, size);
      if (!byName.has(name)) byName.set(name, size);
    } else {
      byKey.set(key, size);
    }
  }
  if (byName.size) {
    for (const [key, stub] of byKey) {
      if (stub.fromGeom) continue;
      const name = nameByKey.get(key);
      if (!name || !byName.has(name)) continue;
      const inherited = { ...byName.get(name)!, name };
      byKey.set(key, inherited);
    }
  }
  return byKey;
}

// 先关联定义、放置与网络，再展开局部引脚和板级机械脚。
export function readPads17(board: AllegroBoard, data: Buffer, names: Map<number, string>): void {
  const directPin = data.length >= 4 && ((u32(data,0) & 0xffffff00) === 0x140400 || isLayout25(u32(data,0)));
  const padSizes = indexPadSizes17(data, names, board, false);
  const pads = new Set(padSizes.keys());
  // 紧凑 PIN 可以通过实例栈指向定义。这里只登记单跳候选，实际归属在 SYMBOL 链上验证。
  const refs = (board.magic & 0xffffff00) === 0x140400 ? indexPadstackRefs(data) : new Map<number, number>();
  for (const [key, at] of refs) {
    if (at >= 0 && u32(data, at + 12) && padSizes.has(u32(data, at + 8))) pads.add(key);
  }
  const localMax = pinLocalMax(board);
  const { pinByKey } = pickPinLayout17(data, names, pads, localMax);
  if (!pinByKey.size) {
    board.notes.push("pads17: pinmap=0");
    board.pads = [];
    return;
  }

  const fpRef = new Map<number, string>();
  const fpDef = new Map<number, number>();
  // 反向底面基准属于实例，不能缓存到同封装共用的栈或 PIN。
  const fpPreFlip = new Map<number, boolean>();
  const fpLayers = new Map<number, number>();
  for (const comp of board.comps) {
    // 无位号机械放置（Donut 等）也要进 fpRef，否则 SYMBOL 链无法归属。
    if (comp.key) {
      fpRef.set(comp.key, comp.refdes.trim());
      fpDef.set(comp.key, comp.definitionKey);
      fpPreFlip.set(comp.key, !!comp.preFlipX);
      fpLayers.set(comp.key, comp.layerIndex);
    }
  }

  // 放置成员和定义成员分开索引，实例可覆盖同号定义脚。
  const pinsByFp = new Map<number, Map<number, PinNode>>();
  const pinsByDef = new Map<number, Map<number, PinNode>>();
  for (const [key, node] of pinByKey) {
    if (node.definition) {
      let m = pinsByDef.get(node.definition);
      if (!m) {
        m = new Map();
        pinsByDef.set(node.definition, m);
      }
      m.set(key, node);
    }
  }

  const symNums = new Map<number, Map<string, number>>();

  for (let i = 0; i + kSymSize <= data.length; i++) {
    if (data[i] !== kTypeSymInst || data[i + 1]! > 2 || data[i + 2]! > 0x20) continue;
    const symKey = u32(data, i + 4);
    if (symKey === 0) continue;
    let parent = 0;
    const at28 = u32(data, i + 28);
    if (fpRef.has(at28)) parent = at28;
    else if (!directPin && at28 === 0) {
      for (const slot of [5, 4]) {
        const cand = u32(data, i + 4 + slot * 4);
        if (fpRef.has(cand)) {
          parent = cand;
          break;
        }
      }
    }
    if (!parent) continue;
    let start = 0;
    // 17.2 的 +32 指向走线或接触链，+36 才是此实例脚所引用的 PIN。
    for (const slot of directPin ? [8] : [7, 8]) {
      const cand = u32(data, i + 4 + slot * 4);
      if (pinByKey.has(cand)) {
        start = cand;
        break;
      }
    }
    if (!start) continue;
    // PIN.next 串联定义成员。不能把同封装其他未放置的定义脚也视为本实例脚。
    const chain = directPin ? [start] : walkPins(start, pinByKey);
    let bucket = pinsByFp.get(parent);
    if (!bucket) {
      bucket = new Map();
      pinsByFp.set(parent, bucket);
    }
    let nums = symNums.get(parent);
    if (!nums) {
      nums = new Map();
      symNums.set(parent, nums);
    }
    for (const pinKey of chain) {
      let node = pinByKey.get(pinKey)!;
      if (!padSizes.has(node.pad)) {
        // 0x32 +36 → PIN +24 → 0x2f，+12 必须回指当前 0x32。保留原脚键用于网络关联。
        const at = refs.get(node.pad);
        if (at === undefined || at < 0 || u32(data, at + 12) !== symKey) continue;
        const pad=u32(data,at+8);
        const offset=padSizes.get(pad)?.stackOffset ?? -1;
        node = { ...node, pad, drillMaskMm:bottomDrillMask172(data,board,at,offset,symKey) };
      }
      if (node.number) {
        const prior = nums.get(node.number);
        if (prior !== undefined && prior !== pinKey) {
          const a = pinByKey.get(prior)!;
          const dx = Math.abs(a.x - node.x);
          const dy = Math.abs(a.y - node.y);
          if (dx > 1 || dy > 1) {
            throw new AllegroImportError(
              `17.x 实例 ${parent} 脚 ${node.number} PIN 冲突 ${prior}/${pinKey}`,
            );
          }
        }
        nums.set(node.number, pinKey);
      }
      bucket.set(pinKey, node);
    }
  }

  // 按放置键隔离不同器件的同名引脚，空编号机械脚不参与名称关联。
  const ownerPins = new Map<number, Map<string, number>>();
  for (const [owner, bucket] of pinsByFp) {
    const numbers = new Map<string, number>();
    for (const [pk, node] of bucket) {
      if (node.number) numbers.set(node.number, pk);
    }
    ownerPins.set(owner, numbers);
  }

  const pinKeyOff = new Map<number, number>();
  for (const [k, node] of pinByKey) pinKeyOff.set(k, node.keyOff);

  // 同一 PIN 定义在不同实例上可以连接不同网络。
  const instanceNets = readPinLinks17(
    data,
    board.nets,
    board.comps,
    pinKeyOff,
    names,
    ownerPins,
  );

  const outPads: AllegroPad[] = [];
  for (const comp of board.comps) {
    if (!comp.key || !fpRef.has(comp.key)) continue;
    const ref = fpRef.get(comp.key) ?? "";
    const orphan = !ref;
    // 去重集合只在本实例生效，下一器件从空集合开始。
    const seenNum = new Set<string>();
    const ordered: { key: number; node: PinNode }[] = [];
    const symBucket = pinsByFp.get(comp.key);
    if (symBucket) {
      for (const [k, node] of symBucket) ordered.push({ key: k, node });
    }
    // 仅补入实例缺失的脚号，多个空编号机械脚保留各自的键。
    const defBucket = pinsByDef.get(comp.definitionKey);
    if (defBucket) {
      const nums = symNums.get(comp.key);
      for (const [k, node] of defBucket) {
        // An unnamed mechanical PIN can occur in both the placement and FDEF.
        if (symBucket?.has(k) || (node.number && nums?.has(node.number))) continue;
        ordered.push({ key: k, node });
      }
    }
    ordered.sort((a, b) => a.key - b.key);

    for (const { key: pinKey, node } of ordered) {
      if (node.number && seenNum.has(node.number)) continue;
      if (node.number) seenNum.add(node.number);
      const sz = padSizes.get(node.pad);
      if (!sz) continue;
      // preFlipX（0x0001002d）：反向封装基准。放置角已 +180 归零后，写端仍按
      // onBottom 做 X 镜像；Y 向 180° 分量须在局部坐标一并取反，否则底面大封装
      // 脚位落在 cy+ly（金标/audit 为 cy−ly）。
      const sourceX = board.units.rawToMm(node.x);
      const sourceY = board.units.rawToMm(node.y);
      const preFlip = !!fpPreFlip.get(comp.key);
      const localX = preFlip ? -sourceX : sourceX;
      const localY = preFlip ? -sourceY : sourceY;
      const pad: AllegroPad = {
        refdes: ref,
        number: node.number,
        xMm: localX,
        yMm: localY,
        sizeXMm: sz.xMm,
        sizeYMm: sz.yMm,
        drillMm: sz.drillMm,
        figType: sz.figType,
        layerGeometries: drillMaskLayers172(sz.layers,node.drillMaskMm ?? 0,comp.onBottom),
        hasCopper: sz.hasCopper,
        keepUnusedInternal: sz.keepUnusedInternal,
        stackName: sz.name,
        netName: instanceNets.get(comp.key)?.get(pinKey) ?? "",
        sourcePinKey: pinKey,
        sourceDefKey: node.definition || comp.definitionKey,
        sourceInstKey: comp.key,
        boardLevel: false,
        isMechanical: !node.number && sz.drillMm > 0,
        // 0x0001002d 的局部基准已旋转半周。槽偏移和轮廓与脚位一起换基。
        angleDeg: preFlip ? (node.angleDeg + 540) % 360 : node.angleDeg,
        onBottom: comp.onBottom,
        ownerName: "",
      };
      const embedded = fpLayers.get(comp.key) ?? -1;
      // 嵌入实例只使用指定导体层，不能把定义的外层工艺槽带入内层。
      if (embedded >= 0 && sz.hasCopper) {
        let inner = sz.layers.find((l) => l.layerIndex >= 0);
        if (inner) {
          inner = { ...inner, layerIndex: embedded };
          pad.layerGeometries = [inner];
        }
      }
      if (orphan) {
        const mirroredX = comp.onBottom ? -localX : localX;
        const rad = comp.angleDeg * 0.017453292519943295;
        pad.xMm = comp.xMm + mirroredX * Math.cos(rad) - localY * Math.sin(rad);
        pad.yMm = comp.yMm + mirroredX * Math.sin(rad) + localY * Math.cos(rad);
        pad.boardLevel = true;
        pad.isMechanical = true;
        pad.ownerName = comp.packageName;
        // 板级脚没有器件父节点，在此合成与正式引脚一致的镜像角。
        pad.angleDeg = comp.angleDeg + (comp.onBottom ? -pad.angleDeg : pad.angleDeg);
        pad.onBottom = comp.onBottom;
      }
      outPads.push(pad);
    }
  }

  // 已由器件链发布的放置键不能再生成自由焊盘。
  const componentKeys = new Set<number>();
  for (const comp of board.comps) if (comp.key) componentKeys.add(comp.key);
  let freeCount = 0;
  for (const position of readFreePositions(data, names, board.units, componentKeys)) {
    const definitionPins = pinsByDef.get(position.definitionKey);
    if (!definitionPins) continue;
    const ordered = [...definitionPins.entries()].sort((a, b) => a[0] - b[0]);
    for (const [pinKey, node] of ordered) {
      const size = padSizes.get(node.pad);
      if (!size) continue;
      const sourceX = board.units.rawToMm(node.x);
      const localX = position.flipLocalX ? -sourceX : sourceX;
      const localY = board.units.rawToMm(node.y);
      const mirroredX = position.onBottom ? -localX : localX;
      const radians = position.angleDeg * 0.017453292519943295;
      const cos = Math.cos(radians);
      const sin = Math.sin(radians);
      outPads.push({
        refdes: "",
        number: node.number,
        xMm: position.xMm + mirroredX * cos - localY * sin,
        yMm: position.yMm + mirroredX * sin + localY * cos,
        sizeXMm: size.xMm,
        sizeYMm: size.yMm,
        drillMm: size.drillMm,
        figType: size.figType,
        layerGeometries: size.layers,
        hasCopper: size.hasCopper,
        keepUnusedInternal: size.keepUnusedInternal,
        stackName: size.name,
        netName: "",
        sourcePinKey: pinKey,
        sourceDefKey: position.definitionKey,
        sourceInstKey: position.key,
        boardLevel: true,
        isMechanical: true,
        angleDeg: position.angleDeg + node.angleDeg,
        onBottom: position.onBottom,
        ownerName: position.definitionName,
      });
      freeCount++;
    }
  }

  board.pads = outPads;
  board.notes.push(
    `pads17: explicit pins=${outPads.length - freeCount} free=${freeCount} padstacks=${padSizes.size}`,
  );
}

interface FreePos {
  key: number;
  definitionKey: number;
  definitionName: string;
  xMm: number;
  yMm: number;
  angleDeg: number;
  onBottom: boolean;
  flipLocalX: boolean;
}

// 机械放置从所属 FDEF 的首键开始，整条链的父键都须一致。
function readFreePositions(
  data: Buffer,
  names: Map<number, string>,
  units: AllegroBoard["units"],
  componentKeys: Set<number>,
): FreePos[] {
  const defs = new Map<number, { name: string; first: number }>();
  const dupDefs = new Set<number>();
  for (let at = 0; at + 76 <= data.length; at += 4) {
    if (u32(data, at) !== 0x0002002b || u32(data, at + 12) !== 0) continue;
    const key = u32(data, at + 4);
    const name = (names.get(u32(data, at + 8)) ?? "").trim();
    if (!key || !name) continue;
    if (defs.has(key)) {
      dupDefs.add(key);
      continue;
    }
    defs.set(key, { name, first: u32(data, at + 36) });
  }
  if (!defs.size) return [];
  const records = new Map<number, { next: number; definition: number; type: number; at: number }>();
  const dupRec = new Set<number>();
  for (let at = 0; at + 44 <= data.length; at += 4) {
    const type = u32(data, at);
    if ((type & 0xff) !== 0x2d || ((type >>> 8) & 0xff) > 2) continue;
    const definition = u32(data, at + 12);
    if (!defs.has(definition)) continue;
    const key = u32(data, at + 4);
    if (!key) continue;
    if (records.has(key)) {
      dupRec.add(key);
      continue;
    }
    records.set(key, { next: u32(data, at + 8), definition, type, at });
  }
  const positions: FreePos[] = [];
  // 跨定义复用同一放置键与当前链内的循环分别检查。
  const claimed = new Set<number>();
  for (const [defKey, def] of defs) {
    if (dupDefs.has(defKey)) {
      throw new AllegroImportError(`Allegro 机械 FDEF ${defKey} 在文件中重复`);
    }
    let current = def.first;
    const chain = new Set<number>();
    while (current !== 0 && current !== defKey) {
      const record = records.get(current);
      if (
        chain.has(current) ||
        claimed.has(current) ||
        dupRec.has(current) ||
        !record ||
        record.definition !== defKey
      ) {
        throw new AllegroImportError(`Allegro 机械 FDEF ${defKey} 的放置链在键 ${current} 处重复或断裂`);
      }
      chain.add(current);
      claimed.add(current);
      // 即使放置已归属器件，也要沿其 next 继续核验后续成员。
      if (!componentKeys.has(current)) {
        positions.push({
          key: current,
          definitionKey: defKey,
          definitionName: def.name,
          onBottom: u32(data, record.at + 24) === 1,
          angleDeg: (u32(data, record.at + 28) | 0) / 1000,
          xMm: units.rawToMm((u32(data, record.at + 32) | 0) as number),
          yMm: units.rawToMm((u32(data, record.at + 36) | 0) as number),
          flipLocalX: record.type >>> 16 === 3,
        });
      }
      current = record.next;
    }
  }
  return positions;
}
