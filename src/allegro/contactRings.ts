import { u32 } from "./buf.js";
import { voidCirclePoint } from "./ring16.js";
import type { AllegroBoard, AllegroPoly, AllegroPt } from "./types.js";

/** 仅接受单条零宽外圆与同心原生整孔。已裁剪或关联 BOUNDARY 的岛不参与。 */
function annulus(p: AllegroPoly) {
  if (!p.sourceKey || p.sourceBaseKey || p.sourceOuter || p.sourceHoles ||
      !p.netName || p.pts.length!==5 || p.holes.length!==1 || p.holes[0]!.length!==4) return false;
  const a=p.pts[4]!, h=p.holes[0]![0]!;
  if (!(a.radiusMm>h.radiusMm && h.radiusMm>0) || h.cxMm!==a.cxMm || h.cyMm!==a.cyMm ||
      p.pts[0]!.xMm!==a.xMm || p.pts[0]!.yMm!==a.yMm) return false;
  for (let i=0;i<4;i++) {
    const edge=p.pts[i+1]!;
    if (!edge.singleCircle || !edge.isArc || edge.widthMm!==0 || edge.clockwise!==a.clockwise ||
        edge.cxMm!==a.cxMm || edge.cyMm!==a.cyMm || edge.radiusMm!==a.radiusMm) return false;
    // 三段弧必须仍是扫描器生成的完整 VOID，不接受热桥、弦及局部圆弧。
    const pt=p.holes[0]![i]!, xy=voidCirclePoint(h.cxMm,h.cyMm,h.radiusMm,i);
    if (!pt.isArc || pt.clockwise || pt.widthMm!==0 || pt.cxMm!==h.cxMm || pt.cyMm!==h.cyMm ||
        pt.radiusMm!==h.radiusMm || pt.xMm!==xy.xMm || pt.yMm!==xy.yMm) return false;
  }
  return true;
}

/** 与实填并集相同，外环从最低点顺时针走。仅重排 ACTUAL，BASE 保留原始接缝。 */
function boundary(arc: AllegroPt) {
  return ([[0,-1],[-1,0],[0,1],[1,0],[0,-1]] as const).map(([x,y],i) => ({
    ...arc, clockwise:true, isArc:i!==0, xMm:arc.cxMm+x*arc.radiusMm, yMm:arc.cyMm+y*arc.radiusMm,
  }));
}

/** 17.2 静态 SHAPE 同时指向同一条 CONTACT，并由接点两端回证身份后才能合并。 */
export function unionContactRings(data: Buffer, begin: number, board: AllegroBoard) {
  const candidates=new Map<number,number>(), shapes=new Map<number,number>(), links=new Map<number,number>();
  const put=(map:Map<number,number>,key:number,pos:number)=>map.set(key,map.has(key) ? -1 : pos);
  for (const [i,p] of board.pours.entries()) {
    if (p.layerIndex>=0 && p.layerIndex<board.copperCount && !board.plotNegByLayer[p.layerIndex] &&
        annulus(p)) put(candidates,p.sourceKey!,i);
  }
  if (candidates.size<2) return;
  const word=(i:number)=>u32(data,i);
  // 同类型重键拒绝。+32 是入射链首键，不能把普通走线当成接点。
  for (let pos=(begin+3)&~3;pos+8<=data.length;pos+=4) {
    const type=word(pos)&0xffffff;
    if ((type&0xfffdff)===0x60028 && candidates.has(word(pos+4))) put(shapes,word(pos+4),pos);
    if (type===0x60009 && pos+48<=data.length) put(links,word(pos+4),pos);
  }
  const removed=new Set<number>();
  for (const [key,pos] of links) {
    if (!key || pos<0) continue;
    const ka=word(pos+28), kb=word(pos+40);
    const a=shapes.get(ka)??-1, b=shapes.get(kb)??-1;
    const ia=candidates.get(ka)??-1, ib=candidates.get(kb)??-1;
    if (ka===kb || a<0 || b<0 || ia<0 || ib<0 || a+56>data.length || b+56>data.length) continue;
    // 排除动态关联。两端还须同一物理层、同一非空分支、同一已解析网络。
    const layer=word(pos)>>>24;
    if ((word(a+20)|word(b+20))&0x1000) continue;
    if (word(a+32)!==key || word(b+32)!==key || word(a+52) || word(b+52) ||
        !word(a+12) || word(a+12)!==word(b+12) || word(a)>>>24!==layer || word(b)>>>24!==layer) continue;
    const p=board.pours[ia]!, q=board.pours[ib]!, x=p.pts[4]!, y=q.pts[4]!;
    if (p.layerIndex!==layer || q.layerIndex!==layer || p.netName!==q.netName ||
        x.cxMm!==y.cxMm || x.cyMm!==y.cyMm || x.radiusMm!==y.radiusMm ||
        p.holes[0]![0]!.radiusMm!==q.holes[0]![0]!.radiusMm) continue;
    // 相同环带的并仍是原环带。保留一个等价编辑面和原来的内孔。
    const keep=board.pours[Math.min(ia,ib)]!;
    keep.sourceOuter=keep.pts;
    keep.pts=boundary(x);
    removed.add(ia<ib ? kb : ka);
    board.notes.push("CONTACT "+key.toString(16)+": SHAPE "+ka.toString(16)+" U "+kb.toString(16));
  }
  if (removed.size) board.pours=board.pours.filter(p=>!removed.has(p.sourceKey!));
}
