import { CurveMath } from "../../geometry/curveMath";
import type { CurvePoint, CurveRing, CurveSet } from "../../geometry/curveTypes";
import { ClipRegionBool } from "../../geometry/clipRegionBool";

export type PadShapeInput = {
  x: number; y: number; w: number; h: number; angle: number; shape: string; radius?: number;
  outline?: CurvePoint[]; customPts?: CurvePoint[]; customMerged?: boolean;
};

/** 目标层焊盘的解析铜形。长度 DBU、角度顺时针度数，输入输出均为独立值。 */
export class CopperPadShape {
  constructor(private readonly planar = new ClipRegionBool()) {}

  build(pad: PadShapeInput, id = ""): CurveSet {
    const m = new CurveMath(), shape = pad.shape;
    if (![pad.x, pad.y, pad.w, pad.h, pad.angle].every(Number.isFinite) || pad.w <= 0 || pad.h <= 0)
      throw new Error(`焊盘 ${id} 尺寸无效`);
    if (shape === "circle") {
      if (Math.abs(pad.w - pad.h) > 1) throw new Error("圆形焊盘宽高不一致");
      return [{ outer: m.circle({ x: pad.x, y: pad.y }, pad.w / 2), holes: [] }];
    }
    const radians = -pad.angle * Math.PI / 180;
    const world = (p: CurvePoint) => ({ x: pad.x + p.x * Math.cos(radians) - p.y * Math.sin(radians),
      y: pad.y + p.x * Math.sin(radians) + p.y * Math.cos(radians) });
    if (shape === "custom") {
      if (pad.outline?.length >= 3) return [{ outer: m.lines(pad.outline), holes: [] }];
      if (pad.customPts?.length >= 3 && pad.customMerged) return [{ outer: m.lines(pad.customPts.map(world)), holes: [] }];
      throw new Error(`copper.native_custom_pad_not_migrated: ${id}`);
    }
    if (!["rect", "square", "oval", "rounded_rectangle"].includes(shape)) throw new Error(`copper.native_pad_unsupported: ${shape}`);
    const radius = shape === "oval" ? Math.min(pad.w, pad.h) / 2 : shape === "rounded_rectangle" ? pad.radius : 0;
    if (!Number.isFinite(radius) || radius < 0 || radius > Math.min(pad.w, pad.h) / 2)
      throw new Error(`焊盘 ${id} 圆角半径无效`);
    let ring: CurveRing;
    const x = pad.w / 2 - radius, y = pad.h / 2 - radius;
    if (!x && !y) ring = m.circle({ x: 0, y: 0 }, radius);
    else if (!x || !y) {
      ring = this.planar.stroke({ a: { x: -x, y: -y }, b: { x, y } }, radius)[0].outer;
    }
    else {
      const rectangle = m.lines([{ x: -x, y: -y }, { x, y: -y }, { x, y }, { x: -x, y }]);
      const source = [{ outer: rectangle, holes: [] }];
      ring = radius ? this.planar.offset(source, radius)[0].outer : rectangle;
    }
    return [{ outer: ring.map(edge => ({ ...edge, a: world(edge.a), b: world(edge.b),
      ...(edge.center ? { center: world(edge.center) } : {}) })), holes: [] }];
  }
}
