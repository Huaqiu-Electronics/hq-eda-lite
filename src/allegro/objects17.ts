import { isLayout25 } from "./layout25.js";
/** 17.x object scan (AllegroObjects.cpp). */

import { u32 } from "./buf.js";
import { AllegroImportError, type AllegroComp, type AllegroNet } from "./types.js";
import type { AllegroUnits } from "./units.js";

export function readObjects17(
  data: Buffer,
  objectStart: number,
  names: Map<number, string>,
  units: AllegroUnits,
  copperCount = 2,
): {
  nets: AllegroNet[];
  comps: AllegroComp[];
  fpDefKeys: Set<number>;
  note: string;
} {
  const refs = new Map<number, number[]>();
  const packages = new Map<number, string>();
  const netsMap = new Map<number, number>();
  const compact = data.length >= 4 && u32(data,0) === 0x140400;
  const duplicate = new Set<number>();
  const placed: number[] = [];

  for (let at = objectStart; at + 76 <= data.length; at += 4) {
    const type = u32(data, at);
    const key = u32(data, at + 4);
    if (key === 0) continue;
    // 0x21b 只登记为候选。是否属于本板完全由 NET 链决定。
    const net = ((type & 0xffff) === 0x1b && (type >>> 16) <= 0x20) || (compact && type === 0x21b);
    if (net && names.has(u32(data, at + 12))) {
      if (compact && netsMap.has(key)) duplicate.add(key);
      netsMap.set(key, at);
    }
    if ((type & 0xffff) === 0x07 && names.get(u32(data, at + 28))) {
      // 位号是源字符串。保留同键候选，随后以放置对象的反向引用消歧。
      const candidates = refs.get(key);
      if (candidates) candidates.push(at);
      else refs.set(key, [at]);
    }
    if ((type & 0xff) === 0x2d && ((type >>> 8) & 0xff) <= 2) placed.push(at);
    if ((type & 0xffff) === 0x2b && u32(data, at + 12) === 0 && names.has(u32(data, at + 8))) {
      packages.set(key, names.get(u32(data, at + 8)) ?? "");
    }
  }

  const nets: AllegroNet[] = [];
  // 17.2 头部 +0x64 为链主，+0x68 为首键。25.1 两个字段均后移 0x24。
  // 末条记录仍可具名。只接受从首键可达并且能回到链主的完整 17.2 网络链。
  const ordered = new Map<number,number>();
  const linked = compact || (data.length >= 4 && isLayout25(u32(data,0)));
  if (linked) {
    const header = compact ? 0x64 : 0x88;
    if (data.length < header + 8) throw new AllegroImportError("NET 链头不完整");
    const owner = u32(data,header);
    let key = u32(data,header+4);
    while (key && key !== owner) {
      const at = netsMap.get(key);
      if (at === undefined || duplicate.has(key) || ordered.has(key)) throw new AllegroImportError("NET 链断开或成环");
      ordered.set(key,at);
      key = u32(data,at+8);
    }
    if (compact && ordered.size && (!owner || key !== owner)) throw new AllegroImportError("NET 链未回到链主");
  }
  for (const [key, netAt] of linked ? ordered : netsMap) {
    const next = u32(data, netAt + 8);
    if (!linked && next !== 0 && !netsMap.has(next)) continue;
    let name = (names.get(u32(data, netAt + 12)) ?? "").trim();
    if (name.startsWith("\\") && name.endsWith("\\")) name = name.slice(1, -1);
    // 空名 NET 仍保留键：铜层归属不依赖网名是否非空。
    nets.push({ key, name });
  }

  const comps: AllegroComp[] = [];
  const fpDefKeys = new Set<number>();
  // 全部封装定义键屏蔽 SHAPE 父链（与 Native16 全量 FDEF 口径一致）。
  for (const defKey of packages.keys()) {
    if (defKey) fpDefKeys.add(defKey);
  }
  const accepted = new Set<number>();

  const appendComp = (at: number, refdes: string) => {
    const type = u32(data, at);
    const key = u32(data, at + 4);
    const definition = u32(data, at + 12);
    if (!packages.has(definition) || accepted.has(key)) return;
    const onBottomHigh = (type >>> 16) === 1;
    const subtype = (type >>> 8) & 0xff;
    let sourceAngle = i32Signed(data, at + 28) / 1000;
    const preFlipX = onBottomHigh && subtype === 0;
    if (preFlipX) sourceAngle = (sourceAngle + 180) % 360;
    const flipLocalX =
      (type >>> 16) === 3 || (onBottomHigh && subtype === 2);
    const onBottom = preFlipX || flipLocalX || subtype === 1;
    const embedded = type >>> 24;
    let layerIndex = -1;
    if (embedded > 0 && embedded < copperCount - 1) layerIndex = embedded;
    comps.push({
      key,
      definitionKey: definition,
      refdes,
      packageName: packages.get(definition) ?? "",
      xMm: units.rawToMm(i32Signed(data, at + 32)),
      yMm: units.rawToMm(i32Signed(data, at + 36)),
      angleDeg: ((sourceAngle % 360) + 360) % 360,
      onBottom,
      flipLocalX,
      preFlipX,
      layerIndex,
    });
    fpDefKeys.add(definition);
    accepted.add(key);
  };

  for (const at of placed) {
    const key = u32(data, at + 4);
    if (accepted.has(key)) continue;
    const candidates = refs.get(u32(data, at + 40));
    if (!candidates) continue;
    // 仅唯一 COMP→FP 且 FP→COMP 一致的对象才能确定器件身份。
    const linked = candidates.filter((refAt) => u32(data, refAt + 24) === key);
    if (linked.length !== 1) continue;
    appendComp(at, names.get(u32(data, linked[0]! + 28)) ?? "");
  }
  // 无位号但有封装定义的放置（Donut 等机械/测试盘）。
  for (const at of placed) {
    const key = u32(data, at + 4);
    if (accepted.has(key) || u32(data, at + 40) !== 0) continue;
    appendComp(at, "");
  }

  return {
    nets,
    comps,
    fpDefKeys,
    note: `objects17: explicit nets=${nets.length} placed=${comps.length} refs=${refs.size}`,
  };
}

function i32Signed(data: Buffer, at: number): number {
  return u32(data, at) | 0;
}
