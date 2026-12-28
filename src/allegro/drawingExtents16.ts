/** Native16 无 Photoplot Outline 时，用唯一 BOARD OUTLINE SHAPE 包围盒加头部等距边距构造暗底。 */
import { i32, readArcTriple, u32 } from "./buf.js";
import { kArcSize, kShapeFirstOff16, kShapeSize } from "./scanLimits.js";
import { emptyPt, type AllegroBoard, type AllegroPt } from "./types.js";

const kOutlineShape = 0xfd010028;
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

export function drawingExtents16(
  data: Buffer, start: number,
  board: Pick<AllegroBoard, "units" | "photoplotOutline" | "plotNegByLayer" | "fpDefKeys">,
): AllegroPt[] | undefined {
  if (board.photoplotOutline?.length || !board.plotNegByLayer.some(Boolean) || data.length < 0x68c) return;
  let shape = -1;
  for (let at = start; at + kShapeSize <= data.length; at += 4) {
    if (u32(data, at) !== kOutlineShape) continue;
    const owner = u32(data, at + 12);
    if (board.fpDefKeys.has(owner)) continue;
    if (shape >= 0) return;
    shape = at;
  }
  if (shape < 0) return;
  const owner = u32(data, shape + 4);
  if (!owner) return;
  const segs = new Map<number, number>();
  for (let at = start; at + 40 <= data.length; at += 4) {
    const head = u32(data, at);
    if ((!isLine(head) && !isArc(head)) || u32(data, at + 12) !== owner) continue;
    if (isArc(head) && at + kArcSize > data.length) continue;
    const key = u32(data, at + 4);
    if (!key || segs.has(key)) return;
    segs.set(key, at);
  }
  let key = u32(data, shape + kShapeFirstOff16);
  if (!key || key === owner) return;
  const seen = new Set<number>();
  const box = { left: Infinity, bottom: Infinity, right: -Infinity, top: -Infinity };
  let endX: number | undefined, endY: number | undefined;
  while (key !== owner) {
    const at = segs.get(key);
    if (!key || at === undefined || seen.has(key)) return;
    seen.add(key);
    const head = u32(data, at);
    const x = i32(data, at + 24), y = i32(data, at + 28);
    const u = i32(data, at + 32), v = i32(data, at + 36);
    if (endX !== undefined && (x !== endX || y !== endY)) return;
    if (x === u && y === v) return;
    box.left = Math.min(box.left, x, u);
    box.bottom = Math.min(box.bottom, y, v);
    box.right = Math.max(box.right, x, u);
    box.top = Math.max(box.top, y, v);
    if (isArc(head) && !absorbArc(data, at, head, x, y, u, v, box)) return;
    endX = u;
    endY = v;
    key = u32(data, at + 8);
  }
  if (seen.size !== segs.size || seen.size < 3 || !Number.isFinite(box.left)) return;
  const first = segs.get(u32(data, shape + kShapeFirstOff16));
  if (first === undefined || endX !== i32(data, first + 24) || endY !== i32(data, first + 28)) return;
  if (box.left === box.right || box.bottom === box.top) return;
  const mx = i32(data, kMarginX), my = i32(data, kMarginY);
  if (mx !== my || mx < 0) return;
  const point = (x: number, y: number) => ({
    ...emptyPt(), xMm: board.units.rawToMm(x), yMm: board.units.rawToMm(y),
  });
  return [
    point(box.left - mx, box.bottom - my),
    point(box.right + mx, box.bottom - my),
    point(box.right + mx, box.top + my),
    point(box.left - mx, box.top + my),
    point(box.left - mx, box.bottom - my),
  ];
}
