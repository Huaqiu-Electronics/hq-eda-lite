import type { DatabaseSync } from "node:sqlite";
import { CopperCurveCodec } from "../../board/copper/curveCodec";
import { CopperNativeRun } from "../../board/copper/nativeRun";
import { CurveMath } from "../../geometry/curveMath";
import type { CurveSet } from "../../geometry/curveTypes";
import { prepareCopperTrackInput } from "./input";
import { CopperFillSvc } from "./fillService";

/** 兼容预览协议的显示点列。仅在计算全部结束后离散，不用于落库或下一次重铺。 */
function previewIslands(curves: CurveSet) {
  const math = new CurveMath();
  const points = ring => math.sample(ring, 250).map(p => ({ X: Math.round(p.x), Y: Math.round(p.y) }));
  return curves.map(region => ({ outer: points(region.outer), holes: region.holes.map(points) }));
}

/** 走线对照预览同样调用原生执行器；只装配 BASE 与走线，不写工程。 */
export function previewSolidCopperTracks(db: DatabaseSync, pourId: string) {
  const input = prepareCopperTrackInput(db, pourId), codec = new CopperCurveCodec();
  const result = new CopperNativeRun().run({
    base: codec.regions(input.base), board: [], obstacles: [], minWidth: 0,
    tracks: input.trackObstacles.map(track => ({ edge: codec.edge(track, true),
      radius: Number(track.width_dbu) / 2 + track.clearanceDbu })),
  });
  return { pourId, sourceRevision: input.sourceRevision, islands: previewIslands(result.curves), curves: result.curves };
}

/** 正式重铺与预览共用规则准备和原生计算；额外 islands 仅兼容旧显示调用方。 */
export function previewSolidCopper(db: DatabaseSync, pourId: string, minWidthDbu?: number) {
  const result = new CopperFillSvc().preview(db, pourId, minWidthDbu);
  return { pourId, sourceRevision: result.prepared.revision, islands: previewIslands(result.curves),
    curves: result.curves, fillState: result.state, report: result.report };
}
