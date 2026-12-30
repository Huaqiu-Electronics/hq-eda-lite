/** Native16 无 Photoplot Outline 时，用闭合 BOARD OUTLINE 的描边范围加头部等距边距构造暗底。 */
import { i32, readArcTriple, u32 } from "./buf.js";
import { kArcSize, kShapeFirstOff16, kShapeFirstOff17, kShapeSize } from "./scanLimits.js";
import { emptyPt, type AllegroBoard, type AllegroPt } from "./types.js";

const kOutlineShape = 0xfd010028;
const kOutlineLine = 0xfd010014;
const kMarginX = 0x684;
const kMarginY = 0x688;
const kArcCw = 0x40000001;

function isLine(head: number): boolean {
  return head >= 0x15 && head <= 0x17;
}

function isArc(head: number): boolean {
  return head === 1 || head === kArcCw;
}

/** 有向圆弧上的轴向极值进入包围盒；端点已由调用方计入。 */
function absorbArc(
  data: Buffer, at: number, head: number,
  x: number, y: number, u: number, v: number,
  box: { left: number; bottom: number; right: number; top: number },
): boolean {
  const arc = readArcTriple(data, at + 40);
  if (!arc) return false;
  const dist = (px: number, py: number) => Math.hypot(px - arc.x, py - arc.y);
  const tol = Math.max(1, arc.r * 1e-6);
  if (Math.abs(dist(x, y) - arc.r) > tol || Math.abs(dist(u, v) - arc.r) > tol) return false;
  const a0 = Math.atan2(y - arc.y, x - arc.x);
  const a1 = Math.atan2(v - arc.y, u - arc.x);
  const norm = (t: number) => {
    t %= 2 * Math.PI;
    return t < 0 ? t + 2 * Math.PI : t;
  };
  const cw = head === kArcCw;
  const span = cw ? norm(a0 - a1) : norm(a1 - a0);
  const onSweep = (px: number, py: number) => {
    const ap = Math.atan2(py - arc.y, px - arc.x);
    return (cw ? norm(a0 - ap) : norm(ap - a0)) <= span + 1e-12;
  };
  for (const [dx, dy] of [[arc.r, 0], [0, arc.r], [-arc.r, 0], [0, -arc.r]] as const) {
    const px = arc.x + dx, py = arc.y + dy;
    if (!onSweep(px, py)) continue;
    box.left = Math.min(box.left, px);
    box.bottom = Math.min(box.bottom, py);
    box.right = Math.max(box.right, px);
    box.top = Math.max(box.top, py);
  }
  return true;
}

type Box = { left: number; bottom: number; right: number; top: number };

function absorb(box: Box, x: number, y: number): void {
  box.left = Math.min(box.left, x);
  box.bottom = Math.min(box.bottom, y);
  box.right = Math.max(box.right, x);
  box.top = Math.max(box.top, y);
}

/** 沿一条轮廓段链累计含半线宽的范围；返回该链是否首尾闭合。 */
function walkChain(
  data: Buffer, owner: number, first: number, segs: Map<number, number>, box: Box, shift = 0,
): { closed: boolean; count: number } | undefined {
  let key = first;
  if (!key || key === owner) return;
  const seen = new Set<number>();
  let endX: number | undefined, endY: number | undefined;
  while (key !== owner) {
    const at = segs.get(key);
    if (!key || at === undefined || seen.has(key)) return;
    seen.add(key);
    const head = u32(data, at);
    const base = at + shift;
    const width = i32(data, base + 20);
    const x = i32(data, base + 24), y = i32(data, base + 28);
    const u = i32(data, base + 32), v = i32(data, base + 36);
    if (width < 0 || (endX !== undefined && (x !== endX || y !== endY))) return;
    if (x === u && y === v) return;
    const seg: Box = { left: Math.min(x, u), bottom: Math.min(y, v), right: Math.max(x, u), top: Math.max(y, v) };
    if (isArc(head) && !absorbArc(data, base, head, x, y, u, v, seg)) return;
    const half = width / 2;
    absorb(box, seg.left - half, seg.bottom - half);
    absorb(box, seg.right + half, seg.top + half);
    endX = u;
    endY = v;
    key = u32(data, at + 8);
  }
  if (seen.size !== segs.size) return;
  const begin = segs.get(first)!;
  return { closed: endX === i32(data, begin + shift + 24) && endY === i32(data, begin + shift + 28), count: seen.size };
}

export function drawingExtents16(
  data: Buffer, start: number,
  board: Pick<AllegroBoard, "units" | "photoplotOutline" | "plotNegByLayer" | "fpDefKeys">
    & Partial<Pick<AllegroBoard, "comps">>,
): AllegroPt[] | undefined {
  if (board.photoplotOutline?.length || !board.plotNegByLayer.some(Boolean) || data.length < 0x68c) return;
  const shapes: number[] = [];
  const root = u32(data, 0x5c);
  const placed = new Set((board.comps ?? []).map((c) => c.key));
  const lines: number[] = [];
  const rootLines = new Map<number, number>();
  for (let at = start; at + kShapeSize <= data.length; at += 4) {
    const head = u32(data, at);
    if ((head & 255) === 0x14 && root && u32(data, at + 12) === root) {
      const key = u32(data, at + 4);
      rootLines.set(key, rootLines.has(key) ? -1 : at);
    }
    if (head !== kOutlineShape && head !== kOutlineLine) continue;
    const owner = u32(data, at + 12);
    if (board.fpDefKeys.has(owner)) continue;
    if (head === kOutlineShape) shapes.push(at);
    else if ((root && owner === root) || placed.has(owner)) lines.push(at);
  }
  const chains = shapes.length ? shapes : lines;
  if (!chains.length) return;
  if (!shapes.length) {
    // 板级轮廓 LINE 必须全部挂在头部 LINE 链上。
    const reached = new Set<number>();
    let key = u32(data, 0x60);
    while (key !== root) {
      const at = rootLines.get(key);
      if (!key || at === undefined || at < 0 || reached.has(key)) return;
      reached.add(key);
      key = u32(data, at + 8);
    }
    const own = lines.filter((at) => u32(data, at + 12) === root);
    if (!own.length || own.some((at) => !reached.has(u32(data, at + 4)))) return;
  }
  const groups = new Map<number, Map<number, number>>();
  for (const at of chains) {
    const owner = u32(data, at + 4);
    if (!owner || groups.has(owner)) return;
    groups.set(owner, new Map());
  }
  for (let at = start; at + 40 <= data.length; at += 4) {
    const head = u32(data, at);
    if (!isLine(head) && !isArc(head)) continue;
    const segs = groups.get(u32(data, at + 12));
    if (!segs || (isArc(head) && at + kArcSize > data.length)) continue;
    const key = u32(data, at + 4);
    if (!key || segs.has(key)) return;
    segs.set(key, at);
  }
  const box: Box = { left: Infinity, bottom: Infinity, right: -Infinity, top: -Infinity };
  for (const at of chains) {
    const owner = u32(data, at + 4);
    const first = u32(data, at + (shapes.length ? kShapeFirstOff16 : 20));
    const walked = walkChain(data, owner, first, groups.get(owner)!, box);
    if (!walked) return;
    if (shapes.length) {
      if (!walked.closed || walked.count < 3) return;
    } else if (u32(data, at + 12) === root && !walked.closed) return;
  }
  return frame(data, box, board.units);
}

function frame(data: Buffer, box: Box, units: AllegroBoard["units"]): AllegroPt[] | undefined {
  if (!Number.isFinite(box.left) || box.left === box.right || box.bottom === box.top) return;
  const mx = i32(data, kMarginX), my = i32(data, kMarginY);
  if (mx !== my || mx < 0) return;
  const point = (x: number, y: number) => ({
    ...emptyPt(), xMm: units.rawToMm(x), yMm: units.rawToMm(y),
  });
  return [
    point(box.left - mx, box.bottom - my),
    point(box.right + mx, box.bottom - my),
    point(box.right + mx, box.top + my),
    point(box.left - mx, box.top + my),
    point(box.left - mx, box.bottom - my),
  ];
}

/** 17.2 无 Photoplot Outline 时，沿头部 +0x74 图形链取 OUTLINE / DESIGN_OUTLINE SHAPE 构造暗底。 */
export function drawingExtents17(
  data: Buffer, start: number,
  board: Pick<AllegroBoard, "units" | "photoplotOutline" | "plotNegByLayer" | "fpDefKeys">,
): AllegroPt[] | undefined {
  if (board.photoplotOutline?.length || !board.plotNegByLayer.some(Boolean) || data.length < 0x68c) return;
  const root = u32(data, 0x74);
  if (!root) return;
  const members = new Map<number, number>();
  for (let at = start; at + kShapeSize <= data.length; at += 4) {
    const head = u32(data, at);
    if (head === 0xfd070028 || head === 0xfd070024) return;
    const kind = head & 255;
    if ((kind !== 0x28 && kind !== 0x24 && kind !== 0x0e) || u32(data, at + 12) !== root) continue;
    const key = u32(data, at + 4);
    members.set(key, members.has(key) ? -1 : at);
  }
  const groups = new Map<number, Map<number, number>>();
  const shapes: number[] = [];
  const rects: number[] = [];
  const seen = new Set<number>();
  for (let key = u32(data, 0x78); key !== root; key = u32(data, members.get(key)! + 8)) {
    const at = members.get(key);
    if (!key || at === undefined || at < 0 || seen.has(key)) return;
    seen.add(key);
    const head = u32(data, at);
    if (head === kOutlineShape || head === 0xea010028) {
      shapes.push(at);
      groups.set(key, new Map());
    } else if (head === 0xfd010024 || head === 0xea010024) {
      // 17.2 板框可以是 RECT。对角点在 +24，相对 Native16 整体后移一字。
      rects.push(at);
    } else if ((head >>> 16) === 0xfd01 || (head >>> 16) === 0xea01) return;
  }
  if (!shapes.length && !rects.length) {
    // 图形链可以只挂非板框矩形。此时只接受板级唯一闭合 OUTLINE / DESIGN_OUTLINE。
    const fallback: number[] = [];
    for (let at = start; at + kShapeSize <= data.length; at += 4) {
      const head = u32(data, at);
      if (head !== kOutlineShape && head !== 0xea010028) continue;
      if (board.fpDefKeys.has(u32(data, at + 12))) continue;
      fallback.push(at);
    }
    if (fallback.length !== 1) return;
    shapes.push(fallback[0]!);
    groups.set(u32(data, fallback[0]! + 4), new Map());
  }
  for (let at = start; at + 44 <= data.length; at += 4) {
    const head = u32(data, at);
    if (!isLine(head) && !isArc(head)) continue;
    const segs = groups.get(u32(data, at + 12));
    if (!segs || (isArc(head) && at + kArcSize + 4 > data.length)) continue;
    const key = u32(data, at + 4);
    if (!key || segs.has(key)) return;
    segs.set(key, at);
  }
  const box: Box = { left: Infinity, bottom: Infinity, right: -Infinity, top: -Infinity };
  for (const at of shapes) {
    const owner = u32(data, at + 4);
    const walked = walkChain(data, owner, u32(data, at + kShapeFirstOff17), groups.get(owner)!, box, 4);
    if (!walked?.closed || walked.count < 3) return;
  }
  for (const at of rects) {
    if (at + 40 > data.length) return;
    const x = i32(data, at + 24), y = i32(data, at + 28);
    const u = i32(data, at + 32), v = i32(data, at + 36);
    if (x === u || y === v) return;
    absorb(box, x, y);
    absorb(box, u, v);
  }
  return frame(data, box, board.units);
}
