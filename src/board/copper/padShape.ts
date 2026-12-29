import { RegionCheck } from "../../geometry/regionCheck";
import { CurveMath } from "../../geometry/curveMath";
import type { CurvePoint, CurveRing, CurveSet } from "../../geometry/curveTypes";
import { ClipRegionBool } from "../../geometry/clipRegionBool";
import { engineeringRound } from "../../geometry/engineeringPrecision";

export type PadShapeInput = {
  x: number; y: number; w: number; h: number; angle: number; mirrored?: boolean; shape: string; radius?: number;
  polygonSides?: number;
  isAltium?: boolean;
  outline?: CurvePoint[]; customPts?: CurvePoint[]; customMerged?: boolean;
};

export function isAltiumOctagon(pad: PadShapeInput): boolean {
  return !!pad.isAltium && (pad.shape === "octagon" || pad.shape === "octagonal");
}

/** 自定义焊盘轮廓可能包含显式闭合点，或量化为同一 DBU 的连续顶点。 */
function customOutline(points: CurvePoint[], id: string): CurveSet {
  const distinct = points.filter((p, i) => !i || p.x !== points[i - 1].x || p.y !== points[i - 1].y);
  const last = distinct.at(-1);
  if (last && last.x === distinct[0].x && last.y === distinct[0].y) distinct.pop();
  // A→B→A 原路往返不贡献面积。也检查跨首尾的短刺，绝不按距离吞并窄铜。
  for (let i = 0; i < distinct.length && distinct.length >= 3; i++) {
    const n = distinct.length, a = distinct[i], c = distinct[(i + 2) % n];
    if (a.x !== c.x || a.y !== c.y) continue;
    const j = (i + 1) % n, k = (i + 2) % n;
    distinct.splice(Math.max(j, k), 1);
    distinct.splice(Math.min(j, k), 1);
    i = -1;
  }
  if (distinct.length < 3) throw new Error(`copper.native_custom_pad_degenerate: ${id}`);
  const m = new CurveMath();
  // KiCad 用一对反向重合的桥边把内孔串入外环。只拆完全重合的桥，不修补普通交叉。
  const loops = splitBridges(distinct).map(loop => m.lines(loop));
  if (loops.length === 1) return [{ outer: loops[0], holes: [] }];
  // 最大环仅作为候选外环，归属和内外环相交最终由 RegionCheck 验证。
  loops.sort((a, b) => Math.abs(m.area(b)) - Math.abs(m.area(a)));
  const [outer, ...holes] = loops;
  if (holes.some(hole => Math.sign(m.area(hole)) === Math.sign(m.area(outer))))
    throw new Error("copper.native_custom_pad_winding");
  return new RegionCheck().normalize([{ outer, holes }]);
}

/** 拆掉 A→B 和 B→A，得到两个独立闭环。任一侧退化时由原校验拒绝。 */
function splitBridges(points: CurvePoint[]): CurvePoint[][] {
  // 使用迭代栈处理多个孔，避免复杂封装的嵌套桥使调用栈溢出。
  const pending = [points], loops: CurvePoint[][] = [];
  while (pending.length) {
    const ring = pending.pop()!;
    const edges = new Map<string, number>();
    let split = false;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const j = edges.get([b.x, b.y, a.x, a.y].join(","));
      if (j !== undefined && i - j >= 4 && ring.length - (i - j) >= 4) {
        pending.push(ring.slice(j + 1, i), [...ring.slice(i + 1), ...ring.slice(0, j)]);
        split = true;
        break;
      }
      edges.set([a.x, a.y, b.x, b.y].join(","), i);
    }
    if (!split) loops.push(ring);
  }
  return loops;
}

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
      if (pad.outline?.length >= 3) return customOutline(pad.outline, id);
      if (pad.customPts?.length >= 3 && pad.customMerged) return customOutline(pad.customPts.map(world), id);
      throw new Error(`copper.native_custom_pad_not_migrated: ${id}`);
    }
    if (isAltiumOctagon(pad)) {
      // AD Gerber 的 OCTAGON 以实际宽高为外框，每角沿两轴各切短边的 1/4。
      const x = pad.w / 2, y = pad.h / 2, cut = Math.min(x, y) / 2;
      const points = [
        { x: -x + cut, y: -y }, { x: x - cut, y: -y },
        { x, y: -y + cut }, { x, y: y - cut },
        { x: x - cut, y }, { x: -x + cut, y },
        { x: -x, y: y - cut }, { x: -x, y: -y + cut },
      ].map(world);
      return [{ outer: m.lines(points), holes: [] }];
    }
    if (shape === "octagon" || shape === "octagonal" || shape === "regularpolygon") {
      // 对齐 V5 PadShapeBuild 和 AreaExpand::regPoly：先取整外接半径，再取整相对圆心的坐标。
      const sides = pad.polygonSides ?? (shape === "regularpolygon" ? 0 : 8);
      if (!Number.isSafeInteger(sides) || sides < 3 || sides > 1024)
        throw new Error(`焊盘 ${id} 的正多边形边数无效`);
      const half = Math.PI / sides;
      const radius = engineeringRound(Math.max(pad.w, pad.h) * 0.5 / Math.cos(half));
      const points = Array.from({ length: sides }, (_, i) => {
        const angle = radians + half + i * 2 * half;
        return { x: pad.x + engineeringRound(radius * Math.cos(angle)),
          y: pad.y + engineeringRound(radius * Math.sin(angle)) };
      });
      return [{ outer: m.lines(points), holes: [] }];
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
