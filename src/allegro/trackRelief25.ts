/** 动态面在走线转折处被同网过孔裁去。按同一 BASE 中可验证的
 * 直线、切线、过孔弧三段关系确定切向，交点在目标走线坐标系重新求解。 */
import { meanCircle, fitClearanceArc, intersectsCell, supported, type Support, type XY } from "./clearanceArcs25.js";
import type { ClipCorner } from "./clipContours25.js";
import type { AllegroPt, AllegroBoard } from "./types.js";

type Node={q:XY;arc?:AllegroPt};
type Change={offset:number;end:number;kind:string;nodes:Node[];owner?:ClipCorner};
type Get=(step:number)=>Node;
type Leg={a:XY;b:XY;width:number;d:XY;source:{layerIndex:number;netName:string;isArc:boolean}};
const sub=([x,y]:XY,[u,v]:XY):XY=>[x-u,y-v];
const dot=([x,y]:XY,[u,v]:XY)=>x*u+y*v;
const dir=([x,y]:XY):XY=>[Math.sign(x),Math.sign(y)];
const perp=([x,y]:XY,s:number):XY=>[-s*y,s*x];
const eq=(a:XY,b:XY)=>a[0]===b[0] && a[1]===b[1];

const add=([x,y]:XY,[u,v]:XY):XY=>[x+u,y+v];
const cross=([x,y]:XY,[u,v]:XY)=>x*v-y*u;
const mul=([x,y]:XY,s:number):XY=>[x*s,y*s];
const snap=([x,y]:XY):XY=>[Math.round(x),Math.round(y)];
/** 同原生动态组共享工具证据，几何仍然按各岛外环和内孔单独提交。 */
export function sourceRings(rings:AllegroPt[][],scale:number) {
  return rings.filter(r=>r.length>3 && r[0].xMm===r[r.length-1].xMm && r[0].yMm===r[r.length-1].yMm)
    .map(r=>r.slice(1).map((p):Node=>({q:snap([p.xMm*scale,p.yMm*scale]),arc:p.isArc?p:undefined})));
}

// 相邻异网 BASE 的 45 度外角与本环正交截线相交。要求 ACTUAL 的斜边
// 已在同一条偏移线上，且偏移交点位于其裁去的延长部分。
export type Boundary={h:XY;tip:XY;axis:XY;diag:XY;reach:number};
export function adjacentPlanes(board:AllegroBoard,layer:number,net:string,gap:number,scale:number) {
  const out:Boundary[]=[], seen=new Set<number>();
  for (const p of board.pours) {
    if (p.layerIndex!==layer || !p.netName || p.netName===net || !p.sourceBaseKey ||
        seen.has(p.sourceBaseKey) || !p.sourceOuter?.length) continue;
    seen.add(p.sourceBaseKey);
    const ring=sourceRings([p.sourceOuter],scale)[0];
    if (!ring) continue;
    const area=ring.reduce((v,a,i)=>v+cross(a.q,ring[(i+1)%ring.length].q),0);
    if (!Number.isSafeInteger(area) || !area) continue;
    for (let i=0;i<ring.length;i++) {
      const h=ring[i].q, prev=ring[(i+ring.length-1)%ring.length], next=ring[(i+1)%ring.length];
      if (ring[i].arc || next.arc) continue;
      const a=sub(h,prev.q), b=sub(next.q,h);
      if (dot(a,b)<=0 || dot(a,b)!==Math.abs(cross(a,b)) || Math.sign(cross(a,b))!==Math.sign(area)) continue;
      const axial=!a[0] || !a[1], v=axial?a:b;
      if (v[0] && v[1]) continue;
      const n=mul(perp(dir(v),1),-Math.sign(area));
      const diag=dir(axial?b:mul(a,-1));
      const axis=mul(dir(v),axial?-1:1);
      const tip=add(h,sub(mul(n,gap),mul(axis,Math.round(gap*(Math.SQRT2-1)))));
      out.push({h,tip,axis,diag,reach:Math.hypot(...v)});
    }
  }
  return out;
}

/** 走线沿 v 指向支撑圆，n 指向导体内侧。直线和支撑圆分别
 * 增加工具半径 f，得到公切圆心。两切线的交点到各切点的距离
 * 均为 f tan(θ/2)，只在输出两个点时落格，不用圆弧近似折线。 */
export function tangentCut(origin:XY,v:XY,sign:number,r:number,pad:Support,f:number) {
  const length=Math.hypot(...v);
  if (!length || Math.abs(sign)!==1 || !(r>0)) return;
  const d=mul(v,1/length),n=perp(d,sign);
  const R=pad.radius, h=r+dot(sub(pad.center,origin),n);
  if (!(f>0 && h>0 && h<R)) return;
  const cos=(h+f)/(R+f),sin=Math.sqrt(1-cos*cos);
  const ray=add(mul(d,sin),mul(n,cos));
  const Q=snap(sub(pad.center,mul(ray,R)));
  const along=R*sin+f*sin*cos/(1+cos);
  const P=snap(sub(pad.center,add(mul(d,along),mul(n,h))));
  if (dot(sub(Q,P),d)>0 && intersectsCell(Q,pad)) return {P,Q};
}

/** 轴向偏移线进入圆的第一交点。只在 DBU 量化单元与支撑圆相交时落格。 */
function entrance(via:Support, d:XY, sign:number, r:number) {
  if (dot(d,d)!==1 || !(r>0 && r<via.radius)) return;
  const along=Math.sqrt((via.radius-r)*(via.radius+r));
  const at=snap(sub(via.center,add(mul(d,along),mul(perp(d,sign),r))));
  if (intersectsCell(at,via)) return at;
}

// 原始折弯圆和过孔切线各占用一个工具端帽。仅当两个封闭端帽
// 不相交时，直边存在独立支撑区间。必须在折弯伸长之前验证。
export function openSpan(a:XY,b:XY,d:XY,tool:number) {
  const v=sub(b,a);
  return tool>0 && dot(d,d)===1 && cross(v,d)===0 && dot(v,d)>2*tool;
}

/** 原生同一 BASE 内的轴向末段。以完整的外折、有限直边与同网过孔
 * 验证直交构造，不能从孤立的短线或过孔直径推断连接方式。 */
function terminalContacts(rings:Node[][],corners:ClipCorner[],vias:Map<string,Support>,
                          nets:Map<string,string>,scale:number,tool:number) {
  const keys=new Set(corners.flatMap(c=>[c.first.at.join(),c.last.at.join()]));
  const anchors=new Map<string,Node[][]>();
  for (const ring of rings) for (let i=0;i<ring.length;i++) {
    if (!keys.has(ring[i].q.join())) continue;
    const at=(j:number)=>ring[(i+j+ring.length)%ring.length];
    // 把前后两种遍历统一为从折弯到过孔，反向时弧属性跟随所属边。
    for (const step of [1,-1]) {
      if (!at(step>0?0:1).arc || at(step>0?1:0).arc) continue;
      const seq:Node[]=[];
      for (let j=-1;j<=3;j++) {
        const {q}=at(j*step), edge=at(j*step+(step<0?1:0)).arc;
        seq.push({q,arc:step<0 && edge?{...edge,clockwise:!edge.clockwise}:edge});
      }
      const key=seq[1].q.join();
      anchors.set(key,[...anchors.get(key)??[],seq]);
    }
  }
  const direct=new Set<string>();
  const pending=new Map<string,{c:ClipCorner;via:Support;sign:number;cut:XY;key:string}[]>();
  for (const c of corners) for (const sign of [c.sign,-c.sign]) {
    if (c.retain || !c.ordered || !c.net) continue;
    const [incoming,out]=sign===c.sign?[c.first,c.last]:[c.last,c.first];
    const via=vias.get(out.far.join()),d=dir(sub(out.far,c.origin));
    if (!via || nets.get(out.far.join())!==c.net || dot(d,d)!==1) continue;
    const cut=entrance(via,d,sign,c.radius);
    if (!cut || !openSpan(out.at,cut,d,tool)) continue;
    const key=[via.radius,c.radius].join();
    for (const [prev,turn,p,q,z] of anchors.get(out.at.join())??[]) {
      if (!eq(prev.q,incoming.at) || !turn.arc || turn.arc.clockwise!==(sign<0) ||
          !supported(prev.q,out.at,turn.arc,{center:c.origin,radius:c.radius,kinds:new Set()},scale)) continue;
      if (q.arc) {
        if (eq(p.q,cut) && q.arc.clockwise===(sign<0) && supported(cut,q.q,q.arc,via,scale)) direct.add(key);
        continue;
      }
      if (!z.arc || z.arc.clockwise!==(sign<0) || !supported(q.q,z.q,z.arc,via,scale)) continue;
      const hit=tangentCut(c.origin,d,sign,c.radius,via,tool);
      if (!hit || !eq(hit.P,p.q) || !eq(hit.Q,q.q) || !openSpan(out.at,p.q,d,tool)) continue;
      const id=[...c.tip,...p.q,...q.q].join();
      pending.set(id,[...pending.get(id)??[],{c,via,sign,cut,key}]);
    }
  }
  return (get:Get):Change|undefined=>{
    const arc=get(3).arc;
    if (!arc || get(0).arc || get(1).arc || get(2).arc) return;
    const entries=pending.get([...get(0).q,...get(1).q,...get(2).q].join());
    if (entries?.length!==1) return;
    const {c,via,sign,cut,key}=entries[0];
    const start=get(2).q,end=get(3).q;
    // 与当前环重新核实合弧后的端点和大小弧分支，另一端始终不动。
    if (!direct.has(key) || arc.clockwise!==(sign<0) || !supported(start,end,arc,via,scale)) return;
    const branch=(p:XY)=>Math.sign(cross(sub(p,via.center),sub(end,via.center)));
    if (!branch(cut) || branch(start)!==branch(cut)) return;
    const fitted=fitClearanceArc(cut,end,arc,via,scale);
    if (fitted) return {offset:0,end:3,kind:"terminal-contact",owner:c,nodes:[{q:c.tip},{q:cut},{q:end,arc:fitted}]};
  };
}

export function trackRelief(rings:Node[][],round:Support[],corners:ClipCorner[],legs:Leg[][],
                            layer:number,gap:number,scale:number,viaNets:Map<string,string>,tool:number,net:string) {
  // 按 BASE、层和间距分别建表。只登记中心唯一、层上有铜的同网过孔。
  const vias=new Map<string,Support>();
  for (const c of round) if (c.kinds.has("via") && viaNets.get(c.center.join())) vias.set(c.center.join(),c);
  const diagonals=legs.flat().flatMap(({a,b,width,source})=>{
    const [x,y]=sub(b,a);
    if (source.layerIndex!==layer || source.isArc || width<=0 || !x || Math.abs(x)!==Math.abs(y)) return [];
    return [{a,b},{a:b,b:a}].filter(e=>vias.has(e.b.join()) && viaNets.get(e.b.join())===source.netName)
      .map(e=>({...e,r:gap+width/2,via:vias.get(e.b.join())!}));
  });
  // 只有同组内已有直边和切边同时符合工具构造时才能改变过孔的连接方式。
  const confirmed=new Set<string>();
  for (const ring of rings) for (let i=0;i<ring.length;i++) {
    const at=(k:number)=>ring[(i+k+ring.length)%ring.length];
    const arc=at(0).arc;
    if (!arc) continue;
    for (const step of [1,-1]) {
      if (at(-step).arc || at(-2*step).arc) continue;
      const p=(k:number)=>at(step===1?k-1:-k).q;
      const v=dir(sub(p(-1),p(-2)));
      if (dot(v,v)!==2) continue;
      const s=step*(arc.clockwise?1:-1);
      const d:XY=[(v[0]-s*v[1])/2,(v[1]+s*v[0])/2], n=perp(d,s);
      for (const {via,a,b,r} of diagonals) {
        if (!eq(dir(sub(b,a)),v) || !intersectsCell(p(0),via) || !supported(p(0),p(1),arc,via,scale)) continue;
        const local=(q:XY):XY=>[dot(sub(q,b),d),dot(sub(q,b),n)];
        const [x,y]=local(p(0));
        if (x<=0 || y<=x) continue;
        const hit=tangentCut(b,v,-s,r,via,tool);
        if (!hit || !eq(hit.Q,p(0)) || !eq(hit.P,p(-1))) continue;
        const [u,w]=local(p(-2));
        if (Math.abs(u+w-Math.SQRT2*r)>1 || dot(sub(p(-2),a),v)<0) continue;
        confirmed.add([via.radius,r].join());
      }
    }
  }
  // 缺少原生切线证据、偏移交点反序、过孔弧换支或导体不唯一时均保留 ACTUAL。
  const via=(get:Get)=>{
    const edge=get(1).arc,start=get(0).q,end=get(1).q;
    if (!edge || get(0).arc) return;
    const d=dir(sub(start,get(-1).q)), n=perp(d,edge.clockwise?1:-1);
    if (dot(d,d)!==1) return;
    const matches:Change[]=[];
    for (const c of corners) {
      const side=edge.clockwise===(c.sign<0)?c.last:c.first;
      const via=vias.get(side.far.join());
      if (!via || viaNets.get(side.far.join())!==c.net || !eq(sub(start,via.center),[n[0]*via.radius,n[1]*via.radius]) ||
          !eq(dir(sub(side.far,c.origin)),sub(d,n)) || dot(sub(start,c.origin),n)!==c.radius ||
          dot(sub(start,c.origin),d)<=0 || dot(sub(c.tip,start),d)<=0 || !supported(start,end,edge,via,scale)) continue;
      if (!confirmed.has([via.radius,c.radius].join())) continue;
      const hit=tangentCut(c.origin,sub(d,n),edge.clockwise?-1:1,c.radius,via,tool);
      if (!hit || dot(sub(hit.P,c.tip),d)<=0) continue;
      const q=hit.Q,far=sub(end,via.center);
      if (dot(far,d)===0 || Math.sign(dot(far,d))!==Math.sign(
          dot(sub(q,via.center),n)*dot(far,d)-dot(sub(q,via.center),d)*dot(far,n))) continue;
      const arc=fitClearanceArc(q,end,edge,via,scale);
      if (arc) matches.push({offset:0,end:1,kind:"via-tangent",nodes:[{q:c.tip},{q:hit.P},{q},{q:end,arc}]});
    }
    if (matches.length===1) return matches[0];
  };

  // 正交工具走过一个象限后，余角由两条切线相交。只在同一 BASE
  // 已有相同方向关系的四分之一圆、双切线及圆盘支撑时使用这一构造。
  // 全部点由目标圆心重新计算，原生证据只用来验证接法。
  function quarter(pad:Support,d:XY,sign:number,C:XY,P:XY,Q:XY) {
    if (dot(d,d)!==1 || !pad.kinds.has("via")) return;
    const R=pad.radius, n=perp(d,-sign), ray=sub(pad.center,C);
    const x=dot(ray,d), y=dot(ray,n);
    if (!(x>0 && y>0)) return;
    const at=snap(add(C,mul(d,tool)));
    const mid=snap(add(add(C,mul(d,tool)),mul(n,tool*y/(R+tool+x))));
    if (eq(mid,at) || eq(mid,Q) || cross(sub(mid,at),sub(Q,mid))*sign>=0) return;
    const center=add(P,mul(n,tool));
    if (!eq(add(center,mul(d,tool)),at)) return;
    const local=(p:XY):XY=>[dot(sub(p,pad.center),d),dot(sub(p,pad.center),n)];
    for (const ring of rings) for (let i=0;i<ring.length;i++) {
      const arc=ring[i].arc;
      if (!arc || arc.radiusMm*scale!==tool || ring.length<6) continue;
      const step=arc.clockwise===(sign>0)?1:-1;
      const node=(k:number)=>ring[(i+(step>0?k:-k-1)+ring.length)%ring.length];
      const edge=(k:number)=>node(step>0?k:k-1).arc;
      if (edge(1) || edge(2) || !edge(3) || edge(3)!.clockwise===arc.clockwise) continue;
      const O=snap([arc.cxMm*scale,arc.cyMm*scale]), u=dir(sub(node(0).q,O)), v=perp(u,-sign);
      if (dot(u,u)!==1 || !eq(node(0).q,add(O,mul(u,tool))) || !eq(node(-1).q,sub(O,mul(v,tool)))) continue;
      const [a,b]=local(at), origin=sub(node(0).q,add(mul(u,a),mul(v,b)));
      const via=vias.get(origin.join());
      if (!via || via.radius!==R || eq(origin,pad.center)) continue;
      const project=(p:XY)=>{
        const [x,y]=local(p);
        return add(origin,add(mul(u,x),mul(v,y)));
      };
      const arc3=edge(3)!;
      if (eq(project(mid),node(1).q) && eq(project(Q),node(2).q) &&
          supported(node(2).q,node(3).q,step>0?arc3:{...arc3,clockwise:!arc3.clockwise},via,scale))
        return {at,mid,center};
    }
  }

  // 末段为轴向，且起点端帽和过孔严格内切。末段整条胶囊由过孔
  // 覆盖，没有独立的外轮廓。由前一条斜向偏移线和过孔求第一交点。
  function buried(via:Support,far:XY,P:XY,Q:XY,sign:number) {
    const options:XY[]=[];
    for (const c of corners) {
      const leg=sub(via.center,c.origin), R=via.radius;
      if (!c.net || viaNets.get(via.center.join())!==c.net || leg[0]*leg[1] ||
          Math.hypot(...leg)+c.radius!==R || eq(via.center,c.origin)) continue;
      const prev=eq(c.last.far,via.center)?c.first:eq(c.first.far,via.center)?c.last:null;
      if (!prev) continue;
      const v=dir(sub(c.origin,prev.far));
      if (dot(v,v)!==2 || cross(sub(P,far),v) || dot(sub(P,far),v)<=0) continue;
      const cut=tangentCut(c.origin,v,sign,c.radius,via,tool);
      if (!cut || !eq(cut.P,P) || !eq(cut.Q,Q)) continue;
      const d=mul(v,1/Math.SQRT2), n=perp(d,sign);
      const h=c.radius+dot(leg,n);
      if (!(h>0 && h<R)) continue;
      const D=snap(sub(via.center,add(mul(d,Math.sqrt(R*R-h*h)),mul(n,h))));
      if (cross(sub(D,P),v) || dot(sub(D,P),v)<=0 || dot(sub(Q,D),v)<=0 ||
          dot(sub(D,c.origin),v)>=0 || dot(sub(D,prev.far),v)<=0 || !intersectsCell(D,via)) continue;
      options.push(D);
    }
    if (options.length===1) return options[0];
  }

  // 从原生中心线分别求真实交点 D 和公切 P、Q。入段的轴向折角
  // 落格后，若偏移线与圆的交点恰好仍为 P，直裁和公切共享一个格点。
  // 只接受 P 在有限边上、D 不在该格线上、P/Q 分属不同格点的情形。
  function sharedCut(pad:Support,c:ClipCorner,d:XY,sign:number,tip:XY) {
    if (dot(d,d)!==2 || c.retain || !c.ordered || !c.net || viaNets.get(pad.center.join())!==c.net ||
        !eq(dir(sub(pad.center,c.origin)),d) || !pad.kinds.has("via")) return;
    const hit=tangentCut(c.origin,d,sign,c.radius,pad,tool);
    if (!hit || dot(sub(hit.P,tip),d)<=0 || cross(sub(hit.P,tip),d) || !intersectsCell(hit.P,pad)) return;
    const n=perp(d,sign), R=pad.radius;
    const entry=(h:number)=>snap(sub(pad.center,mul(add(mul(d,Math.sqrt(R*R-h*h)),mul(n,h)),1/Math.SQRT2)));
    const h=dot(sub(pad.center,tip),n)/Math.SQRT2;
    if (!(h>0 && h<R)) return;
    const D=entry(c.radius);
    if (!cross(sub(D,tip),d) || !intersectsCell(D,pad) || !eq(hit.P,entry(h))) return;
    return {...hit,D};
  }

  // 内折保留两条轴向/斜向偏移线的共点。若同一圆另一端恰好是
  // 同一末段的镜像切边，两个接法须作为一对迁移，不能重复插入切边。
  function innerContact(get:Get):Change|undefined {
    const arc=get(1).arc;
    if (!arc || get(0).arc || get(-1).arc) return;
    const sign=arc.clockwise?-1:1, a=get(0).q, b=get(1).q, tip=get(-1).q;
    const choices:Change[]=[];
    for (const c of corners) {
      const side=c.sign===sign?c.first:c.last, pad=vias.get(side.far.join());
      if (!pad || !eq(sub(c.origin,sub(c.tip,c.origin)),tip) ||
          !confirmed.has([pad.radius,c.radius].join())) continue;
      const d=dir(sub(pad.center,c.origin)), hit=sharedCut(pad,c,d,sign,tip);
      if (!hit || !eq(hit.D,a) || !supported(a,b,arc,pad,scale)) continue;
      const outer=sharedCut(pad,c,d,-sign,c.tip);
      const paired=outer && eq(b,outer.Q) && !get(2).arc && eq(get(2).q,outer.P) &&
        !get(3).arc && eq(get(3).q,c.tip);
      const far=paired?outer.D:b;
      const branch=(x:XY,y:XY)=>Math.sign(cross(sub(x,pad.center),sub(y,pad.center)));
      if (!branch(a,b) || branch(a,b)!==branch(hit.Q,far)) continue;
      const fitted=meanCircle(hit.Q,far,arc,pad,scale,[hit.Q,far]);
      if (!fitted) continue;
      const nodes:Node[]=[{q:tip},{q:hit.P},{q:hit.Q},{q:far,arc:fitted}];
      if (paired) nodes.push({q:c.tip});
      choices.push({offset:-1,end:paired?3:1,kind:paired?"paired-contact":"inner-contact",owner:c,nodes});
    }
    if (choices.length===1) return choices[0];
  }

  // 已有同组工具证据时，直接在目标走线的局部坐标系中计算切点。
  function tangent(pad:Support,c:ClipCorner,d:XY,sign:number) {
    // 折弯已覆盖整条斜段，恢复的延长线在 P 处与公切构造共点。
    const cut=sharedCut(pad,c,d,sign,c.tip);
    if (cut && dot(sub(cut.P,c.origin),d)<0) return cut;
    if (!pad.kinds.has("via") || viaNets.get(pad.center.join())!==c.net ||
        !eq(dir(sub(pad.center,c.origin)),d) || !confirmed.has([pad.radius,c.radius].join())) return;
    const hit=tangentCut(c.origin,d,sign,c.radius,pad,tool);
    if (hit && dot(sub(hit.P,c.tip),d)>0) return hit;
  }

  // 同组 ACTUAL 上验证直线和圆盘之间的相切工具。需要实际圆盘支撑、
  // 同侧的有向偏移以及两切点共同验证，不能只按过渡弧的名义半径选取。
  const witnessed=new Set<string>();
  for (const ring of rings) for (let i=0;i<ring.length;i++) {
    const at=(k:number)=>ring[(i+k+ring.length)%ring.length];
    const bridge=at(0).arc;
    if (!bridge || Math.round(bridge.radiusMm*scale)!==tool) continue;
    for (const step of [1,-1]) {
      const arc=at(step).arc;
      if (!arc || arc.clockwise===bridge.clockwise || at(-step).arc) continue;
      const q=(k:number)=>at(step===1?k-1:-k).q;
      const d=dir(sub(q(0),q(-1))),n=perp(d,step*(arc.clockwise?-1:1));
      if (dot(d,d)!==1) continue;
      for (const pad of round) {
        if (!pad.kinds.has("pad") || !intersectsCell(q(1),pad) || !supported(q(1),q(2),arc,pad,scale)) continue;
        const offset=dot(sub(pad.center,q(0)),n);
        const shift=Math.sqrt((pad.radius+tool)**2-(offset+tool)**2);
        if (!Number.isFinite(shift)) continue;
        const h=add(sub(pad.center,mul(d,shift)),mul(n,-offset-tool));
        if (eq(snap(add(h,mul(n,tool))),q(0)) &&
            eq(snap(add(h,mul(sub(pad.center,h),tool/(pad.radius+tool)))),q(1))) witnessed.add([pad.radius,offset].join());
      }
    }
  }
  const fillet=(pad:Support,r:number)=>pad.kinds.has("pad") && witnessed.has([pad.radius,r].join());
  // 同一个有向 TRACK 上的两段短折返。两个相邻的内侧偏移交点
  // 必须完全一致。出段被同向下一折占用时保留原生弧，不反向推测。
  function doubleJog(get:Get) {
    const a=get(1).arc,b=get(2).arc;
    if (!a || !b || get(0).arc || get(3).arc || a.clockwise!==b.clockwise) return;
    const sign=a.clockwise?-1:1;
    const x=get(0).q,y=get(1).q,z=get(2).q;
    const first=corners.filter(c=>c.sign===sign && c.last.jog && !c.retain && eq(c.first.at,x));
    const last=corners.filter(c=>c.sign===sign && c.first.jog && eq(c.last.at,z));
    const choices:Change[]=[];
    for (const c of first) for (const e of last) {
      const mid=c.last.jog!.inner;
      if (c.path!==e.path || c.radius!==e.radius || !eq(c.last.far,e.first.far) || !eq(mid,e.first.jog!.inner)) continue;
      const circle=(k:ClipCorner):Support=>({center:k.origin,radius:k.radius,kinds:new Set()});
      if (!supported(x,y,a,circle(c),scale) || !supported(y,z,b,circle(e),scale) ||
          sign*cross(sub(x,c.origin),sub(y,c.origin))<=0 || sign*cross(sub(y,e.origin),sub(z,e.origin))<=0) continue;
      const along=(p:XY,q:XY,v:XY)=>eq(dir(sub(q,p)),v) && Math.abs(cross(sub(q,p),v))<=1;
      const v=dir(sub(c.last.far,c.origin));
      if (!along(get(-1).q,x,dir(sub(c.tip,x))) || !along(z,get(3).q,dir(sub(z,e.tip))) ||
          !along(c.tip,mid,v) || !along(mid,e.tip,dir(sub(e.origin,e.first.far)))) continue;
      if (!e.retain) {
        choices.push({offset:0,end:2,kind:"double-jog",nodes:[{q:c.tip},{q:mid},{q:e.tip}]});
        continue;
      }
      // 同向下一折截断出段时，第二个外折仍由原支撑圆限定。
      // 交点必须越过原内折，且切点落在原有弧段内，不能延长保留弧。
      const support=circle(e),hit=tangentCut(c.origin,v,sign,c.radius,support,tool);
      if (!hit || dot(sub(hit.P,mid),v)<=0 ||
          sign*cross(sub(y,e.origin),sub(hit.Q,e.origin))<=0 ||
          sign*cross(sub(hit.Q,e.origin),sub(z,e.origin))<=0) continue;
      const arc=fitClearanceArc(hit.Q,z,b,support,scale);
      if (arc) choices.push({offset:0,end:2,kind:"retained-jog",nodes:[{q:c.tip},{q:hit.P},{q:hit.Q},{q:z,arc}]});
    }
    if (choices.length===1) return choices[0];
  }

  // 原过渡弧在轴向直线上被截断。必须存在唯一斜向导体，使偏移线的
  // 公切圆与保留下来的弧同心，且原弧的另一切点不动。
  const tracks=legs.flat().filter(e=>e.source.layerIndex===layer && e.source.netName &&
    e.source.netName!==net && !e.source.isArc && e.width>0 && e.d[0] && Math.abs(e.d[0])===Math.abs(e.d[1]));
  function diagonal(get:Get) {
    const arc=get(1).arc,far=get(2).arc;
    if (get(0).arc || !arc || !far || arc.clockwise===far.clockwise || Math.round(arc.radiusMm*scale)!==2*tool) return;
    const sign=arc.clockwise?-1:1, p=get(0).q, q=get(1).q, prev=get(-1).q;
    const d=dir(sub(p,prev)),o:XY=[arc.cxMm*scale,arc.cyMm*scale],r=2*tool;
    if (dot(d,d)!==1 || dot(sub(o,p),d)>=0 || sign*cross(d,sub(o,p))<=0) return;
    const pads=round.filter(pad=>intersectsCell(q,pad) && supported(q,get(2).q,far,pad,scale));
    if (pads.length!==1) return;
    const pad=pads[0],v=add(d,perp(d,sign)),n=perp(v,sign);
    const hits:Change[]=[];
    for (const e of tracks) {
      if (dot(n,e.d)!==0) continue;
      const h=(gap+e.width/2)*Math.SQRT2-dot(sub(p,e.a),n);
      const tip=add(p,mul(d,h/dot(n,d))),corner=snap(tip);
      if (dot(sub(corner,p),d)<=0 || dot(sub(tip,e.a),e.d)<=0 || dot(sub(tip,e.b),e.d)>=0) continue;
      const base=add(tip,mul(n,r/Math.SQRT2)), rel=sub(pad.center,base);
      const det=(pad.radius+r)**2-dot(n,rel)**2/2;
      if (det<=0) continue;
      const t=dot(rel,v)/2-Math.sqrt(det/2), C=add(base,mul(v,t)),P=snap(add(tip,mul(v,t)));
      if (t<=0 || eq(corner,P) || dot(sub(P,e.a),e.d)<=0 || dot(sub(P,e.b),e.d)>=0 ||
          !eq(snap(C),snap(o)) || !eq(snap(add(C,mul(sub(pad.center,C),r/(pad.radius+r)))),q)) continue;
      const support={center:C,radius:r,kinds:new Set<string>()};
      if (!supported(p,q,arc,support,scale) || sign*cross(sub(p,C),sub(P,C))<=0 || sign*cross(sub(P,C),sub(q,C))<=0) continue;
      const replacement=fitClearanceArc(P,q,arc,support,scale);
      if (replacement) hits.push({offset:0,end:1,kind:"diagonal",nodes:[{q:corner},{q:P},{q,arc:replacement}]});
    }
    if (hits.length===1) return hits[0];
  }
  const terminal=terminalContacts(rings,corners,vias,viaNets,scale,tool);
  return {via,quarter,buried,innerContact,tangent,fillet,doubleJog,diagonal,terminal};
}
