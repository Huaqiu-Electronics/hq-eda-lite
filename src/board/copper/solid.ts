import { CurveMath } from "../../geometry/curveMath";
import type { CurveSet } from "../../geometry/curveTypes";
import { CopperNativeRun, type CopperPlan } from "./nativeRun";
import { CopperPadShape } from "./padShape";

export type CopperPoint = { X: number; Y: number };
export type CopperIsland = { outer: CopperPoint[]; holes: CopperPoint[][] };
export type CopperTrack = {
  start: CopperPoint;
  end: CopperPoint;
  widthDbu: number;
  clearanceDbu: number;
};
export type CopperPad = {
  center: CopperPoint;
  widthDbu: number;
  heightDbu: number;
  angleDeg: number;
  shape: "circle" | "rect";
  clearanceDbu: number;
};

/** 旧点列 API 的值适配层；正式计算统一走 TS Line/Arc 执行器。 */
class CopperCompat {
  private math = new CurveMath();
  curves(islands: CopperIsland[]): CurveSet {
    const ring = (points: CopperPoint[]) => this.math.lines(points.map(p => ({ x: p.X, y: p.Y })));
    return islands.map(island => ({ outer: ring(island.outer), holes: island.holes.map(ring) }));
  }
  points(curves: CurveSet): CopperIsland[] {
    // 仅保持旧返回类型的显示兼容；点列不得再作为正式持久化材料。
    const ring = input => this.math.sample(input, 250).map(p => ({ X: Math.round(p.x), Y: Math.round(p.y) }));
    return curves.map(region => ({ outer: ring(region.outer), holes: region.holes.map(ring) }));
  }
  tracks(tracks: CopperTrack[]): CopperPlan["tracks"] {
    return tracks.map(track => {
      if (!Number.isSafeInteger(track.widthDbu) || track.widthDbu <= 0 ||
          !Number.isSafeInteger(track.clearanceDbu) || track.clearanceDbu < 0)
        throw new Error("铺铜走线障碍的线宽或间距无效");
      return { edge: { a: { x: track.start.X, y: track.start.Y }, b: { x: track.end.X, y: track.end.Y } },
        radius: track.widthDbu / 2 + track.clearanceDbu };
    });
  }
}

/** 保留旧直线避让 API；内部以解析圆端帽构造，不再维护 Clipper 计算分支。 */
export function subtractTrackKeepouts(base: CopperIsland[], tracks: CopperTrack[]): CopperIsland[] {
  const adapter = new CopperCompat();
  return adapter.points(new CopperNativeRun().run({ base: adapter.curves(base), board: [], obstacles: [],
    tracks: adapter.tracks(tracks), minWidth: 0 }).curves);
}

/** 兼容旧输入输出的实心铺铜；规则、线弧偏移和开运算使用正式 TS 内核。 */
export function calculateSolidCopper(input: {
  base: CopperIsland[]; board: CopperIsland[]; keepouts: CopperIsland[];
  tracks: CopperTrack[]; pads: CopperPad[]; minWidthDbu: number;
}): CopperIsland[] {
  if (!input.base.length || !input.board.length) throw new Error("实心铺铜需要完整的 BASE 和板框");
  const adapter = new CopperCompat();
  const obstacles = input.keepouts.map(region => ({ curves: adapter.curves([region]), clearance: 0 }));
  for (const pad of input.pads) obstacles.push({ curves: new CopperPadShape().build({ x: pad.center.X, y: pad.center.Y,
    w: pad.widthDbu, h: pad.heightDbu, angle: pad.angleDeg, shape: pad.shape }), clearance: pad.clearanceDbu });
  return adapter.points(new CopperNativeRun().run({ base: adapter.curves(input.base), board: adapter.curves(input.board),
    obstacles, tracks: adapter.tracks(input.tracks), minWidth: input.minWidthDbu }).curves);
}
