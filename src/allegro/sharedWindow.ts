/** 正片同网 ACTUAL 的共边孔。仅验证包含关系，不以包围框或顶点数量选孔。 */
import type { AllegroPt as P } from "./types.js";
import { mmToStore } from "./layers.js";
import { ringContainsPin } from "./thermalConnection.js";
import { travel, sharedStraightEdge, same, type XY } from "./windowEdges.js";

type Ring=P[];
const eq=(p:XY,q:XY)=>p.xMm===q.xMm && p.yMm===q.yMm;

// 在原坐标上验证公共端点。弧的弦不能充当边，斜边仅接受原端点。
function onEdge(p:P,a:P,b:P) {
  if (eq(p,a) || eq(p,b)) return true;
  if (b.isArc) return false;
  const between=(x:number,s:number,t:number)=>Math.min(s,t)<x && x<Math.max(s,t);
  return (a.xMm===b.xMm && p.xMm===a.xMm && between(p.yMm,a.yMm,b.yMm)) ||
    (a.yMm===b.yMm && p.yMm===a.yMm && between(p.xMm,a.xMm,b.xMm));
}

/** 真交点不能忽略。只有原端点本身在对边且与解析根同格时才是已知接点。 */
export function knownContact(h:XY,p:P,q:P,s:P,t:P,grid:number) {
  return ((same(h,p,grid) && onEdge(p,s,t)) || (same(h,q,grid) && onEdge(q,s,t)) ||
    (same(h,s,grid) && onEdge(s,p,q)) || (same(h,t,grid) && onEdge(t,p,q)));
}

export function commonArc(a:P,b:P,c:P,d:P) {
  return b.isArc && d.isArc && eq(a,c) && eq(b,d) && b.clockwise===d.clockwise &&
    mmToStore(b.cxMm)===mmToStore(d.cxMm) && mmToStore(b.cyMm)===mmToStore(d.cyMm) &&
    mmToStore(b.radiusMm)===mmToStore(d.radiusMm);
}

/** 仅在已排除内部穿越后调用。把轴向直边按对方端点分段，非公共开段内外性恒定。 */
function side(r:Ring,other:Ring,inside:boolean) {
  const hit=(x:number,y:number)=>ringContainsPin(other,mmToStore(x),mmToStore(y));
  let strict=false;
  for (let i=1;i<r.length;i++) {
    const a=r[i-1]!, b=r[i]!;
    if (eq(a,b)) return false;
    let contact=false, shared=false;
    const cuts=new Set<number>([0,1]);
    for (let j=1;j<other.length;j++) {
      const c=other[j-1]!, d=other[j]!;
      if (onEdge(b,c,d)) contact=true;
      if (b.isArc) {
        if (commonArc(a,b,c,d)) shared=true;
        // 非完整共圆段没有唯一的接点分解。
        else if (d.isArc && b.cxMm===d.cxMm && b.cyMm===d.cyMm && b.radiusMm===d.radiusMm &&
          (travel(a,b,c)<travel(a,b,b) && !eq(a,c) || travel(c,d,a)<travel(c,d,d) && !eq(a,c))) return false;
      } else if (!d.isArc && eq(a,c) && eq(b,d)) shared=true;
      else if (!eq(d,a) && !eq(d,b) && onEdge(d,a,b)) {
        cuts.add(a.xMm===b.xMm ? (d.yMm-a.yMm)/(b.yMm-a.yMm) : (d.xMm-a.xMm)/(b.xMm-a.xMm));
      }
    }
    if (!contact && hit(b.xMm,b.yMm)!==inside) return false;
    if (shared) continue;
    if (b.isArc) {
      const angle=Math.atan2(a.yMm-b.cyMm,a.xMm-b.cxMm)+(b.clockwise?-1:1)*travel(a,b,b)/2;
      if (hit(b.cxMm+b.radiusMm*Math.cos(angle),b.cyMm+b.radiusMm*Math.sin(angle))!==inside) return false;
      strict=true;
      continue;
    }
    const ts=[...cuts].sort((u,v)=>u-v);
    for (let k=1;k<ts.length;k++) {
      const f=(ts[k-1]!+ts[k]!)/2;
      const mid={...a,xMm:a.xMm+(b.xMm-a.xMm)*f,yMm:a.yMm+(b.yMm-a.yMm)*f};
      const common=other.some((d,j)=>j>0 && !d.isArc && onEdge(mid,other[j-1]!,d) &&
        sharedStraightEdge([a,b],[other[j-1]!,d]));
      if (common) continue;
      if (hit(mid.xMm,mid.yMm)!==inside) return false;
      strict=true;
    }
  }
  return strict;
}

/** 双向验证，排除仅接触、同形、各自伸出以及相反侧的情形。 */
export function containedSharedWindow(outer:Ring,inner:Ring,noCrossing:()=>boolean) {
  return sharedStraightEdge(outer,inner) && noCrossing() && side(inner,outer,true) && side(outer,inner,false);
}
