import type { NativeIndex } from "./objects.js";
import type { AllegroBoard } from "./types.js";
import { chain } from "./silkFilm16.js";

/** 通过原生已放置孔的显式引用取得 NC 钻孔图。图例另有一条板级 0x0c 链。 */
export function readDrillSymbols16(index: NativeIndex, board: AllegroBoard, codes: ReadonlySet<number>, widthMm: number) {
  const result: NonNullable<AllegroBoard["drillSymbols"]> = [];
  if (!(widthMm > 0)) return result;
  const w = (at: number) => index.word(at);
  const mm = (v: number) => board.units.rawToMm(v);
  function add(x: number,y: number,diameter: number,code: number) {
    if (code < 33 || code > 126 || diameter <= 0) return;
    result.push({xMm:mm(Math.round(x)),yMm:mm(Math.round(y)),diameterMm:mm(diameter),
      letter:String.fromCharCode(code),widthMm});
  }
  function stack(at: number, x: number, y: number) {
    if (at < 0 || at+72 > index.data.length || !w(at+16)) return;
    const style = w(at+40), letter = w(at+68);
    // 圆形符号须有相同的横纵尺寸，标识字节须与钻孔参数中的字符一致。
    if ((style & 255) !== 2 || w(at+24) !== w(at+28) || ((style >>> 16)&255) !== letter) return;
    add(x,y,w(at+24)|0,letter);
  }
  for (const via of board.vias) {
    const at = index.find(0x33,via.sourceKey ?? 0);
    // VIA 的实例制片标志与 padstack 定义分开。同一栈的孔可以有不同的标志。
    if (at < 0 || !(w(at) & 0x10000000)) continue;
    stack(index.find(0x1c,w(at+36)),w(at+24)|0,w(at+28)|0);
  }
  for (const pad of board.pads) {
    if (!(pad.drillMm > 0)) continue;
    const def = index.find(0x0d,pad.sourcePinKey), place = index.find(0x2d,pad.sourceInstKey);
    if (def < 0 || place < 0) continue;
    // 以放置实例为原点，在 BRD 整数网格上只舍入一次，包含无位号机械孔。
    const x = (w(def+16)|0) * ((w(place) >>> 16) === 1 ? -1 : 1), y = w(def+20)|0;
    const rad = (w(place+24)|0) * Math.PI / 180000;
    stack(index.find(0x1c,w(def+24)), (w(place+28)|0)+x*Math.cos(rad)-y*Math.sin(rad),
      (w(place+32)|0)+x*Math.sin(rad)+y*Math.cos(rad));
  }
  const legends = new Map<number,number>();
  for (let i=index.objectStart; i+56<=index.data.length; i+=4) {
    const h=w(i);
    if ((h & 0xffffff)!==0x07000c || !w(i+4)) continue;
    const id=w(i+4);
    legends.set(id,legends.has(id) ? -1 : i);
  }
  // 只有回到板头哨兵且显式选中的图例才有独立孔标。
  for (const at of chain(index.data,legends,w(0xbc),w(0xc0))) {
    if (!codes.has(w(at)>>>16) || (w(at+20)&255)!==2 || w(at+36)!==w(at+40) ||
        (w(at+20)>>>8)!==w(at+24)) continue;
    add(w(at+28)|0,w(at+32)|0,w(at+36)|0,w(at+24));
  }
  return result;
}
