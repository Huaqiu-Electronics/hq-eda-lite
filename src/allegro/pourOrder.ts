import { voidCirclePoint } from "./ring16.js";
import type { AllegroBoard, AllegroPoly, AllegroPt } from "./types.js";

/** 只认由一条原生零宽闭弧四分的外圆。四条独立弧不自动合并。 */
export function nativeDisk(ring: AllegroPt[]) {
  if (ring.length!==5) return false;
  const a=ring[4]!;
  return a.radiusMm>0 && ring[0]!.xMm===a.xMm && ring[0]!.yMm===a.yMm &&
    ring.slice(1).every(e=>e.singleCircle && e.isArc && e.widthMm===0 && e.clockwise===a.clockwise &&
      e.cxMm===a.cxMm && e.cyMm===a.cyMm && e.radiusMm===a.radiusMm);
}

/** 核对 VOID 原生整圆的三等分端点及入弧，不接受热桥、弦或裁过的圆窗。 */
export function wholeVoid(ring: AllegroPt[]) {
  if (ring.length!==4 || !(ring[0]!.radiusMm>0)) return false;
  const h=ring[0]!;
  return ring.every((pt,i)=>{
    const xy=voidCirclePoint(h.cxMm,h.cyMm,h.radiusMm,i);
    return pt.isArc && !pt.clockwise && pt.widthMm===0 && pt.cxMm===h.cxMm && pt.cyMm===h.cyMm &&
      pt.radiusMm===h.radiusMm && pt.xMm===xy.xMm && pt.yMm===xy.yMm;
  });
}

/** 同层 ACTUAL 的整孔严格包含独立同心实心岛时先清孔再保岛。网络和 BASE 不决定顺序。 */
export function resolvePourOrder(board: AllegroBoard) {
  const orders=new Uint8Array(board.pours.length);
  const positive=(p:AllegroPoly)=>p.layerIndex>=0 && p.layerIndex<board.copperCount &&
    !board.plotNegByLayer?.[p.layerIndex] && p.pts.length>=3;
  const center=(p:AllegroPoly,a:AllegroPt)=>[p.layerIndex,a.cxMm,a.cyMm].join("/");
  const radii=new Map<string,number>();
  const disks:number[]=[];
  // 只索引存在实心岛的圆心。各源实例都保留，不能按位置去重。
  for (const [i,p] of board.pours.entries()) {
    if (!positive(p) || p.holes?.length || !nativeDisk(p.pts)) continue;
    disks.push(i);
    radii.set(center(p,p.pts[4]!),0);
  }
  if (!disks.length) return orders;
  for (const p of board.pours) {
    if (!positive(p)) continue;
    for (const hole of p.holes??[]) {
      if (hole.length!==4) continue;
      const key=center(p,hole[0]!), r=radii.get(key);
      if (r!==undefined && wholeVoid(hole)) radii.set(key,Math.max(r,hole[0]!.radiusMm));
    }
  }
  // 严格包含使用原生毫米值。共边、非同心及有孔嵌套不改变先后。
  for (const i of disks) {
    const p=board.pours[i]!, arc=p.pts[4]!;
    if (arc.radiusMm<radii.get(center(p,arc))!) orders[i]=1;
  }
  return orders;
}
