import { resolveNotchWindows } from "./notchWindows.js";
/** 按同层同网独立实铜的完整覆盖关系归一 ACTUAL 矩形和长圆开窗。 */
import { containsOpenDisk, internallyTangent } from "./containedDisk.js";
import { ringContainsPin } from "./thermalConnection.js";
import { voidCircle, voidCirclePoint } from "./ring16.js";
import { mmToStore } from "./layers.js";
import type { AllegroBoard, AllegroPoly, AllegroPt } from "./types.js";

type Pt = { x: number; y: number };
type Box = { left: number; bottom: number; right: number; top: number };
type Disk = { index: number; ring: AllegroPt[] };
type Material = { windows:AllegroPt[][]; linked:boolean; ring: AllegroPt[]; key: number; outer: Pt[]; box: Box; holeCount: number; excluded: Box[]; disks: Map<string, Disk[]> };

function bounds(pts: readonly Pt[]): Box {
  const first = pts[0]!;
  const b = { left: first.x, bottom: first.y, right: first.x, top: first.y };
  for (const { x, y } of pts) {
    b.left = Math.min(b.left, x); b.right = Math.max(b.right, x);
    b.bottom = Math.min(b.bottom, y); b.top = Math.max(b.top, y);
  }
  return b;
}

function intersects(a: Box, b: Box): boolean {
  return a.left <= b.right && b.left <= a.right && a.bottom <= b.top && b.bottom <= a.top;
}

function chordRing(ring: readonly AllegroPt[]): Pt[] {
  if (ring.length < 3) return [];
  const pts = ring.map((p) => ({ x: mmToStore(p.xMm), y: mmToStore(p.yMm) }));
  // The same range permits exact signed 64-bit determinants in the native path.
  if (pts.some((p) => Math.abs(p.x) > 1e9 || Math.abs(p.y) > 1e9)) return [];
  if (pts[0]!.x === pts.at(-1)!.x && pts[0]!.y === pts.at(-1)!.y) pts.pop();
  return pts;
}

function rectangle(ring: readonly AllegroPt[]): Box | undefined {
  if (ring.some(p => p.isArc)) return;
  const pts = chordRing(ring);
  if (pts.length !== 4) return;
  const b = bounds(pts);
  if (b.left === b.right || b.bottom === b.top) return;
  if (new Set(pts.map((p) => `${p.x}:${p.y}`)).size !== 4) return;
  for (let i = 0; i < 4; i++) {
    const p = pts[i]!, q = pts[(i + 1) % 4]!;
    if ((p.x !== b.left && p.x !== b.right) || (p.y !== b.bottom && p.y !== b.top) ||
        (p.x !== q.x && p.y !== q.y)) return;
  }
  return b;
}

/** 向外取整，覆盖原生弧及其弓形。 */
function supportBox(p: AllegroPt): Box {
  return { left: Math.floor((p.cxMm-p.radiusMm)*1e6), bottom: Math.floor((p.cyMm-p.radiusMm)*1e6),
    right: Math.ceil((p.cxMm+p.radiusMm)*1e6), top: Math.ceil((p.cyMm+p.radiusMm)*1e6) };
}

/** A curved hole is bounded by all vertices and the full circles of its arcs. */
function holeBounds(hole: readonly AllegroPt[]): Box | undefined {
  if (hole.length < 3) return;
  const pts: Pt[] = [];
  for (const p of hole) {
    pts.push({ x: mmToStore(p.xMm), y: mmToStore(p.yMm) });
    if (!p.isArc) continue;
    if (!(p.radiusMm > 0)) return;
    const b = supportBox(p);
    pts.push({ x:b.left, y:b.bottom }, { x:b.right, y:b.top });
  }
  return bounds(pts);
}

/** 两个等径半圆与公切线构成的原生长圆，支持横向、纵向和反向绕行。 */
function obround(ring: readonly AllegroPt[]): Box | undefined {
  if (ring.length !== 4 && ring.length !== 5) return;
  const pts = chordRing(ring);
  if (pts.length !== 4) return;
  // 重复闭合点携带入边，未重复时首点携带入边。
  const edges = [ring[ring.length === 4 ? 0 : 4]!, ...ring.slice(1,4)];
  const i = edges.findIndex(p => p.isArc);
  if (i < 0 || edges[(i+1)%4]!.isArc || edges[(i+3)%4]!.isArc) return;
  const a = edges[i]!, b = edges[(i+2)%4]!;
  const r = mmToStore(a.radiusMm);
  if (!b.isArc || a.clockwise !== b.clockwise || r <= 0 || mmToStore(b.radiusMm) !== r) return;
  const vertical = mmToStore(a.cxMm) === mmToStore(b.cxMm);
  // 旋转坐标而非交换轴，保持有向弧的手性。
  const u = (p:Pt) => vertical ? p.x : -p.y, v = (p:Pt) => vertical ? p.y : p.x;
  const centre = (p:AllegroPt) => ({x:mmToStore(p.cxMm),y:mmToStore(p.cyMm)});
  const ca = centre(a), cb = centre(b);
  if (u(ca) !== u(cb) || v(ca) === v(cb)) return;
  for (const j of [i, (i+2)%4]) {
    const c = j === i ? ca : cb;
    const p = pts[(j+3)%4]!, q = pts[j]!;
    const d = (v(c) > v(j === i ? cb : ca)) === a.clockwise ? r : -r;
    if (v(p) !== v(c) || v(q) !== v(c) || u(p) !== u(c)-d || u(q) !== u(c)+d) return;
  }
  return holeBounds(ring);
}

/** 只接受由原生整圆生成的三条 120° 弧。逐端点核对，不按外包拟圆。 */
function diskKey(ring: AllegroPt[]): string | undefined {
  if (ring.length !== 4) return;
  const a = ring[0]!;
  if (!a.isArc || !(a.radiusMm > 0)) return;
  for (const [i,p] of ring.entries()) {
    const expected = voidCirclePoint(a.cxMm,a.cyMm,a.radiusMm,i);
    if (!p.isArc || p.clockwise || p.cxMm !== a.cxMm || p.cyMm !== a.cyMm ||
        p.radiusMm !== a.radiusMm || p.widthMm !== a.widthMm ||
        mmToStore(p.xMm) !== mmToStore(expected.xMm) ||
        mmToStore(p.yMm) !== mmToStore(expected.yMm)) return;
  }
  return [a.cxMm, a.cyMm, a.widthMm].join(":");
}

/** 默认排除其余孔及所有支撑圆。只证外环时，调用者必须另外逐孔求交。 */
function covers(cover: Material, target: Box, skip = -1, outerOnly = false): boolean {
  const b = cover.box;
  if (target.left <= b.left || target.right >= b.right || target.bottom <= b.bottom ||
      target.top >= b.top || cover.excluded.some((box,i) => (!outerOnly || i>=cover.holeCount) && i !== skip && intersects(box, target))) return false;
  let inside = false;
  // No boundary can intersect the rectangle. One interior corner proves full coverage.
  for (let i = 0; i < cover.outer.length; i++) {
    const p = cover.outer[i]!, q = cover.outer[(i + 1) % cover.outer.length]!;
    // 坐标轴投影重叠时，仍可由斜边法向分离。行列式在矩形上的极值位于
    // 两个对角顶点。零也属于接触，不能用来证明整个窗口都在铜内。
    if (intersects(bounds([p, q]), target)) {
      const dx = BigInt(q.x - p.x), dy = BigInt(q.y - p.y);
      const side = (x:number,y:number) => dx * BigInt(y-p.y) - dy * BigInt(x-p.x);
      const low = side(dy > 0n ? target.right : target.left, dx > 0n ? target.bottom : target.top);
      const high = side(dy > 0n ? target.left : target.right, dx > 0n ? target.top : target.bottom);
      if (low <= 0n && high >= 0n) return false;
    }
    if ((p.y > target.bottom) === (q.y > target.bottom)) continue;
    const det = BigInt(q.x - p.x) * BigInt(target.bottom - p.y)
      - BigInt(target.left - p.x) * BigInt(q.y - p.y);
    if ((det > 0n && q.y > p.y) || (det < 0n && q.y < p.y)) inside = !inside;
  }
  return inside;
}

/** 零笔宽整圆的保守距离证明。圆心取纳米区间，半径向外取整，严格分离才放行。 */
function disksApart(a:AllegroPt,b:AllegroPt):boolean {
  const gap=(x:number,y:number)=>BigInt(Math.max(0,
    Math.floor(Math.max(x,y)*1e6)-Math.ceil(Math.min(x,y)*1e6)));
  const dx=gap(a.cxMm,b.cxMm),dy=gap(a.cyMm,b.cyMm);
  const sum=BigInt(Math.ceil(a.radiusMm*1e6))+BigInt(Math.ceil(b.radiusMm*1e6));
  return dx*dx+dy*dy>sum*sum;
}

/** 沿长圆轴取 u，垂直方向取 v。仅在同网岛有一条直边完整横切两段半圆时裁孔。 */
function trimSlot(hole: AllegroPt[], owner: number, group: Material[], grid:number): AllegroPt[] {
  const target = obround(hole);
  if (!target || hole.some(p => p.widthMm !== 0)) return hole;
  const ends = (hole.length === 5 ? hole.slice(1) : hole).filter(p => p.isArc);
  const vertical = mmToStore(ends[0]!.cxMm) === mmToStore(ends[1]!.cxMm);
  const u = (p: Pt) => vertical ? p.y : p.x, v = (p: Pt) => vertical ? p.x : p.y;
  const arc = hole.find(p => p.isArc)!;
  const radius = mmToStore(arc.radiusMm);
  const mid = mmToStore(vertical ? arc.cxMm : arc.cyMm);
  const points = chordRing(hole);
  const lo = Math.min(...points.map(u)), hi = Math.max(...points.map(u));
  // 只在原生 DBU 范围内求交，未量化的半径不由弦长重新估计。
  const sq = (n: number) => BigInt(n) ** 2n;
  let result: AllegroPt[] | undefined;
  for (const s of group) {
    if (s.key === owner || !intersects(s.box,target) || s.excluded.some(b => intersects(b,target))) continue;
    let cut: number | undefined, inside = false, valid = true;
    for (let i = 0; i < s.outer.length; ++i) {
      const p = s.outer[i]!, q = s.outer[(i+1)%s.outer.length]!;
      const x = u(p), y = v(p), dx = u(q)-x, dy = v(q)-y;
      const det = (a: number,b: number) => BigInt(dx)*BigInt(b-y) - BigInt(dy)*BigInt(a-x);
      // 在左侧圆心的下端点发射水平射线，确定哪一侧有铜。
      if ((y > mid-radius) !== (v(q) > mid-radius) &&
          (dy > 0 ? det(lo,mid-radius) > 0n : det(lo,mid-radius) < 0n)) inside = !inside;
      if (!intersects(bounds([p,q]),target)) continue;
      // 两圆心同侧，且到直线的垂距均严格大于半径，则整条边与长圆凸包分离。
      const a = det(lo,mid), b = det(hi,mid), limit = sq(radius)*(sq(dx)+sq(dy));
      if (a*b > 0n && a*a > limit && b*b > limit) continue;
      const left = lo - Math.min(x,u(q)), right = Math.max(x,u(q)) - hi;
      const span = sq(radius)-sq(y-mid);
      if (cut !== undefined || dy !== 0 || span <= 0n || left <= 0 || right <= 0 ||
          sq(left) <= span || sq(right) <= span) { valid = false; break; }
      cut = y;
    }
    if (!valid || cut === undefined) continue;
    if (result) return hole;
    const k = cut, extension = Math.sqrt(Number(sq(radius)-sq(k-mid)));
    // 仅移动被覆盖侧的两个切点，端点携带的入弧保留方向、圆心和半径。
    result = hole.map(p => {
      const pt = {x:mmToStore(p.xMm), y:mmToStore(p.yMm)};
      if ((v(pt) < k) !== inside) return {...p};
      const end = u(pt) === lo ? lo-extension : hi+extension;
      return {...p, xMm:(vertical ? k : end)/1e6, yMm:(vertical ? end : k)/1e6};
    });
  }
  if (result || !(grid>0)) return result ?? hole;
  // 后画无孔实铜已由胶片明确，长圆须扣去真正穿过它的轮廓，不能把被截断的端盖闪成完整 O。
  const peers=group.filter(s=>s.key!==owner && !s.holeCount &&
    (intersects(s.box,target) || s.excluded.some(b=>intersects(b,target))) && crossedOuters(hole,s.ring,grid));
  const loops=peers.length===1 ? subtractWindows(hole,peers,grid) : undefined;
  return loops?.length===1 ? loops[0]! : hole;
}

/** 单条轴向直边横贯矩形且其余边及内孔都与之相离，差集仍是矩形。 */
function trimRectangle(hole: AllegroPt[], owner: number, group: Material[], target: Box): AllegroPt[] {
  if (hole.some(p => p.widthMm !== 0)) return hole;
  let result: AllegroPt[] | undefined;
  for (const s of group) {
    if (s.key === owner || !intersects(s.box,target) || s.excluded.some(b => intersects(b,target))) continue;
    let edge: { axis: "x" | "y"; cut: number } | undefined, inside = false, valid = true;
    for (let i = 0; i < s.outer.length; i++) {
      const p = s.outer[i]!, q = s.outer[(i+1)%s.outer.length]!;
      // 左下角的奇偶性决定被覆盖的一侧，与环的绕向无关。
      if ((p.y > target.bottom) !== (q.y > target.bottom)) {
        const det = BigInt(q.x-p.x)*BigInt(target.bottom-p.y)-BigInt(target.left-p.x)*BigInt(q.y-p.y);
        if (q.y > p.y ? det > 0n : det < 0n) inside = !inside;
      }
      const b = bounds([p,q]);
      if (!intersects(b,target)) continue;
      if (edge) { valid = false; break; }
      if (p.y === q.y && b.left < target.left && b.right > target.right &&
          p.y > target.bottom && p.y < target.top) edge = {axis:"y",cut:p.y};
      else if (p.x === q.x && b.bottom < target.bottom && b.top > target.top &&
          p.x > target.left && p.x < target.right) edge = {axis:"x",cut:p.x};
      else { valid = false; break; }
    }
    if (!valid || !edge) continue;
    if (result) return hole;
    const {axis,cut} = edge;
    const prop = axis === "x" ? "xMm" : "yMm";
    result = hole.map(p => (mmToStore(p[prop]) < cut) === inside ? {...p,[prop]:cut/1e6} : {...p});
  }
  return result ?? hole;
}

type XY = Pick<AllegroPt,"xMm"|"yMm">;
type Hit = XY & { order:number };

/** 从起点起算有向角。首尾同点的整圆由 diskKey 另行识别。 */
function travel(start:XY, edge:AllegroPt, end:XY):number {
  const a = Math.atan2(end.yMm-edge.cyMm,end.xMm-edge.cxMm)
          - Math.atan2(start.yMm-edge.cyMm,start.xMm-edge.cxMm);
  const d = edge.clockwise ? -a : a;
  return d < 0 ? d+2*Math.PI : d;
}

/** 有限有向边与支撑圆的真交点。相切、共圆和端点都不切开原边。 */
function crossings(p:AllegroPt,q:AllegroPt,c:AllegroPt):Hit[] {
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

function location(p:XY,grid:number):XY {
  return {xMm:Math.round(p.xMm/grid)*grid,yMm:Math.round(p.yMm/grid)*grid};
}

function same(a:XY,b:XY,grid:number):boolean {
  return Math.round(a.xMm/grid)===Math.round(b.xMm/grid) && Math.round(a.yMm/grid)===Math.round(b.yMm/grid);
}

/** 同层同网岛外弧按真实交点拆段。保持各自的圆心，不用弦替代交界。 */
function splitCrossings(ring:AllegroPt[],owner:number,group:Material[],grid:number,outer=false):AllegroPt[] {
  if (!(grid>0) || ring.length<2 || !ring.some(p=>p.isArc)) return ring;
  const out:AllegroPt[]=[];
  for (let i=0;i<ring.length;i++) {
    const c=ring[i]!,start=ring[(i+ring.length-1)%ring.length]!;
    if (c.isArc && !c.widthMm && c.radiusMm>0 && !same(start,c,grid)) {
      const cuts:Hit[]=[],box=supportBox(c),angle=travel(start,c,c);
      const add=(hit:Hit) => {
        const part=travel(start,c,hit),pt=location(hit,grid),order=travel(start,c,pt);
        if (part>0 && part<angle && order>0 && order<angle &&
            !same(start,pt,grid) && !same(c,pt,grid)) cuts.push({...pt,order});
      };
      for (const s of group) {
        if (s.key===owner || !intersects(s.box,box)) continue;
        // 普通 VOID 沿用直边裁剪条件，内孔或外弧可能参与时不能只取直线。
        if (!outer && s.excluded.some(b=>intersects(b,box))) continue;
        const contour=s.ring;
        for (let j=0;j<contour.length;j++) {
          const a=contour[j]!,b=contour[(j+1)%contour.length]!;
          if (b.widthMm || (!outer && b.isArc) || (a.xMm===b.xMm && a.yMm===b.yMm)) continue;
          crossings(a,b,c).forEach(add);
        }
        // 兄弟岛的整圆开窗也会截断当前外弧，两侧必须共用同一交点。
        if (!outer) continue;
        for (const list of s.disks.values()) for (const disk of list) {
          const hole=disk.ring[0]!;
          if (!hole.widthMm && intersects(s.excluded[disk.index]!,box))
            crossings(start,c,hole).forEach(add);
        }
      }
      for (const {xMm,yMm} of cuts.sort((a,b)=>a.order-b.order)) {
        if (!same(out.at(-1)!,{xMm,yMm},grid)) out.push({...c,xMm,yMm});
      }
    }
    out.push(c);
  }
  return out.length===ring.length ? ring : out;
}

/** 原生顺时针实铜外边在圆内的片段，与逆时针的剩余孔弧拼成差集。 */
function subtractContour(c:AllegroPt,ring:AllegroPt[],grid:number):AllegroPt[]|undefined {
  if (ring[0]!.xMm!==ring.at(-1)!.xMm || ring[0]!.yMm!==ring.at(-1)!.yMm) return;
  const side=(p:XY)=>(p.xMm-c.cxMm)**2+(p.yMm-c.cyMm)**2-c.radiusMm**2;
  // 先在圆外选一个顶点，保证跨首尾的切入段连续。
  const first=ring.findIndex(p=>side(p)>0);
  if (first<0) return;
  const paths:AllegroPt[][]=[];
  let path:AllegroPt[]|undefined, area=0;
  const n=ring.length-1;
  for (let i=0;i<n;i++) {
    const j=(first+i)%n, p=ring[j]!,q=ring[j+1]!;
    if (q.widthMm || side(q)===0) return;
    area+=(p.xMm-c.cxMm)*(q.yMm-c.cyMm)-(p.yMm-c.cyMm)*(q.xMm-c.cxMm);
    if (q.isArc) {
      const a=travel(p,q,q);
      area+=(q.clockwise?-1:1)*q.radiusMm**2*(a-Math.sin(a));
    }
    let enteredAtEnd=false;
    const hits=crossings(p,q,c);
    // 源浮点圆的两个根若落在同一板格且正式支撑圆内切，弧没有走出开窗。
    const tangent=q.isArc && hits.length===2 && same(hits[0]!,hits[1]!,grid) &&
      side(p)<0 && side(q)<0 && internallyTangent(c,q);
    for (const hit of tangent ? [] : hits) {
      const point={...q,...location(hit,grid)};
      // 真交点量化到圆内顶点时，只有直线的零长残段可省。保留顶点的到达弧。
      const atP=same(point,p,grid),atQ=same(point,q,grid);
      if ((atP || atQ) && (q.isArc || (atP && atQ))) return;
      if (path) {
        if (atQ || (atP && (path.length<2 || !(side(p)<0)))) return;
        if (!atP) {
          if (same(path.at(-1)!,point,grid)) return;
          path.push(point);
        }
        paths.push(path);
        path=undefined;
      } else {
        if (atP || (atQ && !(side(q)<0))) return;
        enteredAtEnd=atQ;
        path=[atQ ? q : point];
      }
    }
    if (Boolean(path)!==(side(q)<0)) return;
    if (path && !enteredAtEnd) path.push(q);
  }
  if (path || !paths.length || !(area<0)) return;
  // 每个出口沿逆时针孔弧接下一个入口。分裂成多个环或量化改变顺序则不改写。
  const events=paths.flatMap((part,id)=>[0,part.length-1].map(i=>{
    const p=part[i]!;
    return {id,enter:i===0,p,angle:Math.atan2(p.yMm-c.cyMm,p.xMm-c.cxMm)};
  })).sort((a,b)=>a.angle-b.angle);
  const next:number[]=[];
  for (let i=0;i<events.length;i++) {
    const a=events[i]!, b=events[(i+1)%events.length]!;
    if (a.enter===b.enter || same(a.p,b.p,grid) || a.angle===b.angle) return;
    if (!a.enter) next[a.id]=b.id;
  }
  const result:AllegroPt[]=[];
  let id=0;
  do {
    const [a,...edges]=paths[id]!;
    result.push({...c,xMm:a!.xMm,yMm:a!.yMm},...edges);
    id=next[id]!;
  } while (id!==0);
  if (result.length!==paths.reduce((n,p)=>n+p.length,0)) return;
  // 两条同心圆弧没有两个独立交点，不能仅因两侧直边量化到弧端就裁去整圆。
  if (result.length<2) return;
  const edge=result[1]!;
  if (result.length===2 && edge.isArc && edge.cxMm===c.cxMm && edge.cyMm===c.cyMm) return;
  return [...result,{...result[0]!}];
}

/** 验证四分弧来自同一条单向整圆。 */
function singleCircle(ring:Ring) {
  const c=ring[1];
  if (!c?.singleCircle || !closed(ring) || ring.length!==5 || !(c.radiusMm>0)) return false;
  if (!ring.slice(1).every(e=>e.singleCircle && e.isArc && e.clockwise===c.clockwise &&
    e.cxMm===c.cxMm && e.cyMm===c.cyMm && e.radiusMm===c.radiusMm)) return false;
  return true;
}

/** 一条原生整圆只在计算时四分。两次穿越之间保留一条弧，不把内部四分点变成制片断点。 */
function innerBoundary(outer:Ring,hole:Ring,hits:Cut[][],pieces:Piece[]) {
  const part:Piece[]=[];
  if (!interiorEdges(outer,hole,hits,part)) return false;
  if (singleCircle(outer)) {
    const arc=outer[1]!;
    const points=hits.flat().map(h=>h.point);
    if (points.length!==2) return false;
    const a=part.find(e=>points.includes(e.a))?.a, b=part.find(e=>points.includes(e.b))?.b;
    if (!a || !b || a===b) return false;
    pieces.push({a,b,edge:{...arc,singleCircle:false}});
  } else pieces.push(...part);
  return true;
}

/** 在同一条原生孔边上一次求出所有裁剪点。外包严格相离保证任一点至多位于一个岛内。 */
function subtractWindows(hole:Ring,cutters:Material[],grid:number) {
  const pieces:Piece[]=[], hits:Cut[][]=hole.map(()=>[]);
  for (const s of cutters) {
    const cuts=mutualCuts(hole,s.ring,grid);
    if (!cuts || !cuts[0]!.some(e=>e.length) || !innerBoundary(s.ring,hole,cuts[1]!,pieces)) return;
    cuts[0]!.forEach((v,i)=>hits[i]!.push(...v));
  }
  // 每个无分支连通分量各成一孔。若有任一断链则全部撤销。
  const outside:Piece[]=[];
  if (!interiorEdges(hole,cutters[0]!.ring,hits,outside,true,cutters)) return;
  return joinPieces(outside.concat(pieces),grid);
}

/** 复合孔减去同网材料。保留完整落在原开窗和两个外环之内的公共圆孔。 */
function trimOpening(hole:Ring,owner:number,group:Material[],grid:number,used:Set<Material>,shared:Ring[],afterOuter?:Ring): Ring {
  const disk=!!diskKey(hole);
  if (!(grid>0) || !hole.length || hole[0]!.widthMm || (!disk && (!afterOuter || !closed(hole)))) return hole;
  const box=disk ? supportBox(hole[0]!) : holeBounds(hole);
  if (!box) return hole;
  let result:Ring|undefined;
  const cutters:Material[]=[], boxes:Box[]=[], nested:Ring[]=[];
  for (const s of group) {
    if (s.key===owner || !intersects(s.box,box)) continue;
    const local:Ring[]=[];
    // 部分相交、相切或不能证明包含时，不能挖掉整个相邻岛的外环。
    if (s.windows.some((window,i)=>{
      if (!intersects(s.excluded[i]!,box)) return false;
      const d=window[0]!;
      // 两个外接框可以只在角部重叠。相切、非圆或有笔宽的开窗保留原限制。
      if (disk) return !diskKey(window) || !!d.widthMm || !disksApart(hole[0]!,d);
      if (!afterOuter || !diskKey(window) || d.widthMm ||
          ![hole,afterOuter,s.ring].every(r=>closed(r) && containsOpenDisk(r,d))) return true;
      local.push(window);
      return false;
    })) continue;
    if (!disk && !crossedOuters(hole,s.ring,grid)) continue;
    const clipped=disk ? subtractContour(hole[0]!,s.ring,grid) : undefined;
    if (disk && !clipped) continue;
    // 后画的独立无孔岛若完全内含，仍保持独立曝光。带孔岛已在外弧分段组中。
    if (afterOuter && !s.holeCount && !used.has(s) && !crossedOuters(afterOuter,s.ring,grid)) continue;
    if (disk) {
      if (result) return hole;
      result=clipped;
    } else {
      // 外包包括弧支撑圆。保守拒绝接触、相交或无法证明分离的多个裁剪岛。
      const span=holeBounds(s.ring);
      if (!span || boxes.some(b=>intersects(b,span))) return hole;
      boxes.push(span);
    }
    cutters.push(s);
    nested.push(...local);
  }
  if (!disk && cutters.length) {
    const loops=subtractWindows(hole,cutters,grid);
    if (!loops?.length) return hole;
    result=loops[0];
    for (const loop of loops.slice(1)) nested.push(loop);
  }
  if (!result) return hole;
  shared.push(...nested.map(h=>h.map(p=>({...p}))));
  if (afterOuter) for (const s of cutters) if (!s.holeCount) used.add(s);
  return result;
}

function materialFor(p: AllegroPoly): Material | undefined {
  if (!p.sourceKey) return;
  const outer = chordRing(p.pts);
  const holes = p.holes.map(holeBounds);
  if (outer.length < 3 || holes.some((h) => h === undefined)) return;
  // 弧和弦间的全部区域都在支撑圆内。只在目标与所有支撑圆外包相离时用弦作证。
  for (const pnt of p.pts) {
    if (!pnt.isArc) continue;
    if (!(pnt.radiusMm > 0)) return;
    const arc = supportBox(pnt);
    holes.push(arc);
  }
  // 孔序与 excluded 前半段一一对应。保留归一化前的原生段，避免依赖处理顺序。
  const disks = new Map<string, Disk[]>();
  p.holes.forEach((ring,index) => {
    const key = diskKey(ring);
    if (!key) return;
    const list = disks.get(key) ?? [];
    list.push({index,ring});
    disks.set(key,list);
  });
  const linked=!!p.sourceBaseKey && p.sourceBaseKey!==p.sourceKey;
  return { windows:p.holes, linked, ring:p.pts, key: p.sourceKey, outer, box: bounds(outer), holeCount:p.holes.length, excluded: holes as Box[], disks };
}

type Annulus = { key:number; outer:AllegroPt; inner:AllegroPt };

/** 两个同向半圆的弦只形成一条线。按原生圆心和正式端点证明整圆，不以弦代替面积。 */
function pairedArcs(ring: AllegroPt[]) {
  if (ring.length !== 3) return;
  const [a,b,c] = ring as [AllegroPt,AllegroPt,AllegroPt];
  if (a.isArc || !b.isArc || !c.isArc || a.widthMm || b.widthMm || c.widthMm ||
      a.xMm !== c.xMm || a.yMm !== c.yMm || b.clockwise !== c.clockwise ||
      b.cxMm !== c.cxMm || b.cyMm !== c.cyMm || b.radiusMm !== c.radiusMm) return;
  const x=mmToStore(b.cxMm), y=mmToStore(b.cyMm), r=mmToStore(b.radiusMm);
  const dx=mmToStore(b.xMm)-x, dy=mmToStore(b.yMm)-y;
  if (r<=0 || r>1e9 || Math.abs(dx)>r || Math.abs(dy)>r ||
      mmToStore(a.xMm)-x!==-dx || mmToStore(a.yMm)-y!==-dy) return;
  if (BigInt(dx)**2n + BigInt(dy)**2n === BigInt(r)**2n) return b;
}

/** 只有一个同心开窗的实铜环才能单独证明整段环带。 */
function annulus(p: AllegroPoly): Annulus | undefined {
  if (!p.sourceKey || p.holes.length!==1) return;
  const outer=pairedArcs(p.pts), window=p.holes[0]!, inner=pairedArcs(window);
  if (outer && inner && outer.cxMm===inner.cxMm && outer.cyMm===inner.cyMm &&
      inner.radiusMm<outer.radiusMm) return {key:p.sourceKey,outer,inner};
}

/** 同网材料取并集时，完整覆盖环带的两个同心开窗取交集。仍保留中心无铜区。 */
function intersectDisks(hole: AllegroPt[], owner: number, group: Material[], rings?: Annulus[]) {
  const key = diskKey(hole);
  if (!key) return hole;
  const target = supportBox(hole[0]!);
  let result = hole;
  for (const sibling of group) {
    if (sibling.key === owner) continue;
    for (const disk of sibling.disks.get(key) ?? []) {
      if (disk.ring[0]!.radiusMm < result[0]!.radiusMm && covers(sibling, target, disk.index))
        result = disk.ring;
    }
  }
  // 必须覆盖整个原孔，多个不完整的铜岛不能拼作覆盖证明。复制内孔，原始边界不变。
  const disk=hole[0]!;
  let radius=result[0]!.radiusMm;
  if (!disk.widthMm) for (const ring of rings ?? []) {
    if (ring.key===owner || ring.outer.cxMm!==disk.cxMm || ring.outer.cyMm!==disk.cyMm ||
        ring.outer.radiusMm<=disk.radiusMm || ring.inner.radiusMm>=radius) continue;
    radius=ring.inner.radiusMm;
    // 主岛原孔来自整周 ARC，求交只改变半径。独立铜环仍持有自己的两段半圆。
    result=voidCircle(disk.cxMm,disk.cyMm,radius,disk.widthMm);
  }
  return result === hole ? hole : result.map(p => ({...p}));
}

type Ring = AllegroPt[];
type Piece = { a:AllegroPt; b:AllegroPt; edge:AllegroPt };
type Cut = { at:number; point:AllegroPt };

/** 交点仅限两条有限边的内部。与已有外环裁剪共用有向弧及支撑圆解析式。 */
function mutualCuts(a:Ring,b:Ring,grid:number) {
  const cuts:Cut[][][]=[a.map(()=>[]),b.map(()=>[])];
  const order=(p:AllegroPt,q:AllegroPt,t:XY)=>q.isArc ? travel(p,q,t)/travel(p,q,q) :
    Math.abs(q.xMm-p.xMm)>Math.abs(q.yMm-p.yMm) ? (t.xMm-p.xMm)/(q.xMm-p.xMm) : (t.yMm-p.yMm)/(q.yMm-p.yMm);
  for(let i=1;i<a.length;i++) for(let j=1;j<b.length;j++) {
    const p=a[i-1]!,q=a[i]!,s=b[j-1]!,t=b[j]!;
    let roots:XY[];
    if (t.isArc) roots=crossings(p,q,t);
    else if (q.isArc) roots=crossings(s,t,q);
    else {
      const x=q.xMm-p.xMm,y=q.yMm-p.yMm,u=t.xMm-s.xMm,v=t.yMm-s.yMm;
      const d=x*v-y*u;
      if (!d) continue;
      const r=((s.xMm-p.xMm)*v-(s.yMm-p.yMm)*u)/d;
      roots=[{xMm:p.xMm+r*x,yMm:p.yMm+r*y}];
    }
    for(const h of roots) {
      const m=order(p,q,h),n=order(s,t,h);
      if (!(m>0 && m<1 && n>0 && n<1)) continue;
      const point={...q,...location(h,grid)};
      if ([p,q,s,t].some(k=>same(k,point,grid))) return;
      cuts[0]![i]!.push({at:m,point});
      cuts[1]![j]!.push({at:n,point});
    }
  }
  return cuts;
}

/** 取交时保留内侧，求差时保留被裁孔的外侧。每个原生端点重验奇偶性。 */
function interiorEdges(ring:Ring,other:Ring,cuts:Cut[][],pieces:Piece[],outside=false,cutters?:Material[]) {
  const inside=(p:AllegroPt)=>{
    const x=mmToStore(p.xMm), y=mmToStore(p.yMm);
    if (!cutters) return ringContainsPin(other,x,y);
    // 所有参与岛的完整外包已经证明两两相离，边界不确定时不提交。
    for (const s of cutters) {
      const hit=ringContainsPin(s.ring,x,y);
      if (hit!==false) return hit;
    }
    return false;
  };
  let keep=inside(ring[0]!);
  if (keep===undefined) return false;
  for(let i=1;i<ring.length;i++) {
    let a=ring[i-1]!;
    const edge=ring[i]!;
    for(const {point:b} of cuts[i]!.sort((p,q)=>p.at-q.at)) {
      if (keep!==outside) pieces.push({a,b,edge});
      a=b;
      keep=!keep;
    }
    if (keep!==inside(edge)) return false;
    if (keep!==outside) pieces.push({a,b:edge,edge});
  }
  return true;
}

/** 每个顶点必须恰有两条边；原生圆孔与任意绕向的 VOID 可产生多个独立闭环。 */
function joinPieces(pieces:Piece[],grid:number) {
  const result:Ring[]=[];
  const graph=new Map<string,Piece[]>();
  const key=(p:XY)=>Math.round(p.xMm/grid)+"/"+Math.round(p.yMm/grid);
  for(const e of pieces) {
    if (key(e.a)===key(e.b)) return;
    for(const p of [e.a,e.b]) {
      const list=graph.get(key(p)) ?? [];
      list.push(e);
      graph.set(key(p),list);
    }
  }
  if ([...graph.values()].some(list=>list.length!==2)) return;
  const used=new Set<Piece>();
  for(const start of pieces) {
    if (used.has(start)) continue;
    const loop:Ring=[];
    let p=start.a;
    do {
      const e=graph.get(key(p))!.find(k=>!used.has(k));
      if (!e) return;
      used.add(e);
      const reverse=key(p)===key(e.b);
      p=reverse ? e.a : e.b;
      loop.push({...e.edge,xMm:p.xMm,yMm:p.yMm,
        clockwise:reverse && e.edge.isArc ? !e.edge.clockwise : e.edge.clockwise});
    } while (key(p)!==key(start.a));
    if (loop.length<2 || (loop.length===2 && !loop.some(p=>p.isArc))) return;
    result.push([loop.at(-1)!,...loop]);
  }
  return result;
}

function closed(r:Ring) {
  return r.length>2 && r[0]!.xMm===r.at(-1)!.xMm && r[0]!.yMm===r.at(-1)!.yMm && r.every(p=>!p.widthMm);
}

/** 两个闭环穿越必须成对。只计双方有限边的内部真交点，量化重合时不推断拓扑。 */
function crossedOuters(a:Ring,b:Ring,grid:number) {
  if (!closed(a) || !closed(b)) return false;
  const hits=mutualCuts(a,b,grid)?.[0]?.flat();
  if (!hits?.length || hits.length%2) return false;
  const keys=new Set(hits.map(({point:p})=>[Math.round(p.xMm/grid),Math.round(p.yMm/grid)].join(":")));
  return keys.size===hits.length;
}

/** 单弧实铜外环的内含证明。严格覆盖开窗外包四角，接触时沿用原处理。 */
function circleCovers(ring:Ring,box:Box) {
  if (!singleCircle(ring)) return false;
  const c=ring[1]!;
  const x=mmToStore(c.cxMm),y=mmToStore(c.cyMm),r=mmToStore(c.radiusMm);
  const dx=Math.max(x-box.left,box.right-x),dy=Math.max(y-box.bottom,box.top-y);
  return r<=0x7fffffff && dx<r && dy<r && BigInt(dx)**2n+BigInt(dy)**2n<BigInt(r)**2n;
}

/** 两个整周开窗的交集只有两条真弧，不把三等分的计算点带入正式边界。 */
function diskLens(a:AllegroPt,b:AllegroPt,grid:number):Ring|undefined {
  const x=b.cxMm-a.cxMm,y=b.cyMm-a.cyMm,d=x*x+y*y,r=a.radiusMm,s=b.radiusMm;
  if (!(d>(r-s)**2 && d<(r+s)**2)) return;
  const t=(d+(r-s)*(r+s))/(2*d),h=Math.sqrt(r*r/d-t*t);
  if (!(h>0)) return;
  const point=(u:number)=>location({xMm:a.cxMm+t*x-u*y,yMm:a.cyMm+t*y+u*x},grid);
  const p=point(h),q=point(-h);
  if (same(p,q,grid)) return;
  const first={...b,...p,clockwise:true};
  return [first,{...a,...q,clockwise:true},{...first}];
}

/** 在兄弟岛外环完全覆盖本孔的区域，实铜取并等价于两套 VOID 取交。 */
function commonWindows(hole:Ring,owner:number,peers:Material[],grid:number) {
  if (!(grid>0) || !peers.length) return;
  const box=holeBounds(hole);
  if (!box) return;
  let answer:Ring[]|undefined;
  if (!closed(hole)) return;
  const center=diskKey(hole);
  for(const m of peers) {
    if (m.key===owner || !m.holeCount || (!covers(m,box,-1,true) && !circleCovers(m.ring,box))) continue;
    const rings:Ring[]=[];
    let crossed=false,ok=true;
    for(let j=0;j<m.holeCount;j++) {
      if (!intersects(box,m.excluded[j]!)) continue;
      const other=m.windows[j]!;
      if (!closed(other)) {ok=false;break;}
      if (center && diskKey(other)) {
        const lens=diskLens(hole[0]!,other[0]!,grid);
        if (lens) { rings.push(lens); crossed=true; continue; }
      }
      const cuts=mutualCuts(hole,other,grid);
      const edges:Piece[]=[];
      if (!cuts || !interiorEdges(hole,other,cuts[0]!,edges) || !interiorEdges(other,hole,cuts[1]!,edges)) {ok=false;break;}
      const loops=joinPieces(edges,grid);
      if (!loops) {ok=false;break;}
      if (cuts[0]!.some(e=>e.length)) crossed=true;
      rings.push(...loops);
    }
    // 同心圆之间没有交点。其余孔的外包与大圆相交时，仍要逐个验证真实边界。
    const smaller=center && m.disks.get(center)?.some(d=>d.ring[0]!.radiusMm<hole[0]!.radiusMm);
    // 有效空集合表示外环覆盖整圆且全部内孔相离。无法证明时返回 undefined。
    const filled=center && !rings.length;
    if (!ok || (!crossed && !smaller && !filled)) continue;
    if (answer) return;
    answer=rings;
  }
  return answer;
}

export function normalizeCoveredAllegroVoids(board: AllegroBoard): void {
  resolveNotchWindows(board,(h,r,g)=>diskKey(h) && !h[0]!.widthMm ? subtractContour(h[0]!,r,g) : undefined);
  const groups = new Map<string, Material[]>();
  const linked = new Map<string, Material[]>();
  const rings = new Map<string, Annulus[]>();
  for (const p of board.pours) {
    if (!p.netName || board.plotNegByLayer[p.layerIndex]) continue;
    const key = `${p.layerIndex}:${p.netName}`;
    const ring=annulus(p);
    if (ring) {
      if (!rings.has(key)) rings.set(key,[]);
      rings.get(key)!.push(ring);
    }
    const material = materialFor(p);
    if (!material) continue;
    const group = groups.get(key);
    if (material.linked) {
      if (!linked.has(key)) linked.set(key,[]);
      linked.get(key)!.push(material);
    }
    if (group) group.push(material);
    else groups.set(key, [material]);
  }
  const grid=board.units?.rawToMm(1) ?? 0;
  let disks=0, outer=0, removed=0, reduced=0, clipped=0, divided=0;
  for (const p of board.pours) {
    if (!p.sourceKey || !p.netName || board.plotNegByLayer[p.layerIndex]) continue;
    const key = `${p.layerIndex}:${p.netName}`;
    const group = groups.get(key) ?? [];
    const annuli = rings.get(key);
    if (!group.length && !annuli) continue;
    // 只有经过原生 BOUNDARY 双向链核实的 ACTUAL 才参与动态面求交。
    // 独立图形之间允许重叠，不能拿普通同网铜边切开另一个静态圆孔。
    const dynamic = p.sourceBaseKey && p.sourceBaseKey!==p.sourceKey ? group : linked.get(`${p.layerIndex}:${p.netName}`) ?? [];
    // 保留分段前的外环。后画无孔岛只有在裁孔成功后才能用同一边界拆分外弧。
    const original=p.pts;
    const after=!!board.etchAfterPadsByLayer?.[p.layerIndex];
    const peers=after ? (p.holes.length ? dynamic.filter(s=>s.holeCount) : []) : dynamic;
    const used=new Set<Material>();
    // 同层同网的 ACTUAL 在共同覆盖区只保留双方共有的开窗。
    const windows = p.holes.flatMap(hole=>commonWindows(hole,p.sourceKey!,peers,grid) ?? [hole]);
    const shared:Ring[]=[];
    const normalized = windows.map(hole => {
      const result = intersectDisks(hole, p.sourceKey!, group, annuli);
      if (result !== hole) reduced++;
      return result;
    }).filter((hole) => {
      const rect = rectangle(hole) ?? obround(hole);
      const redundant = rect && group.some((s) => s.key !== p.sourceKey && covers(s, rect));
      if (redundant) removed++;
      return !redundant;
    }).map(hole => {
      const rect = rectangle(hole);
      const slot = rect ? trimRectangle(hole,p.sourceKey!,group,rect) : trimSlot(hole,p.sourceKey!,group,after ? grid : 0);
      if (slot !== hole) clipped++;
      // 跨岛的整圆也有交点；只在几何被裁剪时沿用新生成的边。
      if (slot !== hole || rect) return slot;
      const cut=dynamic.length && !obround(hole) ? trimOpening(hole,p.sourceKey!,dynamic,grid,used,shared,after ? original : undefined) : hole;
      if (cut!==hole) {
        if (diskKey(hole)) disks++; else clipped++;
        return cut;
      }
      const split = splitCrossings(hole,p.sourceKey!,group,grid);
      divided += split.length-hole.length;
      return split;
    });
    normalized.push(...shared);
    // 只提交本岛确实使用的裁剪边。原始外环和孔均留给可编辑的 BASE。
    if (used.size) peers.push(...used);
    const contour=peers.length ? splitCrossings(p.pts,p.sourceKey,peers,grid,true) : p.pts;
    if (contour!==p.pts) {
      outer+=contour.length-p.pts.length;
      p.sourceOuter ??= p.pts;
      p.pts=contour;
    }
    // The editable boundary keeps its original holes; only plotted ACTUAL is normalized.
    if (normalized.length !== p.holes.length || normalized.some((h,i) => h !== p.holes[i])) {
      p.sourceHoles ??= p.holes;
      p.holes = normalized;
    }
  }
  if (outer || disks) board.notes.push(`ACTUAL 同网外弧交点 ${outer}，裁圆孔 ${disks}`);
  if (divided) board.notes.push(`ACTUAL 同网岛与开窗弧交点：${divided}`);
  if (clipped) board.notes.push(`ACTUAL 同网裁切非整圆孔：${clipped}`);
  if (removed) board.notes.push(`ACTUAL 同网实铜完整覆盖的矩形或长圆 VOID：${removed}`);
  if (reduced) board.notes.push(`ACTUAL 同网同心孔取交集：${reduced}`);
}
