import { i32, u32 } from "./buf.js";
import type { AllegroText } from "./types.js";
import type { AllegroUnits } from "./units.js";

/** 按板头和放置实例的文字链解析 Native16 图层标签，排除 FDEF 本地副本。 */
export function readOutlineText16(data: Buffer, start: number, units: AllegroUnits,
                                  filmWidths: readonly (number | undefined)[],
                                  placed: ReadonlySet<number> = new Set(),
                                  widths: ReadonlyMap<string, number> = new Map(),
                                  copperCount = filmWidths.length,
                                  silkFaces: ReadonlyMap<boolean, boolean> = new Map(),
                                  films: ReadonlyMap<number, import("./silkFilm16.js").OutlineFilm16> = new Map(),
                                  view?: import("./silkFilm16.js").OutlineFilm16): AllegroText[] {
  const instances = new Map<number, number>();
  if (data.length < 0x94 || start < 0 || (u32(data, 0) >>> 16) !== 0x13) return [];
  const links = new Map<number, number>(), strings = new Map<number, number>();
  let font = -1;
  for (let i = start; i + 24 <= data.length; i += 4) {
    const h = u32(data, i), kind = h & 0xffff;
    // Native16 字块每项 32 字节。必须有完整、唯一的字表。
    const count = h === 0x80036 ? u32(data, i + 12) : 0;
    if (count && i + 28 + count * 32 <= data.length) {
      font = font === -1 ? i : -2;
      continue;
    }
    if (kind === 0x2d && i + 48 <= data.length) {
      const id = u32(data, i + 4);
      if (placed.has(id)) instances.set(id, instances.has(id) ? -1 : i);
      continue;
    }
    const etch = (h & 0xffffff) === 0x060231;
    if (!(view && kind === 0x31 && films.has(h >>> 16)) && !etch && kind !== 3 && kind !== 0x30 && h !== 0xfd010031 && h !== 0xf0010031 &&
        h !== 0xf1010031 && h !== 0xf6090031 && h !== 0xf7090031 && h !== 0xfa0d0031 && h !== 0xfb0d0031 &&
        h !== 0xf9010031 && h !== 0xf2090031 && h !== 0xfc0d0031 && h !== 0xfd0d0031 && h !== 0xfa020031 && h !== 0xfb020031) continue;
    // A STR_WRAP needs a non-null string pointer. An embedded key is not a second wrapper.
    if (kind === 0x30 && !u32(data, i+12)) continue;
    // 图形文字必须有图层类。无类的 0x30 数值也能出现在索引数组中，不能占用包装键。
    if (kind === 0x30 && !(h & 0xff0000)) continue;
    // STR 键的低位可能恰为 0x30。包装与字串互指时，键所在字不是另一条包装。
    if (kind === 0x30 && i >= start+4 && (u32(data,i-4) & 65535) === 0x31) {
      const wrap = links.get(u32(data,i+4)) ?? -1;
      if (wrap >= 0 && u32(data,wrap)+1 === u32(data,i-4) && u32(data,wrap+12) === h) continue;
    }
    const dest = kind === 0x31 || etch ? strings : links;
    const id = u32(data, i + 4);
    if (id) dest.set(id, dest.has(id) ? -1 : i);
  }
  if (font < 0 || !strings.size) return [];
  // 局部校验整条 next 链。坏链不能污染其他实例或板级图层。
  function chain(key: number, tail: number, pkg: boolean): AllegroText[] {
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
      // 0x06 的 02 标志字串属于板级 ETCH 文字链，普通 00 字串仍由 collectEtchTexts 负责。
      const etch = !pkg && (head & 0xffffff) === 0x060030 && (head >>> 24) < copperCount;
      const assembly = (head === 0xfc0d0030 || head === 0xfd0d0030) && films.has(head >>> 16);
      const boardLabel = (head === 0xf0010030 || head === 0xf1010030) && films.has(head >>> 16);
      const ref = assembly || head === 0xfa0d0030 || head === 0xfb0d0030;
      // A BOARD text owner can carry PACKAGE GEOMETRY on an explicitly selected film.
      const packageSilk = head === 0xf6090030 || head === 0xf7090030;
      const value = (head === 0xfa020030 || head === 0xfb020030) && films.has(head >>> 16);
      if ((head === 0xf0010030 || head === 0xf1010030) &&
          films.has(head === 0xf0010030 ? 0xf609 : 0xf709) && !films.has(head >>> 16)) continue;
      const supported = view ? (head & 65535) === 0x30 && films.has(head >>> 16) : pkg ? packageSilk || ref || value || boardLabel
        : etch || head === 0xfd010030 || head === 0xf0010030 || head === 0xf1010030 ||
          (packageSilk && silkFaces.has(head === 0xf6090030));
      if (!supported || at + 40 > data.length) continue;
      const s = strings.get(u32(data, at + 12)) ?? -1;
      if (s < 0 || u32(data,s) !== head + (etch ? 0x201 : 1) || u32(data,s+8) !== u32(data,at+4) || u32(data,s+12) !== u32(data,at+24) ||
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
        if (label.strokeMm > 0) pending.push({ ...label, use:"placement", onBottom:view.onBottom });
        continue;
      }
      if (etch) {
        if (stroke > 0) pending.push({ ...label, use: "etch", copperLayer: head >>> 24 });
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
  const labels = chain(u32(data, 0x90), u32(data, 0x8c), false);
  for (const [key, at] of instances) {
    // 0x2d 的 +44 是放置文字首键，结束键必须是该实例自身。
    if (at >= 0) for (const label of chain(u32(data, at + 44), key, true)) labels.push(label);
  }
  return labels;
}
