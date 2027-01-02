import { voidCirclePoint } from "./ring16.js";
import type { AllegroBoard, AllegroPoly, AllegroPt } from "./types.js";

/** 只认由一条原生零宽闭弧四分的外圆。四条独立弧不自动合并。 */
export function nativeDisk(ring: AllegroPt[]) {
  if (ring.length!==5) return false;
  const a=ring[4]!;
  return a.radiusMm>0 && ring[0]!.xMm===a.xMm && ring[0]!.yMm===a.yMm &&
    ring.slice(1).every(e=>e.singleCircle && e.isArc && e.widthMm===0 && e.clockwise===a.clockwise &&
      e.cxMm===a.cxMm && e.cyMm===a.cyMm && e.radiusMm===a.radiusMm);
}

/** 核对 VOID 原生整圆的三等分端点及入弧，不接受热桥、弦或裁过的圆窗。 */
export function wholeVoid(ring: AllegroPt[]) {
  if (ring.length!==4 || !(ring[0]!.radiusMm>0)) return false;
  const h=ring[0]!;
  return ring.every((pt,i)=>{
    const xy=voidCirclePoint(h.cxMm,h.cyMm,h.radiusMm,i);
    return pt.isArc && !pt.clockwise && pt.widthMm===0 && pt.cxMm===h.cxMm && pt.cyMm===h.cyMm &&
      pt.radiusMm===h.radiusMm && pt.xMm===xy.xMm && pt.yMm===xy.yMm;
  });
}

function ringCount(pts: AllegroPt[]) {
  if (pts.length<2) return pts.length;
  const a=pts[0]!, b=pts[pts.length-1]!;
  return a.xMm===b.xMm && a.yMm===b.yMm ? pts.length-1 : pts.length;
}

function inDisk(x: number, y: number, cx: number, cy: number, r: number) {
  const dx=x-cx, dy=y-cy;
  return dx*dx+dy*dy<=r*r;
}

function segHitsDisk(x1: number, y1: number, x2: number, y2: number, cx: number, cy: number, r: number) {
  const dx=x2-x1, dy=y2-y1, a=dx*dx+dy*dy;
  if (!(a>0)) return inDisk(x1,y1,cx,cy,r);
  let t=-((x1-cx)*dx+(y1-cy)*dy)/a;
  t=Math.max(0, Math.min(1, t));
  return inDisk(x1+t*dx, y1+t*dy, cx, cy, r);
}

function sweepContains(ang: number, a0: number, a1: number, clockwise: boolean) {
  const tau=Math.PI*2;
  const norm=(v: number)=>{
    let x=v%tau;
    if (x<0) x+=tau;
    return x;
  };
  const start=norm(a0), end=norm(a1), mid=norm(ang);
  if (clockwise) {
    const span=norm(start-end);
    return norm(start-mid)<=span;
  }
  const span=norm(end-start);
  return norm(mid-start)<=span;
}

function arcHitsDisk(a: AllegroPt, b: AllegroPt, cx: number, cy: number, r: number) {
  if (inDisk(a.xMm,a.yMm,cx,cy,r) || inDisk(b.xMm,b.yMm,cx,cy,r)) return true;
  const acx=b.cxMm, acy=b.cyMm, ar=b.radiusMm;
  const dx=cx-acx, dy=cy-acy, d=Math.hypot(dx,dy);
  const a0=Math.atan2(a.yMm-acy, a.xMm-acx);
  const a1=Math.atan2(b.yMm-acy, b.xMm-acx);
  const check=(x: number, y: number)=>sweepContains(Math.atan2(y-acy,x-acx), a0, a1, b.clockwise) &&
    inDisk(x,y,cx,cy,r);
  if (!(d>0)) return ar<=r;
  const ux=dx/d, uy=dy/d;
  return check(acx+ux*ar, acy+uy*ar) || check(acx-ux*ar, acy-uy*ar);
}

function pointInRing(x: number, y: number, pts: AllegroPt[], count: number) {
  let inside=false;
  for (let i=0, j=count-1; i<count; j=i++) {
    const pi=pts[i]!, pj=pts[j]!;
    if ((pi.yMm>y)!==(pj.yMm>y) && x<(pj.xMm-pi.xMm)*(y-pi.yMm)/(pj.yMm-pi.yMm)+pi.xMm) inside=!inside;
  }
  return inside;
}

/** 实心岛与整圆 VOID 相交：顶点入圆、边穿过圆盘，或圆心落在岛内。 */
export function islandHitsDisk(pts: AllegroPt[], cx: number, cy: number, r: number) {
  const count=ringCount(pts);
  if (count<3 || !(r>0)) return false;
  if (pointInRing(cx, cy, pts, count)) return true;
  for (let i=0; i<count; i++) {
    const a=pts[i]!, b=pts[(i+1)%count]!;
    if (b.isArc && b.radiusMm>0) {
      if (arcHitsDisk(a, b, cx, cy, r)) return true;
    } else if (segHitsDisk(a.xMm, a.yMm, b.xMm, b.yMm, cx, cy, r)) return true;
  }
  return false;
}

/**
 * 同层 ACTUAL 的整孔严格包含独立同心实心岛时先清孔再保岛。
 * 同网无孔岛若与另一铜区的整圆 VOID 相交，也在清孔之后曝光。
 * 同心规则不看网络；相交规则要求双方都有同一非空网名。BASE 不决定顺序。
 */
export function resolvePourOrder(board: AllegroBoard) {
  // 负片整层同时赋序，不能将深层嵌套截为 8 位。
  const orders=Uint32Array.from(board.pours,p=>p.negativeOrder ?? 0);
  const positive=(p: AllegroPoly)=>p.layerIndex>=0 && p.layerIndex<board.copperCount &&
    !board.plotNegByLayer?.[p.layerIndex] && p.pts.length>=3;
  const center=(p: AllegroPoly, a: AllegroPt)=>[p.layerIndex,a.cxMm,a.cyMm].join("/");
  const radii=new Map<string, number>();
  const disks: number[]=[];
  // 只索引存在实心岛的圆心。各源实例都保留，不能按位置去重。
  for (const [i,p] of board.pours.entries()) {
    if (!positive(p) || p.holes?.length || !nativeDisk(p.pts)) continue;
    disks.push(i);
    radii.set(center(p,p.pts[4]!), 0);
  }
  for (const p of board.pours) {
    if (!positive(p) || !disks.length) continue;
    for (const hole of p.holes??[]) {
      if (hole.length!==4) continue;
      const key=center(p, hole[0]!), r=radii.get(key);
      if (r!==undefined && wholeVoid(hole)) radii.set(key, Math.max(r, hole[0]!.radiusMm));
    }
  }
  // 严格包含使用原生毫米值。共边、非同心及有孔嵌套不改变先后。
  for (const i of disks) {
    const p=board.pours[i]!, arc=p.pts[4]!;
    if (arc.radiusMm<radii.get(center(p, arc))!) orders[i]=1;
  }
  // 同网无孔岛若被后画清除切开，须在该层 CLEAR 之后再曝光。异网、负片和有孔岛不进入。
  const holes=new Map<string, { host: number; cx: number; cy: number; r: number }[]>();
  for (const [i,p] of board.pours.entries()) {
    if (!positive(p) || !p.netName) continue;
    for (const hole of p.holes??[]) {
      if (!wholeVoid(hole)) continue;
      const key=`${p.layerIndex}/${p.netName}`;
      const list=holes.get(key) ?? [];
      list.push({ host: i, cx: hole[0]!.cxMm, cy: hole[0]!.cyMm, r: hole[0]!.radiusMm });
      holes.set(key, list);
    }
  }
  if (!holes.size) return orders;
  for (const [i,p] of board.pours.entries()) {
    if (orders[i] || !positive(p) || p.holes?.length || !p.netName) continue;
    const list=holes.get(`${p.layerIndex}/${p.netName}`);
    if (!list) continue;
    if (list.some(h=>h.host!==i && islandHitsDisk(p.pts, h.cx, h.cy, h.r))) orders[i]=1;
  }
  return orders;
}
