/** 实际导体与开窗共享的有限边运算。坐标为设计毫米值，只有新交点才落板格。 */
import type { AllegroPt } from "./types.js";

export type XY = Pick<AllegroPt,"xMm"|"yMm">;
export type Hit = XY & { order:number };

/** 从起点起算有向角。首尾同点的整圆由 diskKey 另行识别。 */
export function travel(start:XY, edge:AllegroPt, end:XY):number {
  const a = Math.atan2(end.yMm-edge.cyMm,end.xMm-edge.cxMm)
          - Math.atan2(start.yMm-edge.cyMm,start.xMm-edge.cxMm);
  const d = edge.clockwise ? -a : a;
  return d < 0 ? d+2*Math.PI : d;
}

/** 有限有向边与支撑圆的真交点。相切、共圆和端点都不切开原边。 */
export function crossings(p:AllegroPt,q:AllegroPt,c:AllegroPt):Hit[] {
  const x=c.cxMm,y=c.cyMm,r=c.radiusMm, hits:Hit[]=[];
  if (q.isArc) {
    const dx=q.cxMm-x, dy=q.cyMm-y, d2=dx*dx+dy*dy, s=q.radiusMm;
    if (!(d2>(r-s)**2 && d2<(r+s)**2)) return hits;
    const t=(d2+(r-s)*(r+s))/(2*d2), h=Math.sqrt(r*r/d2-t*t);
    const angle=travel(p,q,q);
    for (const k of [-h,h]) {
      const point={xMm:x+dx*t-dy*k,yMm:y+dy*t+dx*k};
      const order=travel(p,q,point);
      if (order>0 && order<angle) hits.push({...point,order});
    }
  } else {
    if (Math.min(p.xMm,q.xMm)>x+r || Math.max(p.xMm,q.xMm)<x-r ||
        Math.min(p.yMm,q.yMm)>y+r || Math.max(p.yMm,q.yMm)<y-r) return hits;
    const dx=q.xMm-p.xMm, dy=q.yMm-p.yMm, u=p.xMm-x,v=p.yMm-y;
    const a=dx*dx+dy*dy, b=u*dx+v*dy, disc=a*r*r-(u*dy-v*dx)**2;
    if (!(disc>0)) return hits;
    for (const order of [(-b-Math.sqrt(disc))/a,(-b+Math.sqrt(disc))/a]) {
      if (order>0 && order<1) hits.push({xMm:p.xMm+order*dx,yMm:p.yMm+order*dy,order});
    }
  }
  return hits.sort((a,b)=>a.order-b.order);
}

export function location(p:XY,grid:number):XY {
  return {xMm:Math.round(p.xMm/grid)*grid,yMm:Math.round(p.yMm/grid)*grid};
}

export function same(a:XY,b:XY,grid:number):boolean {
  return Math.round(a.xMm/grid)===Math.round(b.xMm/grid) && Math.round(a.yMm/grid)===Math.round(b.yMm/grid);
}

/** 同向直边共用正长区间，轴向分段不改变这段公共边。禁止使用落格坐标合并相邻边。
 * 调用方先核对无笔宽闭环。排除零长边、反向边、共点和弧弦。
 */
export function sharedStraightEdge(a:AllegroPt[],b:AllegroPt[]) {
  const overlap=(x:number,y:number,s:number,t:number) =>
    x<y && s<t ? Math.max(x,s)<Math.min(y,t) : x>y && s>t && Math.max(y,t)<Math.min(x,s);
  for (let j=1;j<b.length;j++) {
    const u=b[j-1]!,v=b[j]!;
    if (v.isArc || (u.xMm===v.xMm && u.yMm===v.yMm)) continue;
    for (let i=1;i<a.length;i++) {
      const p=a[i-1]!,q=a[i]!;
      if (q.isArc) continue;
      if (p.xMm===u.xMm && p.yMm===u.yMm && q.xMm===v.xMm && q.yMm===v.yMm) return true;
      // 恒定坐标直接比较原值，投影用开区间。斜边只接受双端完全相同的情形。
      if (p.xMm===q.xMm && p.xMm===u.xMm && u.xMm===v.xMm && overlap(p.yMm,q.yMm,u.yMm,v.yMm)) return true;
      if (p.yMm===q.yMm && p.yMm===u.yMm && u.yMm===v.yMm && overlap(p.xMm,q.xMm,u.xMm,v.xMm)) return true;
    }
  }
  return false;
}

/** 整圆被一条直边截为弓形。交点落格后，用原半径和圆心侧确定唯一支撑圆。 */
export function chordArc(a:AllegroPt,b:AllegroPt):AllegroPt {
  const dx=b.xMm-a.xMm,dy=b.yMm-a.yMm,length2=dx*dx+dy*dy;
  const side=dx*(b.cyMm-a.yMm)-dy*(b.cxMm-a.xMm);
  const h2=b.radiusMm*b.radiusMm/length2-0.25;
  // 直径、重合端点或落格弦超过直径时，不推断圆心方向或增大半径。
  if (!side || !length2 || !(h2>=0)) return b;
  const k=Math.sign(side)*Math.sqrt(h2);
  return {...b,cxMm:a.xMm+dx/2-dy*k,cyMm:a.yMm+dy/2+dx*k};
}
