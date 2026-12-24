/** 按同层同网独立实铜的完整覆盖关系归一 ACTUAL 矩形和长圆开窗。 */
import { voidCirclePoint } from "./ring16.js";
import { mmToStore } from "./layers.js";
import type { AllegroBoard, AllegroPoly, AllegroPt } from "./types.js";

type Pt = { x: number; y: number };
type Box = { left: number; bottom: number; right: number; top: number };
type Disk = { index: number; ring: AllegroPt[] };
type Material = { ring: AllegroPt[]; key: number; outer: Pt[]; box: Box; excluded: Box[]; disks: Map<string, Disk[]> };

function bounds(pts: readonly Pt[]): Box {
  const first = pts[0]!;
  const b = { left: first.x, bottom: first.y, right: first.x, top: first.y };
  for (const { x, y } of pts) {
    b.left = Math.min(b.left, x);
    b.bottom = Math.min(b.bottom, y);
    b.right = Math.max(b.right, x);
    b.top = Math.max(b.top, y);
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

/** 除指定的同心内孔，任何可能与目标接触的孔或支撑圆都会阻止覆盖证明。 */
function covers(cover: Material, target: Box, skip = -1): boolean {
  const b = cover.box;
  if (target.left <= b.left || target.right >= b.right || target.bottom <= b.bottom ||
      target.top >= b.top || cover.excluded.some((box,i) => i !== skip && intersects(box, target))) return false;
  let inside = false;
  // No boundary can intersect the rectangle. One interior corner proves full coverage.
  for (let i = 0; i < cover.outer.length; i++) {
    const p = cover.outer[i]!, q = cover.outer[(i + 1) % cover.outer.length]!;
    if (intersects(bounds([p, q]), target)) return false;
    if ((p.y > target.bottom) === (q.y > target.bottom)) continue;
    const det = BigInt(q.x - p.x) * BigInt(target.bottom - p.y)
      - BigInt(target.left - p.x) * BigInt(q.y - p.y);
    if ((det > 0n && q.y > p.y) || (det < 0n && q.y < p.y)) inside = !inside;
  }
  return inside;
}

/** 沿长圆轴取 u，垂直方向取 v。仅在同网岛有一条直边完整横切两段半圆时裁孔。 */
function trimSlot(hole: AllegroPt[], owner: number, group: Material[]): AllegroPt[] {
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
  return result ?? hole;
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

/** 在同网岛的直边与 VOID 弧段的真实交点处分段。保留原生圆心、半径和方向。 */
function splitCrossings(hole: AllegroPt[], owner: number, group: Material[], grid: number): AllegroPt[] {
  if (!(grid > 0) || hole.length < 2 || !hole.some(p => p.isArc)) return hole;
  const out: AllegroPt[] = [];
  for (let i = 0; i < hole.length; ++i) {
    const arc = hole[i]!, start = hole[(i+hole.length-1)%hole.length]!;
    if (!arc.isArc || arc.widthMm || !(arc.radiusMm > 0) ||
        (start.xMm === arc.xMm && start.yMm === arc.yMm)) { out.push(arc); continue; }
    const {cxMm:cx,cyMm:cy,radiusMm:r} = arc;
    const box = supportBox(arc);
    const a0 = Math.atan2(start.yMm-cy,start.xMm-cx);
    const sweep = (x:number,y:number) => {
      const d = (Math.atan2(y-cy,x-cx)-a0)*(arc.clockwise ? -1 : 1);
      return d < 0 ? d+2*Math.PI : d;
    };
    const span = sweep(arc.xMm,arc.yMm);
    const cuts = new Map<string,{angle:number,point:AllegroPt}>();
    // 只使用未裁剪的轮廓。端点和相切不产生新的交叉，保留原有分段。
    for (const s of group) {
      if (s.key === owner || !intersects(s.box,box)) continue;
      // 内孔或外弧可能参与交界时，不能只按直边切开原弧。
      if (s.excluded.some(b => intersects(b,box))) continue;
      const contour = s.ring;
      for (let j = 0; j < contour.length; ++j) {
        const p = contour[j]!, q = contour[(j+1)%contour.length]!;
        if (q.isArc || q.widthMm || Math.min(p.xMm,q.xMm)>cx+r || Math.max(p.xMm,q.xMm)<cx-r ||
            Math.min(p.yMm,q.yMm)>cy+r || Math.max(p.yMm,q.yMm)<cy-r) continue;
        const dx = q.xMm-p.xMm, dy = q.yMm-p.yMm, x = p.xMm-cx, y = p.yMm-cy;
        const a = dx*dx+dy*dy, b = x*dx+y*dy, disc = a*r*r-(x*dy-y*dx)**2;
        if (!(disc>0)) continue;
        for (const t of [(-b-Math.sqrt(disc))/a,(-b+Math.sqrt(disc))/a]) {
          if (!(t>0 && t<1)) continue;
          const ix = p.xMm+t*dx, iy = p.yMm+t*dy, angle = sweep(ix,iy);
          if (!(angle>0 && angle<span)) continue;
          const u = Math.round(ix/grid), v = Math.round(iy/grid);
          if ([start,arc].some(e => Math.round(e.xMm/grid)===u && Math.round(e.yMm/grid)===v)) continue;
          // 舍入不能翻转原生弧的角序，或跨过已有端点。
          const snapped = sweep(u*grid,v*grid);
          if (!(snapped>0 && snapped<span)) continue;
          cuts.set(u+":"+v,{angle:snapped,point:{...arc,xMm:u*grid,yMm:v*grid}});
        }
      }
    }
    for (const cut of [...cuts.values()].sort((a,b)=>a.angle-b.angle)) out.push(cut.point);
    out.push(arc);
  }
  return out.length === hole.length ? hole : out;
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
  return { ring:p.pts, key: p.sourceKey, outer, box: bounds(outer), excluded: holes as Box[], disks };
}

/** 同网材料取并集时，完整覆盖环带的两个同心开窗取交集。仍保留中心无铜区。 */
function intersectDisks(hole: AllegroPt[], owner: number, group: Material[]) {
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
  return result === hole ? hole : result.map(p => ({...p}));
}

export function normalizeCoveredAllegroVoids(board: AllegroBoard): void {
  const groups = new Map<string, Material[]>();
  for (const p of board.pours) {
    if (!p.netName || board.plotNegByLayer[p.layerIndex]) continue;
    const material = materialFor(p);
    if (!material) continue;
    const key = `${p.layerIndex}:${p.netName}`;
    const group = groups.get(key);
    if (group) group.push(material);
    else groups.set(key, [material]);
  }
  let removed = 0, reduced = 0, clipped = 0, divided = 0;
  for (const p of board.pours) {
    if (!p.sourceKey || !p.netName || board.plotNegByLayer[p.layerIndex]) continue;
    const group = groups.get(`${p.layerIndex}:${p.netName}`);
    if (!group) continue;
    const normalized = p.holes.map(hole => {
      const result = intersectDisks(hole, p.sourceKey!, group);
      if (result !== hole) reduced++;
      return result;
    }).filter((hole) => {
      const rect = rectangle(hole) ?? obround(hole);
      const redundant = rect && group.some((s) => s.key !== p.sourceKey && covers(s, rect));
      if (redundant) removed++;
      return !redundant;
    }).map(hole => {
      const rect = rectangle(hole);
      const slot = rect ? trimRectangle(hole,p.sourceKey!,group,rect) : trimSlot(hole,p.sourceKey!,group);
      if (slot !== hole) clipped++;
      // 跨岛的整圆也有交点；只在几何被裁剪时沿用新生成的边。
      if (slot !== hole || rect) return slot;
      const split = splitCrossings(hole,p.sourceKey!,group,board.units?.rawToMm(1) ?? 0);
      divided += split.length-hole.length;
      return split;
    });
    // The editable boundary keeps its original holes; only plotted ACTUAL is normalized.
    if (normalized.length !== p.holes.length || normalized.some((h,i) => h !== p.holes[i])) {
      p.sourceHoles ??= p.holes;
      p.holes = normalized;
    }
  }
  if (divided) board.notes.push(`ACTUAL 同网岛与开窗弧交点：${divided}`);
  if (clipped) board.notes.push(`ACTUAL 同网部分覆盖的矩形或长圆 VOID：${clipped}`);
  if (removed) board.notes.push(`ACTUAL 同网实铜完整覆盖的矩形或长圆 VOID：${removed}`);
  if (reduced) board.notes.push(`ACTUAL 同网同心孔取交集：${reduced}`);
}
