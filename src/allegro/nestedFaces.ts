import { mmToStore } from "./layers.js";
import { ringContainsPin } from "./thermalConnection.js";
import { emptyPt, type AllegroBoard, type AllegroPoly, type AllegroPt } from "./types.js";

type Ring = AllegroPt[];
const vertex=(xMm:number,yMm:number)=>({...emptyPt(),xMm,yMm});

/** 在不经过顶点或弧的竖线上分割闭环。只接受两条水平交边，保留原生弧。 */
function paths(ring:Ring,x:number): Ring[] | undefined {
  const cuts:number[]=[];
  for (let i=0;i<ring.length;i++) {
    const a=ring[(i+ring.length-1)%ring.length]!, b=ring[i]!;
    if (b.xMm===x || (b.isArc && Math.abs(b.cxMm-x)<=b.radiusMm)) return;
    if ((a.xMm<x)===(b.xMm<x)) continue;
    if (b.isArc || a.yMm!==b.yMm) return;
    cuts.push(i);
  }
  if (cuts.length!==2) return;
  const result:Ring[]=[];
  for (const i of cuts) {
    const j=cuts[0]===i ? cuts[1]! : cuts[0]!;
    const run=[vertex(x,ring[i]!.yMm)];
    for (let k=i;k!==j;k=(k+1)%ring.length) run.push(ring[k]!);
    run.push(vertex(x,ring[j]!.yMm));
    result[Number(ring[i]!.xMm>x)]=run;
  }
  return result;
}

/** 反向时把到达点的弧属性一并移到新的终点。 */
function reverse(run:Ring):Ring {
  const out=[run.at(-1)!];
  for(let i=run.length-1;i>0;i--) {
    const a=run[i-1]!, b=run[i]!;
    out.push({...b,xMm:a.xMm,yMm:a.yMm,clockwise:b.isArc && !b.clockwise});
  }
  return out;
}

function open(r:Ring) {
  return r.length>1 && r[0]!.xMm===r.at(-1)!.xMm && r[0]!.yMm===r.at(-1)!.yMm ? r.slice(1) : r;
}

/** 按顶点和弧支撑圆的投影端点枚举开区间。切口两侧共用精确端点，无新增线宽。 */
function faces(outer:Ring,inner:Ring):Ring[] | undefined {
  const a=open(outer), b=open(inner), events=new Set<number>();
  for (const p of [...a,...b]) {
    events.add(mmToStore(p.xMm));
    if (p.isArc) {
      events.add(mmToStore(p.cxMm-p.radiusMm));
      events.add(mmToStore(p.cxMm+p.radiusMm));
    }
  }
  const xs=[...events].sort((x,y)=>x-y);
  for(let i=1;i<xs.length;i++) {
    const low=xs[i-1]!, high=xs[i]!;
    if (high-low<2) continue;
    const x=(low+Math.floor((high-low)/2))/1e6;
    const holes=paths(b,x);
    if (!holes) continue;
    const sides=paths(a,x);
    if (!sides) continue;
    const span=(r:Ring)=>[r[0]!.yMm,r.at(-1)!.yMm].sort((u,v)=>u-v);
    const bounds=span(sides[0]!), window=span(holes[0]!);
    if (!(bounds[0]!<window[0]! && window[1]!<bounds[1]!)) continue;
    // 同侧外边与孔边相向连接，得到两条不自交的材料闭环。
    return sides.map((run,k)=>{
      const hole=holes[k]!, up=(r:Ring)=>r[0]!.yMm<r.at(-1)!.yMm;
      return [...run,...(up(run)===up(hole) ? reverse(hole) : hole),run[0]!];
    });
  }
}

/** 负片多级嵌套的中间岛转为无孔实铜面。只分 ACTUAL，保留同一原始 BASE。 */
export function normalizeNestedFaces(board: AllegroBoard):void {
  if (!board.plotNegByLayer.some(Boolean)) return;
  const contains=(hole:Ring,p:AllegroPoly)=>p.pts.length>=3 && p.pts.every(q=>
    ringContainsPin(hole,mmToStore(q.xMm),mmToStore(q.yMm))===true);
  const groups=new Map<number,AllegroPoly[]>();
  for (const p of board.pours) if (board.plotNegByLayer[p.layerIndex]) {
    if (!groups.has(p.layerIndex)) groups.set(p.layerIndex,[]);
    groups.get(p.layerIndex)!.push(p);
  }
  board.pours=board.pours.flatMap(p=>{
    const list=groups.get(p.layerIndex);
    if (!list || list.length<3 || !p.sourceKey || !p.sourceOuter?.length || !p.sourceHoles || p.holes.length!==1) return [p];
    const hole=p.holes[0]!;
    // 几何包含仅决定是否需要拆面，不改变网络、源键或孔的父子引用。
    if (!list.some(q=>q!==p && q.holes.some(h=>contains(h,p))) ||
        !list.some(q=>q!==p && contains(hole,q))) return [p];
    return faces(p.pts,hole)?.map(pts=>({...p,pts,holes:[]})) ?? [p];
  });
}
