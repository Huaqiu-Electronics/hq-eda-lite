import type { DatabaseSync } from "node:sqlite";
import { CopperCurveCodec } from "../../board/copper/curveCodec";
import { CopperGeometry } from "../../board/copper/copperGeometry";
import { prepareCopperTrackInput } from "./input";
import { CopperFillSvc } from "./fillService";
import { obstacleTrack, packCopperTrackPaths } from "./trackPaths";

/** 走线对照预览使用正式重铺的几何入口，只装配 BASE 与走线。 */
export function previewSolidCopperTracks(db: DatabaseSync, pourId: string) {
  const input = prepareCopperTrackInput(db, pourId), codec = new CopperCurveCodec();
  const geometry = new CopperGeometry();
  const result = geometry.run({
    base: codec.regions(input.base), board: [], minWidth: 0,
    obstacles: input.trackDisks.filter(dot => !input.netId || dot.netId !== input.netId)
      .map(dot => geometry.circularObstacle(dot.x, dot.y, dot.diameter, dot.clearanceDbu)),
    tracks: packCopperTrackPaths(input.layer, input.trackObstacles.map(row =>
      ({ row, net: row.netId, sameNet: false }))).map(obstacleTrack),
  });
  return { pourId, sourceRevision: input.sourceRevision, islands: geometry.displayIslands(result.curves), curves: result.curves };
}

/** 正式重铺与预览共用规则准备和原生计算；额外 islands 仅兼容旧显示调用方。 */
export function previewSolidCopper(db: DatabaseSync, pourId: string, minWidthDbu?: number) {
  const result = new CopperFillSvc().preview(db, pourId, minWidthDbu);
  return { pourId, sourceRevision: result.prepared.revision, islands: new CopperGeometry().displayIslands(result.curves),
    curves: result.curves, fillState: result.state, report: result.report };
}
