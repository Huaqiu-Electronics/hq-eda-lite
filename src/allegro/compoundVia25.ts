/** 同一铜岛内，拆弧的轴点和相邻工具切点可能落在同一条轴向切线上。
 * 只在原生过孔、反向工具弧和两个解析切点都唯一时，才移除轴向分割边。 */
import { intersectsCell, meanCircle, supported, type ArcJoin, type Support, type XY } from "./clearanceArcs25.js";
import type { AllegroPt } from "./types.js";

const sub=([x,y]:XY,[u,v]:XY):XY=>[x-u,y-v];
const add=([x,y]:XY,[u,v]:XY):XY=>[x+u,y+v];
const mul=([x,y]:XY,s:number):XY=>[x*s,y*s];
const dot=([x,y]:XY,[u,v]:XY)=>x*u+y*v;
const cross=([x,y]:XY,[u,v]:XY)=>x*v-y*u;
const eq=([x,y]:XY,[u,v]:XY)=>x===u && y===v;
const snap=([x,y]:XY):XY=>[Math.round(x),Math.round(y)];

// 两圆同时外扩工具半径，求交后分别沿半径退回。名义圆心和半径
// 不能从短工具弧反推，短弦的落格误差会放大圆心的误差。
function bridge(via:Support,axis:XY,q:XY,far:XY,arc:AllegroPt,vias:Support[],tool:number,scale:number) {
  const {center:o,radius:r}=via;
  const normal=sub(axis,o);
  if (normal[0]*normal[1] || dot(normal,normal)!==r*r || dot(sub(q,axis),normal) ||
      eq(q,axis) || !intersectsCell(q,via) || Math.round(arc.radiusMm*scale)!==tool) return false;
  let matches=0;
  for (const b of vias) {
    if (b.radius!==r || !intersectsCell(far,b)) continue;
    const d=sub(b.center,o), d2=dot(d,d), h2=(r+tool)**2-d2/4;
    if (!d2 || h2<=0) continue;
    const mid=add(o,mul(d,0.5));
    for (const sign of [1,-1]) {
      const c=add(mid,mul([-d[1],d[0]],sign*Math.sqrt(h2/d2)));
      const touch=(p:XY)=>snap(add(p,mul(sub(c,p),r/(r+tool))));
      if (eq(q,touch(o)) && eq(far,touch(b.center)) &&
          supported(q,far,arc,{center:c,radius:tool,kinds:new Set()},scale)) matches++;
    }
  }
  return matches===1;
}

export function closeViaBridges(ring:AllegroPt[],joins:ArcJoin[],round:Support[],tool:number,scale:number,
                                buried?:(via:Support,far:XY,P:XY,Q:XY,sign:number)=>XY|undefined) {
  const vias=round.filter(c=>c.kinds.has("via"));
  const n=ring.length;
  if (n<5 || !tool || !joins.length || vias.length<2) return ring;
  const at=(i:number)=>(i+n)%n;
  const xy=ring.map(p=>snap([p.xMm*scale,p.yMm*scale]));
  const plan:{slots:number[];drop:number[];index:number;edge:AllegroPt;move?:{i:number;pt:AllegroPt}}[]=[];
  const uses=Array(n).fill(0);
  for (let i=0;i<n;i++) {
    const p=ring[i], j=at(i-1), a=xy[j], b=xy[i];
    if (!p.isArc) continue;
    const candidates=joins.filter(t=>t.kinds.includes("via") && eq(t.start,a) && eq(t.end,b));
    if (candidates.length!==1) continue;
    const t=candidates[0];
    const via=vias.find(v=>eq(v.center,t.center) && v.radius===t.radius);
    if (!via || !supported(a,b,p,via,scale)) continue;
    for (const step of [-1,1]) {
      // 两种环序统一为从保留端沿过孔弧、轴线、工具弧离开。
      const forward=step===1, k=forward?i:j;
      const next=at(k+step), other=at(k+2*step), line=ring[forward?next:k];
      const toolArc=ring[forward?other:next];
      if (line.isArc || !toolArc.isArc || toolArc.clockwise===p.clockwise ||
          line.widthMm!==p.widthMm || toolArc.widthMm!==p.widthMm) continue;
      const q=xy[next], axis=xy[k], direction=(p.clockwise?-1:1)*step;
      if (direction*cross(sub(axis,via.center),sub(q,axis))<=0 ||
          direction*cross(sub(q,axis),sub(xy[other],q))>=0) continue;
      if (!bridge(via,axis,q,xy[other],forward?toolArc:{...toolArc,clockwise:!toolArc.clockwise},vias,tool,scale)) continue;
      // 另一端也可能被末段端帽裁剪。此时先核实原切边及其延长线，
      // 对两端一次求圆，避免第二次拟合以第一次结果作为名义半径。
      const opposite=forward?j:i, cut=at(opposite-step), far=at(cut-step);
      const lines=[ring[forward?j:cut],ring[forward?cut:far]];
      const hit=n>=6 && lines.every(e=>!e.isArc && e.widthMm===p.widthMm) ?
        buried?.(via,xy[far],xy[cut],xy[opposite],direction) : undefined;
      const start=forward?(hit??a):q, end=forward?q:(hit??b);
      if (Math.sign(cross(sub(start,via.center),sub(end,via.center)))!==
          Math.sign(cross(sub(a,via.center),sub(b,via.center)))) continue;
      const edge=meanCircle(start,end,{...p,xMm:end[0]/scale,yMm:end[1]/scale},via,scale,[start,...t.joints,end]);
      if (!edge) continue;
      const slots=[i,j,next,other];
      const drop=[k];
      if (hit) { slots.push(cut,far); drop.push(cut); }
      const move=hit && forward?{i:j,pt:{...ring[j],xMm:hit[0]/scale,yMm:hit[1]/scale}}:undefined;
      for (const z of slots) uses[z]++;
      plan.push({slots,drop,index:forward?next:i,edge,move});
    }
  }
  // 重叠区间全部回退，避免写入顺序影响结果。
  const edits=new Map<number,AllegroPt[]>();
  for (const {slots,drop,index,edge,move} of plan) {
    if (slots.some(k=>uses[k]!==1)) continue;
    for (const k of drop) edits.set(k,[]);
    if (move) edits.set(move.i,[move.pt]);
    edits.set(index,[edge]);
  }
  return edits.size?ring.flatMap((p,i)=>edits.get(i)??[p]):ring;
}
