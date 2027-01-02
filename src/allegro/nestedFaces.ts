import { mmToStore } from "./layers.js";
import { ringContainsPin } from "./thermalConnection.js";
import type { AllegroBoard, AllegroPoly, AllegroPt as P } from "./types.js";

type Ring=P[];

/** 端点与有向弧上的径向极值共同确定在单位轴上的投影。 */
function project(a:P,b:P,x:number,y:number) {
  const u=a.xMm*x+a.yMm*y,v=b.xMm*x+b.yMm*y;
  let lo=Math.min(u,v),hi=Math.max(u,v);
  if (b.isArc) for (const sign of [-1,1]) {
    const px=b.cxMm+sign*b.radiusMm*x,py=b.cyMm+sign*b.radiusMm*y;
    const side=(b.xMm-a.xMm)*(py-a.yMm)-(b.yMm-a.yMm)*(px-a.xMm);
    if (side!==0 && (side>0)!==b.clockwise) continue;
    const dot=px*x+py*y;
    lo=Math.min(lo,dot);
    hi=Math.max(hi,dot);
  }
  return {lo,hi};
}

/** 只用分离轴证明不接触，向外包至整数纳米，不能用弧弦近似边界。 */
function apart(a:P,b:P,c:P,d:P) {
  const axis=(x:number,y:number)=>{
    const len=Math.hypot(x,y);
    if (!(len>0)) return false;
    const s=project(a,b,x/len,y/len),t=project(c,d,x/len,y/len);
    return Math.ceil(s.hi*1e6)<Math.floor(t.lo*1e6) || Math.ceil(t.hi*1e6)<Math.floor(s.lo*1e6);
  };
  return axis(1,0) || axis(0,1) || axis(a.yMm-b.yMm,b.xMm-a.xMm) || axis(c.yMm-d.yMm,d.xMm-c.xMm);
}

function separated(outer:Ring,hole:Ring) {
  const same=(a:P,b:P)=>a.xMm===b.xMm && a.yMm===b.yMm;
  const first=(r:Ring)=>same(r[0]!,r.at(-1)!) ? 1 : 0;
  const invalid=(a:P,b:P)=>b.widthMm || (b.isArc && !(b.radiusMm>0)) || same(a,b);
  for (let i=first(outer);i<outer.length;i++) {
    const a=outer.at(i-1)!,b=outer[i]!;
    if (invalid(a,b)) return false;
    for (let j=first(hole);j<hole.length;j++) {
      const c=hole.at(j-1)!,d=hole[j]!;
      if (invalid(c,d) || !apart(a,b,c,d)) return false;
    }
  }
  return true;
}

/** 一层一次提交。每个岛所有宿主的深度必须恰好构成从零开始的单链。 */
function assign(group:AllegroPoly[]) {
  if (group.length<3) return;
  const ancestors=group.map(()=>new Set<number>());
  for (const [j,host] of group.entries()) {
    if (!host.sourceKey || host.pts.length<3) return;
    for (const h of host.holes) {
      if (h.length<3) continue;
      for (const [i,{pts}] of group.entries()) {
        if (i===j || pts.length<3 || !pts.every(q=>
          ringContainsPin(h,mmToStore(q.xMm),mmToStore(q.yMm))===true)) continue;
        // 所有顶点在孔内仍可能跨过凹口。必须逐边排除穿出、相切和重复归属。
        if (!separated(pts,h) || ancestors[i]!.has(j)) return;
        ancestors[i]!.add(j);
      }
    }
  }
  if (!ancestors.some(chain=>chain.size>=2)) return;
  for (const chain of ancestors) {
    const levels=new Set<number>();
    for (const j of chain) {
      const above=ancestors[j]!;
      if (above.size>=chain.size || [...above].some(parent=>!chain.has(parent))) return;
      levels.add(above.size);
    }
    if (levels.size!==chain.size) return;
  }
  // 正式次序由 1 开始，0 留给没有导入顺序的工程。
  group.forEach((p,i)=>{p.negativeOrder=ancestors[i]!.size+1;});
}

/** 多级负片只记录曝光次序。原始环和孔、BASE 及热焊盘连接均不变。 */
export function normalizeNestedFaces(board:AllegroBoard):void {
  const groups=new Map<number,AllegroPoly[]>();
  for (const p of board.pours) {
    delete p.negativeOrder;
    if (!board.plotNegByLayer[p.layerIndex]) continue;
    if (!groups.has(p.layerIndex)) groups.set(p.layerIndex,[]);
    groups.get(p.layerIndex)!.push(p);
  }
  for (const group of groups.values()) assign(group);
}
