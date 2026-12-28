/** 动态面在走线转折处被同网过孔裁去。按同一 BASE 中可验证的
 * 直线、切线、过孔弧三段关系确定切向，交点在目标走线坐标系重新求解。 */
import { fitClearanceArc, intersectsCell, supported, type Support, type XY } from "./clearanceArcs25.js";
import type { ClipCorner } from "./clipContours25.js";
import type { AllegroPt, AllegroBoard } from "./types.js";

type Node={q:XY;arc?:AllegroPt};
type Change={offset:number;end:number;kind:string;nodes:Node[]};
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

// 局部横轴沿入边，纵轴从过孔指向原切点。斜向走线的偏移边满足
// x+y=√2 r，过孔切线满足 ux+vy=R。量化仅在构造实际端点时发生。
function solve(radius:number,r:number,slope:number) {
  const h=Math.SQRT2*r, norm=Math.hypot(1,slope);
  const x=(h-radius*norm)/(1-slope);
  const cut:XY=[Math.round(x),Math.round(h-x)];
  const tangent:XY=[Math.round(radius*slope/norm),Math.round(radius/norm)];
  if (cut[0]>0 && cut[0]<tangent[0] && cut[1]>tangent[1]) return {cut,tangent};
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
  // 两个原生接点须分别是求交与相切的落格结果。表内只存无量纲斜率。
  const slopes=new Map<string,Set<number>>();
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
        const hit=solve(via.radius,r,x/y);
        if (!hit || !eq(hit.tangent,[x,y]) || !eq(hit.cut,local(p(-1)))) continue;
        const [u,w]=local(p(-2));
        if (Math.abs(u+w-Math.SQRT2*r)>1 || dot(sub(p(-2),a),v)<0) continue;
        const key=[via.radius,r].join(), set=slopes.get(key)??new Set<number>();
        set.add(x/y);
        slopes.set(key,set);
      }
    }
  }
  // 有多个原生切向、偏移交点反序、过孔弧换支或导体不唯一时均保留 ACTUAL。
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
      const set=slopes.get([via.radius,c.radius].join());
      if (set?.size!==1) continue;
      const hit=solve(via.radius,c.radius,[...set][0]);
      if (!hit || hit.cut[0]<=dot(sub(c.tip,start),d)) continue;
      const xy=([x,y]:XY):XY=>[via.center[0]+x*d[0]+y*n[0],via.center[1]+x*d[1]+y*n[1]];
      const q=xy(hit.tangent),far=sub(end,via.center);
      if (dot(far,d)===0 || Math.sign(dot(far,d))!==
          Math.sign(hit.tangent[1]*dot(far,d)-hit.tangent[0]*dot(far,n))) continue;
      const arc=fitClearanceArc(q,end,edge,via,scale);
      if (arc) matches.push({offset:0,end:1,kind:"via-tangent",nodes:[{q:c.tip},{q:xy(hit.cut)},{q},{q:end,arc}]});
    }
    if (matches.length===1) return matches[0];
  };

  // 用等半径、等走线宽及相同间距的原生切向。改用目标偏移线
  // 的法向为局部坐标轴，轴向与斜向情形只相差正交坐标变换。
  function tangent(pad:Support,c:ClipCorner,d:XY,sign:number) {
    if (!pad.kinds.has("via") || viaNets.get(pad.center.join())!==c.net ||
        !eq(dir(sub(pad.center,c.origin)),d)) return;
    const set=slopes.get([pad.radius,c.radius].join());
    if (set?.size!==1) return;
    const hit=solve(pad.radius,c.radius,[...set][0]);
    if (!hit) return;
    const n=perp(d,-sign);
    const xy=([x,y]:XY)=>snap(add(pad.center,mul(add(mul(d,x-y),mul(n,x+y)),1/Math.hypot(...d)/Math.SQRT2)));
    const P=xy(hit.cut),Q=xy(hit.tangent);
    if (dot(sub(P,c.tip),d)>0 && intersectsCell(Q,pad)) return {P,Q};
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
    const last=corners.filter(c=>c.sign===sign && c.first.jog && !c.retain && eq(c.last.at,z));
    const choices:Change[]=[];
    for (const c of first) for (const e of last) {
      const mid=c.last.jog!.inner;
      if (c.path!==e.path || c.radius!==e.radius || !eq(c.last.far,e.first.far) || !eq(mid,e.first.jog!.inner)) continue;
      const circle=(k:ClipCorner):Support=>({center:k.origin,radius:k.radius,kinds:new Set()});
      if (!supported(x,y,a,circle(c),scale) || !supported(y,z,b,circle(e),scale) ||
          sign*cross(sub(x,c.origin),sub(y,c.origin))<=0 || sign*cross(sub(y,e.origin),sub(z,e.origin))<=0) continue;
      const along=(p:XY,q:XY,v:XY)=>eq(dir(sub(q,p)),v) && Math.abs(cross(sub(q,p),v))<=1;
      if (along(get(-1).q,x,dir(sub(c.tip,x))) && along(z,get(3).q,dir(sub(z,e.tip))) &&
          along(c.tip,mid,dir(sub(c.last.far,c.origin))) && along(mid,e.tip,dir(sub(e.origin,e.first.far))))
        choices.push({offset:0,end:2,kind:"double-jog",nodes:[{q:c.tip},{q:mid},{q:e.tip}]});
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
  return {via,tangent,fillet,doubleJog,diagonal};
}
