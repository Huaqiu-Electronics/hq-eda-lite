/** 原生工具圆与圆盘的有向公切、轴向分段及落格。长度单位为 DBU。 */
import { meanCircle, intersectsCell, type XY, type Support, type ArcJoin } from "./clearanceArcs25.js";
import { emptyPt, type AllegroPt } from "./types.js";

type Node = {q:XY; arc?:AllegroPt};
export const sub=([x,y]:XY,[u,v]:XY):XY=>[x-u,y-v];
export const add=([x,y]:XY,[u,v]:XY):XY=>[x+u,y+v];
export const mul=([x,y]:XY,s:number):XY=>[s*x,s*y];
export const perp=([x,y]:XY):XY=>[-y,x];
export const eq=([x,y]:XY,[u,v]:XY)=>x===u && y===v;
export const cross=([x,y]:XY,[u,v]:XY)=>x*v-y*u;
export const dot=([x,y]:XY,[u,v]:XY)=>x*u+y*v;
export const round=([x,y]:XY):XY=>[Math.round(x),Math.round(y)];
export const line=(q:XY):Node=>({q});
export const circle=(center:XY,radius:number):Support=>({center,radius,kinds:new Set()});

// 落格端点确定弦中垂线。把解析圆心投影到该直线，保证输出弧与两端精确相接。
export function curve(start:XY,q:XY,center:XY,sign:number,scale:number,r?:number):Node {
  // 精确公切工具圆的圆心一般不在格点上。先以实数圆心计算两端距离，再做三值均径。
  const arc=r && meanCircle(start,q,{...emptyPt(),isArc:true,clockwise:sign<0},circle(center,r),scale,[start,q]);
  if (arc) return {q,arc};
  const d=sub(q,start);
  const o=add(center,mul(d,dot(sub(mul(add(start,q),0.5),center),d)/dot(d,d)));
  return {q,arc:{...emptyPt(),isArc:true,clockwise:sign<0,cxMm:o[0]/scale,cyMm:o[1]/scale,radiusMm:Math.hypot(...sub(start,o))/scale}};
}

// 求有向直线与圆的公切过渡。选进入扩张圆的交点，另一根对应返回支。
// 正半径表示原生反向工具弧，半径为零时两条边直接相交。
export function contact(tip:XY,dir:XY,sign:number,pad:Support,r:number) {
  const d=mul(dir,1/Math.hypot(...dir));
  const shift=mul(perp(d),-sign*r);
  const rel=sub(pad.center,add(tip,shift));
  const h2=(pad.radius+r)**2-cross(d,rel)**2;
  if (h2<=0) return;
  const t=dot(rel,d)-Math.sqrt(h2);
  const at=add(tip,mul(d,t)), center=add(at,shift);
  const onPad=add(center,mul(sub(pad.center,center),r/(pad.radius+r)));
  return {t,center,P:round(at),Q:round(onPad)};
}

type Contact=NonNullable<ReturnType<typeof contact>>;

// 只接受本环在同一支撑圆上合并的原生弧。反向窗口需要同时反转
// 关节点的顺序。夹在同一矩形两角间的大弧保持原环序，只处理进入端。
function axialJoin(pad:Support,e:XY,old:XY,far:XY,joins:ArcJoin[],mode:"edge"|"slot"|"terminal") {
  const {center:O,radius:R}=pad;
  const found=joins.filter(j=>j.radius===R && eq(j.center,O) && j.joints.length &&
    ((eq(j.start,old) && eq(j.end,far)) || (eq(j.start,far) && eq(j.end,old))));
  if (found.length!==1) return false;
  const [arc]=found, forward=eq(arc.start,old);
  if (!forward && mode!=="edge") return false;
  const axis=mul(e,R), joints=arc.joints;
  if (!eq(joints[forward?0:joints.length-1],sub(O,axis))) return false;
  return mode!=="slot" || (joints.length===2 && eq(joints[1],add(O,axis)));
}

// e 是余弧起始半径方向，v 是该点的切向。两条切线的交点沿 v
// 距切点 f*tan(θ/2)。跨过象限平分线时加入中间切线，沿两条切线
// 各回退相同的整数 DBU，再分别落格。不能先落格圆心或切线交点。
function tangentNodes(C:XY,e:XY,v:XY,pad:Support,f:number,Q:XY) {
  const ray=sub(pad.center,C), h=pad.radius+f;
  const x=dot(ray,e), y=dot(ray,v);
  if (!(x>0 && y>0 && f>0) || x===y || !eq(round(add(C,mul(ray,f/h))),Q)) return;
  const at=add(C,mul(e,f)), length=f*y/(h+x), M=add(at,mul(v,length));
  let nodes=[round(M)];
  if (y>x) {
    const half=f*y/(h+x+Math.sqrt(2*h*(h+x)));
    const retreat=Math.floor(length-half);
    if (!retreat) return;
    const tangent=mul(sub(mul(v,x),mul(e,y)),1/h);
    nodes=[round(sub(M,mul(v,retreat))),round(add(M,mul(tangent,retreat)))];
  }
  // 量化后不允许零长边、反向切边或折返。
  const path=[round(at),...nodes,Q];
  for (let i=1;i<path.length;i++) {
    const step=sub(path[i],path[i-1]);
    if (dot(step,v)<=0 || (i===1?dot(step,e)!==0:dot(step,e)>=0)) return;
    if (i>1 && cross(sub(path[i-1],path[i-2]),step)*cross(e,v)<=0) return;
  }
  return nodes.map(line);
}

/** 用 25.1 原弧的轴点确定分段所在的一侧。直边进圆盘，先走一个
 * 完整象限。走线在圆盘中心终止时，直接由轴向切线进入余弧。 */
export function toolSegments(pad:Support,d:XY,sign:number,hit:Contact,f:number,scale:number,
                             old:XY,far:XY,joins:ArcJoin[],mode:"edge"|"slot"|"terminal") {
  if (dot(d,d)!==1 || Math.abs(sign)!==1 || !Number.isSafeInteger(f) || f<=0) return;
  const terminal=mode==="terminal", {center:C,P,Q}=hit;
  const e=terminal?mul(perp(d),sign):d, v=terminal?d:mul(perp(d),-sign);
  if (!axialJoin(pad,e,old,far,joins,mode)) return;
  const before=sub(pad.center,old);
  if (dot(before,e)<=0 || dot(before,v)<=0 || !intersectsCell(old,pad) || !intersectsCell(Q,pad)) return;
  const nodes=tangentNodes(C,e,v,pad,f,Q);
  if (!nodes) return;
  // 走线端的 P 已在第一条切线上，延长该线到首个折点，无须保留 P。
  if (terminal) {
    if (!eq(add(round(C),mul(e,f)),P)) return;
    return [...nodes,line(Q)];
  }
  const center=round(C), at=add(center,mul(e,f));
  if (!eq(add(P,mul(v,f)),center)) return;
  return [line(P),curve(P,at,center,-sign,scale),...nodes,line(Q)];
}
