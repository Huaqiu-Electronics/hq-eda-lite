/** 正片复合面。先在正式纳米坐标中构造有限边，再证明每个候选开区间没有实铜。 */
import { mmToStore } from "./layers.js";
import { ringContainsPin } from "./thermalConnection.js";
import { emptyPt, type AllegroPt, type AllegroPoly } from "./types.js";

type Ring=AllegroPt[];
type Point={x:number,y:number};
type Box={l:number,r:number,b:number,t:number};
type Edge=Box & {p:Point,q:Point,arc:boolean,cx:number,cy:number,radius:number};
type Loop=Box & {ring:Ring,edges:Edge[]};
type Intervals=Map<number,[number,number][]>;
const point=(p:AllegroPt)=>({x:mmToStore(p.xMm),y:mmToStore(p.yMm)});
const cross=(p:Point,q:Point,u:Point)=>BigInt(q.x-p.x)*BigInt(u.y-p.y)-BigInt(q.y-p.y)*BigInt(u.x-p.x);
const hits=(a:Box,b:Box)=>a.l<b.r && a.r>b.l && a.b<b.t && a.t>b.b;

function loop(ring:Ring): Loop {
  const edges:Edge[]=[];
  const s={l:Infinity,r:-Infinity,b:Infinity,t:-Infinity,ring,edges};
  let p=point(ring.at(-1)!);
  for (const end of ring) {
    const q=point(end),arc=!!end.isArc;
    const e:Edge={p,q,arc,l:Math.min(p.x,q.x),r:Math.max(p.x,q.x),b:Math.min(p.y,q.y),t:Math.max(p.y,q.y),
      cx:0,cy:0,radius:0};
    // 显式闭合点的入弧已存于尾点，只遍历一次。弧包络只纳入有向扫角内的轴向极值。
    if (p.x===q.x && p.y===q.y && ring.length>1) continue;
    if (arc) {
      const x=e.cx=mmToStore(end.cxMm),y=e.cy=mmToStore(end.cyMm),r=e.radius=mmToStore(end.radiusMm);
      const a=end.clockwise?q:p,b=end.clockwise?p:q;
      const minor=cross({x,y},a,b)>0n;
      const covers=(u:number,v:number)=>{
        const first=(a.x-x)*v-(a.y-y)*u, last=u*(b.y-y)-v*(b.x-x);
        return minor ? first>=0 && last>=0 : first>=0 || last>=0;
      };
      if (covers(-1,0)) e.l=Math.min(e.l,x-r);
      if (covers(1,0)) e.r=Math.max(e.r,x+r);
      if (covers(0,-1)) e.b=Math.min(e.b,y-r);
      if (covers(0,1)) e.t=Math.max(e.t,y+r);
    }
    s.l=Math.min(s.l,e.l); s.r=Math.max(s.r,e.r); s.b=Math.min(s.b,e.b); s.t=Math.max(s.t,e.t);
    edges.push(e);
    p=q;
  }
  return s;
}

/** 严格包含的无孔岛在后一个曝光阶段。仅对两条纯直边链证明，接触或交叉都不能移出本阶段。 */
function nested(island:Loop,hole:Loop) {
  if (hole.l>=island.l || hole.r<=island.r || hole.b>=island.b || hole.t<=island.t ||
      hole.edges.some(e=>e.arc) || island.edges.some(e=>e.arc)) return false;
  const apart=(a:Edge,b:Edge)=>cross(a.p,a.q,b.p)*cross(a.p,a.q,b.q)>0n;
  return island.edges.every(e=>ringContainsPin(hole.ring,e.p.x,e.p.y)===true &&
    hole.edges.every(f=>apart(e,f) || apart(f,e)));
}

function enters(e:Edge,s:Box) {
  if (!hits(e,s)) return false;
  if (e.arc) {
    const {cx:x,cy:y,radius:r}=e;
    const sq=(u:number,v:number)=>BigInt(u)**2n+BigInt(v)**2n;
    // 最近点和最远角点给出开矩形内到圆心距离的范围。圆弧只用作阻挡，不能贡献直边。
    return r<=0 || (sq(Math.max(s.l-x,0,x-s.r),Math.max(s.b-y,0,y-s.t))<BigInt(r)**2n &&
      sq(Math.max(x-s.l,s.r-x),Math.max(y-s.b,s.t-y))>BigInt(r)**2n);
  }
  if (e.l===e.r || e.b===e.t) return true;
  const signs=[s.l,s.r].flatMap(x=>[s.b,s.t].map(y=>cross(e.p,e.q,{x,y})));
  return signs.some(v=>v>0n) && signs.some(v=>v<0n);
}

function add(m:Intervals,key:number,a:number,b:number) {
  if (!m.has(key)) m.set(key,[]);
  m.get(key)!.push([a,b]);
}
/** 只有同一直线上首尾相连或重叠的区间可以合并，保留一纳米的缺口。 */
function merge(m:Intervals) {
  for (const [key,parts] of m) {
    const spans:[number,number][]=[];
    for (const [a,b] of parts.sort((p,q)=>p[0]-q[0])) {
      const f=spans.at(-1);
      if (f && a<=f[1]) f[1]=Math.max(f[1],b);
      else spans.push([a,b]);
    }
    m.set(key,spans);
  }
  return [...m.keys()].sort((a,b)=>a-b);
}

/** 底边上的相邻上行竖边与第一条贯通顶边构成候选。任何再跨一条边的矩形内部必有穿边。 */
function* boxes(loops:Loop[]) {
  const h:Intervals=new Map(),v:Intervals=new Map();
  for (const ring of loops) for (const e of ring.edges) {
    if (e.arc) continue;
    if (e.b===e.t) add(h,e.b,e.l,e.r);
    if (e.l===e.r) add(v,e.l,e.b,e.t);
  }
  const xs=merge(v),ys=merge(h);
  for (const b of ys) for (const [a,z] of h.get(b)!) {
    let prev:number|undefined,top=0;
    for (const x of xs) {
      if (x<a) continue;
      if (x>z) break;
      const wall=v.get(x)!.find(([p,q])=>p<=b && b<q);
      if (!wall) continue;
      if (prev!==undefined) {
        const l=prev;
        for (const t of ys) {
          if (t<=b) continue;
          if (t>Math.min(top,wall[1])) break;
          if (!h.get(t)!.some(([p,q])=>p<=l && x<=q)) continue;
          yield {l,r:x,b,t};
          break;
        }
      }
      prev=x; top=wall[1];
    }
  }
}

function touches(s:Box,e:Edge) {
  return !e.arc && (e.l===e.r && (e.l===s.l || e.l===s.r) && e.b<s.t && e.t>s.b ||
    e.b===e.t && (e.b===s.b || e.b===s.t) && e.l<s.r && e.r>s.l);
}

/** 环与开矩形边界已排除内部相交后，材料状态在整个开矩形中恒定。未定时不得清孔。 */
function vacant(s:Box,faces:Loop[][]) {
  const x=s.l+Math.floor((s.r-s.l)/2),y=s.b+Math.floor((s.t-s.b)/2);
  if (x<=s.l || y<=s.b) return false;
  for (const face of faces) {
    let material=false;
    for (const a of face) {
      if (!hits(a,s)) continue;
      if (a.edges.some(e=>enters(e,s))) return false;
      const inside=ringContainsPin(a.ring,x,y);
      if (inside===undefined) return false;
      if (inside) material=!material;
    }
    if (material) return false;
  }
  return true;
}

/** 输入是当前正片的原始框和同层 ACTUAL。与图框无共边的 ETCH 孔由铺铜自身曝光。 */
export function filmWindows(frames:Ring[][],pours:AllegroPoly[],late:boolean):Ring[] {
  if (!frames.length || pours.some(p=>!p.pts.length || p.holes.some(h=>!h.length))) return [];
  // 同一源面的内外环共同确定材料，两个独立面即使同网也不能互相抵消。
  const faces=frames.map(face=>face.map(loop));
  // 分带补出的内部接缝不是源墙边，触边检查只使用分带前的源环。
  const frameEdges=faces.flat(1).flatMap(a=>a.edges);
  const copper=pours.map(p=>[loop(p.pts),...p.holes.map(loop)]);
  if (copper.some(face=>face.some(a=>!a.edges.length || a.edges.some(e=>e.arc && e.radius<=0)))) return [];
  const holes=copper.flatMap(face=>face.slice(1));
  // 无孔岛只有在当前片已声明延后且严格嵌入时才从本阶段移走。
  for (const face of copper) {
    if (late && face.length===1 && holes.some(h=>nested(face[0]!,h))) continue;
    faces.push(face);
  }
  const pt=(x:number,y:number)=>({...emptyPt(),xMm:x/1e6,yMm:y/1e6});
  const windows:Ring[]=[];
  for (const s of boxes(faces.flat())) {
    if (!frameEdges.some(e=>touches(s,e)) || !vacant(s,faces)) continue;
    windows.push([pt(s.l,s.b),pt(s.l,s.t),pt(s.r,s.t),pt(s.r,s.b)]);
  }
  return windows;
}
