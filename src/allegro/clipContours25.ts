/** 按原生等宽折线重建动态铜面已被裁短的外角。坐标和半径均为 DBU。 */
import { fitClearanceArc, intersectsCell, supported, type XY, type Support, type ArcJoin } from "./clearanceArcs25.js";
import { tangentCut } from "./trackRelief25.js";
import type { Boundary, trackRelief } from "./trackRelief25.js";
import { emptyPt, type AllegroPt } from "./types.js";

type Side = {at:XY; far:XY; jog?:{inner:XY; far:XY; fold?:XY}};
export type ClipCorner = {net:string; retain:boolean; ordered:boolean; origin:XY; path:number; tip:XY; sign:number; radius:number; first:Side; last:Side};
export type ClipEvent = {origin:XY; path:number; kind:string; before:string; after:string};
type Node = {q:XY; arc?:AllegroPt};
type Window = (step:number)=>Node;
type Proposal = {offset:number; end:number; nodes:Node[]; kind:string; owner?:ClipCorner};
type Relief=ReturnType<typeof trackRelief>;
type Index = Map<string,Support[]>;
const sub=([x,y]:XY,[u,v]:XY):XY=>[x-u,y-v];
const add=([x,y]:XY,[u,v]:XY):XY=>[x+u,y+v];
const mul=([x,y]:XY,s:number):XY=>[s*x,s*y];
const unit=([x,y]:XY):XY=>[Math.sign(x),Math.sign(y)];
const perp=([x,y]:XY):XY=>[-y,x];
const eq=([x,y]:XY,[u,v]:XY)=>x===u && y===v;
const cross=([x,y]:XY,[u,v]:XY)=>x*v-y*u;
const dot=([x,y]:XY,[u,v]:XY)=>x*u+y*v;
const round=([x,y]:XY):XY=>[Math.round(x),Math.round(y)];
const reverse=(arc?:AllegroPt)=>arc?{...arc,clockwise:!arc.clockwise}:undefined;
const line=(q:XY):Node=>({q});
const circle=(center:XY,radius:number):Support=>({center,radius,kinds:new Set()});

export { adjacentPlanes, sourceRings } from "./trackRelief25.js";
export { padCornerIndex } from "./clearanceArcs25.js";

// 量化端点的半格方框必须与偏移直线相交。d 是轴向或 45 度方向的本原向量。
function onOffset(p:XY, h:XY, d:XY, radius:number) {
  const det=Math.abs(cross(d,sub(p,h)));
  return Math.abs(det-radius*Math.hypot(...d))*2<=Math.abs(d[0])+Math.abs(d[1]);
}

// 短折返段的偏移交点越过下一折时，25.1 会留下截弧，可能还有一条连接截线。
// 只有两侧支撑线均可从同一条 TRACK 推出时才替换整个区间。
function endOfJog(get:Window, at:number, step:number, side:Side, other:Side, c:ClipCorner) {
  const here=get(at).q;
  const edge=(i:number)=>get(at+step*i+(step===1?1:0));
  if (eq(here,side.at)) {
    if (edge(0).arc) return;
    const d=unit(sub(here,c.tip));
    if (dot(d,sub(get(at+step).q,here))<=0) return;
    return {idx:at,points:[] as Node[]};
  }
  if (!side.jog) return;
  const {far,inner}=side.jog;
  const d=unit(sub(c.tip,other.at));
  const matches=(p:XY)=>onOffset(p,far,d,c.radius);
  if (edge(0).arc) return;
  const next=get(at+step).q;
  if (matches(here) && matches(next) && dot(sub(next,inner),d)>0) return {idx:at,points:[line(inner)]};
  if (edge(1).arc || !matches(next) || !matches(get(at+2*step).q)) return;
  if (dot(sub(get(at+2*step).q,inner),d)<=0 || dot(sub(next,here),d)<=0) return;
  return {idx:at+step,points:[line(inner)]};
}

function jog(get:Window,c:ClipCorner,first:Side,last:Side):Proposal|undefined {
  const a=endOfJog(get,0,-1,first,last,c), b=endOfJog(get,1,1,last,first,c);
  if (!a || !b || !(a.points.length+b.points.length)) return;
  return {offset:a.idx,end:b.idx,nodes:[...a.points,line(c.tip),...b.points],kind:"jog"};
}

// 反向读取时将弧属性随边移动。返回的点序必须再次转换为原环的方向。
function flip(get:Window):Window {
  return k=>({q:get(1-k).q,arc:reverse(get(2-k).arc)});
}
function back(p:Proposal,get:Window):Proposal {
  const nodes=p.nodes.map((v,i)=>({q:v.q,arc:i+1<p.nodes.length?
    reverse(p.nodes[i+1].arc):get(1-p.end).arc})).reverse();
  return {...p,offset:1-p.end,end:1-p.offset,nodes};
}

// 落格端点确定弦中垂线。把解析圆心投影到该直线，保证输出弧与两端精确相接。
function curve(start:XY,q:XY,center:XY,sign:number,scale:number):Node {
  const d=sub(q,start);
  const o=add(center,mul(d,dot(sub(mul(add(start,q),0.5),center),d)/dot(d,d)));
  return {q,arc:{...emptyPt(),isArc:true,clockwise:sign<0,cxMm:o[0]/scale,cyMm:o[1]/scale,
    radiusMm:Math.hypot(...sub(start,o))/scale}};
}

// 外角与正交截线之间的过渡可以是原生工具圆弧或两个依序旋转的切边。
// 将外角恢复成偏移线交点后，用相同工具在两条正交线上重求切点。
function transverse(get:Window,c:ClipCorner,d:XY,sign:number,tool:number,scale:number):Proposal|undefined {
  if (dot(d,d)!==1) return;
  const across=mul(perp(d),-sign);
  const end=get(2).arc ? 2 : 3;
  const e=get(end).q, far=get(end+1).q, cut=get(1).q;
  if (get(end+1).arc || !eq(unit(sub(far,e)),across)) return;
  if (end===2) {
    const arc=get(2).arc!;
    const support=circle(sub(e,mul(d,tool)),tool);
    if (arc.clockwise!==(sign>0) || !intersectsCell(cut,support) || !supported(cut,e,arc,support,scale)) return;
  } else {
    if (get(3).arc) return;
    const a=sub(get(2).q,cut), b=sub(e,get(2).q);
    if (dot(a,d)<=0 || dot(b,d)<=0 || dot(a,across)<=0 || dot(b,across)<=0 || sign*cross(a,b)>=0) return;
    // 截边须完整位于过渡圆的外接方框内，不能吞并额外的布线折点。
    if (dot(sub(e,cut),d)>tool || dot(sub(e,cut),across)>tool) return;
  }
  const length=dot(sub(e,c.tip),d);
  if (length<=tool) return;
  const P=add(c.tip,mul(d,length-tool)), center=add(P,mul(across,tool));
  const Q=add(center,mul(d,tool));
  if (dot(sub(far,Q),across)<=0) return;
  return {offset:0,end,nodes:[line(c.tip),line(P),curve(P,Q,center,-sign,scale)],kind:"transverse"};
}

// 使用原生工具半径或直径的量化格验证小圆角。半格单元界限适用于两个坐标及弧内部。
function radiusOf(p:AllegroPt,tool:number,scale:number) {
  const candidates=[tool,2*tool].filter(r=>Math.round(p.radiusMm*scale)===r);
  return candidates.length===1?candidates[0]:0;
}
function padSupport(get:Window,end:number,index:Index,scale:number) {
  const from=get(end-1).q, {q:to,arc}=get(end);
  if (!arc) return;
  const options=[...new Set([...(index.get(from.join())??[]),...(index.get(to.join())??[]),...(index.get("round")??[])])].filter(s=>
    intersectsCell(from,s) && intersectsCell(to,s) && supported(from,to,arc,s,scale));
  if (options.length===1) return options[0];
}

// 求有向直线与圆的公切过渡。选进入扩张圆的交点，另一根对应返回支。
// 正半径表示原生反向工具弧，半径为零时两条边直接相交。
function contact(tip:XY,dir:XY,sign:number,pad:Support,r:number) {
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

function padJoin(get:Window,c:ClipCorner,last:Side,d:XY,sign:number,tool:number,index:Index,scale:number,relief?:Relief):Proposal|undefined {
  const small=get(2).arc;
  if (!small) return;
  const reverseArc=small.clockwise===(sign>0);
  const end=reverseArc?3:2;
  const pad=padSupport(get,end,index,scale);
  if (!pad || get(end).arc!.clockwise!==(sign<0)) return;
  let radius=reverseArc ? radiusOf(small,tool,scale) : 0;
  if (reverseArc && !radius) return;
  // 半径工具的中心轨迹与圆心异侧时，公切处会转过直角。
  // 仅在直径工具同时容纳于有限直线段和原支撑弧上时切换半径。
  const offset=-sign*cross(d,sub(pad.center,c.tip));
  if (radius===tool && offset>tool*Math.hypot(...d)) {
    const large=contact(c.tip,d,sign,pad,2*tool), far=get(end).q;
    if (large && large.t>0 && !eq(large.P,c.tip) && !eq(large.Q,far) &&
        dot(sub(last.far,large.P),d)>0 &&
        sign*cross(sub(large.Q,pad.center),sub(far,pad.center))>0) radius=2*tool;
  }
  if (!radius && relief?.fillet(pad,c.radius) && eq(pad.center,last.far) &&
      offset===-c.radius && dot(d,d)===1) radius=tool;
  const hit=contact(c.tip,d,sign,pad,radius);
  if (!hit || hit.t<=0 || eq(c.tip,hit.P)) return;
  const bevel=!radius && eq(pad.center,last.far)?relief?.tangent(pad,c,d,sign):undefined;
  const {P,Q}=bevel??hit, center=hit.center;
  if (radius && (eq(P,Q) || cross(sub(P,center),sub(Q,center))*sign>=0)) return;
  const far=get(end).q;
  if (!intersectsCell(Q,pad) || eq(Q,far)) return;
  const prev=get(end-1).q;
  // 切点调整不得改变原生圆弧的大弧或小弧分支。
  if (Math.sign(cross(sub(Q,pad.center),sub(far,pad.center)))!==
      Math.sign(cross(sub(prev,pad.center),sub(far,pad.center)))) return;
  const nodes=[line(c.tip),line(P)];
  if (bevel) nodes.push(line(Q));
  if (radius) nodes.push(curve(P,Q,center,-sign,scale));
  nodes.push(curve(Q,far,pad.center,sign,scale));
  return {offset:0,end,nodes,kind:bevel?"via-cut":radius?"fillet":"intersect"};
}

// 当偏移后的两条平行边间已容不下一个工具直径时，狭缝需要闭合。
// 必须能从同动态组、同一条走线的另一端找到与同一矩形盘相切的原生过渡弧；
// 只复用该端明确给出的工具尺寸，不按距离排名、转角或弧段数量猜半径。
function throat(get:Window,c:ClipCorner,first:Side,d:XY,sign:number,tool:number,index:Index,scale:number,
                siblings:Node[][],last:Side):Proposal|undefined {
  if (dot(d,d)!==1 || !get(2).arc || get(2).arc!.clockwise!==(sign>0) ||
      radiusOf(get(2).arc!,tool,scale)!==tool) return;
  const along=mul(perp(d),-sign);
  const pad=padSupport(get,6,index,scale);
  if (!pad || !pad.kinds.has("rect") || get(6).arc!.clockwise!==(sign<0)) return;
  const wall=get(5).q;
  if (!eq(sub(wall,pad.center),mul(along,-pad.radius))) return;
  const space=dot(sub(wall,c.tip),along);
  if (space<=0 || space>=2*tool) return;
  // 两直线和中间倒角必须完全落在该狭缝内，且方向依次为横、斜、纵。
  // 斜边的两个端点各有半格坐标量化，横纵分量按共同投影校验。
  for (const [i,dir] of [[3,along],[4,sub(along,d)],[5,mul(d,-1)]] as const) {
    const p=get(i), delta=sub(p.q,get(i-1).q);
    if (p.arc || !eq(unit(delta),dir) || Math.abs(cross(delta,dir))>Math.abs(dir[0]*dir[1])) return;
    const f=dot(sub(p.q,c.tip),along);
    if (f<0 || f>space) return;
  }
  const evidence=new Set<number>();
  for (const ring of siblings) {
    const at=(i:number)=>ring[(i+ring.length)%ring.length];
    for (let i=0;i<ring.length;i++) {
      const previous=at(i-1), bridge=at(i), next=at(i+1);
      if (!previous.arc || !bridge.arc || next.arc || bridge.arc.clockwise!==(sign>0)) continue;
      if (dot(sub(bridge.q,c.tip),along)!==0 || !eq(unit(sub(next.q,bridge.q)),d)) continue;
      // 切点的垂足必须落在同一段 TRACK 的有限长度内，不能使用共线的延长段。
      if (dot(sub(bridge.q,c.origin),d)<0 || dot(sub(bridge.q,last.far),d)>0) continue;
      const other=padSupport(at,i-1,index,scale);
      if (!other || ![...pad.kinds].some(k=>k.startsWith("pin/") && other.kinds.has(k))) continue;
      const f=radiusOf(bridge.arc,tool,scale);
      if (!f || dot(sub(other.center,pad.center),along)!==0 || dot(sub(other.center,pad.center),d)<=0) continue;
      const support=circle(add(bridge.q,mul(along,f)),f);
      if (intersectsCell(previous.q,support) && supported(previous.q,bridge.q,bridge.arc,support,scale))
        evidence.add(f);
    }
  }
  if (evidence.size!==1) return;
  const radius=[...evidence][0], incoming=unit(sub(c.tip,first.at));
  const hit=contact(c.tip,incoming,sign,pad,radius);
  if (!hit || hit.t>=0 || dot(sub(hit.P,get(-1).q),incoming)<=0) return;
  const {P,Q,center}=hit, far=get(6).q;
  if (cross(sub(P,center),sub(Q,center))*sign>=0 ||
      cross(sub(Q,pad.center),sub(far,pad.center))*sign<=0 || !intersectsCell(Q,pad)) return;
  return {offset:0,end:6,kind:"throat",
    nodes:[line(P),curve(P,Q,center,-sign,scale),curve(Q,far,pad.center,sign,scale)]};
}

// 外折的一边与矩形盘直边平行。如果工具半径已越过该缝，
// 下一支撑应由斜向偏移线直接接回直边，不能把切点外推至盘角之外。
function returnWall(get:Window,c:ClipCorner,first:Side,d:XY,sign:number,tool:number,index:Index,scale:number):Proposal|undefined {
  const small=get(2).arc;
  if (dot(d,d)!==1 || !small || small.clockwise!==(sign>0) || radiusOf(small,tool,scale)!==2*tool) return;
  const pad=padSupport(get,3,index,scale);
  if (get(3).arc && (!pad?.kinds.has("rect") || get(3).arc!.clockwise!==(sign<0))) return;
  const normal=mul(perp(d),-sign);
  const base=pad?sub(pad.center,mul(normal,pad.radius)):get(2).q;
  const far=pad?base:get(3).q;
  if (!pad && !eq(unit(sub(far,base)),mul(d,-1))) return;
  if (pad && (!index.get(base.join())?.includes(pad) || !eq(sub(get(3).q,pad.center),mul(d,-pad.radius)))) return;
  const space=dot(sub(base,c.tip),normal);
  if (!space || space>=tool || (space>0 && !pad && !index.get(far.join())?.some(s=>s.kinds.has("rect")))) return;
  const radius=pad || index.get(far.join())?.some(s=>s.kinds.has("rect")) ? tool : 2*tool;
  const incoming=unit(sub(c.tip,first.at));
  const contact=add(c.tip,mul(incoming,space-radius-radius/Math.SQRT2));
  const center=add(contact,mul(perp(incoming),-sign*radius/Math.SQRT2));
  const P=round(contact), Q=round(add(center,mul(normal,radius)));
  if (dot(sub(P,get(-1).q),incoming)<=0 || dot(sub(Q,far),d)<=0) return;
  const nodes=[line(P),curve(P,Q,center,-sign,scale)];
  if (pad) nodes.push(line(base),curve(base,get(3).q,pad.center,sign,scale));
  return {offset:0,end:pad?3:2,nodes,kind:"return"};
}

// 两端均已裁短的外角，一侧由原生反折段截断，另一侧有独立的正交截线。
function jogCut(get:Window,c:ClipCorner,first:Side,last:Side,sign:number,scale:number,tool:number) {
  if (!first.jog || last.jog || !c.ordered) return;
  const j=endOfJog(get,0,-1,first,last,c);
  if (!j?.points.length) return;
  const cut=transverse(get,c,unit(sub(last.at,c.tip)),sign,tool,scale);
  if (cut) return {...cut,offset:j.idx,nodes:[...j.points,...cut.nodes],kind:"jog-cut"};
}

// 走线末端进入矩形盘时，盘角可能完全盖住最后一折的交点。
// 以原始入边求切边，保留盘的另一端轴向切点及其后有限直边。
function coveredTip(get:Window,c:ClipCorner,last:Side,v:XY,sign:number,tool:number,index:Index,scale:number):Proposal|undefined {
  const bridge=get(2).arc,arc=get(3).arc,far=get(3).q,old=get(2).q;
  if (!c.net || !bridge || !arc || get(4).arc || dot(v,v)!==2 || radiusOf(bridge,tool,scale)!==tool ||
      bridge.clockwise===arc.clockwise || arc.clockwise!==(sign<0)) return;
  const pads=index.get(JSON.stringify([c.net,...last.far]));
  if (pads?.length!==4) return;
  const d=unit(sub(get(4).q,far));
  if (dot(d,d)!==1 || !eq(d,unit(sub(last.far,c.origin)))) return;
  const options=pads.filter(p=>intersectsCell(far,p) && intersectsCell(old,p) &&
    supported(old,far,arc,p,scale) && dot(sub(c.tip,p.center),sub(c.tip,p.center))<p.radius**2);
  if (options.length!==1) return;
  const pad=options[0], hit=tangentCut(c.origin,v,sign,c.radius,pad,tool);
  // 轴向原切点必须落在支撑圆法线端点的量化格内。
  const delta=sub(far,add(pad.center,mul(perp(d),-sign*pad.radius)));
  if (delta.some(x=>2*Math.abs(x)>1)) return;
  if (!hit || dot(sub(hit.P,get(0).q),v)<=0 || dot(sub(c.tip,hit.P),v)<=0 ||
      sign*cross(sub(old,pad.center),sub(hit.Q,pad.center))<=0 ||
      sign*cross(sub(hit.Q,pad.center),sub(far,pad.center))<=0) return;
  const replacement=fitClearanceArc(hit.Q,far,arc,pad,scale);
  if (replacement) return {offset:0,end:3,kind:"covered-tip",nodes:[line(hit.P),line(hit.Q),{q:far,arc:replacement}]};
}

function fromTangent(get:Window,c:ClipCorner,first:Side,last:Side,scale:number,tool:number,siblings:Node[][],index:Index,relief?:Relief) {
  if (!eq(get(0).q,first.at) || eq(get(1).q,last.at) || get(0).arc || last.jog) return;
  const incoming=unit(sub(c.tip,first.at)), d=unit(sub(last.at,c.tip));
  const sign=get(1).arc!.clockwise?-1:1;
  if (dot(sub(first.at,get(-1).q),incoming)<=0) return;
  return coveredTip(get,c,last,incoming,sign,tool,index,scale) ?? transverse(get,c,d,sign,tool,scale) ?? padJoin(get,c,last,d,sign,tool,index,scale,relief)
    ?? returnWall(get,c,first,d,sign,tool,index,scale)
    ?? throat(get,c,first,d,sign,tool,index,scale,siblings,last);
}

// 圆盘夹在同一矩形盘的两个角之间。若按最小工具求出的两个公切点
// 都落在直边的开区间内，支撑从角圆切换为边，二者必须作为一对提交。
function slot(get:Window,index:Index,tool:number,scale:number):Proposal|undefined {
  const centerArc=get(3).arc;
  if (!centerArc || !get(1).arc || !get(5).arc || !get(2).arc || !get(4).arc) return;
  const sign=centerArc.clockwise?-1:1;
  const middle=padSupport(get,3,index,scale);
  if (!middle?.kinds.has("pad")) return;
  const a=padSupport(get,1,index,scale), b=padSupport(get,5,index,scale);
  if (!a || !b || !a.kinds.has("rect") || ![...a.kinds].some(k=>k.startsWith("pin/") && b.kinds.has(k))) return;
  if (a.radius!==b.radius || [1,5].some(i=>get(i).arc!.clockwise!==centerArc.clockwise)) return;
  for (const i of [2,4]) {
    const arc=get(i).arc!;
    if (arc.clockwise===centerArc.clockwise || radiusOf(arc,tool,scale)!==2*tool) return;
  }
  const delta=sub(b.center,a.center), d=unit(delta);
  if (dot(d,d)!==1 || dot(sub(middle.center,mul(add(a.center,b.center),0.5)),d)!==0) return;
  const side=mul(perp(d),-sign);
  if (!eq(sub(get(0).q,a.center),mul(d,-a.radius)) || !eq(sub(get(5).q,b.center),mul(d,b.radius))) return;
  const p=add(a.center,mul(side,a.radius)), q=add(b.center,mul(side,b.radius));
  const distance=dot(sub(middle.center,p),side);
  if (distance<=0 || distance>=middle.radius) return;
  const u=contact(p,d,sign,middle,tool), v=contact(q,mul(d,-1),-sign,middle,tool);
  if (!u || !v || u.t<=0 || v.t<=0 || dot(sub(v.P,u.P),d)<=0 || eq(p,u.P) || eq(q,v.P)) return;
  // 中段必须绕圆盘外侧，避免把小弧误接为大弧。
  const major=(x:XY,y:XY)=>sign*cross(sub(x,middle.center),sub(y,middle.center))<0;
  if (!major(get(2).q,get(3).q) || !major(u.Q,v.Q)) return;
  return {offset:0,end:5,kind:"pad-side",nodes:[get(0),curve(get(0).q,p,a.center,sign,scale),
    line(u.P),curve(u.P,u.Q,u.center,-sign,scale),curve(u.Q,v.Q,middle.center,sign,scale),
    curve(v.Q,v.P,v.center,-sign,scale),line(q),curve(q,get(5).q,b.center,sign,scale)]};
}

// 25.1 的双倍工具弧可能从斜线直接接到矩形避让直边。重算最小
// 工具的切点，只有离开直边且进入同一盘角的开放象限才允许切换支撑。
type TrackWall=(from:XY,to:XY,side:number)=>boolean;
function wallToCorner(get:Window,index:Index,tool:number,scale:number,track?:TrackWall):Proposal|undefined {
  const arc=get(1).arc;
  if (get(0).arc || get(2).arc || !arc) return;
  const s=arc.clockwise?1:-1;
  const p=get(0).q,q=get(1).q,from=get(-1).q;
  const incoming=sub(p,from), d=unit(incoming), out=unit(sub(get(2).q,q));
  if (dot(out,out)!==1 || cross(d,out)!==-s) return;
  const normal=mul(perp(out),-s);
  const center:XY=[arc.cxMm*scale,arc.cyMm*scale];
  const axial=dot(d,d)===1;
  if (axial!==!!track) return;
  if (axial) {
    // 两条轴线间的四分之一圆提前延伸了矩形避让直边。
    // 两个切点和圆心必须同时落在工具圆上。
    if (radiusOf(arc,tool,scale)!==tool || !eq(sub(q,p),mul(add(d,out),tool)) ||
        !eq(round(center),add(p,mul(out,tool))) || !track?.(from,p,s)) return;
  } else {
    if (radiusOf(arc,tool,scale)!==2*tool || dot(d,out)!==-1 || Math.abs(cross(incoming,d))>1) return;
    // 两个切点独立落格，解析圆心必须同时位于两条法向平移后的量化单元中。
    const full=add(q,mul(normal,2*tool));
    const second=add(p,mul(perp(d),-s*2*tool/Math.SQRT2));
    if (sub(full,second).some(x=>Math.abs(x)>1)) return;
  }
  if (cross(sub(p,center),sub(q,center))*s>=0) return;
  const options:Proposal[]=[];
  for (const pad of index.get("rectangles")??[]) {
    const tangent=add(pad.center,mul(normal,pad.radius));
    if (dot(sub(q,tangent),normal)!==0) continue;
    if (axial) {
      // 偏移直线必须切入圆角内部。两避让区分离时没有裁剪交点。
      const h=-s*cross(d,sub(pad.center,p));
      if (h<=tool || h>=pad.radius || dot(sub(tangent,q),out)<=0 || dot(sub(get(2).q,tangent),out)<=0) continue;
    } else if (dot(sub(q,tangent),out)<=0) continue;
    if (!index.get(tangent.join())?.includes(pad)) continue;
    // 用同一焊盘对侧原生切点约束奇数尺寸的半格取整和直边长度。
    if (!index.get(get(2).q.join())?.some(o=>[...pad.kinds].some(k=>k.startsWith("size/") && o.kinds.has(k))
      && dot(sub(o.center,pad.center),normal)===0)) continue;
    const hit=contact(axial?from:p,d,s,pad,axial?2*tool:tool);
    if (!hit || hit.t<=0 || (axial && dot(sub(p,hit.P),d)<=0)) continue;
    const {P,Q,center}=hit;
    if (dot(sub(Q,pad.center),normal)<=0 || dot(sub(Q,pad.center),out)>=0) continue;
    if (!intersectsCell(Q,pad) || eq(P,Q) || cross(sub(P,center),sub(Q,center))*s>=0) continue;
    options.push({offset:0,end:1,kind:axial?"pad-wall":"pad-corner",nodes:[
      line(P),curve(P,Q,center,-s,scale),curve(Q,tangent,pad.center,s,scale)]});
  }
  if (options.length===1) return options[0];
}

// 同一 TRACK 的有限直边连接两个矩形避让区。两端的独立公切解
// 都必须存在并保持边上顺序，整段一起提交，不能只改一端。
function betweenWalls(get:Window,index:Index,tool:number,scale:number,track?:TrackWall):Proposal|undefined {
  if (!track || get(1).arc || !get(0).arc || !get(2).arc ||
      get(0).arc!.clockwise!==get(2).arc!.clockwise) return;
  const left:Window=k=>get(k-1);
  const a=wallToCorner(flip(left),index,tool,scale,track);
  const b=wallToCorner(k=>get(k+1),index,tool,scale,track);
  if (!a || !b || dot(sub(b.nodes[0].q,a.nodes[0].q),sub(get(1).q,get(0).q))<=0) return;
  return {offset:-1,end:2,kind:"pad-pair",nodes:[...back(a,left).nodes,...b.nodes]};
}

function planeCut(get:Window,planes:Boundary[],tool:number,scale:number):Proposal|undefined {
  const {q:p,arc}=get(0),next=get(1);
  if (arc || next.arc) return;
  const incoming=sub(p,get(-1).q), outgoing=sub(next.q,p);
  const d=unit(incoming), slope=unit(outgoing);
  if (dot(d,d)!==1 || dot(slope,slope)!==2 || dot(d,slope)!==1 || cross(slope,outgoing)!==0) return;
  const options:Proposal[]=[];
  for (const {h,tip,axis,diag,reach} of planes) {
    // 同一异网外角还可能截到一条垂直于斜边的斜线。两斜边求交后，
    // 按各自的单位方向切回一个工具半径，两切点必须落在有限段内。
    if (eq(d,mul(axis,-1)) && dot(diag,slope)===0 && eq(unit(sub(tip,p)),axis) &&
        dot(sub(get(-1).q,tip),axis)>0 && dot(sub(get(-1).q,h),axis)<=reach) {
      const dist=dot(sub(p,tip),diag)/2;
      const corner=add(tip,mul(diag,dist));
      const off=tool/Math.SQRT2;
      if (dist>off && dot(sub(next.q,corner),slope)>2*off && cross(sub(next.q,corner),slope)===0) {
        const P=round(sub(corner,mul(diag,off))), Q=round(add(corner,mul(slope,off)));
        const o=add(corner,mul(sub(slope,diag),off));
        options.push({offset:0,end:0,kind:"plane-diagonal",nodes:[line(tip),line(P),curve(P,Q,o,Math.sign(cross(diag,slope)),scale)]});
      }
    }
    if (!eq(diag,slope) || dot(d,axis)!==0 || dot(axis,diag)!==-1) continue;
    const along=sub(tip,p);
    if (cross(diag,along)!==0 || dot(diag,along)<=0 || dot(sub(next.q,tip),diag)<=0) continue;
    const wall=add(p,mul(d,dot(d,along)));
    if (dot(sub(wall,tip),axis)<=tool || dot(sub(wall,h),axis)>reach) continue;
    const P=sub(wall,mul(d,tool)), Q=sub(wall,mul(axis,tool));
    const o=sub(P,mul(axis,tool));
    options.push({offset:0,end:0,kind:"foreign-base",nodes:[line(P),curve(P,Q,o,-cross(d,axis),scale),line(tip)]});
  }
  return options.length===1 ? options[0] : undefined;
}

// 圆形导体的避让与矩形角相接时，若最小工具的圆心投影进入盘边，
// 将矩形圆角补至轴向切点，并把两圆之间的工具弧改为直线与圆的公切弧。
function padEdge(get:Window,index:Index,tool:number,scale:number):Proposal|undefined {
  if (slot(get,index,tool,scale)) return;
  const bridge=get(2).arc;
  if (!bridge || radiusOf(bridge,tool,scale)!==2*tool || !get(1).arc || !get(3).arc) return;
  const sign=bridge.clockwise?1:-1;
  if (get(1).arc!.clockwise!==(sign<0) || get(3).arc!.clockwise!==(sign<0)) return;
  const rect=padSupport(get,1,index,scale), disk=padSupport(get,3,index,scale);
  if (!rect?.kinds.has("rect") || !disk || (!disk.kinds.has("via") && !disk.kinds.has("pad"))) return;
  const x=sub(get(0).q,rect.center);
  if (dot(x,x)!==rect.radius**2 || x[0]*x[1]!==0) return;
  const d=mul(unit(x),-1), t=add(rect.center,mul(perp(x),sign));
  if (!index.get(t.join())?.includes(rect)) return;
  const hit=contact(t,d,sign,disk,tool);
  if (!hit || hit.t<=0 || eq(hit.P,t)) return;
  const {P,Q,center}=hit, far=get(3).q;
  if (cross(sub(P,center),sub(Q,center))*sign>=0 || !intersectsCell(Q,disk) || eq(Q,far)) return;
  if (Math.sign(cross(sub(Q,disk.center),sub(far,disk.center)))!==
      Math.sign(cross(sub(get(2).q,disk.center),sub(far,disk.center)))) return;
  return {offset:0,end:3,kind:"pad-edge",nodes:[get(0),curve(get(0).q,t,rect.center,sign,scale),line(P),
    curve(P,Q,center,-sign,scale),curve(Q,far,disk.center,sign,scale)]};
}

// 永久孔的圆角在 ACTUAL 中可能只剩中间一截。按源孔边序求出两条原生切线，
// 仅在两侧工具圆的切点都落回各自的有限直线段时恢复完整孔弧。
function permanent(get:Window,index:Index,tool:number,scale:number,holes:Node[][]):Proposal|undefined {
  const arc=get(3).arc;
  if (!arc || !get(1).arc || !get(2).arc || !get(4).arc || !get(5).arc) return;
  const sign=arc.clockwise?-1:1;
  for (const k of [2,4]) {
    const f=get(k).arc!;
    if (f.clockwise===arc.clockwise || radiusOf(f,tool,scale)!==2*tool) return;
  }
  const a=padSupport(get,1,index,scale), b=padSupport(get,5,index,scale);
  if (!a?.kinds.has("rect") || !b?.kinds.has("rect") ||
      get(1).arc!.clockwise!==arc.clockwise || get(5).arc!.clockwise!==arc.clockwise) return;
  const matches:Proposal[]=[];
  for (const hole of holes) for (let i=0;i<hole.length;i++) {
    const at=(j:number)=>hole[(i+j+hole.length)%hole.length];
    const source=at(0).arc;
    if (!source || at(1).arc || at(-1).arc) continue;
    const center=round([source.cxMm*scale,source.cyMm*scale]),radius=Math.round(source.radiusMm*scale);
    const support=circle(center,radius);
    if (!intersectsCell(get(2).q,support) || !intersectsCell(get(3).q,support) ||
        !supported(get(2).q,get(3).q,arc,support,scale)) continue;
    const [start,p,q,end]=source.clockwise===arc.clockwise?
      [at(-2).q,at(-1).q,at(0).q,at(1).q]:[at(1).q,at(0).q,at(-1).q,at(-2).q];
    const u=unit(sub(start,p)), v=unit(sub(end,q));
    if (dot(u,u)!==1 || dot(v,v)!==1 || dot(u,v)!==0 ||
        !eq(sub(p,center),mul(perp(u),sign*radius)) || !eq(sub(q,center),mul(perp(v),-sign*radius))) continue;
    if (cross(sub(p,center),sub(get(2).q,center))*sign<0 ||
        cross(sub(get(3).q,center),sub(q,center))*sign<0) continue;
    const f=contact(p,u,-sign,a,tool), g=contact(q,v,sign,b,tool);
    if (!f || !g || f.t<=0 || g.t<=0 || f.t>=dot(sub(start,p),u) || g.t>=dot(sub(end,q),v)) continue;
    if (cross(sub(get(0).q,a.center),sub(f.Q,a.center))*sign<=0 ||
        cross(sub(g.Q,b.center),sub(get(5).q,b.center))*sign<=0) continue;
    matches.push({offset:0,end:5,kind:"permanent",nodes:[get(0),curve(get(0).q,f.Q,a.center,sign,scale),
      curve(f.Q,f.P,f.center,-sign,scale),line(p),curve(p,q,center,sign,scale),line(g.P),
      curve(g.P,g.Q,g.center,-sign,scale),curve(g.Q,get(5).q,b.center,sign,scale)]});
  }
  if (matches.length===1) return matches[0];
}

// 外角在两端同时被反向的原生工具弧截断。两侧各自从折点向外求
// 首个公切解，要求两组切点均在对应的有限线段和盘角上。
function betweenPads(get:Window,c:ClipCorner,first:Side,last:Side,sign:number,index:Index,tool:number,scale:number) {
  function solve(view:Window,side:Side,s:number) {
    const bridge=view(2).arc,arc=view(3).arc;
    if (!bridge || !arc || bridge.clockwise!==(s>0) || arc.clockwise!==(s<0) ||
        radiusOf(bridge,tool,scale)!==tool) return;
    const p=view(2).q, q=view(3).q;
    const options=(index.get("rectangles")??[]).filter(t=>intersectsCell(p,t) && intersectsCell(q,t) &&
      supported(p,q,arc,t,scale));
    if (options.length!==1) return;
    const pad=options[0],d=unit(sub(side.at,c.tip));
    const hit=contact(c.tip,d,s,pad,tool);
    if (!hit || hit.t<=0 || dot(sub(side.at,hit.P),d)<=0 || eq(hit.P,c.tip) ||
        cross(sub(hit.Q,pad.center),sub(q,pad.center))*s<=0 || !intersectsCell(hit.Q,pad)) return;
    return {...hit,pad};
  }
  const left=solve(flip(get),first,-sign),right=solve(get,last,sign);
  if (!left || !right || left.pad===right.pad) return;
  return {offset:-2,end:3,kind:"between-pads",nodes:[get(-2),
    curve(get(-2).q,left.Q,left.pad.center,sign,scale),curve(left.Q,left.P,left.center,-sign,scale),
    line(c.tip),line(right.P),curve(right.P,right.Q,right.center,-sign,scale),
    curve(right.Q,get(3).q,right.pad.center,sign,scale)]};
}

// 短段的前后两条斜线不一定平行。保留源方向求两条偏移线的交点，
// 不把斜率吸附到 45 度。TRACK 终点只接受同层同网同宽的唯一同向延续。
type Stroke={a:XY;b:XY;width:number;source:{netName:string;layerIndex:number;isArc:boolean;sourcePathKey:number}};
type ReturnPath={path:number; origin:XY; far:XY; radius:number; tip:XY; inner:XY; out:XY; into:XY; sign:number};
type ReturnIndex=Map<string,ReturnPath[]>;
export function returnIndex(paths:Stroke[][],layer:number,net:string,gap:number) {
  const index:ReturnIndex=new Map();
  const relevant=paths.filter(seq=>seq.some(s=>s.source.layerIndex===layer && s.source.netName!==net));
  const all=relevant.flat();
  const norm=(v:XY)=>mul(v,1/Math.hypot(...v));
  const dir=(s:Stroke)=>sub(s.b,s.a);
  for (const path of relevant) for (const seq of [path,path.slice().reverse().map(t=>({...t,a:t.b,b:t.a}))]) {
    for (let i=1;i<seq.length;i++) {
      const a=seq[i-1],b=seq[i],h=b.a,far=b.b;
      const valid=(e:Stroke)=>!e.source.isArc && e.source.layerIndex===layer && e.source.netName===b.source.netName &&
        b.source.netName!==net && e.width===b.width && !eq(e.a,e.b);
      if (!valid(a) || !valid(b) || b.width<=0 || b.width%2) continue;
      const into=dir(a), axis=dir(b);
      let out:XY;
      if (seq[i+1]) {
        if (!valid(seq[i+1])) continue;
        out=dir(seq[i+1]);
        if (cross(into,out)===0) continue;
      } else {
        const cont=all.filter(t=>valid(t) && (eq(t.a,far)||eq(t.b,far)))
          .map(t=>sub(eq(t.a,far)?t.b:t.a,far)).filter(d=>cross(d,into)===0 && dot(d,into)>0);
        if (cont.length!==1) continue;
        out=cont[0];
      }
      const sign=Math.sign(cross(into,axis));
      if (!sign || dot(into,axis)<=0 || dot(axis,out)<=0 || sign*cross(axis,out)>=0) continue;
      const radius=gap+b.width/2;
      const normal=(v:XY)=>mul(perp(norm(v)),-sign);
      const shift=(v:XY)=>mul(add(normal(v),normal(axis)),radius/(1+dot(norm(v),norm(axis))));
      const u=shift(into), v=shift(out);
      if (-dot(u,axis)<=dot(axis,axis) || dot(add(axis,sub(v,u)),axis)<=0) continue;
      const tip=add(h,round(u)), inner=add(far,round(v)),anchor=add(h,round(mul(normal(into),radius)));
      const k=anchor.join();
      const item={path:b.source.sourcePathKey,origin:h,far,radius,tip,inner,out,into,sign};
      index.set(k,[...index.get(k)??[],item]);
    }
  }
  return index;
}
function returns(get:Window,paths:ReturnIndex,scale:number) {
  const a=get(0).q, b=get(1).q, arc=get(1).arc, p=get(2).q, q=get(3).q;
  if (!arc || get(0).arc || get(2).arc || get(3).arc) return [];
  return (paths.get(a.join())??[]).filter(c=>{
    const {origin,sign,radius,into,out,far,inner}=c;
    const support=circle(origin,radius);
    if (arc.clockwise!==(sign<0) || !intersectsCell(b,support) || !supported(a,b,arc,support,scale)) return false;
    const cut=sub(b,origin);
    if (sign*cross(sub(a,origin),cut)<=0 || sign*cross(cut,mul(perp(sub(far,origin)),-sign))<=0) return false;
    return onOffset(get(-1).q,origin,into,radius) && onOffset(p,far,out,radius) && onOffset(q,far,out,radius) &&
      dot(sub(a,get(-1).q),into)>0 && dot(sub(p,b),out)>0 && dot(sub(q,inner),out)>0;
  }).map(c=>({c,p:{offset:0,end:2,kind:"continuation",nodes:[line(c.tip),line(c.inner)]}}));
}

// 原孔一侧的直边完整，另一侧被盘角裁掉。以原始弧的端点和方向确定两条
// 有限切线，避免把相邻的任意小圆角当成永久孔。端点存储在到达它的边上。
function holeEnd(get:Window,index:Index,tool:number,scale:number,holes:Node[][]):Proposal|undefined {
  const arc=get(3).arc, bridge=get(2).arc;
  if (!arc || !bridge || get(4).arc || !get(1).arc || bridge.clockwise===arc.clockwise ||
      radiusOf(bridge,tool,scale)!==2*tool || get(1).arc!.clockwise!==arc.clockwise) return;
  const pad=padSupport(get,1,index,scale);
  if (!pad?.kinds.has("rect")) return;
  const sign=arc.clockwise?-1:1;
  const matches:Proposal[]=[];
  for (const hole of holes) for (let i=0;i<hole.length;i++) {
    const at=(j:number)=>hole[(i+j+hole.length)%hole.length];
    const source=at(0).arc;
    if (!source || at(-1).arc || at(1).arc) continue;
    const [start,p,q,end]=source.clockwise===arc.clockwise ?
      [at(-2).q,at(-1).q,at(0).q,at(1).q] : [at(1).q,at(0).q,at(-1).q,at(-2).q];
    if (!eq(get(3).q,q) || !eq(unit(sub(get(4).q,q)),unit(sub(end,q)))) continue;
    const o=round([source.cxMm*scale,source.cyMm*scale]),r=Math.round(source.radiusMm*scale);
    const c=circle(o,r), u=unit(sub(start,p)), v=unit(sub(end,q));
    if (dot(u,u)!==1 || dot(v,v)!==1 || dot(u,v)!==0 ||
        !eq(sub(p,o),mul(perp(u),sign*r)) || !eq(sub(q,o),mul(perp(v),-sign*r))) continue;
    if (!intersectsCell(get(2).q,c) || !supported(get(2).q,q,arc,c,scale) ||
        sign*cross(sub(p,o),sub(get(2).q,o))<=0 || sign*cross(sub(get(2).q,o),sub(q,o))<=0) continue;
    const hit=contact(p,u,-sign,pad,tool);
    if (!hit || hit.t<=0 || hit.t>=dot(sub(start,p),u) || eq(hit.P,p) ||
        sign*cross(sub(get(0).q,pad.center),sub(hit.Q,pad.center))<=0) continue;
    matches.push({offset:0,end:3,kind:"hole-end",nodes:[get(0),
      curve(get(0).q,hit.Q,pad.center,sign,scale),curve(hit.Q,hit.P,hit.center,-sign,scale),
      line(p),curve(p,q,o,sign,scale)]});
  }
  if (matches.length===1) return matches[0];
}

// 等宽线两侧相向的外折在同一个 TRACK 端点相接。若两条轴向
// 偏移边共线且延伸到各自交点后重叠，取它们的并集，不保留交叠端帽。
function commonWall(get:Window,corners:ClipCorner[],scale:number):Proposal|undefined {
  const start=get(0).q, middle=get(1).q, end=get(2).q;
  const first=get(1).arc,last=get(2).arc;
  if (!first || !last || first.clockwise!==last.clockwise || get(0).arc || get(3).arc) return;
  const d=unit(sub(end,start));
  if (dot(d,d)!==1 || !eq(d,unit(sub(start,get(-1).q))) || !eq(d,unit(sub(get(3).q,end)))) return;
  const owners=(p:XY,a:XY,b:XY,arc:AllegroPt)=>corners.filter(c=>{
    if (!eq(c.first.at,p) && !eq(c.last.at,p)) return false;
    const support=circle(c.origin,c.radius);
    return intersectsCell(middle,support) && supported(a,b,arc,support,scale) &&
      cross(sub(a,c.origin),sub(b,c.origin))*(arc.clockwise?-1:1)>0;
  });
  const left=owners(start,start,middle,first), right=owners(end,middle,end,last);
  if (left.length!==1 || right.length!==1) return;
  const a=left[0],b=right[0];
  const far=(c:ClipCorner,p:XY)=>eq(c.first.at,p)?c.last.far:c.first.far;
  if (a.net!==b.net || a.radius!==b.radius || !eq(far(a,start),far(b,end)) ||
      cross(sub(a.tip,b.tip),d)!==0 || dot(sub(a.tip,b.tip),d)<0) return;
  return {offset:0,end:2,nodes:[],kind:"shared-wall"};
}

// 末段为连续两次同向内折时，若中间斜段的两个偏移交点已经反序，
// 用两条仍有效的外侧支撑线求交。未经截断的直边和回折链必须逐段对上。
function foldedJog(get:Window,c:ClipCorner,first:Side,last:Side):Proposal|undefined {
  const jog=last.jog;
  if (!jog?.fold || !eq(first.at,get(0).q) || get(0).arc || get(2).arc || get(3).arc || get(4).arc) return;
  const incoming=unit(sub(c.tip,first.at)), short=unit(sub(last.at,c.tip)),out=unit(sub(get(4).q,get(3).q));
  if (dot(incoming,incoming)!==2 || dot(short,out)!==0 || dot(out,incoming)!==1 ||
      !eq(get(3).q,jog.fold) || !eq(unit(sub(get(3).q,get(2).q)),incoming)) return;
  const delta=dot(sub(jog.fold,c.tip),short);
  if (delta<=0 || delta>=dot(sub(jog.inner,c.tip),short)) return;
  const joint=add(c.tip,mul(incoming,delta));
  if (dot(sub(get(4).q,joint),out)<=0 || !onOffset(get(-1).q,c.origin,incoming,c.radius)) return;
  return {offset:0,end:3,nodes:[line(joint)],kind:"fold"};
}

// 两条平行走线间的入口被一条斜向走线封住。先核实两道外折和
// 对侧有限直边，再把斜边与这两条轴向偏移线裁到各自的交点。
function cap(get:Window,corners:ClipCorner[],track:TrackWall,scale:number,tool:number):Proposal|undefined {
  const a=get(1).arc,b=get(2).arc,c=get(4).arc,e=get(5).arc;
  if (!a || !b || !c || !e || get(0).arc || get(3).arc || get(6).arc ||
      a.clockwise!==c.clockwise || b.clockwise!==e.clockwise || a.clockwise===b.clockwise ||
      radiusOf(b,tool,scale)!==2*tool || radiusOf(e,tool,scale)!==tool) return;
  const start=get(0).q,end=get(5).q,sign=a.clockwise?-1:1;
  const d=unit(sub(start,get(-1).q)),v=unit(sub(get(3).q,get(2).q));
  const normal=mul(perp(d),-sign);
  if (dot(d,d)!==1 || dot(d,v)!==-1 || dot(v,normal)!==1 ||
      !eq(unit(sub(get(6).q,end)),mul(d,-1)) || !track(end,get(6).q,sign)) return;
  const owner=(i:number,arc:AllegroPt,dir:XY)=>corners.filter(k=>{
    const p=get(i-1).q,q=get(i).q, support=circle(k.origin,k.radius);
    const side=sign===k.sign?k.first:k.last;
    return eq(side.at,p) && eq(unit(sub(k.tip,p)),dir) && k.ordered &&
      intersectsCell(q,support) && supported(p,q,arc,support,scale) &&
      sign*cross(sub(q,k.origin),sub(k.tip,k.origin))>0;
  });
  const first=owner(1,a,d),last=owner(4,c,v);
  if (first.length!==1 || last.length!==1) return;
  const leg=last[0];
  if (!onOffset(get(2).q,leg.origin,v,leg.radius)) return;
  const width=dot(sub(end,start),normal), r=2*tool;
  const height=dot(sub(leg.origin,start),add(d,normal))-leg.radius*Math.SQRT2;
  const cut=r*(1+Math.SQRT2), H=add(start,mul(d,height));
  const P=round(sub(H,mul(d,cut))),Q=round(add(H,mul(v,cut/Math.SQRT2)));
  const joint=round(add(H,mul(v,width))),center=add(P,mul(normal,r));
  // 两切点不可越过外折的偏移交点，也不能使中间斜段反向。
  if (dot(sub(P,start),d)<=0 || dot(sub(first[0].tip,P),d)<=0 ||
      dot(sub(joint,Q),v)<=0 || dot(sub(leg.tip,joint),v)<=0 || !track(joint,get(6).q,sign)) return;
  return {offset:0,end:5,kind:"cap",nodes:[line(P),curve(P,Q,center,-sign,scale),line(joint)]};
}

// 顺序由 ACTUAL 的遍历方向决定。支撑检验覆盖圆弧的内部极值及两端的量化单元。
function candidate(get:Window,c:ClipCorner,scale:number,tool:number,siblings:Node[][],index:Index,joins:ArcJoin[],relief?:Relief):Proposal|undefined {
  const a=get(0).q, {q:b,arc}=get(1);
  if (!arc) return;
  const sign=arc.clockwise?-1:1;
  const [first,last]=sign===c.sign?[c.first,c.last]:[c.last,c.first];
  const support=circle(c.origin,c.radius);
  if (!intersectsCell(a,support) || !intersectsCell(b,support)) return;
  const start=sub(a,c.origin), end=sub(b,c.origin);
  if (cross(start,end)*sign<=0 || dot(start,end)<=0) return;
  const left=cross(sub(first.at,c.origin),start)*sign<0;
  const right=cross(end,sub(last.at,c.origin))*sign<0;
  // 合并轴向分弧后，端点可能已越过原切点。只允许由同一支撑圆上的
  // 原生分割点证明此跨越，并且连接另一边的原生过渡圆弧。
  if (left || right) {
    const axis=left?first.at:last.at;
    if (!(left?eq(b,last.at):eq(a,first.at)) ||
        !joins.some(j=>eq(j.start,a) && eq(j.end,b) && eq(j.center,c.origin) && j.joints.some(v=>eq(v,axis)))) return;
    const extra=left?get(0):get(2);
    if (!extra.arc || extra.arc.clockwise===arc.clockwise || !radiusOf(extra.arc,tool,scale)) return;
  }
  if (!supported(a,b,arc,support,scale)) return;
  const fold=foldedJog(get,c,first,last), other=foldedJog(flip(get),c,last,first);
  if (fold && other) return;
  if (fold || other) return fold??back(other!,get);
  const j=!left && !right && c.ordered ? jog(get,c,first,last) : undefined;
  if (j) return j;
  const both=jogCut(get,c,first,last,sign,scale,tool);
  if (both) return both;
  const rev=jogCut(flip(get),c,last,first,-sign,scale,tool);
  if (rev) return back(rev,get);
  if (eq(a,first.at)) return fromTangent(get,c,first,last,scale,tool,siblings,index,relief);
  const backward=fromTangent(flip(get),c,last,first,scale,tool,siblings,index,relief);
  if (backward) return back(backward,get);
  if (!eq(b,last.at) && !left && !right) return betweenPads(get,c,first,last,sign,index,tool,scale);
}

/** 反向窗口的圆弧归属从出边转为入边。两端之间按环序一次替换，不能跨孔。 */
export function clipContours(pts:AllegroPt[],corners:ClipCorner[],scale:number,tool:number,
                             index:Index,planes:Boundary[],paths:ReturnIndex,siblings:Node[][],holes:Node[][],joins:ArcJoin[],log:ClipEvent[],
                             track?:TrackWall,relief?:ReturnType<typeof trackRelief>) {
  // 一次裁剪可能恢复相邻短折返所需的有限支撑段。仅重新检查
  // 同一路径刚刚恢复的相邻端点。此阶段每个操作都严格减少弧数。
  let changed=new Map<number,Set<string>>();
  const pass=(pts:AllegroPt[],updated?:Map<number,Set<string>>):AllegroPt[]=>{
    const n=pts.length;
    if (n<3) return pts;
    const mod=(i:number)=>(i%n+n)%n;
    const raw:Node[]=pts.map(p=>({q:round([p.xMm*scale,p.yMm*scale]),arc:p.isArc?p:undefined}));
    // 先登记整环的候选区间，再拒绝所有重叠写入。不能依赖环的起点或遍历顺序。
    const proposed:{slots:number[]; p:Proposal; c:{origin:XY;path:number}}[]=[];
    const uses=Array(n).fill(0);
    const edits=new Map<number,Node[]>();
    for (let i=0;i<n;i++) {
      const get=(k:number)=>raw[mod(i-1+k)];
      const options:{c:{origin:XY;path:number};p:Proposal}[]=[];
      if (pts[i].isArc) for (const c of corners) {
        const p=candidate(get,c,scale,tool,siblings,index,joins,relief);
        if (p) options.push({c,p});
      }
      const flipped=flip(get);
      options.push(...returns(get,paths,scale));
      for (const {c,p} of returns(flipped,paths,scale)) options.push({c,p:back(p,get)});
      const candidates=[betweenWalls(get,index,tool,scale,track),commonWall(get,corners,scale),
        holeEnd(get,index,tool,scale,holes),permanent(get,index,tool,scale,holes),
        slot(get,index,tool,scale),wallToCorner(get,index,tool,scale),
        padEdge(get,index,tool,scale),planeCut(get,planes,tool,scale)];
      for (const r of [holeEnd(flipped,index,tool,scale,holes),wallToCorner(flipped,index,tool,scale),padEdge(flipped,index,tool,scale),
        planeCut(flipped,planes,tool,scale)]) if (r) candidates.push(back(r,get));
      if (relief) {
        for (const make of [relief.via,relief.doubleJog,relief.diagonal,relief.terminal]) {
          candidates.push(make(get));
          const rev=make(flipped);
          if (rev) candidates.push(back(rev,get));
        }
      }
      if (track) {
        candidates.push(cap(get,corners,track,scale,tool));
        const rev=cap(flipped,corners,track,scale,tool);
        if (rev) candidates.push(back(rev,get));
      }
      const pairs=candidates.filter(p=>p!==undefined);
      if (options.length+pairs.length!==1) continue;
      const pair=pairs[0];
      const p=pair??options[0].p;
      const c=pair ? pair.owner??{path:0,origin:get(0).q} : options[0].c;
      const slots=Array.from({length:p.end-p.offset+1},(_,k)=>mod(i-1+p.offset+k));
      if (updated) {
        const ends=updated.get(c.path);
        if (p.kind!=="jog" || !ends || !(ends.has(get(p.offset-1).q.join()) || ends.has(get(p.end+1).q.join()))) continue;
      }
      const width=pts[i].widthMm;
      if (slots.length>=n || slots.some(k=>pts[k].widthMm!==width)) continue;
      if (p.nodes.some(({q,arc})=>!q.every(Number.isSafeInteger) ||
          (arc && (!Number.isFinite(arc.radiusMm) || arc.radiusMm<=0)))) continue;
      for (const k of slots) uses[k]++;
      proposed.push({slots,p,c});
    }
    for (const {slots,p,c} of proposed) {
      if (slots.some(k=>uses[k]!==1)) continue;
      for (const k of slots) edits.set(k,[]);
      edits.set(slots[0],p.nodes);
      if (c.path) {
        const set=changed.get(c.path)??new Set<string>();
        for (const {q} of p.nodes) set.add(q.join());
        changed.set(c.path,set);
      }
      // 共线合并没有新增节点，记录合并后直线的两个保留端点。
      const after=p.nodes.length?p.nodes:[raw[mod(slots[0]-1)],raw[mod(slots[slots.length-1]+1)]];
      const print=(nodes:Node[])=>nodes.map(v=>v.q.join("/")).join(" ");
      log.push({path:c.path,origin:c.origin,kind:p.kind,before:print(slots.map(k=>raw[k])),after:print(after)});
    }
    if (!edits.size) return pts;
    return pts.flatMap((p,i)=>edits.has(i)?edits.get(i)!.map(({q,arc})=>({
      ...(arc??emptyPt()),xMm:q[0]/scale,yMm:q[1]/scale,widthMm:p.widthMm})): [p]);
  };
  let result=pass(pts);
  while (changed.size) {
    const previous=changed;
    changed=new Map();
    result=pass(result,previous);
  }
  return result;
}
