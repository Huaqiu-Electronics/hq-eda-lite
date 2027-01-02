import { plotText16 } from "./filmShapes16.js";
import { groupKeys } from "./baseLinks16.js";
import { chain as definitionChain } from "./silkFilm16.js";
import { i32, u32 } from "./buf.js";
import { isNative16Family } from "./layout25.js";
import type { AllegroText } from "./types.js";
import type { AllegroUnits } from "./units.js";

/** 已验证的 TABLE 成员数组内只有键和空闲槽，低字与文字头相同也不是文字。 */
function pointerPages(data: Buffer, start: number) {
  const tables = new Map<number,number>(), arrays = new Map<number,number>();
  for (let i=start; i+24<=data.length; i+=4) {
    const h = u32(data,i);
    if (h !== 0x37 && h !== 0x110002c && h !== 0xc002c) continue;
    const index = h === 0x37 ? arrays : tables;
    const key = u32(data,i+4);
    if (key) index.set(key,index.has(key) ? -1 : i);
  }
  const pages = new Set<number>();
  for (const at of tables.values()) {
    // 图形表和铜区表都按 +20 的首键校验完整前驱链与空闲槽。
    if (at < 0 || !u32(data,at+20) || !groupKeys(data,arrays,at)) continue;
    for (let k = u32(data,at+20); k;) {
      const page = arrays.get(k)!;
      pages.add(page);
      k = u32(data,page+12);
    }
  }
  return pages;
}

/** 按板头和放置实例的文字链解析 Native16 图层标签，排除 FDEF 本地副本。 */
export function readOutlineText16(data: Buffer, start: number, units: AllegroUnits,
                                  filmWidths: readonly (number | undefined)[],
                                  placed: ReadonlySet<number> = new Set(),
                                  widths: ReadonlyMap<string, number> = new Map(),
                                  copperCount = filmWidths.length,
                                  silkFaces: ReadonlyMap<boolean, boolean> = new Map(),
                                  films: ReadonlyMap<number, import("./silkFilm16.js").OutlineFilm16> = new Map(),
                                  view?: import("./silkFilm16.js").OutlineFilm16,
                                  compKeys?: ReadonlyMap<number,number>): AllegroText[] {
  const instances = new Map<number, number>();
  if (data.length < 0x94 || start < 0 || !isNative16Family(u32(data, 0))) return [];
  const links = new Map<number, number>(), strings = new Map<number, number>();
  const pinTexts = view && (films.has(0xf101) || films.has(0xf001));
  const pins = new Map<number,number>();
  const defs = new Map<number,number>();
  // 延后核验两处冲突的包装，允许 STR 在包装之前出现。
  const pairs = new Map<number,readonly [number,number]>();
  const pages = pointerPages(data,start);
  for (let i = start; i + 24 <= data.length; i += 4) {
    const h = u32(data, i), kind = h & 0xffff;
    // 28 字节头和 100 个四字节槽，循环尾部再前进一个字。
    if (h === 0x37 && pages.has(i)) { i += 428-4; continue; }
    // 只对板头 DEF 链寻址。坐标载荷中也可能出现完整的 0x00080036。
    if (kind === 0x36) {
      const id = u32(data,i+4);
      if (id) defs.set(id,defs.has(id) ? -1 : i);
      continue;
    }
    if (kind === 0x2d && i + 48 <= data.length) {
      const id = u32(data, i + 4);
      if (compKeys?.has(id) && compKeys.get(id) !== u32(data,i+12)) continue;
      if (placed.has(id)) instances.set(id, instances.has(id) ? -1 : i);
      continue;
    }
    // PIN 实例的 +52 是独立的文字首键，+20 和 +24 分别是下一引脚和所属放置。
    if ((h & 0xffffff) === 0x0c0032 && i+56 <= data.length) {
      const id = u32(data,i+4);
      if (id) pins.set(id,pins.has(id) ? -1 : i);
      continue;
    }
    // 实例的 ETCH 字串可以不带 0x200。是否允许普通字由所属链决定。
    const etch = (h & 0xfffdff) === 0x060031;
    if (!(view && kind === 0x31 && films.has(h >>> 16)) && !etch && kind !== 3 && kind !== 0x30 && h !== 0xfd010031 && h !== 0xf0010031 &&
        h !== 0xf1010031 && h !== 0xf6090031 && h !== 0xf7090031 && h !== 0xfa0d0031 && h !== 0xfb0d0031 &&
        h !== 0xf9010031 && h !== 0xf2090031 && h !== 0xfc0d0031 && h !== 0xfd0d0031 && h !== 0xfa020031 && h !== 0xfb020031) continue;
    // A STR_WRAP needs a non-null string pointer. An embedded key is not a second wrapper.
    if (kind === 0x30 && !u32(data, i+12)) continue;
    // 图形文字必须有图层类。无类的 0x30 数值也能出现在索引数组中，不能占用包装键。
    if (kind === 0x30 && !(h & 0xff0000)) continue;
    const id = u32(data, i + 4);
    if (!id) continue;
    // ETCH 与 BOARD 可共用正文键。层类和子类共 16 位，联合键在 53 位精确整数内。
    if (kind === 0x31 || etch) {
      const code = (h >>> 16)*0x100000000 + id;
      strings.set(code,strings.has(code) ? -1 : i);
      continue;
    }
    const prev = links.get(id);
    if (prev !== undefined) {
      if (prev >= 0 && kind === 0x30 && (u32(data,prev)&65535) === 0x30) pairs.set(id,[prev,i]);
      else pairs.delete(id);
    }
    links.set(id,prev === undefined ? i : -1);
  }
  // 键字也可能长得像 0x30。只有其所属记录能独立验证时才剔除。
  function embedded(at: number, other: number) {
    const key = u32(data,at);
    if (at >= start+40 && instances.get(u32(data,at-36)) === at-40) {
      const pin = pins.get(key) ?? -1;
      return pin >= 0 && u32(data,pin+24) === u32(data,at-36);
    }
    if (at < start+4) return false;
    const tag = u32(data,at-4);
    // 属性的 next 恰是该包装键。字串则须同层互指，原点逐字相同。
    if ((tag&65535) === 3) return links.get(key) === at-4;
    return other+32 <= data.length && tag === u32(data,other)+1 && u32(data,other+12) === key &&
      u32(data,at+8) === u32(data,other+24) && u32(data,at+12) === u32(data,other+28);
  }
  for (const [key,[a,b]] of pairs) {
    const left = embedded(a,b), right = embedded(b,a);
    if (left !== right) links.set(key,left ? b : a);
  }
  if (data.length < 0xdc || !strings.size) return [];
  // 以 +0xd8 首键遍历到 +0xd4 尾键，链上只允许一份字表。
  const fonts = definitionChain(data,defs,u32(data,0xd4),u32(data,0xd8)).filter(i => u32(data,i) === 0x80036);
  if (fonts.length !== 1) return [];
  const font = fonts[0]!, count = u32(data,font+12);
  if (!count || font+28+count*32 > data.length) return [];
  // 局部校验整条 next 链。坏链不能污染其他实例或板级图层。
  function chain(key: number, tail: number, pkg: boolean, pin = false): AllegroText[] {
    if (!key || !tail) return [];
    const pending: AllegroText[] = [];
    const seen = new Set<number>();
    while (key !== tail) {
      const at = links.get(key) ?? -1;
      if (at < 0 || seen.has(key)) return [];
      seen.add(key);
      // 0x03 属性节点同样通过 next 参与链校验。
      key = u32(data, at + 8);
      const head = u32(data, at);
      if (pin && head !== 0xf1010030 && head !== 0xf0010030) continue;
      // 板级普通 ETCH 字由 collectEtchTexts 负责。实例必须沿自身 +44 链回到该实例。
      const etch = !view && (head & 0xffffff) === 0x060030 && (head >>> 24) < copperCount;
      const assembly = (head === 0xfc0d0030 || head === 0xfd0d0030) && films.has(head >>> 16);
      const boardLabel = (head === 0xf0010030 || head === 0xf1010030) && films.has(head >>> 16);
      const ref = assembly || head === 0xfa0d0030 || head === 0xfb0d0030;
      // A BOARD text owner can carry PACKAGE GEOMETRY on an explicitly selected film.
      const packageSilk = head === 0xf6090030 || head === 0xf7090030;
      const value = (head === 0xfa020030 || head === 0xfb020030) && films.has(head >>> 16);
      if ((head === 0xf0010030 || head === 0xf1010030) &&
          films.has(head === 0xf0010030 ? 0xf609 : 0xf709) && !films.has(head >>> 16)) continue;
      // 放置实例链上的 OUTLINE 文字已在板坐标系中，与板级 OUTLINE 文字同样按铜片展开。
      const supported = view ? (head & 65535) === 0x30 && films.has(head >>> 16) : pkg ? etch || packageSilk || ref || value || boardLabel || head === 0xfd010030
        : etch || head === 0xfd010030 || head === 0xf0010030 || head === 0xf1010030 ||
          (packageSilk && silkFaces.has(head === 0xf6090030));
      if (!supported || at + 40 > data.length) continue;
      const s = strings.get((head >>> 16)*0x100000000 + u32(data, at + 12)) ?? -1;
      const ordinaryEtch = etch && pkg && s >= 0 && u32(data,s) === head + 1;
      if (s < 0 || u32(data,s) !== head + (etch && !ordinaryEtch ? 0x201 : 1) || u32(data,s+8) !== u32(data,at+4) || u32(data,s+12) !== u32(data,at+24) ||
          u32(data,s+16) !== u32(data,at+28)) continue;
      const length = u32(data, s + 20) >>> 16;
      if (!length || s + 24 + length > data.length) continue;
      const text = data.toString("latin1",s+24,s+24+length).split("\0")[0];
      const block = data[at+20]!, align = data[at+22]!;
      if (!text || !block || block > u32(data,font+12) || align < 1 || align > 3) continue;
      const item = font + 28 + 32 * (block - 1);
      const mm = (i: number) => units.rawToMm(i32(data,i));
      const heightMm = mm(item+8), charWidthMm = mm(item+12);
      const advanceMm = charWidthMm + mm(item+16), stroke = mm(item+28);
      if (heightMm <= 0 || charWidthMm <= 0 || advanceMm <= 0 || stroke < 0) continue;
      const label: AllegroText = { text, strokeGridMm: units.rawToMm(1), xMm: mm(at+24), yMm: mm(at+28), heightMm,
        charWidthMm, advanceMm, strokeMm: stroke, onBottom: head === 0xfc0d0030 || head === 0xfa020030 || head === 0xfa0d0030 || head === 0xf0010030 || head === 0xf6090030,
        angleDeg: i32(data,at+36)/1000, mirror: !!data[at+23],
        align: align === 3 ? "center" : align === 2 ? "right" : "left", use: assembly ? "assembly" : "silk" };
      if (view) {
        if (!stroke) label.strokeMm = view.widthMm;
        if (view.plot && ((head >>> 16)&255) === 4 && !plotText16(view.plot,label)) continue;
        if (label.strokeMm > 0) pending.push({ ...label, use:"placement", onBottom:view.onBottom });
        continue;
      }
      if (etch) {
        const strokeMm = stroke || (widths.get(`ETCH/${head >>> 24}`) ?? 0) * units.unitToMm();
        if (strokeMm > 0) pending.push({ ...label, strokeMm, use: "etch", copperLayer: head >>> 24 });
        continue;
      }
      // Native16 板级 F0/F1 分属底面、顶面。负坐标和原点同样是合法板坐标。
      if (head !== 0xfd010030) {
        // 保持与既有封装文字相同的针号和极性属性，供贴装层使用。
        if (ref) label.refdes = text;
        else if (pkg && packageSilk) {
          label.packagePin = /^\d+$/.test(text);
        }
        // 只补本面胶片明确给出的未定义笔宽，字块自带的非零笔宽优先。
        if (!stroke) label.strokeMm = films.get(head >>> 16)?.widthMm ?? (widths.get(label.onBottom ? "SILK_BOTTOM" : "SILK_TOP") ?? 0) * units.unitToMm();
        if (label.strokeMm > 0) pending.push(label);
        continue;
      }
      // 只有 OUTLINE 按胶片逐层展开，丝印不进入 ETCH。
      filmWidths.forEach((width,copperLayer) => {
        if (width === undefined) return;
        const strokeMm = stroke || width * units.unitToMm();
        if (strokeMm > 0) pending.push({ ...label, strokeMm, copperLayer, use: "etch" });
      });
    }
    return pending;
  }
  // 引脚链必须完整回到放置实例。每个文字链另以引脚自身为尾键。
  function pinLabels(at: number, owner: number): AllegroText[] {
    const ids = new Set<number>();
    for (let k = u32(data,at+40); k !== owner;) {
      const p = pins.get(k) ?? -1;
      if (p < 0 || ids.has(k) || u32(data,p+24) !== owner) return [];
      ids.add(k);
      k = u32(data,p+20);
    }
    const result: AllegroText[] = [];
    for (const id of ids) {
      const first = u32(data,pins.get(id)!+52);
      for (const label of chain(first,id,true,true)) result.push(label);
    }
    return result;
  }
  const labels = chain(u32(data, 0x90), u32(data, 0x8c), false);
  for (const [key, at] of instances) {
    // 0x2d 的 +44 是放置文字首键，结束键必须是该实例自身。
    if (at >= 0) for (const label of chain(u32(data, at + 44), key, true)) labels.push(label);
    if (pinTexts && at >= 0) for (const label of pinLabels(at,key)) labels.push(label);
  }
  return labels;
}
