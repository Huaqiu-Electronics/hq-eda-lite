import { mmToStore } from "./layers.js";
import type { AllegroBoard, AllegroPt } from "./types.js";

/** DBU 整数射线判定。只有查询点在弧的整圆之外，才允许用弦替代该弧计算绕数。 */
export function ringContainsPin(ring: AllegroPt[], x: number, y: number): boolean | undefined {
  if (ring.length < 3) return;
  let inside = false;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[(i + ring.length - 1) % ring.length]!, q = ring[i]!;
    const ax = mmToStore(p.xMm) - x, ay = mmToStore(p.yMm) - y;
    const bx = mmToStore(q.xMm) - x, by = mmToStore(q.yMm) - y;
    // 与原生通路的有符号 64 位行列式使用相同的可验证范围。
    if (Math.max(Math.abs(ax),Math.abs(ay),Math.abs(bx),Math.abs(by)) > 0x7fffffff) return;
    if (q.isArc) {
      const dx = mmToStore(q.cxMm) - x, dy = mmToStore(q.cyMm) - y;
      const r = mmToStore(q.radiusMm);
      if (Math.max(Math.abs(dx),Math.abs(dy),r) > 0x7fffffff) return;
      if (r <= 0 || BigInt(dx)**2n + BigInt(dy)**2n <= BigInt(r)**2n) return;
    }
    if ((ay > 0 && by > 0) || (ay < 0 && by < 0)) continue;
    const det = BigInt(ax) * BigInt(by) - BigInt(bx) * BigInt(ay);
    if (!det && Math.min(ax,bx) <= 0 && Math.max(ax,bx) >= 0) return;
    if ((ay > 0) !== (by > 0) && (det > 0n) === (by > ay)) inside = !inside;
  }
  return inside;
}

/** 每个放置引脚单独求值，缓存的源栈不能被一个实例的连通结果污染。 */
export function resolveThermalPins(board: AllegroBoard) {
  if (!board.plotNegByLayer.some(Boolean)) return;
  const owners = new Map(board.comps.map(c => [c.key, c]));
  for (const pin of board.pads) {
    if (pin.drillMm <= 0 || !pin.layerGeometries.some(l => l.thermal || l.antipad)) continue;
    const place = pin.boardLevel ? undefined : owners.get(pin.sourceInstKey);
    if (!pin.boardLevel && !place) continue;
    const angle = (place?.angleDeg ?? 0) * Math.PI / 180;
    const local = place?.onBottom ? -pin.xMm : pin.xMm;
    const x = mmToStore((place?.xMm ?? 0) + local * Math.cos(angle) - pin.yMm * Math.sin(angle));
    const y = mmToStore((place?.yMm ?? 0) + local * Math.sin(angle) + pin.yMm * Math.cos(angle));
    pin.layerGeometries = pin.layerGeometries.map(l => {
      if (!l.thermal && !l.antipad) return l;
      const lid = (place?.onBottom || (pin.boardLevel && pin.onBottom)) ? board.copperCount - 1 - l.layerIndex : l.layerIndex;
      if (!board.plotNegByLayer[lid]) return l;
      // 任一独立同网实铜岛包含引脚即可。孔仅对所属岛生效，边界不猜。
      let uncertain = false;
      for (const p of board.pours) {
        if (p.layerIndex !== lid || !pin.netName || p.netName !== pin.netName) continue;
        const outer = ringContainsPin(p.pts, x, y);
        if (outer === false) continue;
        const holes = p.holes.map(h => ringContainsPin(h, x, y));
        if (holes.includes(true)) continue;
        if (outer === undefined || holes.includes(undefined)) {
          uncertain = true;
          continue;
        }
        return l.thermal ? { ...l, thermalConnected: true } : l;
      }
      // 无同网岛时只发布 AntiPad；不拿热槽半径代替异网开口。
      return !uncertain && l.antipad ? { ...l, antipadActive: true } : l;
    });
  }
}
