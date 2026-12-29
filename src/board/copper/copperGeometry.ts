import { CurveMath } from "../../geometry/curveMath";
import type { CurveSet } from "../../geometry/curveTypes";
import type { StrokePath } from "../../geometry/engineeringStroke";
import { CLIP_CHORD_DBU, ClipRegionBool } from "../../geometry/clipRegionBool";
import { CopperCurveCodec } from "./curveCodec";
import { CopperNativeRun, type CopperObstacle, type CopperPlan } from "./nativeRun";
import { CopperPadShape, type PadShapeInput } from "./padShape";

/** 使用 PCB 平面 DBU 装配铜区计算输入，并执行 Clipper2 WASM 铺铜。 */
export class CopperGeometry {
  private readonly math = new CurveMath();
  private readonly planar = new ClipRegionBool();
  private readonly codec = new CopperCurveCodec();
  private readonly padShape = new CopperPadShape(this.planar);
  private readonly runner = new CopperNativeRun(this.planar);

  run(plan: CopperPlan) {
    return this.runner.run(plan);
  }

  track(row: Record<string, unknown> & { clearanceDbu: number }) {
    const halfWidth = Math.ceil(Number(row.width_dbu) / 2);
    return { edge: this.codec.edge(row, true), radius: halfWidth + row.clearanceDbu,
      electricalRadius: halfWidth + Number(row.baseClearanceDbu ?? row.clearanceDbu) };
  }

  trackAnchor(row: Parameters<CopperGeometry["track"]>[0]): CurveSet {
    const { edge, radius } = this.track(row);
    return this.planar.stroke(edge, radius);
  }

  /** Full 与孤岛连接使用完整路径的物理铜宽，不加铺铜避让余量。 */
  trackBody(path: StrokePath): CurveSet {
    return this.planar.strokePath(path, path.halfWidth);
  }

  pad(pad: PadShapeInput, id: string, clearance: number): CopperObstacle {
    // 圆角本体先离散，零规则间距时也需保留弦高余量。
    const sampledPad = pad.shape === "oval" || (pad.shape === "rounded_rectangle" && pad.radius > 0);
    return { curves: this.padShape.build(pad, id), clearance, sampledPad };
  }

  circularObstacle(x: number, y: number, diameter: number, clearance: number): CopperObstacle {
    return { curves: [{ outer: this.math.circle({ x, y }, diameter / 2), holes: [] }], clearance };
  }

  displayIslands(curves: CurveSet) {
    const points = (ring: CurveSet[number]["outer"]) => this.math.sample(ring, CLIP_CHORD_DBU)
      .map(p => ({ X: Math.round(p.x), Y: Math.round(p.y) }));
    return curves.map(({ outer, holes }) => ({ outer: points(outer), holes: holes.map(points) }));
  }
}
