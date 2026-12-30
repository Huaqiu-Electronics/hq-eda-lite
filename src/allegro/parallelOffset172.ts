/** 17.2 动态面中连续的等宽平行走线及其 45° 过渡。全程使用整数 DBU。 */
import { i32, u32 } from "./buf.js";
import { emptyPt, type AllegroPt, type AllegroPoly, type AllegroVia, type AllegroSeg } from "./types.js";
import type { AllegroUnits } from "./units.js";

type P = { x: number; y: number };
type Leg = { p: P; q: P; start: string; end: string; width: number; net: string; layer: number };
type Jog = { viaDiameter?:number; origin: P; along: P; normal: P; span: number; width: number; net: string; layer: number };
const sub = (a:P,b:P) => ({ x:a.x-b.x, y:a.y-b.y });
const dot = (a:P,b:P) => a.x*b.x+a.y*b.y;
const same = (a:P,b:P) => a.x===b.x && a.y===b.y;

/** 仅按 TRACK 的段链和端点对象建图。内部节点与引脚、分叉点使用独立键域。 */
function legs(data: Buffer, segs: readonly AllegroSeg[]) {
  const paths = new Map<number,number>(), edges = new Map<number,number>();
  const known = new Map(segs.filter(s => !s.isArc).map(s => [s.sourceKey,s]));
  for (let at=0;at+44<=data.length;at+=4) {
    const tag = u32(data,at), key = u32(data,at+4);
    const index = ((tag&0xffffff)===0x60005 || ((tag&0xffffff)===0x60205 && u32(data,0)===0x140400)) && at+68<=data.length ? paths :
      (tag&~0x200)>=21 && (tag&~0x200)<=23 && known.has(key) ? edges : undefined;
    if (index && key) index.set(key,index.has(key) ? -1 : at);
  }
  const result: Leg[] = [];
  for (const [path,at] of paths) {
    if (at<0 || (u32(data,at+16)&0x8000)) continue;
    const branch = u32(data,at+12), layer = data[at+3]!;
    if (!branch) continue;
    const parts: Leg[] = [], seen = new Set<number>();
    let key = u32(data,at+56);
    while (key!==path && !seen.has(key)) {
      const i = edges.get(key) ?? -1, s = known.get(key);
      if (i<0 || !s?.netName || s.sourcePathKey!==path || s.layerIndex!==layer ||
          u32(data,i+12)!==path || i32(data,i+24)<=0) break;
      const p = {x:i32(data,i+28),y:i32(data,i+32)}, q = {x:i32(data,i+36),y:i32(data,i+40)};
      const prior = parts[parts.length-1];
      if (same(p,q) || (prior && !same(prior.q,p))) break;
      const next = u32(data,i+8), obj = (off:number) => {
        const id = u32(data,at+off);
        return id ? 'O'+branch+'/'+id : '';
      };
      parts.push({ p,q,layer,net:s.netName,width:i32(data,i+24),
        start:prior ? prior.end : obj(36), end:next===path ? obj(48) : 'S'+path+'/'+next });
      seen.add(key);
      key = next;
    }
    if (key===path) for (const part of parts) result.push(part);
  }
  return result;
}

function offsets(data: Buffer, segs: readonly AllegroSeg[], units: AllegroUnits, vias: readonly AllegroVia[]) {
  const terminals = new Map<number,AllegroVia|undefined>();
  for (const via of vias) terminals.set(via.sourceKey,terminals.has(via.sourceKey) ? undefined : via);
  const axes = new Map<string,Leg[]>(), diagonals: Leg[] = [], result: Jog[] = [];
  for (const leg of legs(data,segs)) {
    const {x,y} = sub(leg.q,leg.p);
    for (const v of [leg,{...leg,p:leg.q,q:leg.p,start:leg.end,end:leg.start}]) {
      if (!v.start) continue;
      if (!x || !y) {
        const bucket = axes.get(v.start) ?? [];
        bucket.push(v);
        axes.set(v.start,bucket);
      } else if (Math.abs(x)===Math.abs(y)) diagonals.push(v);
    }
  }
  for (const d of diagonals) {
    // 只有同一 TRACK 的段链才定义拐角。跨焊盘的两条路径各自保留端帽。
    if (!d.start.startsWith("S")) continue;
    const delta = sub(d.q,d.p), span = Math.abs(delta.x);
    const valid = (a:Leg) => a.layer===d.layer && a.net===d.net && a.width===d.width;
    for (const left of axes.get(d.start) ?? []) {
      if (!valid(left) || !same(left.p,d.p)) continue;
      const a = sub(left.p,left.q), along = {x:Math.sign(a.x),y:Math.sign(a.y)};
      if (dot(along,delta)!==span) continue;
      const normal = sub(along,{x:Math.sign(delta.x),y:Math.sign(delta.y)});
      // TRACK 的另一端直接引用 VIA 时，以本层明确的圆形铜盘约束截点。
      if (d.end.startsWith("O")) {
        const via = terminals.get(Number(d.end.split("/")[1]));
        const slots = via?.layerGeometries.filter(slot => slot.layerIndex===d.layer);
        const pad = slots?.length===1 ? slots[0] : undefined;
        if (via && via.netName===d.net && units.mmToRaw(via.xMm)===d.q.x && units.mmToRaw(via.yMm)===d.q.y &&
            pad && pad.figType===2 && !pad.offsetXMm && !pad.offsetYMm && pad.sizeXMm===pad.sizeYMm) {
          const viaDiameter = units.mmToRaw(pad.sizeXMm);
          if (viaDiameter>d.width) result.push({origin:d.p,along,normal,span,width:d.width,net:d.net,layer:d.layer,viaDiameter});
        }
      }
      for (const right of axes.get(d.end) ?? []) {
        if (!valid(right) || !same(right.p,d.q)) continue;
        const last = sub(right.q,right.p);
        if (dot(last,normal) || dot(last,along)<=0) continue;
        result.push({origin:d.p,along,normal,span,width:d.width,net:d.net,layer:d.layer});
      }
    }
  }
  return result;
}

/** 点的半个 DBU 量化方格必须与转角的支撑圆相交。无距离阈值。 */
function onCircle(x:number,y:number,r:number) {
  const a=2*Math.abs(x), b=2*Math.abs(y), rr=(2*r)**2;
  return Number.isSafeInteger(2*rr) && Math.max(0,a-1)**2+Math.max(0,b-1)**2<=rr &&
    (a+1)**2+(b+1)**2>=rr;
}

/** 验证整条短弧。两圆的距离极值只可能在端点或连心线与弧的交点上。
 * 半格方形的外接圆给出量化误差上界，避免只凭两个端点替换不同曲率的弧。
 */
function supported(j:Jog, pts:P[], arc:AllegroPt, r:number, grid:number) {
  const c = {x:arc.cxMm/grid-j.origin.x,y:arc.cyMm/grid-j.origin.y};
  const radius = arc.radiusMm/grid, dist = Math.hypot(c.x,c.y);
  const start = sub(pts[1]!,c), end = sub(pts[2]!,c);
  const within = (a:number,b:number) => Math.abs(a-b)<=Math.SQRT1_2;
  if (!within(Math.hypot(start.x,start.y),radius) || !within(Math.hypot(end.x,end.y),radius)) return false;
  const cross = (a:P,b:P) => a.x*b.y-a.y*b.x;
  const turn = Math.sign(cross(start,end));
  if (!turn) return false;
  for (const sign of [1,-1]) {
    if (sign*turn*cross(start,c)>=0 && sign*turn*cross(c,end)>=0 &&
        !within(Math.abs(dist+sign*radius),r)) return false;
  }
  return true;
}

function join(j:Jog, pts:P[], arc:AllegroPt, forward:boolean, grid:number, cap?:AllegroPt) {
  const {origin,along,normal,span,width}=j;
  const local = pts.map(p => sub(p,origin));
  const x = local.map(p => dot(p,along)), y = local.map(p => dot(p,normal));
  const end = pts.length-2, r=y[1]!;
  // 入口在真实转折点的法线上。两条平行支撑线的有向偏移必须完全相等。
  if (x[1]!==0 || x[0]! >= 0 || y[0]!==r || r*2<=width || r<=span ||
      arc.clockwise!==((along.x*normal.y-along.y*normal.x>0)===forward)) return;
  for (let k=2;k<=end;k++) {
    if (x[k]! <= x[k-1]! || y[k]! >= y[k-1]! || !onCircle(x[k]!,y[k]!,r)) return;
  }
  if (x[end]! > y[end]! || !supported(j,local,arc,r,grid)) return;
  const at = (u:number,v:number) => ({ x:origin.x+along.x*u+normal.x*v, y:origin.y+along.y*u+normal.y*v });
  // 等距斜线与轴向支撑线的交点向原板整数网格舍入一次。
  const shift = Math.round(r*(Math.SQRT2-1));
  let length = span;
  if (j.viaDiameter) {
    if (!cap?.isArc || cap.clockwise!==arc.clockwise || end!==2) return;
    // 层铜盘的半径与线宽之差决定第二支撑圆，原弧和两个端点必须同时符合。
    const radius = r+Math.round((j.viaDiameter-width)/2);
    const center = at(span,-span);
    if (Math.round(cap.radiusMm/grid)!==radius || Math.round(cap.cxMm/grid)!==center.x ||
        Math.round(cap.cyMm/grid)!==center.y) return;
    const start = sub(pts[2]!,center), stop = sub(pts[3]!,center);
    if (!onCircle(start.x,start.y,radius) || !onCircle(stop.x,stop.y,radius)) return;
    // 斜向支撑线在局部坐标下为 x+y=r+shift。取沿线遇到的首个入圆交点。
    const sum = r+shift, delta = 2*radius*radius-sum*sum;
    if (delta<=0) return;
    const k = Math.round((sum-Math.sqrt(delta))/2);
    length = span+k-shift;
    if (length<=0 || !onCircle(k,sum-k,radius)) return;
    // 新截点沿原过孔弧方向前进不到半圈，过孔弧本身可为长弧。
    const mid = sub(at(shift+length,r-length),center);
    const cross = (a:P,b:P) => a.x*b.y-a.y*b.x;
    const sign = (arc.clockwise===forward) ? -1 : 1;
    if (sign*cross(start,mid)<=0 || (sign*cross(start,stop)>0 && sign*cross(mid,stop)<=0)) return;
  } else if (cap?.isArc || y[end]!==r-span || y[end+1]!==r-span || x[end+1]! <= shift+span) return;
  const ends = [at(shift,r),at(shift+length,r-length)];
  return forward ? ends : ends.reverse();
}

/** 重建已确认过期的 ACTUAL 等距边，BASE 和热连接保持原样。 */
export function parallelOffset172(data:Buffer, segs:readonly AllegroSeg[], units:AllegroUnits, vias:readonly AllegroVia[]=[]) {
  const all = offsets(data,segs,units,vias);
  return (poly:AllegroPoly) => {
    const candidates = all.filter(j => j.layer===poly.layerIndex && poly.netName && j.net!==poly.netName);
    if (!candidates.length) return;
    for (const ring of [poly.pts,...poly.holes]) {
      if (ring.length < 4) continue;
      // 显式闭环时，最后一点保存到达首点的边属性。按环索引消除首点位置的影响。
      const raw = ring.map(p => ({x:units.mmToRaw(p.xMm),y:units.mmToRaw(p.yMm)}));
      const closed = same(raw[0]!,raw[raw.length-1]!);
      const n = ring.length - Number(closed);
      const edge = (i:number) => ring[i%n || (closed ? n : 0)]!;
      const changes = new Map<number,AllegroPt|null>();
      let conflict = false;
      for (let i=0;i<n;i++) {
        const arc = edge(i), prev = edge(i+n-1);
        if (!arc.isArc || !(arc.radiusMm>0) || (prev.isArc && edge(i+1).isArc)) continue;
        // 长弧不能作为本转角的外侧短弧。
        const cross = (prev.xMm-arc.cxMm)*(arc.yMm-arc.cyMm) - (prev.yMm-arc.cyMm)*(arc.xMm-arc.cxMm);
        if (arc.clockwise ? !(cross<0) : !(cross>0)) continue;
        const matches: {start:number;count:number;ends:AllegroPt[]}[] = [];
        for (const forward of [true,false]) for (const count of [2,3]) {
          // 缓存裁切点可能带一条弦。弦两端也必须在同一支撑圆的量化方格内。
          if (count+2>n) continue;
          const start = i+n+(forward ? -1 : 1-count);
          const part = Array.from({length:count+2},(_,k) => raw[(start+k-1)%n]!);
          const cap = edge(forward ? start+count : start);
          if (cap.isArc && count!==2) continue;
          if (part.slice(1).some((_,k) => {
            const p = edge(start+k);
            return p.widthMm || (p!==arc && p!==cap && p.isArc);
          })) continue;
          if (!forward) part.reverse();
          for (const j of candidates) {
            if (!!j.viaDiameter!==cap.isArc) continue;
            const ends = join(j,part,arc,forward,units.rawToMm(1),cap)?.map((p,k) => ({
              ...(k===0 && !forward && cap.isArc ? cap : emptyPt()),
              xMm:units.rawToMm(p.x),yMm:units.rawToMm(p.y)
            }));
            if (ends) matches.push({start,count,ends});
          }
        }
        if (matches.length!==1) continue;
        const {start,count,ends} = matches[0]!;
        // 相邻修改不得共用正在移动的支撑点。冲突时保留完整的原环。
        for (let k=-1;k<=count;k++) if (changes.has((start+k)%n)) conflict = true;
        for (let k=0;k<count;k++) changes.set((start+k)%n,ends[k] ?? null);
      }
      if (!changes.size || conflict) continue;
      const next = ring.slice(0,n).flatMap((_,i) => {
        const q = changes.get(i);
        if (q===undefined) return [edge(i)];
        return q ? [q] : [];
      });
      if (closed) {
        next.push(next[0]!);
        next[0] = {...(changes.has(0) ? emptyPt() : ring[0]!),xMm:next[0]!.xMm,yMm:next[0]!.yMm};
      }
      ring.length = 0;
      for (const p of next) ring.push(p);
    }
  };
}
