/**
 * KiCad ≥6 读取 legacy(v5) 铜区缓存的等价转换（pcb_io_kicad_sexpr_parser.cpp parseZONE）：
 * zone 含 filled_polygon、不是 rule area、且没有 `(filled_areas_thickness no)` 时，
 * 缓存按旧「描边填充」策略保存（实际铜 = 多边形 + min_thickness 描边），读入即
 * `InflateWithLinkedHoles(min_thickness/2, ROUND_ALL_CORNERS, ARC_HIGH_DEF/2)`。
 * 对 Mask/Paste/Silk 层缓存同样生效（PlotFilledAreas 绘制时按描边填充还原；0242 Mask 98→0.2）。
 * 这是文件显式标记驱动的确定转换：不重新铺铜，也不依赖层名/形状/密度判断。
 */
import type { KicadPt, KicadZoneFill } from "./types";
import { decodeFillRings, assembleRingsMm, type FillRingIsland } from "./fillRings";
import { mmToStore } from "./layers";
import { fractureIsland, type IPt } from "./fractureRing";
import { KICAD_ARC_HIGH_DEF_IU, kicadInflatePathsRoundMm, type Pt2 } from "./kicadClipperSync";

/** KiCad parseZONE 只对早于 20250210 的格式启用描边填充兼容读取。 */
export const LEGACY_STROKED_FILL_MAX_VERSION = 20250210 - 1;

const toPt2 = (p: KicadPt): Pt2 => ({ x: p.xMm, y: p.yMm });
const toKicadPt = (p: Pt2): KicadPt => ({ xMm: p.x, yMm: p.y });

/** KiCad TestSegmentHit(…, 0) 先检查包围盒，再检查取整后的 IU² 距离。 */
function hit(a: IPt, b: IPt, p: IPt): boolean {
  if (p.x < Math.min(a.x, b.x) || p.x > Math.max(a.x, b.x)
      || p.y < Math.min(a.y, b.y) || p.y > Math.max(a.y, b.y)) return false;
  if (a.x === b.x || a.y === b.y) return true;
  if ((p.x === a.x && p.y === a.y) || (p.x === b.x && p.y === b.y)) return true;

  // 与 V5 一致，超出 KiCad 32 位向量范围的边保持原状。
  if (Math.abs(b.x - a.x) > 0x7fffffff || Math.abs(b.y - a.y) > 0x7fffffff) return false;
  // 与 SEG::SquaredDistance 一致，先算整数点积，最后才以 double 求投影。
  const dx = BigInt(b.x - a.x), dy = BigInt(b.y - a.y);
  const px = BigInt(p.x - a.x), py = BigInt(p.y - a.y);
  const dot = Number(px * dx + py * dy);
  const norm = Number(dx * dx + dy * dy);
  return Math.round(Number(px * px + py * py) - dot * dot / norm) <= 0;
}

/** 对齐 unfractureSingle。简化仅作用于旧版描边填充的闭合直线链。 */
export function simplifyLegacyChain(points: KicadPt[]): KicadPt[] {
  if (points.length < 3 || points.some(p => p.isArc)) return points;
  const path = points.map(p => ({ x: mmToStore(p.xMm), y: mmToStore(p.yMm) }));
  if (path[0].x === path.at(-1)!.x && path[0].y === path.at(-1)!.y) path.pop();
  const n = path.length, result: KicadPt[] = [];
  for (let start = 0; start < n;) {
    result.push(points[start]);
    let end = start + 2;
    // 每次延长候选边都检查全部中间点，闭合边也可跨过首点。
    while (end < start + n) {
      let mid = start + 1;
      while (mid < end && hit(path[start], path[end % n], path[mid % n])) mid++;
      if (mid !== end) break;
      end++;
    }
    start = end - 1;
  }
  return result;
}

/** 返回转换后的 fills；不需转换或无铜层缓存时原样返回。 */
export function inflateLegacyZoneFills(
  fills: KicadZoneFill[],
  zoneLayer: string,
  minThicknessMm: number,
): KicadZoneFill[] {
  // parseZONE 先把线宽换为整数 IU，再用整数除法取半宽。
  const radiusIu = Math.trunc(Math.round(minThicknessMm * 1e6) / 2);
  if (!(radiusIu > 0)) return fills;
  const byLayer = new Map<string, FillRingIsland[]>();
  const keep: KicadZoneFill[] = [];
  const order: string[] = [];
  for (const fill of fills) {
    // 旧缓存的孔以零宽桥相连；与 KiCad Unfracture 同样先还原为外环+孔。
    const chain = simplifyLegacyChain(fill.pts);
    if (chain.length < 3) continue;
    const islands = decodeFillRings(chain) ?? [{ outer: chain, holes: [] }];
    if (!byLayer.has(fill.layer)) {
      byLayer.set(fill.layer, []);
      order.push(fill.layer);
    }
    byLayer.get(fill.layer)!.push(...islands);
  }
  if (!byLayer.size) return fills;
  const out: KicadZoneFill[] = [...keep];
  for (const layer of order) {
    const polys = byLayer.get(layer)!.map((i) => ({
      outer: i.outer.map(toPt2),
      holes: i.holes.map((h) => h.map(toPt2)),
    }));
    const paths = kicadInflatePathsRoundMm(polys, radiusIu / 1e6, KICAD_ARC_HIGH_DEF_IU / 2, "linkedHoles");
    const islands = assembleRingsMm(paths.map((p) => p.map(toKicadPt)));
    if (!islands) throw new Error("KiCad legacy zone fill inflate: ring nesting failed on " + layer);
    for (const isl of islands) {
      if (!isl.holes.length) {
        out.push({ layer, pts: isl.outer });
        continue;
      }
      // 孔以零宽往返桥并入外环（Fracture），保持单环 ACTUAL，与 KiCad 绘图及 V5 一致。
      const iu = (r: KicadPt[]): IPt[] => r.map((p) => ({ x: Math.round(p.xMm * 1e6), y: Math.round(p.yMm * 1e6) }));
      // 孔绕向须与外环相反，桥接后才能被精确往返解码。
      const area = (r: IPt[]) => r.reduce((a, p, i) => a + p.x * r[(i + 1) % r.length].y - r[(i + 1) % r.length].x * p.y, 0);
      const outerIu = iu(isl.outer);
      const sign = Math.sign(area(outerIu));
      const holesIu = isl.holes.map(iu).map((h) => (Math.sign(area(h)) === sign ? h.slice().reverse() : h));
      const ring = fractureIsland(outerIu, holesIu);
      // 无法证明可桥接时保持原缓存不变，不给出部分转换结果。
      if (!ring) return fills;
      out.push({ layer, pts: ring.map((p) => ({ xMm: p.x / 1e6, yMm: p.y / 1e6 })) });
    }
  }
  return out;
}
