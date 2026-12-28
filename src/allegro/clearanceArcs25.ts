/** 25.1 动态铜岛的轴向分段。只处理可由唯一原生导体支撑圆解释的接点。 */
import type { AllegroBoard, AllegroPadLayer, AllegroPt } from "./types.js";

export type XY = [number, number];
export type ArcJoin = { start: XY; end: XY; center: XY; radius: number; kinds: string[]; joints: XY[] };
export type Support = { center: XY; radius: number; kinds: Set<string> };
type Index = Map<string, Support[]>;
type Scale = (value: number) => number;

function centeredRound(layers: AllegroPadLayer[], layer: number): AllegroPadLayer | undefined {
  const slots = layers.filter(g => g.layerIndex === layer);
  const g = slots[0];
  if (slots.length === 1 && g.figType === 2 && !g.offsetXMm && !g.offsetYMm &&
      g.sizeXMm > 0 && g.sizeXMm === g.sizeYMm) return g;
}

/** 以导体所在层的实际盘径建立索引。直径是奇数时铜外缘向外取整至数据库单位。 */
export function supportIndex(board: AllegroBoard, layer: number, gap: number, dbu: Scale): Index {
  const index: Index = new Map();
  const circles = new Map<string, Support>();
  function add(x: number, y: number, width: number, kind: string) {
    if (!(width > 0)) return;
    const r = Math.ceil(width / 2) + gap;
    const key = [x, y, r].join();
    const previous = circles.get(key);
    if (previous) {
      previous.kinds.add(kind);
      return;
    }
    const circle: Support = { center: [x, y], radius: r, kinds: new Set([kind]) };
    circles.set(key, circle);
    for (const [dx, dy] of [[r, 0], [-r, 0], [0, r], [0, -r]]) {
      const at = [x + dx, y + dy].join();
      index.set(at, [...(index.get(at) ?? []), circle]);
    }
  }
  for (const v of board.vias) {
    if (v.layerFromIndex > layer || v.layerToIndex < layer) continue;
    const g = centeredRound(v.layerGeometries, layer);
    if (g) add(dbu(v.xMm), dbu(v.yMm), dbu(g.sizeXMm), "via");
  }
  const parts = new Map(board.comps.map(c => [c.key, c]));
  for (const pad of board.pads) {
    // 只有一个导体槽的贴片盘，槽号在封装局部坐标系，板面由实例决定。
    const single = pad.layerGeometries.find(a => a.singleCopperSlot && a.layerIndex >= 0);
    if (single && (pad.onBottom ? board.copperCount-1 : 0) !== layer) continue;
    const g = centeredRound(pad.layerGeometries, single?.layerIndex ?? layer);
    const part = parts.get(pad.sourceInstKey);
    if (!g || !part || !pad.hasCopper || pad.boardLevel || part.angleDeg % 90) continue;
    // 非正交或带有未求解镜像的局部坐标不提供支撑。
    if (part.onBottom && (pad.xMm || pad.yMm)) continue;
    const x = dbu(pad.xMm), y = dbu(pad.yMm);
    const [u, v] = [[x,y],[-y,x],[-x,-y],[y,-x]][((part.angleDeg / 90) % 4 + 4) % 4]!;
    add(dbu(part.xMm) + u, dbu(part.yMm) + v, dbu(g.sizeXMm), "pad");
  }
  for (const s of board.segs) {
    if (s.layerIndex !== layer || s.isArc || !s.sourcePathKey) continue;
    const kind = s.thermalIsland ? "thermal" : "track";
    add(dbu(s.x1Mm), dbu(s.y1Mm), dbu(s.widthMm), kind);
    add(dbu(s.x2Mm), dbu(s.y2Mm), dbu(s.widthMm), kind);
  }
  return index;
}

/** 整数坐标代表正负半格的量化单元。比较单元到圆心的最小和最大距离，全部放大两倍。 */
export function intersectsCell([x,y]: XY, c: Support) {
  const dx = 2 * Math.abs(x - c.center[0]), dy = 2 * Math.abs(y - c.center[1]);
  if (dx > 2*c.radius+1 || dy > 2*c.radius+1) return false;
  const sq = (n: number) => BigInt(n) ** 2n;
  const rr = sq(2*c.radius);
  return sq(Math.max(0,dx-1)) + sq(Math.max(0,dy-1)) <= rr && rr <= sq(dx+1) + sq(dy+1);
}

function sweep(from: number, to: number, clockwise: boolean) {
  const delta = (clockwise ? from-to : to-from) % (2*Math.PI);
  return delta < 0 ? delta + 2*Math.PI : delta;
}

/** 在圆弧两端及径向距离的驻点上校验整条弧，排除与真圆只有端点相交的其他圆弧。 */
export function supported(a: XY, b: XY, edge: AllegroPt, c: Support, scale: number): boolean {
  const x = edge.cxMm*scale, y = edge.cyMm*scale, r = edge.radiusMm*scale;
  const dx = x-c.center[0], dy = y-c.center[1], dist = Math.hypot(dx,dy);
  if (!edge.isArc || !(r > 0) || !(dist < r) || a.join() === b.join()) return false;
  const start = Math.atan2(a[1]-y, a[0]-x);
  const span = sweep(start, Math.atan2(b[1]-y,b[0]-x), edge.clockwise);
  if (!(span > 0)) return false;
  // 半个格对角线是坐标取整的最大径向偏差，无可调距离或角度参数。
  const fits = (radius: number) => 2*(radius-c.radius)**2 <= 1;
  for (const [u,v] of [a,b]) {
    const len = Math.hypot(u-x,v-y);
    if (!len || !fits(Math.hypot(dx+r*(u-x)/len,dy+r*(v-y)/len))) return false;
  }
  const axis = Math.atan2(dy,dx);
  return (sweep(start,axis,edge.clockwise) > span || fits(r+dist)) &&
         (sweep(start,axis+Math.PI,edge.clockwise) > span || fits(r-dist));
}

/** 保留两个原生落格端点。支撑圆心在弦中垂线的正交投影是等距约束下的唯一最近圆心。 */
export function fitClearanceArc(a: XY, b: XY, edge: AllegroPt, c: Support, scale: number): AllegroPt | undefined {
  const [x,y] = a, [X,Y] = b;
  const dx = X-x, dy = Y-y;
  if (!dx && !dy) return;
  const [u,v] = c.center;
  const t = ((x+X-2*u)*dx + (y+Y-2*v)*dy) / (2*(dx*dx+dy*dy));
  const cx = u+dx*t, cy = v+dy*t;
  const result = { ...edge, cxMm: cx/scale, cyMm: cy/scale, radiusMm: Math.hypot(cx-x,cy-y)/scale };
  if (supported(a,b,result,c,scale)) return result;
}

/** 点属性属于到达该点的边。按环序一次处理整条同向链，不跨孔、不吞并整圆。 */
export function joinClearanceArcs(points: AllegroPt[], index: Index, scale: number, log: ArcJoin[]): AllegroPt[] {
  const n = points.length;
  const xy = points.map((p): XY => [Math.round(p.xMm*scale),Math.round(p.yMm*scale)]);
  const cuts = new Map<number, Support>();
  for (let i = 0; i < n; ++i) {
    const j = (i+1)%n;
    const a = points[i], b = points[j];
    if (!a.isArc || !b.isArc || a.clockwise !== b.clockwise || a.widthMm !== b.widthMm) continue;
    const from = xy[(i+n-1)%n], to = xy[j];
    const matches = index.get(xy[i].join())?.filter(c =>
      intersectsCell(from,c) && intersectsCell(to,c) &&
      supported(from,xy[i],a,c,scale) && supported(xy[i],to,b,c,scale));
    if (matches?.length === 1) cuts.set(i,matches[0]);
  }
  const deleted = new Set<number>(), changed = new Map<number, AllegroPt>();
  for (const [i,c] of cuts) {
    const prev = (i+n-1)%n;
    if (cuts.has(prev)) continue;
    const chain: number[] = [];
    let j = i;
    while (cuts.get(j) === c) {
      chain.push(j);
      j = (j+1)%n;
    }
    if (cuts.has(j) || chain.length+1 >= n) continue;
    if (points.every((p,k) => p.isArc && p.clockwise === points[i].clockwise && intersectsCell(xy[k],c))) continue;
    // 支撑圆上相同方向的弧链只允许走一周以内。
    const angle = (k: number) => Math.atan2(xy[k][1]-c.center[1],xy[k][0]-c.center[0]);
    const angles = [...chain,j].map(k => sweep(angle(prev),angle(k),points[i].clockwise));
    if (angles.some((v,k) => v <= (angles[k-1] ?? 0))) continue;
    const arc = fitClearanceArc(xy[prev],xy[j],points[j],c,scale);
    if (!arc) continue;
    chain.forEach(k => deleted.add(k));
    changed.set(j,arc);
    log.push({start: xy[prev], end: xy[j], center: c.center, radius: c.radius,
      kinds: [...c.kinds].sort(), joints: chain.map(k => xy[k])});
  }
  return points.map((p,i) => changed.get(i) ?? p).filter((_,i) => !deleted.has(i));
}

// 矩形盘的两种半格取整只能由实际的轴向切点和支撑圆共同消歧。
// 此索引独立于拆弧索引，不会让矩形盘的四角变成圆焊盘。
export function padCornerIndex(board:AllegroBoard, layer:number,gap:number,dbu:(mm:number)=>number,roundPads:Index) {
  const parts=new Map(board.comps.map(c=>[c.key,c]));
  const index:Index=new Map();
  // 通过孔、圆焊盘与矩形角均以原生尺寸和实际所在层为准。轴向分割点可能已被合并。
  const circles=new Set([...roundPads.values()].flat().filter(t=>t.kinds.has("via") || t.kinds.has("pad")));
  index.set("round",[...circles]);
  // 用走线端点定位同网矩形盘。实际边界采用精确半宽，不能先把
  // 奇数尺寸的两个分量分别凑整，再用已凑整的圆心求切线。
  const exact:Index=new Map();
  const offsets=(size:number)=>[...new Set([Math.floor(size/2),Math.ceil(size/2)])];
  for (const pad of board.pads) {
    const part=parts.get(pad.sourceInstKey);
    if (!part || part.onBottom || part.angleDeg%90 || pad.angleDeg%90 || !pad.hasCopper || pad.boardLevel) continue;
    const slots=pad.layerGeometries.filter(g=>g.layerIndex>=0 &&
      (g.singleCopperSlot ? (pad.onBottom?board.copperCount-1:0)===layer : g.layerIndex===layer));
    const g=slots[0];
    if (slots.length!==1 || (g.figType!==6 && g.figType!==5) || g.offsetXMm || g.offsetYMm || g.sizeXMm<=0 || g.sizeYMm<=0) continue;
    const x=dbu(pad.xMm), y=dbu(pad.yMm);
    const [u,v]=[[x,y],[-y,x],[-x,-y],[y,-x]][((part.angleDeg/90)%4+4)%4];
    const rotated=(part.angleDeg+pad.angleDeg)%180;
    const W=dbu(rotated?g.sizeYMm:g.sizeXMm), H=dbu(rotated?g.sizeXMm:g.sizeYMm);
    const X=dbu(part.xMm)+u,Y=dbu(part.yMm)+v;
    const id=JSON.stringify([pad.netName,X,Y]);
    const group=exact.get(id)??[];
    for (const i of [-1,1]) for (const j of [-1,1])
      group.push({center:[X+i*W/2,Y+j*H/2],radius:gap,kinds:new Set(["rect"])});
    exact.set(id,group);
    for (const dx of offsets(W)) for (const dy of offsets(H)) for (const i of [-1,1]) for (const j of [-1,1]) {
      const h:XY=[dbu(part.xMm)+u+i*dx,dbu(part.yMm)+v+j*dy];
      const corner:Support={center:h,radius:gap,kinds:new Set()};
      corner.kinds.add("rect");
      corner.kinds.add(["size",pad.sourceInstKey,pad.sourcePinKey,dx,dy].join("/"));
      corner.kinds.add(["pin",pad.sourceInstKey,pad.sourcePinKey].join("/"));
      for (const pt of [[h[0]+i*gap,h[1]],[h[0],h[1]+j*gap]]) {
        const key=pt.join();
        const existing=index.get(key)?.find(t=>t.center.join()===h.join());
        if (existing) for (const kind of corner.kinds) existing.kinds.add(kind);
        else index.set(key,[...index.get(key)??[],corner]);
      }
    }
  }
  index.set("rectangles",[...new Set([...index.values()].flat().filter(c=>c.kinds.has("rect")))]);
  // 半格支撑只用于精确端点索引，不能混入轴向整数切点候选集。
  for (const [id,pads] of exact) index.set(id,pads);
  return index;
}
