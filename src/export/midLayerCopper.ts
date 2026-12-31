import { projectPadEdges } from "./gerbvPadRegion";
import type { PadContourEdge } from "../board/padContour";
import { CurveMath } from "../geometry/curveMath";
import { CurveHits } from "../geometry/curveHits";
import type { CurvePoint, CurveEdge, CurveRing, CurveBox } from "../geometry/curveTypes";
import type { SegInput } from "./geomSample";

const math = new CurveMath(), hits = new CurveHits();
type Pad = CurvePoint & { shape: string; w: number; h: number; angle: number; radius?: number; mirrored?: boolean; customSegments?: readonly PadContourEdge[] };
type Ring = { box: CurveBox; edges: CurveRing };
type Island = { outer: Ring; holes: Ring[]; owner?: string };
type Route = { edge: CurveEdge; radius: number; box: CurveBox };

/** 工程段表使用 DBU。走线的三点弧在调用方还原圆心，铜区的圆心直接来自段表。 */
function curve(s: SegInput): CurveEdge {
  const edge: CurveEdge = { a: { x: s.x1, y: s.y1 }, b: { x: s.x2, y: s.y2 } };
  if (s.st === 2 && s.rad > 0) {
    edge.center = { x: s.cx, y: s.cy };
    edge.radius = s.rad;
    edge.clockwise = s.cw;
  }
  return edge;
}

function ring(segs: SegInput[]): Ring {
  const edges = segs.map(curve);
  return { edges, box: math.ringBox(edges) };
}

// 圆角矩形是内矩形与圆盘的和。内矩形退化成线或点时分别得到长圆或圆。
// 八角形按实际倒角建边，不用外接圆代替。局部坐标随板上光圈角旋转。
function core(p: Pad) {
  if (p.customSegments?.length) {
    const edges = projectPadEdges(p, p.customSegments).map(curve);
    return { edges, box: math.ringBox(edges), r: 0 };
  }
  const circle = p.shape === "circle", octagon = p.shape === "octagon";
  const r = circle ? p.w / 2 : p.shape === "oval" ? Math.min(p.w,p.h) / 2 :
    p.shape === "rounded_rectangle" ? p.radius : 0;
  const x = p.w / 2 - r, y = p.h / 2 - r, cut = Math.min(x,y) / 2;
  const a = p.angle * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  const vertices = octagon ?
    [[cut-x,-y],[x-cut,-y],[x,cut-y],[x,y-cut],[x-cut,y],[cut-x,y],[-x,y-cut],[-x,cut-y]] :
    x && y ? [[-x,-y],[x,-y],[x,y],[-x,y]] : [[-x,-y],[x,y]];
  const points = vertices.map(([u,v]) => ({ x:p.x+u*c-v*s, y:p.y+u*s+v*c }));
  const edges = circle || (!x && !y) ? [] : math.lines(points);
  const box = edges.length ? math.ringBox(edges) : {minX:p.x, maxX:p.x, minY:p.y, maxY:p.y};
  return { edges, box, r };
}

/** 线段与有限圆弧的最近距离还可能取在二者内部的共法线处。 */
function touches(line: CurveEdge, edge: CurveEdge, distance: number) {
  if (hits.run(line,edge).length) return true;
  if (math.edgeDistance(line,edge.a) <= distance || math.edgeDistance(line,edge.b) <= distance ||
      math.edgeDistance(edge,line.a) <= distance || math.edgeDistance(edge,line.b) <= distance) return true;
  // 对弧形盘边，若最近点不在端点，只能在公法线上。
  if (line.center && !edge.center) return touches(edge, line, distance);
  if (!edge.center) return false;
  if (line.center) {
    const dx = edge.center.x-line.center.x, dy = edge.center.y-line.center.y;
    const len = Math.hypot(dx,dy);
    if (!len) return false; // 同心弧的重叠角区已由端点检查覆盖。
    for (const sign of [-1,1]) {
      const k = sign * line.radius! / len;
      const q = { x:line.center.x+dx*k, y:line.center.y+dy*k };
      if (math.parameter(line,q) <= 1 && math.edgeDistance(edge,q) <= distance) return true;
    }
    return false;
  }
  const t = math.parameter(line,edge.center);
  return t >= 0 && t <= 1 && math.edgeDistance(edge,math.at(line,t)) <= distance;
}

/** 仅在正式层叠要求抑制未连接内层盘时使用。走线按物理层索引，实铜岛保留网络和各自的孔。 */
export class MidLayerCopper {
  private islands = new Map<string, Island[]>();
  private routes = new Map<number, Route[]>();
  private fixed = new Map<number, Island[]>();

  // 独立填充按物理接触参与制片。它不会成为相邻可重铺铜岛的一部分。
  addFill(layer: number, outer: SegInput[], holes: SegInput[][], owner?: string) {
    const list = this.fixed.get(layer) ?? [];
    list.push({ outer: ring(outer), holes: holes.map(ring), owner });
    this.fixed.set(layer, list);
  }

  addIsland(layer: number, net: string, outer: SegInput[], holes: SegInput[][]) {
    if (!net || net === "0" || net === "-1" || !outer.length) return;
    const key = layer + "/" + net;
    const list = this.islands.get(key) ?? [];
    list.push({ outer: ring(outer), holes: holes.map(ring) });
    this.islands.set(key,list);
  }

  addRoute(layer: number, _net: string, seg: SegInput, width: number) {
    // 制片只检测盘与该层走线实铜的物理接触，不能据此合并或更改电气网络。
    if (!(width > 0)) return;
    const edge = curve(seg);
    const list = this.routes.get(layer) ?? [];
    list.push({edge, radius:width / 2, box:math.box(edge)});
    this.routes.set(layer,list);
  }

  connected(layer: number, net: string, p: Pad, owner?: string): boolean {
    const key = layer + "/" + net;
    const routes = this.routes.get(layer), islands = this.islands.get(key);
    const fills = this.fixed.get(layer);
    if (!routes && !islands && !fills) return false;
    const { edges, box, r } = core(p);
    const contact = (edge: CurveEdge, w: number) => {
      const dot = !edge.center && edge.a.x === edge.b.x && edge.a.y === edge.b.y;
      if (!edges.length) return (dot ? math.distance(p,edge.a) : math.edgeDistance(edge,p)) <= r + w;
      if (edges.length > 2 && math.winding(edges,edge.a)) return true;
      return edges.some(line => dot ? math.edgeDistance(line,edge.a) <= r + w : touches(line,edge,r+w));
    };
    for (const t of routes ?? []) {
      if (math.overlap(box,t.box,r+t.radius) && contact(t.edge,t.radius)) return true;
    }
    // 盘心可在避空孔里而盘边接触热桥。先验环边，再按本岛扣孔，不跨岛合并孔。
    // 偏心或凹形的自定义盘可能不包含孔心，取实际边界上的点判断包含。
    const probe = p.customSegments?.length ? edges[0]!.a : p;
    const onBoundary = (ring: Ring) => ring.edges.some(e =>
      math.overlap(box,math.box(e),r) && contact(e,0));
    for (const material of [islands, fills]) for (const island of material ?? []) {
      // 器件自身的无网图形不构成外部接线。独立铜面、外部走线和其他器件照常判断。
      if (owner && island.owner === owner) continue;
      if (!math.overlap(box,island.outer.box,r)) continue;
      if (onBoundary(island.outer)) return true;
      if (!math.winding(island.outer.edges,probe)) continue;
      let voided = false;
      for (const h of island.holes) {
        if (!math.overlap(box,h.box,r)) continue;
        if (onBoundary(h)) return true;
        if (math.winding(h.edges,probe)) { voided = true; break; }
      }
      if (!voided) return true;
    }
    return false;
  }
}
