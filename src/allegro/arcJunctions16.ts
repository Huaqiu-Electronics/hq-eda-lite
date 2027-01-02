import type { AllegroBoard, AllegroPoly, AllegroPt } from "./types.js";

type P = AllegroPt;
type XY = Pick<P,"xMm"|"yMm">;
type Branch = { base:number; start:P; arc:P; prev:P; next:P };
type Part = { at:number; edges:P[] };
const turn = 2*Math.PI;
function phase(a:XY, c:P, p:XY) {
  const d = Math.atan2(p.yMm-c.cyMm,p.xMm-c.cxMm)-Math.atan2(a.yMm-c.cyMm,a.xMm-c.cxMm);
  const t = c.clockwise ? -d : d;
  return t<0 ? t+turn : t;
}

/** 已核实的同网 ACTUAL 共端弧。端点使用板格，支撑圆保留原生双精度。 */
class Junctions {
  private branches = new Map<string,Branch[]>();
  constructor(private grid:number) {}
  private raw(x:number) { return Math.round(x/this.grid); }
  private same(p:XY,q:XY) { return this.raw(p.xMm)===this.raw(q.xMm) && this.raw(p.yMm)===this.raw(q.yMm); }
  private key(p:P) { return [p.cxMm,p.cyMm,p.radiusMm].map(x=>this.raw(x)).join("/"); }
  private snap(p:XY):XY { return {xMm:this.raw(p.xMm)*this.grid,yMm:this.raw(p.yMm)*this.grid}; }

  /** 只索引闭合外环。每个键保留全部分支，不能用源文件顺序消解冲突。 */
  index(p:AllegroPoly) {
    const r=p.pts,n=r.length-1;
    if (n<2 || !this.same(r[0]!,r[n]!)) return;
    for (let j=1;j<=n;j++) {
      // 首点不带入边，跨越闭合缝回溯时必须读取尾点的弧向和笔宽。
      const start=r[j===1?n:j-1]!,arc=r[j]!;
      if (!arc.isArc || arc.widthMm || !(arc.radiusMm>0) || this.same(start,arc)) continue;
      const key=this.key(arc);
      if (!this.branches.has(key)) this.branches.set(key,[]);
      this.branches.get(key)!.push({base:p.sourceBaseKey!,start,arc,prev:r[(j+n-2)%n]!,next:r[j%n+1]!});
    }
  }

  /** 用格内半径的开区间证明圆周穿过端点板格。只擦过格角时不接续。 */
  private onGrid(c:P,p:XY) {
    const dx=Math.abs(this.raw(p.xMm)-c.cxMm/this.grid),dy=Math.abs(this.raw(p.yMm)-c.cyMm/this.grid);
    const r2=(c.radiusMm/this.grid)**2;
    const near=Math.max(0,dx-0.5)**2+Math.max(0,dy-0.5)**2;
    return near<r2 && r2<(dx+0.5)**2+(dy+0.5)**2;
  }

  /** 有限直边上除已有端点外的穿越。圆心、半径和板格舍入彼此独立。 */
  private lineCuts(p:P,q:P,c:P) {
    const x=p.xMm-c.cxMm,y=p.yMm-c.cyMm,u=q.xMm-p.xMm,v=q.yMm-p.yMm;
    const a=u*u+v*v,b=x*u+y*v,d=a*c.radiusMm*c.radiusMm-(x*v-y*u)**2;
    const hits:XY[]=[];
    if (!(d>0)) return hits;
    for (const t of [(-b-Math.sqrt(d))/a,(-b+Math.sqrt(d))/a]) if (t>0 && t<1) {
      const m=this.snap({xMm:p.xMm+t*u,yMm:p.yMm+t*v});
      if (!this.same(m,p) && !this.same(m,q)) hits.push(m);
    }
    return hits;
  }

  /** 两条有向弧除共同端点外的唯一交点。拒绝相切和只在延长段上的根。 */
  private arcCut(start:P,c:P,s:Branch) {
    const x=s.arc.cxMm-c.cxMm,y=s.arc.cyMm-c.cyMm,d=x*x+y*y,r=c.radiusMm,v=s.arc.radiusMm;
    if (!(d>(r-v)**2 && d<(r+v)**2)) return;
    const t=(d+(r-v)*(r+v))/(2*d),h=Math.sqrt(r*r/d-t*t);
    const hits:XY[]=[];
    for (const f of [-h,h]) {
      const p={xMm:c.cxMm+x*t-y*f,yMm:c.cyMm+y*t+x*f};
      if (!(phase(start,c,p)<phase(start,c,c) && phase(s.start,s.arc,p)<phase(s.start,s.arc,s.arc))) continue;
      if (![start,c,s.start,s.arc].some(q=>this.same(q,p))) hits.push(this.snap(p));
    }
    return hits.length===1 ? hits[0] : undefined;
  }

  /** 孔弧与实铜反向共边。沿原岛倒走到直边穿越处，或在实际弧弧交点交接。 */
  private window(a:P,c:P,s:Branch,head:boolean):Part|undefined {
    const p=head ? s.start : s.arc, q=head ? s.prev : s.next;
    const line=head ? s.start : s.next;
    if (line.isArc || line.widthMm) return;
    const hits=this.lineCuts(p,q,c);
    if (hits.length>1) return;
    const pt=hits[0] ?? this.arcCut(a,c,s);
    if (!pt) return;
    const at=phase(a,c,pt),end=phase(a,c,c);
    if (!(at>0 && at<end)) return;
    const arc={...s.arc,clockwise:c.clockwise};
    if (!hits.length) return {at,edges:head ? [{...arc,...pt}] : [{...c,...pt},{...arc,xMm:c.xMm,yMm:c.yMm}]};
    const mid=phase(a,c,p);
    if (head ? !(mid<at) : !(at<mid)) return;
    const edges=head ? [{...arc,xMm:p.xMm,yMm:p.yMm},{...line,...pt}] :
      [{...c,...pt},{...line,xMm:p.xMm,yMm:p.yMm},{...arc,xMm:c.xMm,yMm:c.yMm}];
    return {at,edges};
  }

  private split(base:number,a:P,c:P) {
    if (!c.isArc || c.widthMm || this.same(a,c) || !(phase(a,c,c)>Math.PI)) return;
    let left:Part|undefined,right:Part|undefined;
    for (const s of this.branches.get(this.key(c)) ?? []) {
      if (s.base===base || s.arc.clockwise===c.clockwise) continue;
      const head=this.same(a,s.arc),tail=this.same(c,s.start);
      if (head===tail) continue;
      const p=head ? s.start : s.arc;
      const u=phase(a,c,p);
      if (!(u>0 && u<phase(a,c,c) && this.onGrid(c,p))) continue;
      const part=this.window(a,c,s,head);
      if (!part) continue;
      if (head ? left : right) return;
      if (head) left=part; else right=part;
    }
    if ((!left && !right) || (left && right && left.at>=right.at)) return;
    return [...(left?.edges ?? []),...(right?.edges ?? [c])];
  }

  /** 分段仅作用于已经闭合的 ACTUAL 孔环，保留首点及各自原生弧心。 */
  resolve(base:number,r:P[]) {
    if (r.length<3 || !this.same(r[0]!,r[r.length-1]!)) return r;
    let out:P[]|undefined;
    for (let i=1;i<r.length;i++) {
      const parts=this.split(base,r[i-1]!,r[i]!);
      if (parts) { out ??= r.slice(0,i); out.push(...parts); }
      else out?.push(r[i]!);
    }
    return out ?? r;
  }
}

/** 16.x 后画正片。分组仅来自完整回链的同网同层岛，各 BASE 独立存储。 */
export function resolveArcJunctions16(board:AllegroBoard) {
  const grid=board.units.rawToMm(1);
  if (!(grid>0)) return;
  const groups=new Map<string,AllegroPoly[]>();
  for(const p of board.pours) {
    if (!p.sourceKey || !p.sourceBaseKey || p.sourceBaseKey===p.sourceKey || !p.netName || !p.holes.length ||
        board.plotNegByLayer[p.layerIndex] || !board.etchAfterPadsByLayer?.[p.layerIndex]) continue;
    const key=p.layerIndex+":"+p.netName;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(p);
  }
  for (const group of groups.values()) {
    if (new Set(group.map(p=>p.sourceBaseKey)).size<2) continue;
    const solver=new Junctions(grid);
    for(const p of group) solver.index(p);
    for(const p of group) {
      // 外环只作交点依据。共端同向外弧没有唯一接续证据，不改动其分段。
      const holes=p.holes.map(h=>solver.resolve(p.sourceBaseKey!,h));
      if (holes.some((h,i)=>h!==p.holes[i])) { p.sourceHoles ??= p.holes; p.holes=holes; }
    }
  }
}
