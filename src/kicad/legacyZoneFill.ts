/**
 * KiCad ≥6 读取 legacy(v5) 铜区缓存的等价转换（pcb_io_kicad_sexpr_parser.cpp parseZONE）：
 * zone 含 filled_polygon、不是 rule area、且没有 `(filled_areas_thickness no)` 时，
 * 缓存按旧「描边填充」策略保存（实际铜 = 多边形 + min_thickness 描边），读入即
 * `InflateWithLinkedHoles(min_thickness/2, ROUND_ALL_CORNERS, ARC_HIGH_DEF/2)`。
 * 这是文件显式标记驱动的确定转换：不重新铺铜，也不依赖层名/形状/密度判断。
 */
import type { KicadPt, KicadZoneFill } from "./types";
import { decodeFillRings, assembleRingsMm, type FillRingIsland } from "./fillRings";
import { fractureIsland, type IPt } from "./fractureRing";
import { KICAD_ARC_HIGH_DEF_IU, kicadInflatePathsRoundMm, type Pt2 } from "./kicadClipperSync";

/** 缺 `filled_areas_thickness` 即视为旧描边填充的最高文件格式（KiCad 9 写出端仍写 token）。 */
export const LEGACY_STROKED_FILL_MAX_VERSION = 20241229;

const isCopper = (layer: string) => /(^|[.])Cu$/i.test(layer);
const toPt2 = (p: KicadPt): Pt2 => ({ x: p.xMm, y: p.yMm });
const toKicadPt = (p: Pt2): KicadPt => ({ xMm: p.x, yMm: p.y });

/** 返回转换后的 fills；不需转换或无铜层缓存时原样返回。 */
export function inflateLegacyZoneFills(
  fills: KicadZoneFill[],
  zoneLayer: string,
  minThicknessMm: number,
): KicadZoneFill[] {
  if (!(minThicknessMm > 0)) return fills;
  const byLayer = new Map<string, FillRingIsland[]>();
  const keep: KicadZoneFill[] = [];
  const order: string[] = [];
  for (const fill of fills) {
    const layer = fill.layer || zoneLayer;
    if (!isCopper(layer)) {
      keep.push(fill);
      continue;
    }
    // 旧缓存的孔以零宽桥相连；与 KiCad Unfracture 同样先还原为外环+孔。
    const islands = decodeFillRings(fill.pts) ?? [{ outer: fill.pts, holes: [] }];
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
    const paths = kicadInflatePathsRoundMm(polys, minThicknessMm / 2, KICAD_ARC_HIGH_DEF_IU / 2);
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
