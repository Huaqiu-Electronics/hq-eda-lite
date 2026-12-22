/** 按同层同网独立实铜的完整覆盖关系归一 ACTUAL 矩形和长圆开窗。 */
import { mmToStore } from "./layers.js";
import type { AllegroBoard, AllegroPoly, AllegroPt } from "./types.js";

type Pt = { x: number; y: number };
type Box = { left: number; bottom: number; right: number; top: number };
type Disk = { index: number; ring: AllegroPt[] };
type Material = { key: number; outer: Pt[]; box: Box; excluded: Box[]; disks: Map<string, Disk[]> };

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
    const angle = 2 * Math.PI * (i % 3) / 3;
    if (!p.isArc || p.clockwise || p.cxMm !== a.cxMm || p.cyMm !== a.cyMm ||
        p.radiusMm !== a.radiusMm || p.widthMm !== a.widthMm ||
        mmToStore(p.xMm) !== mmToStore(a.cxMm + a.radiusMm * Math.cos(angle)) ||
        mmToStore(p.yMm) !== mmToStore(a.cyMm + a.radiusMm * Math.sin(angle))) return;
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

function materialFor(p: AllegroPoly): Material | undefined {
  if (!p.sourceKey) return;
  const outer = chordRing(p.pts);
  const holes = p.holes.map(holeBounds);
  if (outer.length < 3 || holes.some((h) => h === undefined)) return;
  // 弧和弦间的全部区域都在支撑圆内。只在目标与所有支撑圆外包相离时用弦作证。
  for (const pnt of p.pts) {
    if (!pnt.isArc) continue;
    if (!(pnt.radiusMm > 0)) return;
    holes.push(supportBox(pnt));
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
  return { key: p.sourceKey, outer, box: bounds(outer), excluded: holes as Box[], disks };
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
  let removed = 0, reduced = 0;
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
    });
    // The editable boundary keeps its original holes; only plotted ACTUAL is normalized.
    if (normalized.length !== p.holes.length || normalized.some((h,i) => h !== p.holes[i])) {
      p.sourceHoles ??= p.holes;
      p.holes = normalized;
    }
  }
  if (removed) board.notes.push(`ACTUAL 同网实铜完整覆盖的矩形或长圆 VOID：${removed}`);
  if (reduced) board.notes.push(`ACTUAL 同网同心孔取交集：${reduced}`);
}
