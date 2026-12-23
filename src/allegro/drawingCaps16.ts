import { emptyPt, type AllegroGfx, type AllegroPt } from "./types.js";

type Ring = AllegroPt[];
type Run = { pts: Ring; next?: Run };

/** 两点弓形的弧统一为顺时针。沿弦 b → a 走时，右侧为开窗。 */
function cap(r: Ring) {
  if (r.length !== 2 || r[0]!.isArc === r[1]!.isArc) return;
  const arc = r[0]!.isArc ? r[0]! : r[1]!, line = r[0]!.isArc ? r[1]! : r[0]!;
  const [a,b] = arc.clockwise ? [line,arc] : [arc,line];
  const dx = a.xMm-b.xMm, dy = a.yMm-b.yMm;
  if (!(arc.radiusMm > 0) || (!dx && !dy)) return;
  const side = (p: AllegroPt) => dx*(p.yMm-b.yMm)-dy*(p.xMm-b.xMm);
  const along = (p: AllegroPt) => dx*(p.xMm-b.xMm)+dy*(p.yMm-b.yMm);
  const inside = (p: AllegroPt) => Math.hypot(p.xMm-arc.cxMm,p.yMm-arc.cyMm) < arc.radiusMm;
  return { a,b,arc,side,along,inside };
}
type Cap = NonNullable<ReturnType<typeof cap>>;

/** 将弓形内的直边实填从开窗中扣除。所有线段都在圆盘内，只需精确求交弦。 */
function cut(c: Cap, figures: AllegroGfx[]): Ring[] | undefined {
  const { a,b,arc,side,along } = c;
  const first: Run = { pts:[{ ...emptyPt(),xMm:a.xMm,yMm:a.yMm },
    { ...arc,xMm:b.xMm,yMm:b.yMm,clockwise:true }] };
  const runs = [first], holes: Ring[] = [];
  for (const g of figures) {
    for (const ring of [g.pts,...g.holes!]) {
      // 非退化的简单外环逆时针，内环顺时针。源环的方向不能决定曝光极性。
      let area = 0;
      for (let i=0;i<ring.length;i++) {
        const p=ring[i]!, q=ring[(i+1)%ring.length]!;
        if (side(p)===0) return;
        area += p.xMm*q.yMm-p.yMm*q.xMm;
      }
      if (!area) return;
      const pts = (area>0)===(ring===g.pts) ? ring : [...ring].reverse();
      const start = pts.findIndex(p=>side(p)>0);
      if (start<0) {
        // 整条外环在开窗内会产生独立岛，保留原对象交给上层处理。
        if (ring===g.pts) return;
        holes.push(pts);
        continue;
      }
      let run: Ring = [];
      for (let j=0;j<pts.length;j++) {
        const p=pts[(start+j)%pts.length]!, q=pts[(start+j+1)%pts.length]!;
        const u=side(p), v=side(q);
        if ((u<0)!==(v<0)) {
          const t=u/(u-v);
          const x={...emptyPt(),xMm:p.xMm+(q.xMm-p.xMm)*t,yMm:p.yMm+(q.yMm-p.yMm)*t};
          if (!(along(x)>0 && along(x)<along(a))) return;
          run.push(x);
          if (u<0) { runs.push({pts:run}); run=[]; }
        }
        if (v<0) run.push(q);
      }
    }
  }
  // 从弧终点沿弦扫描。出点与下一入点之间恰好是未被覆盖的弦段。
  const heads = [...runs].sort((x,y)=>along(x.pts[0]!)-along(y.pts[0]!));
  const tails = [...runs].sort((x,y)=>along(x.pts.at(-1)!)-along(y.pts.at(-1)!));
  for (let i=0;i<runs.length;i++) {
    const end = along(tails[i]!.pts.at(-1)!), begin = along(heads[i]!.pts[0]!);
    if (!(end<begin) || (i && !(along(heads[i-1]!.pts[0]!)<end))) return;
    tails[i]!.next=heads[i]!;
  }
  const seen = new Set<Run>();
  for (const root of runs) {
    if (seen.has(root)) continue;
    const loop: Ring=[];
    for (let r=root;!seen.has(r);r=r.next!) {
      seen.add(r);
      for (const p of r.pts) loop.push(p);
    }
    if (root!==first && loop.length<3) return;
    holes.push(loop);
  }
  return holes;
}

/** 同一放置、同一子类的 SHAPE 是材料并集。仅在严格包含且直边面两两分离时归并；
 * 非弓形、相切、独立岛和未核实的相交关系保持原环，绝不按包围盒造面。 */
export function mergeDrawingCaps(group: AllegroGfx[]): AllegroGfx | undefined {
  if (group.length<2) return;
  const disk=group.find(g=>g.pts.length===1 && g.pts[0]!.isArc);
  if (!disk?.holes?.length) return;
  const circle=disk.pts[0]!, figures=group.filter(g=>g!==disk);
  const caps: Cap[]=[];
  for (const h of disk.holes) {
    const c=cap(h);
    if (!c) return;
    caps.push(c);
  }
  const boxes: {l:number;r:number;b:number;t:number}[]=[];
  for (const g of figures) {
    if (!g.holes || !g.filled || !g.closed) return;
    const box={l:Infinity,r:-Infinity,b:Infinity,t:-Infinity};
    for (const ring of [g.pts,...g.holes]) {
      if (ring.length<3) return;
      for (const p of ring) {
        if (p.isArc || !(Math.hypot(p.xMm-circle.cxMm,p.yMm-circle.cyMm)<circle.radiusMm) ||
            !caps.every(c=>c.inside(p))) return;
        box.l=Math.min(box.l,p.xMm); box.r=Math.max(box.r,p.xMm);
        box.b=Math.min(box.b,p.yMm); box.t=Math.max(box.t,p.yMm);
      }
    }
    if (boxes.some(j=>!(j.r<box.l || j.l>box.r || j.t<box.b || j.b>box.t))) return;
    boxes.push(box);
  }
  const holes: Ring[]=[];
  for (const c of caps) {
    const rings=cut(c,figures);
    if (!rings) return;
    for (const ring of rings) holes.push(ring);
  }
  // 合并后整圆从最低点顺时针起笔，半径与圆心均保持源值。
  return {...disk,pts:[{...circle,xMm:circle.cxMm,yMm:circle.cyMm-circle.radiusMm,clockwise:true}],holes};
}
