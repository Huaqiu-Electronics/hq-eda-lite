/** V5 原生铺铜的值合同。坐标、半径与长度使用 DBU；圆弧不以显示折线作为权威。 */
export type CurvePoint = { x: number; y: number };
export type CurveEdge = {
  a: CurvePoint;
  b: CurvePoint;
  center?: CurvePoint;
  radius?: number;
  clockwise?: boolean;
};
export type CurveRing = CurveEdge[];
export type CurveRegion = { outer: CurveRing; holes: CurveRing[]; altiumClipped?: boolean };
export type CurveSet = CurveRegion[];
export type CurveBox = { minX: number; minY: number; maxX: number; maxY: number };
export type CurveOp = "union" | "intersection" | "difference" | "positive";

/** 对齐 GeomTol 坐标预算和 CopperTolerance 制造预算，二者不可互相替代。 */
export const COPPER_TOL = Object.freeze({ coordinate: 1, curve: 1000, angle: 1e-9, area: 1 });
export const TAU = 2 * Math.PI;
