import { CurveMath } from "./curveMath";
import { COPPER_TOL, type CurveEdge, type CurvePoint, type CurveRing } from "./curveTypes";

/** 对齐 V5 ArcSupport：保留端点和扫向，只在既有曲线预算内修整支撑圆。 */
function fitArc(source: CurveEdge): CurveEdge | undefined {
  if (!source.center) return source;
  const first = Math.hypot(source.a.x - source.center.x, source.a.y - source.center.y);
  const last = Math.hypot(source.b.x - source.center.x, source.b.y - source.center.y);
  const radius = source.radius > 0 ? source.radius : (first + last) / 2;
  if (!Number.isFinite(radius) || radius <= 0) return;
  const quant = 2 * Math.max(1, COPPER_TOL.coordinate);
  const error = Math.max(Math.abs(first - radius), Math.abs(last - radius));
  if (error <= quant) return { ...source, radius };
  // 两端已经同圆时只修正冗余半径字段，不移动任何端点或圆心。
  if (Math.abs(first - last) <= quant) return { ...source, radius: (first + last) / 2 };
  const ax = source.a.x - source.center.x, ay = source.a.y - source.center.y;
  const bx = source.b.x - source.center.x, by = source.b.y - source.center.y;
  const dx = bx - ax, dy = by - ay, chord2 = dx * dx + dy * dy;
  const scale = chord2 > 0 ? (dx * (ax + bx) + dy * (ay + by)) / (2 * chord2) : 0;
  const shiftX = scale * dx, shiftY = scale * dy;
  const budget = Math.max(quant, COPPER_TOL.curve);
  if (!Number.isFinite(shiftX) || !Number.isFinite(shiftY) || Math.hypot(shiftX, shiftY) > budget) return;
  const round = (value: number) => value < 0 ? -Math.round(-value) : Math.round(value);
  const center = { x: source.center.x + round(shiftX), y: source.center.y + round(shiftY) };
  const outFirst = Math.hypot(source.a.x - center.x, source.a.y - center.y);
  const outLast = Math.hypot(source.b.x - center.x, source.b.y - center.y);
  const outputRadius = (outFirst + outLast) / 2;
  if (Math.abs(outputRadius - radius) > budget || Math.abs(outFirst - outLast) > quant) return;
  return { ...source, center, radius: outputRadius };
}

/** 对齐 V5 ArcAnchors：支撑圆不能平移时，以短直线显式保留预算内径向接缝。 */
function expandArc(source: CurveEdge): CurveRing | undefined {
  if (!source.center || !Number.isFinite(source.radius) || source.radius <= 0) return;
  const budget = Math.max(COPPER_TOL.coordinate, COPPER_TOL.curve);
  const project = (point: CurvePoint) => {
    const dx = point.x - source.center!.x, dy = point.y - source.center!.y;
    const distance = Math.hypot(dx, dy);
    if (!Number.isFinite(distance) || distance <= 0 || Math.abs(distance - source.radius) > budget) return;
    const scale = source.radius / distance;
    const projected = { x: Math.round(source.center!.x + dx * scale), y: Math.round(source.center!.y + dy * scale) };
    return Math.hypot(projected.x - point.x, projected.y - point.y) <= budget ? projected : undefined;
  };
  const first = project(source.a), last = project(source.b);
  if (!first || !last || (first.x === last.x && first.y === last.y)) return;
  const supported = fitArc({ ...source, a: first, b: last });
  if (!supported) return;
  const result: CurveRing = [];
  if (source.a.x !== first.x || source.a.y !== first.y) result.push({ a: source.a, b: first });
  result.push(supported);
  if (source.b.x !== last.x || source.b.y !== last.y) result.push({ a: last, b: source.b });
  return result;
}

/**
 * V5 RegionNorm::cleanCurve 的 Line/Arc 子集。清理量化零线和回针，拟合圆弧，
 * 但不修改持久化来源；返回值只用于本次铺铜计划。
 */
export class RegionNormalize {
  private readonly math = new CurveMath();

  clean(source: CurveRing): CurveRing {
    if (!source.length) return [];
    const start = { ...source[0].a };
    const work = source.map(edge => ({ ...edge, a: { ...edge.a }, b: { ...edge.b },
      ...(edge.center ? { center: { ...edge.center } } : {}) }));
    const quant = 2 * Math.max(1, COPPER_TOL.coordinate), quant2 = quant * quant;
    const segmentStart = (index: number) => index ? work[index - 1].b : start;

    // 先收敛相邻回针；仅 Line 参与合并，双 Arc 可能是真实透镜边界。
    for (let index = 0; index + 1 < work.length;) {
      const point = segmentStart(index), first = work[index], second = work[index + 1];
      if (!first.center && !second.center) {
        const ax = first.b.x - point.x, ay = first.b.y - point.y;
        const bx = second.b.x - first.b.x, by = second.b.y - first.b.y;
        const firstLength = Math.hypot(ax, ay), secondLength = Math.hypot(bx, by);
        const cross = ax * by - ay * bx, dot = ax * bx + ay * by;
        if (firstLength > 0 && secondLength > 0 && dot < 0 &&
            Math.abs(cross) <= COPPER_TOL.coordinate * Math.max(firstLength, secondLength)) {
          first.b = second.b; work.splice(index + 1, 1); continue;
        }
      }
      const dx = second.b.x - point.x, dy = second.b.y - point.y;
      const firstCircle = !!first.center && first.radius > 0 && first.b.x === point.x && first.b.y === point.y;
      const secondCircle = !!second.center && second.radius > 0 &&
        second.b.x === first.b.x && second.b.y === first.b.y;
      if ((!first.center || !second.center) && !firstCircle && !secondCircle && dx * dx + dy * dy <= quant2) {
        const pair = [{ ...first, a: point }, { ...second, a: first.b }];
        if (dx || dy || this.math.area(pair) === 0) { work.splice(index, 2); continue; }
      }
      index++;
    }

    const result: CurveRing = [];
    let cursor = start;
    for (let index = 0; index < work.length; index++) {
      const raw = work[index], edge = { ...raw, a: cursor };
      const dx = edge.b.x - cursor.x, dy = edge.b.y - cursor.y;
      if (!edge.center && dx * dx + dy * dy <= quant2) {
        const previous = result.at(-1), next = work[index + 1];
        if (previous && !previous.center) {
          previous.b = edge.b; cursor = edge.b; continue;
        }
        if (next && !next.center) continue;
      }
      const fullCircle = !!edge.center && edge.radius > 0 && edge.a.x === edge.b.x && edge.a.y === edge.b.y;
      if (!fullCircle && this.math.near(edge.a, edge.b, COPPER_TOL.coordinate)) continue;
      if (edge.center) {
        const supported = fitArc(edge), expanded = supported ? [supported] : expandArc(edge);
        if (!expanded) throw new Error("geom.arc_support");
        result.push(...expanded);
      } else result.push(edge);
      cursor = raw.b;
    }
    if (result.length && this.math.near(result.at(-1)!.b, start, COPPER_TOL.coordinate)) result.at(-1)!.b = start;
    // 显式边结构恢复隐式 V5 轮廓的连续起点合同。
    let point = start;
    return result.map(edge => { const output = { ...edge, a: point }; point = output.b; return output; });
  }
}
