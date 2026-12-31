/** 二进制负片退让线。只替换可逐边证明来自旧整圆离散的自动轮廓。 */
import type { AltiumBoard, AltiumSeg } from "./types.js";
import { altiumOriginQuant, auToMmFromOrigin, parseLenAu, parseProps, type PropMap } from "./util.js";

type Point = [number, number];
type Vertex = { p: Point; kind: number; cx: number; cy: number; r: number; sa: number; ea: number };
type Edges = Map<string, [string, string]>;
const rad = Math.PI / 180;
const even = (v: number) => v - Math.floor(v) === 0.5 ? Math.round(v / 2) * 2 : Math.round(v);
const edge = (a: string, b: string) => a < b ? a + "/" + b : b + "/" + a;
const au = (v: number) => Number.isInteger(v) && v >= -2147483648 && v <= 2147483647;

/** 旧整圆以四象限等分，先将外接半径取整再计算各点。逐边验证，不能只比较边数或包围盒。 */
export function wholeCircle(ring: Vertex[], edges: Edges): boolean {
  if (ring.length < 3) return false;
  const { cx, cy, r } = ring[0]!;
  if (r <= 0 || edges.size < 4 || edges.size % 4 ||
      ring.some(v => v.kind !== 1 || v.r !== r || v.cx !== cx || v.cy !== cy)) return false;
  // 同心圆弧可能只覆盖部分圆周。逆时针角区间必须无重叠、无缺口。
  const mod = (d: number) => (d % 360 + 360) % 360;
  const spans = ring.map(v => [mod(v.sa), mod(v.ea)] as Point).sort((a,b) => a[0]-b[0]);
  if (spans.some(([a,b],i) => a === b || b !== spans[(i+1)%spans.length]![0])) return false;
  const n = edges.size, radius = Math.round(r / Math.cos(Math.PI / n));
  const points = new Set<string>();
  for (let j = 0; j < n; j++) {
    const a = 2 * Math.PI * j / n;
    points.add(String([even(cx + radius * Math.cos(a)), even(cy + radius * Math.sin(a))]));
  }
  if (points.size !== n) return false;
  let last = String([cx + radius, cy]);
  for (const p of Array.from(points).slice(1).concat(last)) {
    if (!edges.has(edge(last, p))) return false;
    last = p;
  }
  return true;
}

/** 符号面积给出轮廓方向。弧记录的起点只允许落在一个端点的整数 AU 单元内。 */
export function expandPullback(ring: Vertex[], error: number): Point[] | undefined {
  if (ring.length < 3 || !(error > 0) || ring.some(v => !v.p.every(au))) return;
  let area = 0n;
  for (const [i, {p: [x,y]}] of ring.entries()) {
    const [a,b] = ring[(i+1) % ring.length]!.p;
    area += BigInt(x)*BigInt(b) - BigInt(y)*BigInt(a);
  }
  if (!area) return;
  const out: Point[] = [];
  for (const {kind, p, cx, cy, r, sa, ea} of ring) {
    if (!kind) { out.push(p); continue; }
    if (kind !== 1 || r <= 0 || !Number.isFinite(sa) || !Number.isFinite(ea)) return;
    const at = (angle: number) => Math.abs(p[0]-cx-r*Math.cos(angle*rad)) < 1 &&
      Math.abs(p[1]-cy-r*Math.sin(angle*rad)) < 1;
    const forward = at(sa);
    if (forward === at(ea)) return;
    const sweep = ((ea-sa) % 360 + 360) % 360 * rad;
    // 每四段为一组，外切半径的增量不能超过该轮廓的 ARCRESOLUTION。
    const n = 4 * Math.ceil(sweep / (8 * Math.acos(r / (r + error))));
    if (!(n > 0) || out.length + n + 2 > 1000000) return;
    const step = sweep / n, rho = forward === (area > 0n) ? r / Math.cos(step/2) : r;
    for (let k = 0; k <= n + 1; k++) {
      const j = forward ? k : n + 1 - k;
      const end = !j || j === n + 1;
      const a = sa*rad + (end ? (j ? sweep : 0) : (j-0.5)*step);
      const x = Math.trunc(cx + (end ? r : rho)*Math.cos(a));
      const y = Math.trunc(cy + (end ? r : rho)*Math.sin(a));
      if (!au(x) || !au(y)) return;
      out.push([x,y]);
    }
  }
  return out;
}

/** 属性长度包含末尾零。只接受无孔、形状与离散流均可独立解码的挖槽。 */
function cutouts(data: Buffer, shape: boolean) {
  const result: {error: number; ring: Vertex[]; cache: Point[]}[] = [];
  for (let pos = 0; pos < data.length;) {
    if (pos+5 > data.length || data[pos] !== 11) return;
    const size = data.readUInt32LE(pos+1);
    if (size < 26 || pos+5+size > data.length) return;
    const b = data.subarray(pos+5, pos+5+size);
    pos += 5+size;
    const end = 22+b.readUInt32LE(18);
    if (end <= 22 || end+4 > size || b[end-1]) return;
    const props = parseProps(b.toString("latin1",22,end-1));
    if (props.get("ISBOARDCUTOUT") !== "TRUE") continue;
    if (props.get("KIND") !== "0" || b.readUInt16LE(14) || props.get("ISSHAPEBASED") !== "TRUE") return;
    const error = parseLenAu(props.get("ARCRESOLUTION") ?? "");
    const count = b.readUInt32LE(end), base = end+4;
    if (count < 3 || base + (shape ? (count+1)*37 : count*16) !== size) return;
    const ring: Vertex[] = [], cache: Point[] = [];
    for (let j = 0; j < count; j++) {
      const t = base + (shape ? 37 : 16)*j;
      if (shape) ring.push({ kind: b[t]!, p: [b.readInt32LE(t+1),b.readInt32LE(t+5)],
        cx:b.readInt32LE(t+9), cy:b.readInt32LE(t+13), r:b.readInt32LE(t+17),
        sa:b.readDoubleLE(t+21), ea:b.readDoubleLE(t+29) });
      else {
        const x = b.readDoubleLE(t), y = b.readDoubleLE(t+8);
        if (!au(x) || !au(y)) return;
        cache.push([x,y]);
      }
    }
    result.push({error, ring, cache});
  }
  return result;
}

/** 每个槽与旧流逐边对应，剩余边必须恰好组成一个独立闭合的板框。 */
export function oneCycle(edges: Edges): boolean {
  const graph = new Map<string, string[]>();
  for (const [a,b] of edges.values()) {
    if (!graph.has(a)) graph.set(a, []);
    if (!graph.has(b)) graph.set(b, []);
    graph.get(a)!.push(b);
    graph.get(b)!.push(a);
  }
  if (graph.size < 3 || Array.from(graph.values()).some(v => v.length !== 2)) return false;
  const first = graph.keys().next().value!;
  let p = first, prev = "";
  do {
    const pair = graph.get(p);
    if (!pair) return false;
    graph.delete(p);
    [p, prev] = [pair[0] === prev ? pair[1]! : pair[0]!, p];
  } while (p !== first);
  return !graph.size;
}

/** 只认未入网且显式父槽为 -2 的退让线。任何部分匹配均保留整层原样。 */
function certified(tracks: Buffer, layer: number, width: number, cache: Edges, count: number) {
  const edges: Edges = new Map();
  for (let p = 0; p < tracks.length;) {
    if (p+5 > tracks.length || tracks[p] !== 4) return false;
    const n = tracks.readUInt32LE(p+1), b = p+5;
    if (n < 33 || b+n > tracks.length) return false;
    p = b+n;
    if (tracks[b] !== layer || tracks.readInt16LE(b+5) !== -2) continue;
    if (tracks[b+2] === 2 || tracks.readInt16LE(b+3) !== -1 || tracks.readInt32LE(b+29) !== width) return false;
    const a = String([tracks.readInt32LE(b+13),tracks.readInt32LE(b+17)]);
    const z = String([tracks.readInt32LE(b+21),tracks.readInt32LE(b+25)]);
    if (a === z || edges.has(edge(a,z))) return false;
    edges.set(edge(a,z), [a,z]);
  }
  if (count !== edges.size) return false;
  for (const key of cache.keys()) if (!edges.delete(key)) return false;
  return oneCycle(edges);
}

/** 先校验解析轮廓、缓存拓扑和层退让距离，再原子替换正式走线。 */
export function importPlanePullback(board: AltiumBoard, props: PropMap, gridNm: number,
  tracks: Buffer, shapes: Buffer, regions: Buffer) {
  const origin = altiumOriginQuant(props, board.sheet.xMm, board.sheet.yMm, gridNm);
  if (!origin || !board.segs.some(s => s.polyIndex === 65534) || !shapes.length || !regions.length) return;
  const source = cutouts(shapes,true), old = cutouts(regions,false);
  if (!source?.length || source.length !== old?.length) return;
  const cache: Edges = new Map(), paths: Point[][] = [];
  let circular = false;
  for (const [i, {ring,error}] of source.entries()) {
    const saved = old[i]!, edges: Edges = new Map();
    if (error !== saved.error) return;
    for (const [j,p] of saved.cache.entries()) {
      const a = String(p), b = String(saved.cache[(j+1)%saved.cache.length]);
      if (a === b) continue;
      const key = edge(a,b);
      if (cache.has(key)) return;
      cache.set(key,[a,b]);
      edges.set(key,[a,b]);
    }
    if (!oneCycle(edges)) return;
    if (ring.every(v => v.kind === 1 && v.cx === ring[0]!.cx && v.cy === ring[0]!.cy && v.r === ring[0]!.r)) {
      if (!wholeCircle(ring,edges)) return;
      circular = true;
    }
    const expanded = expandPullback(ring,error);
    if (!expanded) return;
    paths.push(expanded);
  }
  if (!circular) return;
  const outline: Vertex[] = [];
  for (let i = 0; props.has("VX"+i); i++) {
    const field = (k: string) => parseLenAu(props.get(k+i) ?? "");
    if (!props.has("VY"+i) || !props.has("KIND"+i)) return;
    outline.push({ p:[field("VX"),field("VY")], kind:Number(props.get("KIND"+i)), cx:field("CX"),
      cy:field("CY"), r:field("R"), sa:Number(props.get("SA"+i)), ea:Number(props.get("EA"+i)) });
  }
  const outer = expandPullback(outline,parseLenAu(props.get("ARCRESOLUTION") ?? ""));
  if (!outer) return;
  paths.push(outer);
  for (const [index,cu] of board.stack.copper.entries()) {
    const layer = cu.altiumIndex;
    if (!cu.isPlane || layer < 39 || layer > 54) continue;
    const pb = parseLenAu(props.get("PLANE"+(layer-38)+"PULLBACK") ?? "");
    const owns = (s: AltiumSeg) => s.layerIndex === index && s.polyIndex === 65534;
    const prev = board.segs.filter(owns);
    if (!prev.length || pb <= 0 || prev.some(s => s.keepout || s.netName || s.solderMaskExpMode) ||
        !certified(tracks,layer,2*pb,cache,prev.length)) continue;
    const next: AltiumSeg[] = [];
    for (const ring of paths) {
      const pts = ring.map(([x,y]) => [auToMmFromOrigin(x,origin.xAu,origin.xMm,gridNm),
        auToMmFromOrigin(y,origin.yAu,origin.yMm,gridNm)] as Point);
      for (const [i,[x1Mm,y1Mm]] of pts.entries()) {
        const [x2Mm,y2Mm] = pts[(i+1)%pts.length]!;
        if (x1Mm !== x2Mm || y1Mm !== y2Mm) next.push({...prev[0]!,x1Mm,y1Mm,x2Mm,y2Mm});
      }
    }
    if (next.length) board.segs = board.segs.filter(s => !owns(s)).concat(next);
  }
}
