/** 16.6 修订 3 与 17.2 正片的分层普通盘。只使用放置属性和源端点链，不从铜面包络推算连接。 */
import { u32 } from "./buf.js";
import { incident172 } from "./trackScan17.js";
import type { AllegroBoard } from "./types.js";

type Index = Map<number, number>;

/** 同域重复键没有唯一对象。 */
function add(index: Index, key: number, at: number) {
  if (key) index.set(key, index.has(key) ? -1 : at);
}

export function resolveInternalPads172(data: Buffer, start: number, board: AllegroBoard, layers: Set<number>) {
  if (!layers.size || data.length < 4) return;
  const legacy = u32(data,0) === 0x131503;
  if (!legacy && u32(data,0) !== 0x140400) return;
  const pinOwner = legacy ? 24 : 28;
  const tracks: Index = new Map(), contacts: Index = new Map(), vias: Index = new Map();
  const placements: Index = new Map(), properties: Index = new Map();
  const pins = new Map<number,Index>();
  for (let at = start; at+16 <= data.length; at += 4) {
    const tag = u32(data,at), type = tag & 0xffffff, key = u32(data,at+4);
    if ((type === 0x060005 || type === 0x060205) && at+68 <= data.length) add(tracks,key,at);
    else if (type === 0x060009 && at+48 <= data.length) add(contacts,key,at);
    else if ((tag & 0xff) === 0x2d && data[at+1]! <= 2 && at+68 <= data.length) add(placements,key,at);
    else if ((tag & 65535) === 0x30 || ((tag & 65535) === 3 && (legacy || (at+24 <= data.length && !u32(data,at+20)))))
      add(properties,key,at);
    else if ((type === 0x0c0032 || type === 0x0c0232) && at+84 <= data.length) {
      const owner = u32(data,at+pinOwner);
      if (!pins.has(owner)) pins.set(owner,new Map());
      add(pins.get(owner)!,u32(data,at+pinOwner+8),at);
    } else if (!legacy && (type & 0xff00ff) === 0x120033 && data[at+1]! <= 2 && at+80 <= data.length)
      add(vias,key,at);
  }
  // 属性在 0x2d 的字串、属性混合链上。仅从正确链首可达的布尔属性可以保盘。
  const retained = new Set<number>(), mirrored = new Set<number>();
  const verified = new Set<number>();
  for (const comp of board.comps) {
    if (comp.onBottom) mirrored.add(comp.key);
    const at = placements.get(comp.key);
    // 旧版 +12 指向 COMP。属性节点无父键，须沿 +8 回到同一放置。
    const parent = legacy ? comp.componentKey : comp.definitionKey;
    if (at === undefined || at < 0 || !parent || u32(data,at+12) !== parent) continue;
    let key = u32(data,at+(legacy ? 44 : 52));
    const empty = !key;
    let keep = false;
    const visited = new Set<number>();
    while (key && key !== comp.key && !visited.has(key)) {
      visited.add(key);
      const p = properties.get(key);
      if (p === undefined || p < 0 || (!legacy && u32(data,p+12) !== comp.key)) break;
      if (u32(data,p) === 0x02830003 && u32(data,p+(legacy ? 12 : 16)) === 0x65) {
        keep = true;
        if (!legacy) break;
      }
      key = u32(data,p+8);
    }
    if (legacy && !empty && key !== comp.key) continue;
    verified.add(comp.key);
    if (keep) retained.add(comp.key);
  }
  // 完整链的空集才表示没有连接。断链或类型歧义时不提交本次分层选择。
  function connected(at: number | undefined, offset: number) {
    if (at === undefined || at < 0 || !u32(data,at+4)) return;
    const keys = incident172(data,u32(data,at+4),at,tracks,contacts,offset);
    if (u32(data,at+offset) && !keys.size) return;
    const out = new Set<number>();
    for (const key of keys) {
      const lid = data[(tracks.get(key) ?? contacts.get(key)!)+3]!;
      if (lid >= board.copperCount) return;
      out.add(lid);
    }
    return out;
  }
  const pinLayers = new Map<number,Set<number>>(), viaLayers = new Map<number,Set<number>>();
  for (const [i,pin] of board.pads.entries()) {
    if (!pin.drillMm || pin.keepUnusedInternal || retained.has(pin.sourceInstKey)) continue;
    // 无脚号机械孔、板级孔以及无法核实放置链的旧版引脚保留原槽。
    if (legacy && (pin.isMechanical || pin.boardLevel || !verified.has(pin.sourceInstKey))) continue;
    const hits = connected(pins.get(pin.sourceInstKey)?.get(pin.sourcePinKey),pinOwner+4);
    if (!hits) return;
    pinLayers.set(i,hits);
  }
  if (!legacy) for (const [i,via] of board.vias.entries()) {
    const at = vias.get(via.sourceKey);
    if (at === undefined || at < 0 || u32(data,at+44) !== via.padKey) return;
    if ((data[at+3]! & 0x80) && retained.has(u32(data,at+28))) continue;
    const hits = connected(at,40);
    if (!hits) return;
    viaLayers.set(i,hits);
  }
  // 只改实例副本。底面引脚的局部槽反向映射，过孔已经转换至物理层。
  for (const [i,hits] of pinLayers) {
    const pin = board.pads[i]!;
    pin.layerGeometries = pin.layerGeometries.map(l => {
      if (l.layerIndex < 0) return l;
      const lid = mirrored.has(pin.sourceInstKey) ? board.copperCount-1-l.layerIndex : l.layerIndex;
      return layers.has(lid) && !hits.has(lid) ? { ...l, suppressRegular:true } : l;
    });
  }
  // 热槽及避让槽不随普通铜环移除，钻孔跨度与两端铜环保持原状。
  for (const [i,hits] of viaLayers) {
    const via = board.vias[i]!;
    via.layerGeometries = via.layerGeometries.map(l => {
      const lid = l.layerIndex;
      return layers.has(lid) && lid > via.layerFromIndex && lid < via.layerToIndex && !hits.has(lid)
        ? { ...l, sizeXMm:0, sizeYMm:0 } : l;
    });
  }
  // 本层的成品槽已经逐实例确定，不能再次按整层抑制。
  for (const lid of layers) board.viaSuppressByLayer[lid] = false;
}
