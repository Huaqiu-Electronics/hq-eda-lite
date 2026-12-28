import { isLayout25, listShift } from "./layout25.js";
/** Decode ordered copper artwork directly from the board's FILM list. */
import { i32, u32 } from "./buf.js";
import type { AllegroBoard } from "./types.js";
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
  const header = listShift(layout);
  const offset = [0x130200,0x130c00,0x131000].includes(layout) ? 36 :
    [0x131500,0x140400].includes(layout) || isLayout25(layout) ? 24 : 0;
  if (!offset || data.length < header + 0xb4 || start < 0) return layers.map(() => undefined);
  const films = new Map<number,number>(), groups = new Map<number,number>(), members = new Map<number,number>();
  for (let at=start; at+16<=data.length; at+=4) {
    const type = u32(data,at) & 0xffff;
    const table = type === 0x38 ? films : type === 0x39 ? groups : type === 0x3a ? members : undefined;
    if (!table) continue;
    const key = u32(data,at+4);
    if (key) table.set(key,table.has(key) ? -1 : at);
  }
  for (const at of chain(data,films,u32(data, header + 0xac),u32(data, header + 0xb0))) {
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
    // TOOLING_CORNERS 与 TITLE_BLOCK 可独立于 OUTLINE 制片。可附加 PLATING_BAR。
    // 其他附加子类需要各自的投影规则，不能把混合工艺片当作普通铜片。
    const toolingFrame = layout < 0x140000 && codes.length === copper.length + 2 + Number(codes.includes(0xfc01)) &&
      codes.includes(0xfa01) && codes.includes(0xfc04);
    const formats = framed ? drawing : toolingFrame ? codes.filter(c => [0xfa01, 0xfc04, 0xfc01].includes(c)) : undefined;
    choices[layer]!.push({
      ...(formats ? { drawingFormats: formats } : {}),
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

/** 同一 OUTLINE 若由不同制片笔宽描边，单个共享轮廓无法表示。按实际层展开，
 * 保留显式线宽和闭合弧。零宽片仅排除未定义笔宽的段，不影响机械板框。 */
export function resolveOutlinePens(
  board: Pick<AllegroBoard, "units" | "filmOutlines" | "filmOutlineByLayer" | "gfx">,
  films: readonly (CopperFilm | undefined)[],
): void {
  const pens = new Map<number, number>();
  films.forEach((film, layer) => {
    if (film?.outline && board.filmOutlineByLayer[layer]) pens.set(layer, board.units.rawToMm(film.width));
  });
  const paths = board.filmOutlines;
  // 只处理明确来自 BOARD GEOMETRY/OUTLINE 的制片链，无原生笔宽字段的机械候选不参与。
  if (!pens.size || !paths.length || paths.some(p => p.layerIndex !== 0xfd || p.lineWidthMm === undefined || p.pts.length < 2)) return;
  if (!paths.some(p => p.lineWidthMm === 0)) return;
  // 相同笔宽仍可共享既有板框。不同宽度必须按制片成员逐层保存。
  if (new Set(pens.values()).size < 2) return;
  for (const [layerIndex, pen] of pens) {
    for (const path of paths) {
      const widthMm = path.lineWidthMm || pen;
      if (!widthMm) continue;
      const pts = path.pts, first = pts[0]!, last = pts[pts.length - 1]!;
      const closed = pts.length > 2 && first.xMm === last.xMm && first.yMm === last.yMm;
      // 圆弧随到达点保存。闭环去首点，保留末点的圆心与方向，开链不补边。
      board.gfx.push({ use: "etch", layerIndex, widthMm, closed, filled: false, pts: closed ? pts.slice(1) : pts });
    }
    board.filmOutlineByLayer[layerIndex] = false;
  }
}
