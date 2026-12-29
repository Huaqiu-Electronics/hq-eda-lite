import { CurveMath } from "../../geometry/curveMath.js";
import { CurveHits } from "../../geometry/curveHits.js";
import type { CurveRing } from "../../geometry/curveTypes.js";
import { mmToStore } from "../layers.js";
import type { AltiumPt } from "../types.js";

const math = new CurveMath(), hits = new CurveHits();

function ring(points: AltiumPt[]) {
  return math.lines(points.map(p => ({ x: mmToStore(p.xMm), y: mmToStore(p.yMm) })));
}

function crosses(a: CurveRing, b: CurveRing) {
  return a.some(edge => {
    const box = math.box(edge);
    return b.some(other => math.overlap(box, math.box(other)) && hits.run(edge, other).length > 0);
  });
}

/** 仅在导入时解析有源铜面的普通 Polygon；后续编辑、重铺只消费已保存的次序。 */
export class AltiumPourOrder {
  private layers = new Map<number, Entry[]>();

  add(layer: number, net: number, order: number, outline: AltiumPt[], holes: AltiumPt[][],
    row: Record<string, string>) {
    const outer = ring(outline);
    const entries = this.layers.get(layer) ?? [];
    entries.push({ net, order, outer, holes: holes.filter(h => h.length >= 3).map(ring),
      box: math.ringBox(outer), row });
    this.layers.set(layer, entries);
  }

  resolve() {
    for (const entries of this.layers.values()) {
      entries.sort((a, b) => a.order - b.order);
      // 复用已有次序槽位。源次序重复时不能唯一分配，保留原始决胜规则。
      if (new Set(entries.map(e => e.order)).size !== entries.length) continue;
      const sorted: Entry[] = [], seen = new Set<Entry>();
      const emit = (outer: Entry) => {
        if (seen.has(outer)) return;
        seen.add(outer);
        for (const inner of entries) {
          if (seen.has(inner) || outer.net === inner.net) continue;
          const a = outer.box, b = inner.box;
          if (b.minX <= a.minX || b.minY <= a.minY || b.maxX >= a.maxX || b.maxY >= a.maxY) continue;
          // 外框只作排除。凹口、孔、共边或相切都不能证明严格包含。
          const p = inner.outer[0].a;
          if (!math.winding(outer.outer, p) || crosses(outer.outer, inner.outer)) continue;
          if (outer.holes.some(h => math.winding(h, p) || math.winding(inner.outer, h[0].a) ||
              crosses(h, inner.outer))) continue;
          emit(inner);
        }
        sorted.push(outer);
      };
      entries.forEach(emit);
      sorted.forEach(({ order, row }, i) => {
        if (entries[i].order !== order) row.properties_json = JSON.stringify({
          ...JSON.parse(row.properties_json), source_pour_index: order, pour_order: entries[i].order,
        });
      });
    }
  }
}

type Entry = {
  net: number; order: number; outer: CurveRing; holes: CurveRing[];
  box: ReturnType<CurveMath["ringBox"]>; row: Record<string, string>;
};
