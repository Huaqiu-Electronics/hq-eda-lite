import { filmWindows } from "./filmWindows.js";
import { emptyPt, type AllegroBoard, type AllegroGfx, type AllegroPt } from "./types.js";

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

/** 实填整圆在原生框的内、外边界处分弧。只取有限边的横穿点，人工分带线不参与。
 * 交点回写到原板格，仍由同一实体以原半径和方向完成整周曝光。
 */
function splitFilmDisk(g:AllegroGfx,frames:AllegroGfx[],grid:number):AllegroGfx {
  const c=g.pts[0]!;
  if (!c.isArc || c.widthMm || !(grid>0)) return g;
  const db=(x:number)=>Math.round(x/grid);
  const x=db(c.cxMm),y=db(c.cyMm),r=db(c.radiusMm);
  if (r<=0) return g;
  const cuts=new Map<string,AllegroPt>();
  const collect=(ring:AllegroPt[],points:Map<string,AllegroPt>)=>{
    const add=(a:number,b:number)=>points.set(a+":"+b,{...c,xMm:a*grid,yMm:b*grid});
    let p=ring.at(-1)!;
    for (const q of ring) {
      const vertical=p.xMm===q.xMm;
      const fixed=db(vertical?q.xMm:q.yMm);
      const d=Math.abs(fixed-(vertical?x:y));
      const a=db(vertical?p.yMm:p.xMm),b=db(vertical?q.yMm:q.xMm);
      p=q;
      if (d>=r) continue;
      // 先按未舍入的根判定边长。交点落在端点格或两个根落入同一格时不拆该环。
      const delta=Math.sqrt((r-d)*(r+d));
      for (const u of [1,-1]) {
        const z=(vertical?y:x)+u*delta;
        if (z<Math.min(a,b) || z>Math.max(a,b)) continue;
        const v=Math.round(z);
        if (v===a || v===b || v===(vertical?y:x)) return false;
        if (vertical) add(fixed,v); else add(v,fixed);
      }
    }
    return true;
  };
  for (const f of frames) {
    // 只处理同一个源框的外界和透明孔均被穿过的复合开窗。只碰外壁的独立暗圆保持整周。
    const points=new Map<string,AllegroPt>();
    if (!collect(f.pts,points) || !points.size || points.size%2) continue;
    const outside=points.size;
    if (!f.holes!.every(h=>collect(h,points)) || points.size===outside || points.size%2) continue;
    for (const [k,p] of points) cuts.set(k,p);
  }
  if (!cuts.size || cuts.size%2) return g;
  const angle=(p:AllegroPt)=>Math.atan2(p.yMm-c.cyMm,p.xMm-c.cxMm);
  return {...g,pts:[...cuts.values()].sort((a,b)=>(c.clockwise?-1:1)*(angle(a)-angle(b)))};
}

/** 装配框先按各自局部内孔分带。正片中由这些条带和铜面共同围成的空域再按层曝光。
 * 保留原生闭合面直至 ACTUAL 可用，未通过分带校验的图形仍走原路径。
 */
export function resolveFilmFrames(board:AllegroBoard) {
  const parts=new Map<AllegroGfx,AllegroGfx[]>();
  const layers=new Map<number,AllegroGfx[]>();
  for (const g of board.gfx) {
    if (g.use!=="etch" || !g.filmMember16 || !g.filled || !g.holes?.length) continue;
    const strips=filmFrameFaces(g);
    parts.set(g,strips);
    if (strips[0]===g || g.pts.length<4 || board.plotNegByLayer[g.layerIndex]!==false) continue;
    if (!layers.has(g.layerIndex)) layers.set(g.layerIndex,[]);
    layers.get(g.layerIndex)!.push(g);
  }
  for (const [lid,frames] of layers) {
    for (const g of board.gfx) {
      if (g.layerIndex!==lid || g.use!=="etch" || !g.filmMember16 || !g.filled || g.holes?.length || g.pts.length!==1) continue;
      const disk=splitFilmDisk(g,frames,board.units?.rawToMm(1) ?? 0);
      if (disk!==g) parts.set(g,[disk]);
    }
    const holes=filmWindows(frames.map(g=>[g.pts,...g.holes!]),board.pours.filter(p=>p.layerIndex===lid),
      !!board.etchAfterPadsByLayer?.[lid]);
    if (!holes.length) continue;
    // 整个曝光组共用一个面对象，序号先遍历实填条带，再遍历层级开窗；无孔独立图形留在原阶段。
    const dark=frames.flatMap(g=>parts.get(g)!);
    for (const g of frames) parts.set(g,[]);
    parts.set(frames[0]!,[{...dark[0]!,filmOuters:dark.slice(1).map(g=>g.pts),holes}]);
  }
  if (parts.size) board.gfx=board.gfx.flatMap(g=>parts.get(g) ?? [g]);
}
