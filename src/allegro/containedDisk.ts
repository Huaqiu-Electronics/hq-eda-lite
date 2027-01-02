/** 复合开窗中的独立圆孔。严格包含时才允许将原孔拆为裁后轮廓与公共圆孔。 */
import { mmToStore } from "./layers.js";
import { ringContainsPin } from "./thermalConnection.js";
import type { AllegroPt } from "./types.js";

/** 用整数纳米验证整个圆盘不接触任何一条边。调用方已核实原生整圆与闭合环。 */
export function containsOpenDisk(ring:AllegroPt[],disk:AllegroPt) {
  const x=mmToStore(disk.cxMm),y=mmToStore(disk.cyMm),r=BigInt(mmToStore(disk.radiusMm));
  if (r<=0n || ringContainsPin(ring,x,y)!==true) return false;
  const len2=(a:bigint,b:bigint)=>a*a+b*b;
  const far=(cross:bigint,a:bigint,b:bigint)=>cross*cross>r*r*len2(a,b);
  for(let i=1;i<ring.length;i++) {
    const p=ring[i-1]!, q=ring[i]!;
    const ax=BigInt(mmToStore(p.xMm)-x),ay=BigInt(mmToStore(p.yMm)-y);
    const bx=BigInt(mmToStore(q.xMm)-x),by=BigInt(mmToStore(q.yMm)-y);
    if (len2(ax,ay)<=r*r || len2(bx,by)<=r*r) return false;
    const det=ax*by-ay*bx;
    if (!q.isArc) {
      // 垂足在段外时最近的端点已通过严格距离检查。
      if (ax*bx+ay*by>=len2(ax,ay) || ax*bx+ay*by>=len2(bx,by) || far(det,bx-ax,by-ay)) continue;
      return false;
    }
    const cx=BigInt(mmToStore(q.cxMm)-x),cy=BigInt(mmToStore(q.cyMm)-y),s=BigInt(mmToStore(q.radiusMm));
    // 两个圆周严格分离，或整个盘在有向弦背向圆弧的一侧。
    if (len2(cx,cy)>(s+r)**2n || len2(cx,cy)<(s-r)**2n) continue;
    const sign=q.clockwise ? -1n : 1n;
    if (det*sign>0n && far(det,bx-ax,by-ay)) continue;
    // 劣弧在首尾半径围成的扇区内。任意一条射线的外半平面即可证明相离。
    const u=ax-cx,v=ay-cy,w=bx-cx,z=by-cy;
    if (sign*(u*z-v*w)<=0n) return false;
    const first=sign*(v*cx-u*cy),last=sign*(cy*w-cx*z);
    if ((first<0n && far(first,u,v)) || (last<0n && far(last,w,z))) continue;
    return false;
  }
  return true;
}

/** 在工程整数纳米上检验两个不同的支撑圆内切。只供同一源弧的两个交点同格时使用。 */
export function internallyTangent(outer:AllegroPt, inner:AllegroPt) {
  const delta=BigInt(mmToStore(outer.radiusMm))-BigInt(mmToStore(inner.radiusMm));
  const x=BigInt(mmToStore(outer.cxMm))-BigInt(mmToStore(inner.cxMm));
  const y=BigInt(mmToStore(outer.cyMm))-BigInt(mmToStore(inner.cyMm));
  return delta>0n && mmToStore(inner.radiusMm)>0 && x*x+y*y===delta*delta;
}
