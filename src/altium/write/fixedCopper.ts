import polygonClipping, { type Ring } from "polygon-clipping";
import { CopperCurveCodec } from "../../board/copper/curveCodec";
import { arcSweep } from "../../board/copper/fields";
import type { CurveRing } from "../../geometry/curveTypes";
import { mmToStore } from "../layers.js";
import { compactAltiumRing } from "../ringClean.js";
import type { AltiumPt } from "../types.js";

type Region = { outline: AltiumPt[]; holes: AltiumPt[][] };

/** 校验与写表共用同一组整数端点、圆心、半径和扫角。 */
export function copperSegment(ring: AltiumPt[], i: number) {
  const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
  const row: Record<string, string> = {
    seq_no: String(i), segment_type: "1",
    x1: String(mmToStore(a.xMm)), y1: String(mmToStore(a.yMm)),
    x2: String(mmToStore(b.xMm)), y2: String(mmToStore(b.yMm)),
  };
  if (b.isArc && b.radiusMm > 0) {
    row.segment_type = "2";
    row.cx = String(mmToStore(b.cxMm));
    row.cy = String(mmToStore(b.cyMm));
    row.radius = String(mmToStore(b.radiusMm));
    row.sweep_angle_deg = arcSweep(row, b.clockwise);
  }
  return row;
}

function check({ outline, holes }: Region) {
  const contours = [outline, ...holes].map((ring, index) => ({
    role: index ? 2 : 1, preserveShortEdges: true,
    segments: ring.map((_, i) => copperSegment(ring, i)),
  }));
  return new CopperCurveCodec().regions([contours])[0]!;
}

function toRing(points: AltiumPt[]): Ring {
  // 先用源精度求交。提前取整会把贴着边界的交点分到边的另一侧。
  return points.map(p => [p.xMm * 1e6, p.yMm * 1e6]);
}

function linePoint(x: number, y: number): AltiumPt {
  return { xMm: x / 1e6, yMm: y / 1e6, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false };
}

function fromRing(ring: Ring): AltiumPt[] {
  return compactAltiumRing(ring.map(([x, y]) => linePoint(Math.round(x), Math.round(y))));
}

function vertices(ring: CurveRing) {
  return ring.map(({ a }) => linePoint(a.x, a.y));
}

/** 仅对不能直接读回的直线自交环取非零绕数并集。不能把回折边当作可删除的顶点。 */
export function fixedCopperRegions(source: Region, project: (r: AltiumPt[]) => AltiumPt[], note: (s: string) => void) {
  try {
    check(source);
  } catch (error) {
    const rings = [source.outline, ...source.holes];
    if (!(error instanceof Error) || error.message !== "geom.ring_self_intersection" ||
        rings.some(r => r.some(p => p.isArc))) throw error;
    const base: Region[] = [];
    for (const [outer, ...inner] of polygonClipping.union(rings.map(toRing))) {
      const part = { outline: fromRing(outer!), holes: inner.map(fromRing) };
      // 交点取整后可能出现宽度不足一个 DBU 的碎片。绝不单独丢掉孔。
      if (!inner.length && part.outline.length < 3) continue;
      // 整数化可能产生 1 DBU 的回针。写入与铺铜读回一致的已验证边界。
      const checked = check(part);
      base.push({ outline: vertices(checked.outer), holes: checked.holes.map(vertices) });
    }
    if (!base.length) throw error;
    note("自交轮廓还原为 " + base.length + " 个岛、" + base.reduce((n, r) => n + r.holes.length, 0) + " 个孔");
    return { base, actual: base };
  }

  const plotted = { outline: project(source.outline), holes: source.holes.map(project) };
  try {
    check(plotted);
    return { base: [source], actual: [plotted] };
  } catch (error) {
    if (!(error instanceof Error) || !/^(geom\.|copper\.|Invalid copper arc sweep)/.test(error.message)) throw error;
    // 制造网格使弧端点离圆、孔消失或轮廓自交时，整个区域保留已校验的设计坐标。
    note("保留设计坐标，绘图网格校验失败 " + error.message);
    return { base: [source], actual: [source] };
  }
}
