import type { NativeIndex } from "./objects.js";
import { emptyPt, type AllegroBoard } from "./types.js";
import { chain, type OutlineFilm16 } from "./silkFilm16.js";

/** 两种布局只共享 NC 样式的几何定义，各自解析实例、孔栈和图例。 */
export function drillProjector(board: AllegroBoard, widthMm: number, fabSheet?: number) {
  const result: NonNullable<AllegroBoard["drillSymbols"]> = [];
  const page = fabSheet ? {fabSheet} : {};
  const mm = (v: number) => board.units.rawToMm(v);
  function add(x: number,y: number,dx: number,dy: number,code: number,style: number, angle = 0) {
    if (dx <= 0 || dy <= 0) return;
    const xMm = mm(Math.round(x)), yMm = mm(Math.round(y));
    // 工具号为小端打包字符。样式中只冗余存首字节，拒绝嵌入零及非打印字节。
    let letter = "";
    for (let value = code; value; value >>>= 8) {
      const ch = value & 255;
      if (ch < 32 || ch > 126) return;
      letter += String.fromCharCode(ch);
    }
    if (letter === " ") letter = "";
    // 标准圆与半径字框可成组，独立尺寸的字框需要保留自己的高度。
    if (style === 2 && letter.length === 1 && letter !== "+" && dx === dy) {
      // mil、inch、mm、cm、µm 在万分之一毫米上均为整数。先乘整数再除，
      // 避免先乘 0.0254 时将精确半 DBU 的字框向下舍入。
      const unit = Math.round(board.units.unitToMm()*10000);
      const diameterMm = dx*unit/(board.units.divOrDef()*10000);
      result.push({xMm,yMm,diameterMm,letter,widthMm,...page});
      return;
    }
    const r = dx/2, h = dy/2;
    const point = (a: number, b: number) => ({...emptyPt(),xMm:xMm+mm(Math.round(a)),yMm:yMm+mm(Math.round(b))});
    const stroke = (closed: boolean, ...v: [number,number][]) => board.gfx.push({
      layerIndex:0, use:"dimension", ...page, filmMember16:true, widthMm, filled:false, closed,
      pts:v.map(([a,b]) => point(a,b)),
    });
    // NC 样式号来自孔栈或图例，十字的两笔不相连。半径、角点在局部源网格上量化。
    switch (style) {
      case 0: break; // 独立字符
      case 2:
        // 与标准 NC 圆标一致，从右端沿顺时针每十度落笔，独立文字不改变外环。
        stroke(true,...Array.from({length:36},(_,i): [number,number] =>
          [r*Math.cos(i*Math.PI/18),-r*Math.sin(i*Math.PI/18)]));
        break;
      case 3: {
        const a = r*(Math.SQRT2-1);
        stroke(true,[a,-r],[-a,-r],[-r,-a],[-r,a],[-a,r],[a,r],[r,a],[r,-a]);
        break;
      }
      case 4:
        stroke(false,[r,0],[-r,0]);
        stroke(false,[0,r],[0,-r]);
        break;
      case 5: stroke(true,[r,r],[r,-r],[-r,-r],[-r,r]); break;
      case 6: stroke(true,[r,h],[r,-h],[-r,-h],[-r,h]); break;
      case 7: stroke(true,[r,0],[0,-r],[-r,0],[0,r]); break;
      case 11: case 12: {
        // NC 长槽由两段公切线和两组十度笔画组成，旋转仅作用于外形。
        const radius = style === 11 ? h : r, span = (style === 11 ? r : h) - radius;
        if (span <= 0) return;
        const theta = (angle - (style === 12 ? 90000 : 0))*Math.PI/180000;
        const ends: [number,number][] = [];
        for (const side of [1,-1]) for (let i = 0; i <= 18; i++) {
          const t = i*Math.PI/18;
          const u = side*(span+radius*Math.sin(t)), v = side*radius*Math.cos(t);
          ends.push([u*Math.cos(theta)-v*Math.sin(theta), u*Math.sin(theta)+v*Math.cos(theta)]);
        }
        stroke(true,...ends);
        break;
      }
      case 15: case 16: {
        const a = r*Math.sqrt(3)/2;
        const hex: [number,number][] = [[r,0],[r/2,a],[-r/2,a],[-r,0],[-r/2,-a],[r/2,-a]];
        stroke(true,...hex.map(([x,y]): [number,number] => style === 15 ? [x,y] : [-y,x]));
        break;
      }
      case 18: stroke(true,[0,r],[r,-r],[-r,-r]); break;
      default: return;
    }
    if (!letter) return;
    // NC 的加号是贯穿字框的两条轴线，和正文中有边距的加号尺寸不同。
    if (letter === "+" && style !== 4) {
      const a = style ? r/2 : r, b = style ? h/2 : h;
      stroke(false,[a,0],[-a,0]);
      stroke(false,[0,b],[0,-b]);
      return;
    }
    // 十字标识的文字位于右上象限。其余文字以孔心居中，无边框的字占完整单元格。
    const size = mm(style === 0 ? dx : style === 2 ? h : [6,11,12].includes(style) ? Math.min(r,h) : r);
    board.texts.push({text:letter,xMm:style === 4 ? xMm+letter.length*size/2 : xMm,
      yMm:style === 4 ? yMm : yMm-size/2,align:"center",heightMm:size,charWidthMm:size,
      advanceMm:size,strokeGridMm:mm(1),strokeMm:widthMm,angleDeg:0,use:"dimension",...page,filmMember16:true});
  }
  return {add,result};
}

/** 通过原生已放置孔的显式引用取得 NC 钻孔图。图例另有一条板级 0x0c 链。 */
export function readDrillSymbols16(index: NativeIndex, board: AllegroBoard, codes: ReadonlySet<number>, widthMm: number,
                                   {drillSpan, fabSheet}: Pick<OutlineFilm16,"drillSpan"|"fabSheet"> = {}) {
  const {add,result} = drillProjector(board,widthMm,fabSheet);
  if (!(widthMm > 0)) return result;
  const w = (at: number) => index.word(at);
  function stack(at: number, x: number, y: number, angle = 0) {
    if (at < 0 || at+72 > index.data.length || !w(at+16)) return;
    const style = w(at+40);
    // 0x1c 的工具号是最多四字节的 C 字符串，终止符之后可能保留旧字符。
    let length = 0;
    while (length < 4 && index.data[at+68+length]) length++;
    const letter = length ? index.data.readUIntLE(at+68,length) : 0;
    // 孔栈和样式字中的工具号首字符必须一致，零表示无字形。
    if (((style >>> 16)&255) !== (letter & 255)) return;
    add(x,y,w(at+24)|0,w(at+28)|0,letter,style & 255,angle);
  }
  for (const via of board.vias) {
    // 过孔的物理层跨已完成镜像，不能用名义上的栈层号分片。
    if (drillSpan && (via.layerFromIndex !== drillSpan[0] || via.layerToIndex !== drillSpan[1])) continue;
    const at = index.find(0x33,via.sourceKey ?? 0);
    // VIA 的实例制片标志与 padstack 定义分开。同一栈的孔可以有不同的标志。
    if (at < 0 || !(w(at) & 0x10000000)) continue;
    stack(index.find(0x1c,w(at+36)),w(at+24)|0,w(at+28)|0);
  }
  // 元件通孔只进入全跨页，独立图例始终由成员表选择。
  if (!drillSpan || (drillSpan[0] === 0 && drillSpan[1] === board.copperCount-1)) for (const pad of board.pads) {
    if (!(pad.drillMm > 0)) continue;
    const def = index.find(0x0d,pad.sourcePinKey), place = index.find(0x2d,pad.sourceInstKey);
    if (def < 0 || place < 0) continue;
    // 以放置实例为原点，在 BRD 整数网格上只舍入一次，包含无位号机械孔。
    const x = (w(def+16)|0) * ((w(place) >>> 16) === 1 ? -1 : 1), y = w(def+20)|0;
    const rad = (w(place+24)|0) * Math.PI / 180000;
    stack(index.find(0x1c,w(def+24)), (w(place+28)|0)+x*Math.cos(rad)-y*Math.sin(rad),
      (w(place+32)|0)+x*Math.sin(rad)+y*Math.cos(rad),
      (w(place+24)|0) + ((w(place) >>> 16) === 1 ? -1 : 1)*(w(def+36)|0));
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
    if (!codes.has(w(at)>>>16) ||
        (w(at+20)>>>8)!==(w(at+24)&255)) continue;
    add(w(at+28)|0,w(at+32)|0,w(at+36)|0,w(at+40)|0,w(at+24),w(at+20)&255,w(at+52)|0);
  }
  return result;
}
