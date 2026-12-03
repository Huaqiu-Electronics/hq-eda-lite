/**
 * JS RTree：打包建树、shadow 原地维护，以及与 C++ 相同的批量写入策略。
 */
export { RTreeDAO, rowFromRecord } from "./RTreeDAO";
export {
  createRTreeRow,
  cloneRTreeRow,
  normalizeBounds,
  shiftBy,
  containsPoint,
  intersectsBox,
  hasValidId,
  needsAutoId,
  isValidForRtree,
} from "./bounds";
export { rtreeValueDown, rtreeValueUp, mortonInterleave, readCells, getBE16 } from "./codec";
export {
  sortRtreeRowsStr,
  buildPackedTree,
  buildShadowPayload,
  deleteRowsInPlace,
  updateRowsInPlace,
  maxCellsForNodeSize,
} from "./pack";
export {
  chooseBulkUpdateStrategy,
  mergeRtreeRows,
  mergeUpsertDeleteRows,
  computeUpsertDeleteStats,
  translateObjectBounds,
} from "./RTreeStrategy";
export {
  RTreeBulkUpdateStrategy,
  RTreeColumn,
  RTreeError,
  RTREE_DEFAULT_TABLE,
  RTREE_UPSERT_MAX_ROWS,
  RTREE_RECREATE_RATIO,
  RTREE_CELL_BYTES,
  RTREE_DEFAULT_NODE_SIZE,
  benchmarkPerformanceOptions,
} from "./types";
export type {
  RTreeRow,
  RTreePointHit,
  RTreeDynamicSQL,
  RTreeBatchWriteResult,
  RTreePerformanceOptions,
  RTreeDatabase,
  ObjectNodeRecord,
  RTreeBulkUpdateStrategy as RTreeBulkUpdateStrategyName,
} from "./types";
