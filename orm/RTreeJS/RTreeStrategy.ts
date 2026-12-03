/**
 * 批量写策略与纯平移的包围盒传播。
 *
 * - 空表 batchInsert：Morton 打包直写 shadow，失败再 STR 排序后逐行 INSERT。
 * - 非空 batchInsert：只做 STR 排序后 INSERT，不整表重建。
 * - update / upsert+delete：行数不超过 10000 且低于全表 50% 时 Upsert；
 *   否则 RecreateMerged。更新优先 shadow 原地改 MBR，失败再合并后 DROP 重建。
 * - batchDelete：shadow 原地摘单元；叶被摘空则过滤全表后打包重建。
 * - translateObjects：子树 shiftBy，祖先按深度自底向上重聚合；
 *   只写脏节点，不默认 drop + Morton 全表重建。
 */
import { normalizeBounds, shiftBy } from "./bounds";
import {
  RTREE_RECREATE_RATIO,
  RTREE_UPSERT_MAX_ROWS,
  RTreeBulkUpdateStrategy,
  RTreeError,
  type ObjectNodeRecord,
  type RTreeBatchWriteResult,
  type RTreeRow,
} from "./types";

export function chooseBulkUpdateStrategy(updateCount: number, totalCount: number): RTreeBulkUpdateStrategy {
  if (totalCount <= 0 || updateCount <= 0) return RTreeBulkUpdateStrategy.Upsert;
  if (updateCount >= totalCount) return RTreeBulkUpdateStrategy.RecreateMerged;
  if (updateCount > RTREE_UPSERT_MAX_ROWS) return RTreeBulkUpdateStrategy.RecreateMerged;
  if (updateCount >= totalCount * RTREE_RECREATE_RATIO) return RTreeBulkUpdateStrategy.RecreateMerged;
  return RTreeBulkUpdateStrategy.Upsert;
}

/** 同 id 用补丁覆盖，保留原表顺序。 */
export function mergeRtreeRows(allRows: readonly RTreeRow[], patchRows: readonly RTreeRow[]): RTreeRow[] {
  const patchById = new Map<number, RTreeRow>();
  for (const row of patchRows) patchById.set(row.id, row);
  return allRows.map((row) => ({ ...(patchById.get(row.id) ?? row) }));
}

/** 删除优先于 upsert。既有行保持原顺序，新 id 追加在后。 */
export function mergeUpsertDeleteRows(
  existingRows: readonly RTreeRow[],
  upsertRows: readonly RTreeRow[],
  deleteIds: ReadonlySet<number>,
): RTreeRow[] {
  const upsertById = new Map<number, RTreeRow>();
  for (const row of upsertRows) {
    if (!deleteIds.has(row.id)) upsertById.set(row.id, row);
  }
  const merged: RTreeRow[] = [];
  const seen = new Set<number>();
  for (const row of existingRows) {
    if (deleteIds.has(row.id)) continue;
    merged.push({ ...(upsertById.get(row.id) ?? row) });
    seen.add(row.id);
  }
  for (const row of upsertById.values()) {
    if (seen.has(row.id)) continue;
    merged.push({ ...row });
    seen.add(row.id);
  }
  return merged;
}

export function computeUpsertDeleteStats(
  existingIds: ReadonlySet<number>,
  upsertRows: readonly RTreeRow[],
  deleteIds: ReadonlySet<number>,
): RTreeBatchWriteResult {
  const result: RTreeBatchWriteResult = { insertedCount: 0, updatedCount: 0, deletedCount: 0 };
  for (const id of deleteIds) {
    if (existingIds.has(id)) result.deletedCount++;
  }
  for (const row of upsertRows) {
    if (deleteIds.has(row.id)) continue;
    if (existingIds.has(row.id)) result.updatedCount++;
    else result.insertedCount++;
  }
  return result;
}

export interface TranslateBoundsPlan {
  rows: RTreeRow[];
  dirty: RTreeRow[];
}

/**
 * 纯平移：子树行直接偏移；祖先按到根距离从深到浅，用直接子节点的盒重聚合。
 * 盒未变化的祖先不进入脏集。
 */
export function translateObjectBounds(
  rows: readonly RTreeRow[],
  nodes: readonly ObjectNodeRecord[],
  objectIds: readonly number[],
  dx: number,
  dy: number,
): TranslateBoundsPlan {
  const nodeById = new Map<number, ObjectNodeRecord>();
  const nodeByObject = new Map<number, ObjectNodeRecord>();
  const childrenByParent = new Map<number, number[]>();
  for (const node of nodes) {
    nodeById.set(node.id, node);
    nodeByObject.set(node.objectId, node);
    if (node.parentNodeId !== 0) {
      const kids = childrenByParent.get(node.parentNodeId);
      if (kids) kids.push(node.id);
      else childrenByParent.set(node.parentNodeId, [node.id]);
    }
  }

  const subtree = new Set<number>();
  const ancestorNodes = new Set<number>();
  for (const objectId of objectIds) {
    if (objectId <= 0) continue;
    const root = nodeByObject.get(objectId);
    if (!root) {
      throw new RTreeError(`object_node row not found for object ${objectId}.`);
    }
    const stack = [root.id];
    while (stack.length > 0) {
      const nodeId = stack.pop()!;
      if (subtree.has(nodeId)) continue;
      subtree.add(nodeId);
      const kids = childrenByParent.get(nodeId);
      if (!kids) continue;
      for (const childId of kids) stack.push(childId);
    }
    let parentId = root.parentNodeId;
    while (parentId > 0) {
      if (ancestorNodes.has(parentId)) break;
      ancestorNodes.add(parentId);
      const parent = nodeById.get(parentId);
      if (!parent) break;
      parentId = parent.parentNodeId;
    }
  }

  const next = rows.map((row) => ({ ...row }));
  const rowIndex = new Map<number, number>();
  for (let i = 0; i < next.length; i++) rowIndex.set(next[i]!.id, i);
  const dirtyIds = new Set<number>();

  for (const nodeId of subtree) {
    const node = nodeById.get(nodeId);
    if (!node) continue;
    const idx = rowIndex.get(node.objectId);
    if (idx === undefined) continue;
    shiftBy(next[idx]!, dx, dy);
    dirtyIds.add(node.objectId);
  }

  const ancestors = [...ancestorNodes];
  const depthByAncestor = new Map<number, number>();
  for (const id of ancestors) {
    let depth = 0;
    let walk = id;
    while (walk > 0) {
      const node = nodeById.get(walk);
      if (!node) break;
      depth++;
      walk = node.parentNodeId;
    }
    depthByAncestor.set(id, depth);
  }
  ancestors.sort((a, b) => (depthByAncestor.get(b) ?? 0) - (depthByAncestor.get(a) ?? 0));

  for (const nodeId of ancestors) {
    const node = nodeById.get(nodeId);
    if (!node) continue;
    let minx = 0;
    let maxx = 0;
    let miny = 0;
    let maxy = 0;
    let valid = false;
    const kids = childrenByParent.get(nodeId);
    if (kids) {
      for (const childId of kids) {
        const child = nodeById.get(childId);
        if (!child) continue;
        const idx = rowIndex.get(child.objectId);
        if (idx === undefined) continue;
        const row = next[idx]!;
        if (!valid) {
          minx = row.minx;
          maxx = row.maxx;
          miny = row.miny;
          maxy = row.maxy;
          valid = true;
        } else {
          minx = Math.min(minx, row.minx);
          maxx = Math.max(maxx, row.maxx);
          miny = Math.min(miny, row.miny);
          maxy = Math.max(maxy, row.maxy);
        }
      }
    }
    if (!valid) continue;
    const idx = rowIndex.get(node.objectId);
    if (idx === undefined) continue;
    const row = next[idx]!;
    if (row.minx !== minx || row.maxx !== maxx || row.miny !== miny || row.maxy !== maxy) {
      row.minx = minx;
      row.maxx = maxx;
      row.miny = miny;
      row.maxy = maxy;
      normalizeBounds(row);
      dirtyIds.add(node.objectId);
    }
  }

  const dirty: RTreeRow[] = [];
  for (const id of dirtyIds) {
    const idx = rowIndex.get(id);
    if (idx !== undefined) dirty.push(next[idx]!);
  }
  return { rows: next, dirty };
}
