import type { AltiumPt } from "./types.js";
import { mmToStore } from "./layers.js";

function sameVertex(a: AltiumPt, b: AltiumPt): boolean {
  return mmToStore(a.xMm) === mmToStore(b.xMm) && mmToStore(a.yMm) === mmToStore(b.yMm);
}

/** 保留源环边序、交叉和重复经过的桥。删除交叉端点或倒转子链会改变实际填充域。 */
export function cleanAltiumRing(source: AltiumPt[]): AltiumPt[] {
  // 圆弧属性挂在到达点上，重合端点也可能定义整圆。
  if (source.length < 2 || source.some(point => point.isArc)) return source;
  // 仅直线环的零长边可无损折叠。末点和首点也相邻。
  const points = source.filter((point, index) => !index || !sameVertex(source[index - 1]!, point));
  if (points.length > 1 && sameVertex(points[0]!, points.at(-1)!)) points.pop();
  return points;
}
