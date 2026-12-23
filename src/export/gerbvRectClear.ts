import type { SegInput } from "./geomSample";

type Island = { lid: number; netId: string; outers: SegInput[][] };

/**
 * 已裁好的矩形孔只能跨过与它相离的岛，或在同网完整共边的岛之后清除。
 * 返回最后一个可证明的共边岛，不改变各岛和孔的归属。所有比较使用正式段的整数 DBU。
 */
export function rectClearIndex(rect: SegInput[], pours: Island[], owner: number): number {
  const { lid, netId } = pours[owner]!;
  if (!netId || netId === "0") return owner;
  const xs = rect.map(p => p.x1), ys = rect.map(p => p.y1);
  const l = Math.min(...xs), r = Math.max(...xs), b = Math.min(...ys), t = Math.max(...ys);
  let last = owner;
  for (let i = owner + 1; i < pours.length; i++) {
    const p = pours[i]!;
    if (p.lid !== lid) continue;
    let shared = false;
    for (const ring of p.outers) {
      let inside = false;
      for (let j = 0; j < ring.length; j++) {
        const e = ring[j]!, next = ring[(j+1)%ring.length]!;
        const { x1, x2, y1, y2 } = e;
        if (x2 !== next.x1 || y2 !== next.y1) return last;
        if (e.st === 2) {
          if (e.cx == null || e.cy == null || !(e.rad! > 0)) return last;
          // 弧及其弦必须与开窗相离。连端点一起包围，涵盖 DBU 舍入。
          const radius = Math.max(e.rad!, Math.ceil(Math.hypot(x1-e.cx,y1-e.cy)),
            Math.ceil(Math.hypot(x2-e.cx,y2-e.cy)));
          if (e.cx+radius >= l && e.cx-radius <= r && e.cy+radius >= b && e.cy-radius <= t) return last;
        } else if (e.st !== 0 && e.st !== 1) return last;
        const left = Math.min(x1,x2), right = Math.max(x1,x2);
        const bottom = Math.min(y1,y2), top = Math.max(y1,y2);
        if (right >= l && left <= r && top >= b && bottom <= t) {
          const side = (x1 === x2 && (x1 === l || x1 === r) && bottom < b && top > t) ||
            (y1 === y2 && (y1 === b || y1 === t) && left < l && right > r);
          if (!side || p.netId !== netId || e.st === 2) return last;
          shared = true;
        }
        // 未穿过开口不等于没有包围它。对中心做精确奇偶检验，避免半 DBU 舍入。
        if ((2*y1 > b+t) !== (2*y2 > b+t)) {
          const det = BigInt(x2-x1)*BigInt(b+t-2*y1) - BigInt(y2-y1)*BigInt(l+r-2*x1);
          if (y2 > y1 ? det > 0n : det < 0n) inside = !inside;
        }
      }
      if (inside) return last;
    }
    if (shared) last = i;
  }
  return last;
}

