import { emptyPt, type AllegroGfx, type AllegroPt } from "./types.js";

/** 同心整圆环沿直径拆成两块，保留真实半圆，内弧方向与外弧相反。 */
function annulus(g: AllegroGfx): AllegroGfx[] {
  const a=g.pts[0]!, b=g.holes![0]![0];
  if (!a.isArc || !b?.isArc || g.holes!.length!==1 || g.holes![0]!.length!==1 ||
    a.cxMm!==b.cxMm || a.cyMm!==b.cyMm || !(a.radiusMm>b.radiusMm && b.radiusMm>0)) return [g];
  const end=(p:AllegroPt,k:number,arc:boolean)=>({
    ...(arc ? p : emptyPt()), xMm:a.cxMm+k*p.radiusMm, yMm:a.cyMm,
    clockwise:arc && p===a });
  return [1,-1].map(k=>({...g,holes:[],pts:[
    end(a,k,false),end(a,-k,true),end(b,-k,false),end(b,k,true)]}));
}

/** 铜片附加图形的内孔只在所属图形内透明。按孔边精确分带，避免擦除下层导体。 */
export function filmFrameFaces(g: AllegroGfx): AllegroGfx[] {
  if (!g.filled || !g.holes?.length) return [g];
  if (g.pts.length===1) return annulus(g);
  const cuts=new Set<number>();
  const edges: {x:number,b:number,t:number,outer:boolean}[]=[];
  for (const ring of [g.pts,...g.holes]) {
    if (ring.length<4) return [g];
    for (let i=0;i<ring.length;i++) {
      const p=ring[i]!, q=ring[(i+1)%ring.length]!;
      if (p.isArc || (p.xMm===q.xMm)===(p.yMm===q.yMm)) return [g];
      cuts.add(p.yMm);
      if (p.xMm===q.xMm) edges.push({x:p.xMm,b:Math.min(p.yMm,q.yMm),t:Math.max(p.yMm,q.yMm),outer:ring===g.pts});
    }
  }
  // 两相邻纵坐标之间，所有竖边的顺序和覆盖区间不变。
  edges.sort((a,b)=>a.x-b.x);
  const ys=[...cuts].sort((a,b)=>a-b), faces: AllegroGfx[]=[];
  const pt=(xMm:number,yMm:number)=>({...emptyPt(),xMm,yMm});
  for (let i=1;i<ys.length;i++) {
    const y=ys[i-1]!, t=ys[i]!;
    let start: number|undefined, outer=false;
    for (const e of edges) {
      if (e.b>=t || e.t<=y) continue;
      if (!e.outer && !outer) return [g];
      if (e.outer) outer=!outer;
      if (start===undefined) start=e.x;
      else {
        if (e.x<=start) return [g];
        faces.push({...g,holes:[],pts:[pt(start,y),pt(start,t),pt(e.x,t),pt(e.x,y)]});
        start=undefined;
      }
    }
    if (outer || start!==undefined) return [g];
  }
  return faces.length ? faces : [g];
}
