/** Decode ordered copper artwork directly from the board's FILM list. */
import { i32, u32 } from "./buf.js";
import { chain } from "./silkFilm16.js";

export interface CopperFilm {
  name: string;
  negative: boolean;
  width: number;
  etchAfterPads: boolean;
  outline: boolean;
  tooling: boolean;
  composite: boolean;
  /** 16.x 独立铜片明确声明的 DRAWING FORMAT 和 BOARD 子类，随唯一候选一起选定。 */
  drawingFormats?: readonly number[];
}

/** Only the typed header chain owns films. Subclasses are zero-based physical layer IDs. */
export function copperFilms(data: Buffer, start: number, names: ReadonlyMap<number,string>,
                            layers: readonly string[]): (CopperFilm | undefined)[] {
  const choices: CopperFilm[][] = layers.map(() => []);
  const layout = u32(data,0) & 0xffffff00;
  const offset = [0x130200,0x130c00,0x131000].includes(layout) ? 36 :
    [0x131500,0x140400].includes(layout) ? 24 : 0;
  if (!offset || data.length < 0xb4 || start < 0) return layers.map(() => undefined);
  const films = new Map<number,number>(), groups = new Map<number,number>(), members = new Map<number,number>();
  for (let at=start; at+16<=data.length; at+=4) {
    const type = u32(data,at) & 0xffff;
    const table = type === 0x38 ? films : type === 0x39 ? groups : type === 0x3a ? members : undefined;
    if (!table) continue;
    const key = u32(data,at+4);
    if (key) table.set(key,table.has(key) ? -1 : at);
  }
  for (const at of chain(data,films,u32(data,0xac),u32(data,0xb0))) {
    if (at+offset+4 > data.length) continue;
    const group = u32(data,at+12), pos = groups.get(group) ?? -1;
    if (pos < 0 || u32(data,pos+8) !== u32(data,at+4)) continue;
    const codes = chain(data,members,group,u32(data,pos+12)).map(m => u32(data,m) >>> 16);
    if (new Set(codes).size !== codes.length) continue;
    // ETCH, PIN and VIA must occur exactly once and address the same layer.
    const copper = codes.filter(c => [6,12,18].includes(c & 255));
    const layer = copper[0]! >>> 8;
    if (copper.length !== 3 || layer >= layers.length || copper.some(c => (c >>> 8) !== layer)) continue;
    const name = offset === 36 ? data.toString("latin1",at+16,at+36).split("\0")[0] : names.get(u32(data,at+16));
    // 仅保留完整独立铜片的绘图成员。两类子类号在各自的板级表中校验。
    const drawing = codes.filter(c => (c & 255) === 4 || ((c & 255) === 1 && (c >>> 8) < 0xf9));
    const framed = layout < 0x140000 && codes.includes(0xfd01) && drawing.some(c => (c & 255) === 4) &&
      codes.length === 4 + drawing.length;
    choices[layer]!.push({
      ...(framed ? { drawingFormats: drawing } : {}),
      name: (name ?? "").trim().toUpperCase(), width: i32(data,at+offset),
      negative: !!(u32(data,at) & 0x10000), etchAfterPads: (copper[0]! & 255) !== 6,
      outline: codes.includes(0xfd01), tooling: codes.includes(0xfa01),
      composite: codes.some(c => ![1,4,6,12,18].includes(c & 255)),
    });
  }
  return choices.map((list,i) => {
    // A composite drawing cannot override a dedicated copper film. Never use file order to break ties.
    if (list.some(f => !f.composite)) list = list.filter(f => !f.composite);
    if (list.length > 1) list = list.filter(f => f.name === layers[i]!.trim().toUpperCase());
    const film = list[0];
    return list.length === 1 && film?.name && film.width >= 0 ? film : undefined;
  });
}
