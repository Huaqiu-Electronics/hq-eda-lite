/** 单板 25.1 制片对照。只在调用者明确提供原生动态组的间距后重建 ACTUAL 副本。 */
import { supported, intersectsCell, prepareClearanceArcs, supportIndex, type ArcJoin, type XY } from "./clearanceArcs25.js";
import { returnIndex, clipContours, padCornerIndex, type ClipCorner, type ClipEvent } from "./clipContours25.js";
import { trackRelief, sourceRings, adjacentPlanes } from "./trackRelief25.js";
import { closeViaBridges } from "./compoundVia25.js";
import { isLayout25 } from "./layout25.js";
import type { AllegroBoard, AllegroPt, AllegroSeg } from "./types.js";

type Location = { layer: number; group: number; island: number; hole: number };
type Turn = { path: number; origin: XY; tip: XY; radius: number; clip?: XY; shortIn: boolean; shortOut: boolean;
  terminal: boolean; sign: number; following: number; retain: boolean };
type Leg = { source: AllegroSeg; a: XY; b: XY; width: number; d: XY };
type Turns = Map<string, Turn | null>;
type Scale = (mm: number) => number;
const axis = ([x,y]: XY) => (x===0) !== (y===0);
const dot = ([x,y]: XY,[u,v]: XY) => x*u+y*v;
const sub = ([x,y]: XY,[u,v]: XY): XY => [x-u,y-v];
const point = (p: AllegroPt, dbu: Scale): XY => [dbu(p.xMm),dbu(p.yMm)];

function turn(a: Leg, b?: Leg): number {
  if (!b || a.width!==b.width || a.source.isArc || b.source.isArc ||
      a.source.layerIndex!==b.source.layerIndex || a.source.netName!==b.source.netName) return 0;
  const [x,y] = a.d, [X,Y] = b.d;
  const det = x*Y-y*X;
  const prod = dot(a.d,b.d);
  if (axis(a.d)===axis(b.d) || !Number.isSafeInteger(prod) || prod<=0 || prod!==Math.abs(det)) return 0;
  return Math.sign(det);
}

/** 同路段按 TRACK 原生次序处理。两个槽即使坐标连续也不能跨路径拼接。 */
function paths(board: AllegroBoard, dbu: Scale) {
  const byKey = new Map<number,Leg[]>();
  for (const s of board.segs) {
    if (s.thermalIsland || !s.sourceKey || !s.sourcePathKey) continue;
    const a: XY = [dbu(s.x1Mm),dbu(s.y1Mm)], b: XY = [dbu(s.x2Mm),dbu(s.y2Mm)];
    const legs = byKey.get(s.sourcePathKey) ?? [];
    legs.push({source:s, a, b, width:dbu(s.widthMm), d:sub(b,a)});
    byKey.set(s.sourcePathKey,legs);
  }
  return [...byKey.values()].filter(seq => seq.every((e,i) => !i || e.a.join()===seq[i-1].b.join()));
}

// 直边必须完整落在唯一异网 TRACK 的有限偏移段上，且导体在指定一侧。
// 此约束排除矩形焊盘间延长线相交的直角，不能仅凭 ACTUAL 上的四分之一圆改写。
function trackWall(tracks:Leg[][], layer:number, net:string, gap:number) {
  const axes=tracks.flat().filter(e=>axis(e.d) && !e.source.isArc && e.source.layerIndex===layer &&
    e.source.netName && e.source.netName!==net && e.width>0);
  return (from:XY,to:XY,side:number)=>{
    const [x,y]=sub(to,from), d:XY=[Math.sign(x),Math.sign(y)];
    const normal:XY=[-side*d[1],side*d[0]];
    return axes.filter(e=>{
      if (!dot(e.d,d) || dot(sub(e.a,to),normal)!==gap+e.width/2) return false;
      const [a,b]=dot(e.d,d)>0?[e.a,e.b]:[e.b,e.a];
      return dot(sub(from,a),d)>=0 && dot(sub(b,to),d)>=0;
    }).length===1;
  };
}

function indexTurns(all: Leg[][], layer: number, net: string, gap: number) {
  const index: Turns = new Map();
  const corners: ClipCorner[]=[];
  const clips = new Map<string, Turn[]>();
  for (const seq of all) for (let i=1; i<seq.length; ++i) {
    const prev=seq[i-1], leg=seq[i], next=seq[i+1];
    const sign=turn(prev,leg);
    if (!sign || leg.source.layerIndex!==layer || leg.source.netName===net) continue;
    const h=leg.a, r=gap+leg.width/2;
    if (!Number.isSafeInteger(r) || leg.width<=0) continue;
    const normal = ([x,y]: XY): XY => [Math.sign(y)*sign,-Math.sign(x)*sign];
    // 必须同时命中两条原始中心线的外侧切点。先在实数域求交，最后对交点取整。
    const tangent = (d: XY): XY => {
      const [x,y]=normal(d), k=axis(d) ? r : Math.round(r/Math.SQRT2);
      return [h[0]+x*k,h[1]+y*k];
    };
    const P=tangent(prev.d), Q=tangent(leg.d);
    const [a,b]=axis(prev.d) ? [normal(prev.d),normal(leg.d)] : [normal(leg.d),normal(prev.d)];
    const setback=r*(Math.SQRT2-1);
    const coord=(j: number) => h[j]+(a[j] ? a[j]*r : b[j]*Math.round(setback));
    const following=turn(leg,next);
    const shortIn=dot(prev.d,prev.d)<setback**2, shortOut=dot(leg.d,leg.d)<setback**2;
    // 内侧切回量越过出段终点时，后续同向折弯不能提供独立的裁剪区间。
    // 不推断未知的下一个弯。终止段没有后继裁剪，反向等宽 45 度弯在同侧等量平移。
    const item: Turn = {path:leg.source.sourcePathKey,origin:h,tip:[coord(0),coord(1)],radius:r,
      shortIn,shortOut,terminal:!next,sign,following,retain:shortOut && !!next && following!==-sign};
    // 原始线段的反向等角转折使相邻偏移交点相差整段原始位移。
    const entering = i>1 ? turn(seq[i-2],prev) : 0;
    const side = (at:XY, far:XY, jog:boolean, step:number) => {
      if (!jog) return {at,far};
      const inner=sub(item.tip,sub(h,far));
      const edge=seq[i+(step>0?1:-2)], followingEdge=seq[i+(step>0?2:-3)];
      const again=step>0?turn(edge,followingEdge):followingEdge?turn(followingEdge,edge):0;
      // 两个连续内折占去相同的切回量，中间段不足时两个交点反序。
      let fold:XY|undefined;
      if (again===-sign && dot(edge.d,edge.d)<4*setback**2 && !axis(edge.d)) {
        const atEnd=step>0?edge.b:edge.a, delta=sub(atEnd,far);
        const extra=Math.round(r*(2-Math.SQRT2));
        fold=[inner[0]+delta[0]-Math.sign(delta[0])*extra,inner[1]+delta[1]-Math.sign(delta[1])*extra];
      }
      return {at,far,jog:{far,inner,fold}};
    };
    // 同向两折的内侧各切回一次。两切点相遇或反向时不构造独立偏移段。
    const ordered = (leg:Leg, adjacent:number) => adjacent!==sign || dot(leg.d,leg.d)>4*setback**2;
    corners.push({...item, net:leg.source.netName, ordered:ordered(prev,entering) && ordered(leg,following), first:side(P,prev.a,shortIn && entering===-sign,-1),
      last:side(Q,leg.b,shortOut && following===-sign,1)});
    const axial=axis(prev.d)?P:Q;
    const k=axial.join();
    clips.set(k,[...clips.get(k) ?? [],item]);
    for (const key of [[...P,...Q,sign],[...Q,...P,-sign]]) {
      const id=key.join();
      index.set(id,index.has(id) ? null : item);
    }
  }
  return {index,clips,corners};
}

// 斜切线被另一条平行于轴向边的直线截断时，原切点已不在轮廓上。
// 只接受恰好穿过截线的单一支撑圆，且新交点必须位于现存的截线段上。
function clippedTurn(clips: Map<string,Turn[]>, axial: XY, cut: XY, far: XY, start: XY, end: XY,
                     arc: AllegroPt, scale: number): Turn[] {
  const out: Turn[]=[];
  for (const t of clips.get(axial.join()) ?? []) {
    const shift=sub(t.tip,axial), clipDir=sub(far,cut), inward=sub(t.origin,axial);
    if (!axis(clipDir) || dot(shift,clipDir)<=0 || dot(clipDir,inward)!==0) continue;
    const normal=sub(cut,axial);
    if (dot(normal,inward)<=0 || dot(normal,shift)<=0 || dot(normal,inward)>=t.radius**2/Math.SQRT2) continue;
    const d=sub(start,t.origin), e=sub(end,t.origin);
    if ((d[0]*e[1]-d[1]*e[0])*(arc.clockwise?-1:1)<=0 || dot(d,e)<=0) continue;
    const circle={center:t.origin,radius:t.radius,kinds:new Set<string>()};
    if (!intersectsCell(cut,circle) || !supported(start,end,arc,circle,scale)) continue;
    const delta=Math.abs(normal[inward[0]?0:1]);
    const clip: XY=[0,0];
    for (const k of [0,1]) clip[k]=inward[k]?cut[k]:t.tip[k]+Math.sign(shift[k])*delta;
    const along=dot(sub(clip,cut),clipDir);
    if (along>0 && along<dot(clipDir,clipDir)) out.push({...t,clip});
  }
  return out;
}

function joinTurns(points: AllegroPt[], {index,clips}: ReturnType<typeof indexTurns>, dbu: Scale, scale: number, log: Turn[]) {
  const size=points.length, changes=new Map<number,AllegroPt>(), removed=new Set<number>();
  for (let i=0; i<size; i++) {
    const j=(i+size-1)%size, start=points[j], end=points[i], next=points[(i+1)%size];
    if (!end.isArc || start.isArc || next.isArc || end.widthMm!==start.widthMm) continue;
    const key=[...point(start,dbu),...point(end,dbu),end.clockwise ? -1 : 1].join();
    const match=index.get(key);
    const from=point(start,dbu), to=point(end,dbu);
    if (!index.has(key)) {
      const before=point(points[(j+size-1)%size],dbu), after=point(next,dbu);
      const f=clippedTurn(clips,from,to,after,from,to,end,scale);
      const b=clippedTurn(clips,to,from,before,from,to,end,scale);
      const candidate=f[0] ?? b[0];
      if (f.length+b.length!==1 || !candidate?.clip || candidate.retain) continue;
      const [P,Q]=f.length?[candidate.tip,candidate.clip]:[candidate.clip,candidate.tip];
      log.push(candidate);
      changes.set(j,{...start,xMm:P[0]/scale,yMm:P[1]/scale});
      changes.set(i,{...start,xMm:Q[0]/scale,yMm:Q[1]/scale});
      continue;
    }
    if (!match) continue;
    const c={center:match.origin,radius:match.radius,kinds:new Set<string>()};
    if (!supported(from,to,end,c,scale)) continue;
    log.push(match);
    if (match.retain) continue;
    const [x,y]=match.tip;
    changes.set(j,{...start,xMm:x/scale,yMm:y/scale});
    removed.add(i);
  }
  return points.map((p,i)=>changes.get(i) ?? p).filter((_,i)=>!removed.has(i));
}

export type ContourAudit25 = {
  arcs: (Location & ArcJoin)[];
  trims: (Location & ClipEvent)[];
  turns: (Location & Turn)[];
};

/** 不读取参考片或第二份 BRD。返回新容器，BASE、固定铜、原始 DTO 和未核实的组保持不变。 */
export function rebuildContours25(board: AllegroBoard, gaps: ReadonlyMap<number, number>, toolRadius?: number) {
  const audit: ContourAudit25={arcs:[],turns:[],trims:[]};
  const scale=board.units.divOrDef()/board.units.unitToMm();
  if (!isLayout25(board.magic) || !Number.isSafeInteger(scale) || scale<=0)
    return {board,audit};
  const dbu=(mm: number)=>Math.round(mm*scale);
  const tracks=paths(board,dbu);
  // 工具半径来自原生动态面参数，单位为 DBU。未提供时只运行原有的拆弧和完整折角处理。
  const tool=toolRadius && Number.isSafeInteger(toolRadius) && toolRadius>0 ? toolRadius : 0;
  const build=(layer:number,net:string,gap:number)=>{
    const circles=supportIndex(board,layer,gap,dbu);
    const clipping=tool ? {
      track:trackWall(tracks,layer,net,gap),
      continuations:returnIndex(tracks,layer,net,gap),
      planes:adjacentPlanes(board,layer,net,gap,scale),
      pads:padCornerIndex(board,layer,gap,dbu,circles)
    } : undefined;
    return {circles,bends:indexTurns(tracks,layer,net,gap),clipping};
  };
  const cache=new Map<string,ReturnType<typeof build>>();
  const sources=new Map<string,ReturnType<typeof sourceRings>>();
  const relief=new Map<string,ReturnType<typeof trackRelief>>();
  const pours=board.pours.map(p=>{
    const group=p.sourceBaseKey, island=p.sourceKey, layer=p.layerIndex;
    if (!group || !island || !p.sourceOuter?.length || !p.sourceHoles || !p.netName) return p;
    const gap=gaps.get(group);
    if (gap===undefined || !Number.isSafeInteger(gap) || gap<=0) return p;
    const id=JSON.stringify([layer,p.netName,gap]);
    if (!cache.has(id)) cache.set(id,build(layer,p.netName,gap));
    const {circles,bends,clipping}=cache.get(id)!;
    // 同层同网同间距可以共享导体索引，但只有同一 BASE 下的岛才可共享过渡弧证据。
    const owner=JSON.stringify([id,group]);
    if (clipping && !sources.has(owner)) {
      const islands=board.pours.filter(q=>q.sourceBaseKey===group && q.layerIndex===layer && q.netName===p.netName);
      sources.set(owner,sourceRings(islands.flatMap(q=>[q.pts,...q.holes]),scale));
    }
    if (clipping && !relief.has(owner)) {
      const nets=new Map<string,string>();
      for (const v of board.vias) if (v.layerFromIndex<=layer && v.layerToIndex>=layer) {
        const key=[dbu(v.xMm),dbu(v.yMm)].join();
        nets.set(key,nets.has(key)?"":v.netName);
      }
      relief.set(owner,trackRelief(sources.get(owner)!,clipping.pads.get("round")??[],bends.corners,tracks,layer,gap,scale,nets,tool,p.netName));
    }
    const permanent=clipping ? sourceRings(p.sourceHoles,scale) : [];
    const rebuild=(ring: AllegroPt[],hole: number)=>{
      if (ring.length<4 || point(ring[0],dbu).join()!==point(ring[ring.length-1],dbu).join()) return ring;
      const arcs: ArcJoin[]=[], turns: Turn[]=[];
      const merged=prepareClearanceArcs(ring.slice(1),circles,scale,arcs);
      const joined=joinTurns(merged.contour,bends,dbu,scale,turns);
      const trims: ClipEvent[]=[];
      const clipped=clipping ? clipContours(joined,bends.corners,scale,tool,clipping.pads,
        clipping.planes,clipping.continuations,sources.get(owner)!,permanent,arcs,trims,clipping.track,relief.get(owner)) : joined;
      const restored=clipping?closeViaBridges(clipped,arcs,clipping.pads.get("round")??[],tool,scale,relief.get(owner)?.buried):clipped;
      const result=merged.finish(restored);
      if (result.length<2 || result.some((p,i)=>point(p,dbu).join()===point(result[(i+1)%result.length],dbu).join())) return ring;
      // 确认整环没有退化边之后才能发布本环的审计记录，回退时不留下未写入的裁剪。
      const where={layer,group,island,hole};
      audit.trims.push(...trims.map(e=>({...where,...e})));
      audit.arcs.push(...arcs.map(e=>({...where,...e})));
      audit.turns.push(...turns.map(e=>({...where,...e})));
      const last=result[result.length-1];
      return [{...ring[0],xMm:last.xMm,yMm:last.yMm},...result];
    };
    return {...p,pts:rebuild(p.pts,0),holes:p.holes.map((h,i)=>rebuild(h,i+1))};
  });
  return {board:{...board,pours},audit};
}
