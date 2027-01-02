/** 正片静态实铜的直角凹口。只有另一同网岛的一条真边贯穿凹口时，才可能形成独立矩形孔。 */
import { mmToStore } from "./layers.js";
import { ringContainsPin } from "./thermalConnection.js";
import { emptyPt, type AllegroBoard, type AllegroPoly, type AllegroPt } from "./types.js";

type Ring=AllegroPt[];
type Span={l:number,r:number,b:number,t:number};
type Cut=(h:Ring,outer:Ring,grid:number)=>Ring|undefined;
type Change={owner:AllegroPoly,peer:AllegroPoly,outer:Ring,hole:Ring,windows:Ring[]};
const x=(p:AllegroPt)=>mmToStore(p.xMm),y=(p:AllegroPt)=>mmToStore(p.yMm);
const box=(a:AllegroPt,b:AllegroPt):Span=>({l:Math.min(x(a),x(b)),r:Math.max(x(a),x(b)),b:Math.min(y(a),y(b)),t:Math.max(y(a),y(b))});
function include(a:Span,b:Span) {
  a.l=Math.min(a.l,b.l);a.r=Math.max(a.r,b.r);a.b=Math.min(a.b,b.b);a.t=Math.max(a.t,b.t);
}
/** 弧向不会使弧超出支撑圆。整圆包络仅用于排除歧义，不会把支撑圆作为真实边。 */
function extent(p:AllegroPt,q:AllegroPt) {
  const span=box(p,q);
  if (q.isArc) {
    const cx=mmToStore(q.cxMm),cy=mmToStore(q.cyMm),r=mmToStore(q.radiusMm);
    include(span,{l:cx-r,r:cx+r,b:cy-r,t:cy+r});
  }
  return span;
}
const hits=(a:Span,s:Span)=>a.l<s.r && a.r>s.l && a.b<s.t && a.t>s.b;
function bounds(r:Ring) {
  const s=box(r[0]!,r[0]!);
  for (const p of r) include(s,extent(p,p));
  return s;
}
/** 已排除边穿过开区间，故只需一个整纳米内点。没有内点或落边界均视为未定。 */
function contains(r:Ring,s:Span) {
  const a=Math.floor((s.l+s.r)/2),b=Math.floor((s.b+s.t)/2);
  if (a<=s.l || b<=s.b) return;
  return ringContainsPin(r,a,b);
}
function closed(r:Ring) {
  return r.length>3 && x(r[0]!)===x(r.at(-1)!) && y(r[0]!)===y(r.at(-1)!) &&
    r.every(p=>!p.widthMm && (!p.isArc || p.radiusMm>0));
}

/** 封口会使无孔岛进入带孔岛的曝光阶段。先证明所有先前被它覆盖的开窗仍保有同一材料。 */
function clipPeer(board:AllegroBoard,owner:AllegroPoly,peer:AllegroPoly,slot:Span,clockwise:boolean,cut:Cut) {
  const windows=peer.holes.slice(), outer=owner.pts;
  const region=bounds(outer), grid=board.units.rawToMm(1);
  for (const p of board.pours) {
    if (p===owner || p.layerIndex!==owner.layerIndex) continue;
    if (p!==peer && (p.pts.length<3 || hits(bounds(p.pts),slot))) return;
    for (const [i,h] of p.holes.entries()) {
      if (!h.length) return;
      const s=bounds(h);
      if (hits(s,slot)) return;
      if (!hits(region,s)) continue;
      const crossed=outer.some((q,j)=>j>0 && hits(extent(outer[j-1]!,q),s));
      if (!crossed) {
        if (contains(outer,s)!==false) return;
      } else {
        if (p!==peer) return;
        // 凹口连续两条边左转时，实铜外环顺时针。反向时把入弧移到新的终点。
        const directed=clockwise ? outer : outer.map((_,k)=>{
          const j=outer.length-1-k, edge=outer[j+1] ?? outer[1]!;
          return {...edge,xMm:outer[j]!.xMm,yMm:outer[j]!.yMm,clockwise:edge.isArc && !edge.clockwise};
        });
        const part=cut(h,directed,grid);
        if (!part) return;
        windows[i]=part;
      }
    }
  }
  return windows;
}

/** 旋转/反射到 u 指向凹口底边的局部坐标。裁剪仅用源顶点坐标，孔两侧可以不是等长边。 */
function notch(owner:AllegroPoly,i:number) {
  const ring=owner.pts,n=ring.length-1;
  // 入弧参数跟着终点存储。下标跨零时选闭环末点，保留闭合边的原始弧向。
  const at=(k:number)=>ring[(i+k-1+n)%n+1]!;
  const a=at(0),b=at(1),c=at(2),d=at(3);
  if (b.isArc || c.isArc || d.isArc) return;
  const horizontal=y(a)===y(b),U=horizontal?x:y,V=horizontal?y:x;
  const sign=Math.sign(U(b)-U(a)),u=(p:AllegroPt)=>sign*U(p);
  if (!sign || V(a)!==V(b) || u(c)!==u(b) || V(c)===V(b) || V(c)!==V(d) || u(d)>=u(c)) return;
  const wall=Math.max(u(a),u(d)),lo=Math.min(V(b),V(c)),hi=Math.max(V(b),V(c));
  const pt=(v:number,w:number)=>({...emptyPt(),xMm:(horizontal?sign*v:w)/1e6,yMm:(horizontal?w:sign*v)/1e6});
  const slot=box(pt(wall,lo),pt(u(b),hi));
  return {a,b,c,d,at,n,slot,wall,lo,hi,pt,u,V};
}

function resolve(board:AllegroBoard,owner:AllegroPoly,peer:AllegroPoly,s:NonNullable<ReturnType<typeof notch>>,cut:Cut): Change|undefined {
  const {a,b,c,d,at,n,slot,wall,lo,hi,pt,u,V}=s;
  let seam:number|undefined;
  // 开矩形中恰有一条贯穿且越过两端的直边。其余弧连支撑圆也不得进入。
  for (let j=1;j<peer.pts.length;j++) {
    const p=peer.pts[j-1]!, q=peer.pts[j]!;
    if (!hits(extent(p,q),slot)) continue;
    if (seam!==undefined || q.isArc || u(p)!==u(q) || Math.min(V(p),V(q))>=lo || Math.max(V(p),V(q))<=hi) return;
    seam=u(p);
  }
  if (seam===undefined) return;
  // 检查开矩形内无其它边，区分凹口与凸出的实心舌。接触的原弧不能沿新边延伸。
  const ring=owner.pts;
  if (ring.some((q,j)=>j>0 && hits(extent(ring[j-1]!,q),slot)) || contains(ring,slot)!==false) return;
  // 贯穿边把开口分成两个连通子域，分别证明短臂已覆盖、余下的矩形为空。
  const hole=[pt(seam,V(b)),b,c,pt(seam,V(c)),pt(seam,V(b))];
  if (contains(peer.pts,box(pt(wall,lo),pt(seam,hi)))!==true || contains(peer.pts,box(hole[0]!,c))!==false) return;
  const left=(x(b)-x(a))*(y(c)-y(b))>(y(b)-y(a))*(x(c)-x(b));
  const windows=clipPeer(board,owner,peer,slot,left,cut);
  if (!windows) return;
  const outer=[a];
  if (u(a)!==wall) outer.push(pt(wall,V(a)));
  if (u(d)!==wall) outer.push(pt(wall,V(d)));
  for (let k=3;k<=n;k++) outer.push(at(k));
  return {owner,peer,outer,hole,windows};
}

/** 只提交不共享岛的唯一解。BASE 与原始孔不变，失败时不局部改动 ACTUAL。 */
export function resolveNotchWindows(board:AllegroBoard,cut:Cut) {
  if (!board.units?.rawToMm) return;
  const candidates:Change[]=[], uses=new Map<AllegroPoly,number>();
  const groups=new Map<string,AllegroPoly[]>();
  for (const p of board.pours) {
    if (!p.sourceKey || !p.netName || p.sourceOuter?.length || p.sourceBaseKey && p.sourceBaseKey!==p.sourceKey ||
        board.plotNegByLayer[p.layerIndex] || !board.etchAfterPadsByLayer?.[p.layerIndex] || !closed(p.pts)) continue;
    const key=p.layerIndex+"/"+p.netName;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(p);
  }
  for (const group of groups.values()) {
    const peers=group.filter(p=>p.holes.length);
    if (!peers.length) continue;
    for (const owner of group) {
      if (owner.holes.length) continue;
      for (let i=0;i<owner.pts.length-1;i++) {
        const slot=notch(owner,i);
        if (!slot) continue;
        for (const peer of peers) {
          if (owner.sourceKey===peer.sourceKey) continue;
          const match=resolve(board,owner,peer,slot,cut);
          if (!match) continue;
          candidates.push(match);
          for (const p of [owner,peer]) uses.set(p,(uses.get(p)??0)+1);
        }
      }
    }
  }
  // 共用任一岛说明存在相互依赖的开窗，按原始快照求得的单个解不可独立提交。
  for (const {owner,peer,outer,hole,windows} of candidates) {
    if (uses.get(owner)!==1 || uses.get(peer)!==1) continue;
    owner.sourceOuter=owner.pts; owner.sourceHoles??=owner.holes;
    owner.pts=outer; owner.holes=[hole];
    if (windows.some((h,i)=>h!==peer.holes[i])) {
      peer.sourceOuter=peer.pts;peer.sourceHoles??=peer.holes;
      peer.holes=windows;
    }
  }
}
