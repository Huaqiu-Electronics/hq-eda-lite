/**
 * 同步调用 Clipper2（与 KiCad SHAPE_POLY_SET::Inflate 同一套 ROUND 离散）。
 * convert/scan 保持同步；WASM 初始化放在 worker，主线程 Atomics.wait。
 */
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

export type Pt2 = { x: number; y: number };

const HEADER = 8;
const MAX_COORDS = 1 << 23;
const KICAD_IU_PER_MM = 1e6;
/** BOARD_DESIGN_SETTINGS 缺省 m_MaxError，对应 ARC_HIGH_DEF。 */
export const KICAD_ARC_HIGH_DEF_IU = 5000;

type SyncState = {
  worker: Worker;
  i32: Int32Array;
  coords: Int32Array;
};

let state: SyncState | undefined;

function kiRound(x: number): number {
  return x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
}

/** 去掉闭合重复尾点，与 KiCad SHAPE_LINE_CHAIN 闭合环一致。 */
function stripClose(ring: Pt2[]): Pt2[] {
  if (ring.length < 2) return ring;
  const a = ring[0]!;
  const b = ring[ring.length - 1]!;
  if (a.x === b.x && a.y === b.y) return ring.slice(0, -1);
  return ring;
}

/**
 * KiCad SHAPE_LINE_CHAIN::Area(false)：闭合环，逆时针为正。
 * convertToClipper2(outline) 要求 Area>=0，否则 Reverse 后再 Inflate。
 */
function kicadChainArea(ring: Pt2[]): number {
  const n = ring.length;
  if (n < 3) return 0;
  let area = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    area += (ring[j]!.x + ring[i]!.x) * (ring[j]!.y - ring[i]!.y);
  }
  return -area * 0.5;
}

/** 对齐 KiCad inflate 前的 outline 绕向；ROUND 角点采样依赖路径方向。 */
function orientKicadOutline(ring: Pt2[]): Pt2[] {
  const open = stripClose(ring);
  if (open.length < 3) return open;
  return kicadChainArea(open) < 0 ? open.slice().reverse() : open;
}

function workerFile(): string {
  const here = __dirname;
  const candidates = [
    path.join(here, "kicadClipperWorker.js"),
    path.join(here, "../../../src/kicad/kicadClipperWorker.js"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("kicad.clipper_worker_missing");
}

function ensure(): SyncState {
  if (state) return state;
  const sab = new SharedArrayBuffer(HEADER * 4 + MAX_COORDS * 4);
  const i32 = new Int32Array(sab);
  const coords = new Int32Array(sab, HEADER * 4, MAX_COORDS);
  const worker = new Worker(workerFile(), {
    workerData: { sab, maxCoords: MAX_COORDS },
  });
  worker.unref();
  // worker 初始化失败时 status 仍为 0，避免主线程永久阻塞。
  const t0 = Date.now();
  while (Atomics.load(i32, 1) === 0) {
    Atomics.wait(i32, 1, 0, 50);
    if (Date.now() - t0 > 15000) {
      throw new Error("kicad.clipper_wasm_timeout");
    }
  }
  if (Atomics.load(i32, 6) !== 0) {
    throw new Error("kicad.clipper_wasm_init_failed");
  }
  state = { worker, i32, coords };
  return state;
}

/**
 * 对齐 KiCad EDA_SHAPE POLY + width：Inflate(width/2, ROUND_ALL_CORNERS, maxError)。
 * 输入/输出均为焊盘局部 mm；内部走 IU 整数，与 pcbnew 顶点一致。
 */
export function kicadInflateRoundMm(
  ring: Pt2[],
  amountMm: number,
  maxErrorIu = KICAD_ARC_HIGH_DEF_IU,
): Pt2[] {
  if (ring.length < 3 || !(Math.abs(amountMm) > 1e-12)) return ring;
  const oriented = orientKicadOutline(ring);
  if (oriented.length < 3) return ring;
  const s = ensure();
  const n = oriented.length;
  if (n * 2 > MAX_COORDS) throw new Error("kicad.clipper_ring_too_large");
  for (let i = 0; i < n; i++) {
    s.coords[i * 2] = kiRound(oriented[i]!.x * KICAD_IU_PER_MM);
    s.coords[i * 2 + 1] = kiRound(oriented[i]!.y * KICAD_IU_PER_MM);
  }
  const amountIu = kiRound(amountMm * KICAD_IU_PER_MM);
  Atomics.store(s.i32, 2, n);
  Atomics.store(s.i32, 4, amountIu);
  Atomics.store(s.i32, 5, Math.max(1, maxErrorIu | 0));
  Atomics.store(s.i32, 6, 0);
  Atomics.store(s.i32, 1, 1);
  Atomics.store(s.i32, 0, 1);
  Atomics.notify(s.i32, 0);
  while (Atomics.load(s.i32, 1) !== 2) {
    Atomics.wait(s.i32, 1, 1);
  }
  if (Atomics.load(s.i32, 6) !== 0) {
    throw new Error("kicad.clipper_inflate_failed");
  }
  const nOut = Atomics.load(s.i32, 3);
  const out: Pt2[] = [];
  for (let i = 0; i < nOut; i++) {
    out.push({
      x: s.coords[i * 2]! / KICAD_IU_PER_MM,
      y: s.coords[i * 2 + 1]! / KICAD_IU_PER_MM,
    });
  }
  return out.length >= 3 ? out : ring;
}

/**
 * KiCad SHAPE_POLY_SET::Inflate(ROUND_ALL_CORNERS) 的多路径版：外环 KiCad 正向、孔反向，
 * 返回 Clipper2 输出的全部闭合路径（外环 Area>0，孔 Area<0），不做任何形状启发式。
 */
export function kicadInflatePathsRoundMm(
  polys: { outer: Pt2[]; holes: Pt2[][] }[],
  amountMm: number,
  maxErrorIu = KICAD_ARC_HIGH_DEF_IU,
  mode: "plain" | "linkedHoles" = "plain",
): Pt2[][] {
  return processPaths(polys, amountMm, maxErrorIu, mode);
}

/** 对单个源 polygon 及其孔按非零绕数成面，不做偏移，不跨 zone 合并。 */
export function kicadUnionMm(outer: Pt2[], holes: Pt2[][]): Pt2[][] {
  return processPaths([{ outer, holes }], 0, 0, "union").flatMap(splitContacts);
}

/** 与 V5 相同，布尔输出中同向环接触于同一整数顶点时分别建轮廓。 */
function splitContacts(ring: Pt2[]): Pt2[][] {
  const path: Pt2[] = [];
  const loops: Pt2[][] = [];
  const positions = new Map<string, number>();
  const key = (p: Pt2) => p.x + "," + p.y;
  for (const point of [...ring, ring[0]]) {
    const first = positions.get(key(point));
    if (first !== undefined) {
      const loop = path.splice(first);
      for (const p of loop) positions.delete(key(p));
      loops.push(loop);
    }
    positions.set(key(point), path.length);
    path.push(point);
  }
  if (loops.length < 2) return [ring];
  const area = (points: Pt2[]) => {
    const iu = (v: number) => BigInt(kiRound(v * KICAD_IU_PER_MM));
    return points.reduce((sum, p, i) => {
      const q = points[(i + 1) % points.length];
      return sum + iu(p.x) * iu(q.y) - iu(p.y) * iu(q.x);
    }, 0n);
  };
  const original = area(ring);
  return loops.every(loop => area(loop) * original > 0n) ? loops : [ring];
}

/** 在板坐标系中统一各岛的非零绕向，保留共线顶点供后续整数切孔确定起点。 */
export function kicadSimplifyMm(polys: { outer: Pt2[]; holes: Pt2[][] }[]): Pt2[][] {
  return processPaths(polys, 0, 0, "pad");
}

/** 矩形锚区与实心原语使用同向的整数路径，不加描边。 */
export function padUnionMm(rings: Pt2[][], holesByOuter = new Map<Pt2[], Pt2[][]>()): Pt2[][] {
  // 按原语保留内孔绕向。所有环一次求并，避免把穿过孔的其他实心笔画扣掉。
  const paths = processPaths(rings.map(outer => ({ outer, holes: holesByOuter.get(outer) ?? [] })), 0, 0, "pad");
  // 对应 V5 的 PreserveCollinear(false)。仅删除严格位于同一直线段内的中间点。
  const iu = (v: number) => BigInt(kiRound(v * KICAD_IU_PER_MM));
  return paths.map(path => path.filter((b, i) => {
    const a = path[(i + path.length - 1) % path.length];
    const c = path[(i + 1) % path.length];
    const ux = iu(b.x) - iu(a.x), uy = iu(b.y) - iu(a.y);
    const vx = iu(c.x) - iu(b.x), vy = iu(c.y) - iu(b.y);
    return ux * vy !== uy * vx || ux * vx + uy * vy <= 0n;
  }));
}

function processPaths(
  polys: { outer: Pt2[]; holes: Pt2[][] }[],
  amountMm: number,
  maxErrorIu: number,
  mode: "plain" | "linkedHoles" | "union" | "pad",
): Pt2[][] {
  const rings: Pt2[][] = [];
  for (const poly of polys) {
    const outer = orientKicadOutline(poly.outer);
    if (outer.length < 3) continue;
    rings.push(outer);
    for (const hole of poly.holes) {
      const h = stripClose(hole);
      if (h.length < 3) continue;
      rings.push(kicadChainArea(h) > 0 ? h.slice().reverse() : h.slice());
    }
  }
  if (!rings.length) return [];
  const s = ensure();
  let total = rings.length;
  for (const r of rings) total += r.length * 2;
  if (total > MAX_COORDS) throw new Error("kicad.clipper_ring_too_large");
  let off = rings.length;
  rings.forEach((r, k) => {
    s.coords[k] = r.length;
    for (const p of r) {
      const x = kiRound(p.x * KICAD_IU_PER_MM);
      const y = kiRound(p.y * KICAD_IU_PER_MM);
      if (x !== (x | 0) || y !== (y | 0)) throw new Error("kicad.clipper_iu_overflow");
      s.coords[off++] = x;
      s.coords[off++] = y;
    }
  });
  Atomics.store(s.i32, 2, rings.length);
  Atomics.store(s.i32, 4, kiRound(amountMm * KICAD_IU_PER_MM));
  Atomics.store(s.i32, 5, Math.max(1, maxErrorIu | 0));
  Atomics.store(s.i32, 6, 0);
  Atomics.store(s.i32, 1, 1);
  // 旧版带桥填充在外扩前后都需成面，普通焊盘仍直接外扩。
  Atomics.store(s.i32, 0, mode === "pad" ? 6 : mode === "union" ? 5 : mode === "linkedHoles" ? 4 : 3);
  Atomics.notify(s.i32, 0);
  while (Atomics.load(s.i32, 1) !== 2) {
    Atomics.wait(s.i32, 1, 1);
  }
  if (Atomics.load(s.i32, 6) !== 0) {
    throw new Error(mode === "union" || mode === "pad" ? "kicad.clipper_union_failed" : "kicad.clipper_inflate_failed");
  }
  const nOut = Atomics.load(s.i32, 3);
  const out: Pt2[][] = [];
  let p = nOut;
  for (let k = 0; k < nOut; k++) {
    const n = s.coords[k]!;
    const ring: Pt2[] = [];
    for (let i = 0; i < n; i++) {
      ring.push({ x: s.coords[p]! / KICAD_IU_PER_MM, y: s.coords[p + 1]! / KICAD_IU_PER_MM });
      p += 2;
    }
    out.push(ring);
  }
  return out;
}
