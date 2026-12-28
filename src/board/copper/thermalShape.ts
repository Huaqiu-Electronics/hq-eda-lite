import { CurveMath } from "../../geometry/curveMath";
import { ClipRegionBool } from "../../geometry/clipRegionBool";
import { engineeringRound } from "../../geometry/engineeringPrecision";
import type { CurveSet } from "../../geometry/curveTypes";
import { CopperPadShape, isAltiumOctagon, type PadShapeInput } from "./padShape";
import type { CopperThermal } from "./thermalGeometry";

/** 从原焊盘参数展开每一档隔离外形，禁止外扩已离散的名义隔离结果。 */
export class ThermalShape {
  private readonly math = new CurveMath();
  constructor(private readonly clip: ClipRegionBool) {}
  /** 单一名义圆帽的量化凸包，不用于合并普通铜或多个障碍物。 */
  convex(parts: CurveSet): CurveSet {
    const points = parts.flatMap(region => region.outer.map(edge => edge.a))
      .sort((a, b) => a.x - b.x || a.y - b.y)
      .filter((p, i, all) => !i || p.x !== all[i - 1].x || p.y !== all[i - 1].y);
    if (points.length < 3) return [];
    const cross = (a: typeof points[number], b: typeof a, c: typeof a) =>
      (BigInt(b.x) - BigInt(a.x)) * (BigInt(c.y) - BigInt(a.y)) -
      (BigInt(b.y) - BigInt(a.y)) * (BigInt(c.x) - BigInt(a.x));
    const lower: typeof points = [], upper: typeof points = [];
    for (const p of points) {
      while (lower.length > 1 && cross(lower.at(-2)!, lower.at(-1)!, p) <= 0n) lower.pop();
      lower.push(p);
    }
    for (const p of [...points].reverse()) {
      while (upper.length > 1 && cross(upper.at(-2)!, upper.at(-1)!, p) <= 0n) upper.pop();
      upper.push(p);
    }
    const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
    return hull.length < 3 ? [] : [{ outer: this.math.lines(hull), holes: [] }];
  }

  expand(pad: CopperThermal, extra: number): CurveSet {
    const gap = pad.gap + extra;
    if (!Number.isSafeInteger(gap) || gap < 0) throw new Error("copper.thermal_gap");
    // AD 八角盘要从原始轮廓等距外扩，放大外框再重新切角会改变斜边间距。
    if (pad.shape && pad.shape.shape !== "custom" && !isAltiumOctagon(pad.shape)) {
      const shape: PadShapeInput = { ...pad.shape, w: pad.shape.w + 2 * gap, h: pad.shape.h + 2 * gap };
      if (shape.shape === "rounded_rectangle") shape.radius = (pad.shape.radius ?? 0) + gap;
      return this.clip.run("union", new CopperPadShape(this.clip).build(shape, pad.id));
    }
    const ring = pad.body.length === 1 && !pad.body[0].holes.length ? pad.body[0].outer : [];
    const first = ring[0];
    if (first?.center && ring.every(edge => edge.center?.x === first.center!.x &&
        edge.center?.y === first.center!.y && edge.radius === first.radius))
      return this.clip.run("union", [{ outer: this.math.circle(first.center, first.radius + gap), holes: [] }]);
    // 旧计划或自定义轮廓只从原 body 外扩，仍保留完整原来源。
    return this.clip.offset(pad.body, gap);
  }

  rectangle(pad: CopperThermal, angle: number, start: number, end: number, width: number, side = 0): CurveSet {
    if (!(end > start) || !(width > 0)) return [];
    const c = Math.cos(angle), s = Math.sin(angle), half = width / 2;
    const points = [[start, -half], [end, -half], [end, half], [start, half]].map(([x, y]) => ({
      x: engineeringRound(pad.center.x + x * c - (y + side) * s),
      y: engineeringRound(pad.center.y + x * s + (y + side) * c),
    }));
    return [{ outer: this.math.lines(points), holes: [] }];
  }
}
