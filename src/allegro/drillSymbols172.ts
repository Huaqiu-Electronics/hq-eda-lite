import { listShift } from "./layout25.js";
import { i32, u32 } from "./buf.js";
import { drillProjector, slotSin } from "./drillSymbols16.js";
import { chain, type OutlineFilm16 } from "./silkFilm16.js";
import type { AllegroBoard } from "./types.js";

/** 17.2 孔栈与 NC 图例都使用分离的样式和工具号，坐标取自放置实例。 */
export function readDrillSymbols172(data: Buffer, start: number, board: AllegroBoard, members: ReadonlySet<number>,
                                    width: number, {drillSpan,fabSheet,copperLayer}: Pick<OutlineFilm16,"drillSpan"|"fabSheet"|"copperLayer">={}) {
  if (data.length<0xc4) return;
  // 复合铜片只从正式制造子类取实例标记，不继承独立制板图的图例或文字。
  const copper=copperLayer!==undefined;
  if (copper ? width!==0 || u32(data,0)!==0x140400 || ![...members].some(c=>
    (c&255)===7 && board.manufacturingSubNames?.[c>>>8]==="NCLEGEND-SLOTS") : !(width>0)) return;
  const header = listShift(u32(data,0));
  if (data.length < header + 0xc4) return;
  const {add,result} = drillProjector(board,width,fabSheet,copperLayer);
  const w = (at: number) => u32(data,at);
  const stacks = new Map<number,number>(), pins = new Map<number,number>(), legends = new Map<number,number>();
  const viaKeys = new Map<number,number>();
  for (let i=start; i+44<=data.length; i+=4) {
    const h=w(i), id=w(i+4);
    if (!id) continue;
    const map = h===0x1c && i+108<=data.length ? stacks : h===0x0d ? pins :
      (h&0xffffff)===0x07000c && i+64<=data.length ? legends :
      (h&0xff00ff)===0x120033 && i+48<=data.length ? viaKeys : undefined;
    if (map) map.set(id,map.has(id) ? -1 : i);
  }
  // 仅访问已通过焊盘、过孔扫描的对象。模板栈本身不产生曝光。
  function stack(id: number,x: number,y: number,angle=0) {
    const at=stacks.get(id) ?? -1;
    if (at<0 || !w(at+64)) return;
    // 0x1c 孔型字高半字 0x24 表示矩形孔。只旋转孔框，工具号仍水平排版。
    const kind=w(at+28)>>>16;
    const put=(px:number,py:number)=>add(px,py,i32(data,at+92),i32(data,at+96),w(at+104),w(at+100),angle,kind===0x24);
    if (!copper) return put(x,y);
    if (w(at+104) || w(at+48) || w(at+52)) return;
    const counts=w(at+40);
    if (counts===0x10001 && kind!==0x29) return put(x,y);
    // 两行一列的圆孔阵列以栈心对称排布。行距取钻径和纵向净距，不取符号外径。
    if (kind!==0x29 || counts!==0x10002 || w(at+56)!==w(at+60)) return;
    const pitch=i32(data,at+64)+i32(data,at+60);
    if (!(pitch>0)) return;
    const dx=-slotSin(angle)*pitch/2, dy=slotSin(90000-angle)*pitch/2;
    // 必须能同时发布两个合法的有符号板格坐标。
    if (x-Math.abs(dx)<-2147483648 || x+Math.abs(dx)>2147483647 ||
        y-Math.abs(dy)<-2147483648 || y+Math.abs(dy)>2147483647) return;
    put(x-dx,y-dy);
    put(x+dx,y+dy);
  }
  for (const via of board.vias) {
    if (drillSpan && (via.layerFromIndex !== drillSpan[0] || via.layerToIndex !== drillSpan[1])) continue;
    const at=viaKeys.get(via.sourceKey ?? 0) ?? -1;
    if (at<0 || !(w(at)&0x10000000) || w(at+44)!==via.padKey) continue;
    stack(via.padKey,i32(data,at+32),i32(data,at+36));
  }
  // 元件通孔只属于全跨页，盲埋过孔按自己的实际层跨筛选。
  const comps = new Map(board.comps.map(c => [c.key,c]));
  const raw = (v:number) => board.units.mmToRaw(v);
  if (!drillSpan || (drillSpan[0]===0 && drillSpan[1]===board.copperCount-1)) for (const pad of board.pads) {
    const def=pins.get(pad.sourcePinKey) ?? -1;
    if (def<0 || !(pad.drillMm>0)) continue;
    let {xMm:x,yMm:y,angleDeg:angle}=pad;
    // 板级自由孔已经完成变换。器件脚沿用正式器件局部坐标系。
    if (!pad.boardLevel) {
      const c=comps.get(pad.sourceInstKey);
      if (!c) continue;
      const a=c.angleDeg*Math.PI/180, u=c.onBottom ? -x : x;
      x=c.xMm+u*Math.cos(a)-y*Math.sin(a);
      y=c.yMm+u*Math.sin(a)+y*Math.cos(a);
      angle=c.angleDeg+(c.onBottom ? -angle : angle);
    }
    stack(w(def+24),raw(x),raw(y),Math.round(angle*1000));
  }
  if (copper) return;
  // 与 16.x 共用链头，17.2 孔心和尺寸相对旧图例后移两个字。
  for (const at of chain(data,legends,w(header+0xbc),w(header+0xc0))) {
    if (!members.has(w(at)>>>16)) continue;
    add(i32(data,at+36),i32(data,at+40),i32(data,at+44),i32(data,at+48),w(at+24),w(at+20),i32(data,at+60),true);
  }
  // 单片沿用原语义，多片分批投影时保留前一页的孔标。
  if (drillSpan) for (const symbol of result) (board.drillSymbols ??= []).push(symbol);
  else board.drillSymbols=result;
}
