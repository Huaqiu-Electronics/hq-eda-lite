/**
 * Morton 打包建树、STR 预排序，以及 shadow 节点的原地删改。
 * 对齐 RTreeDAO.cpp 中 buildPackedTree / sortRtreeRowsStr /
 * deleteRtreeRowsInPlaceImpl / updateRtreeRowsInPlaceImpl。
 */
import { normalizeBounds } from "./bounds";
import {
  getBE16,
  getBE64,
  getBEF32,
  mortonInterleave,
  putBE16,
  readCells,
  rtreeValueDown,
  rtreeValueUp,
  writeCell,
  type RTreeCell,
} from "./codec";
import {
  RTREE_CELL_BYTES,
  RTREE_DEFAULT_NODE_SIZE,
  RTREE_MAX_DEPTH,
  RTreeError,
  errorText,
  type RTreeRow,
} from "./types";

export interface PackNode {
  leaf: boolean;
  level: number;
  minx: number;
  maxx: number;
  miny: number;
  maxy: number;
  nodeno: number;
  parentIndex: number;
  entries: number[];
  children: number[];
}

export interface PackedTree {
  nodes: PackNode[];
  rMinx: Float64Array;
  rMaxx: Float64Array;
  rMiny: Float64Array;
  rMaxy: Float64Array;
  rootIndex: number;
  treeDepth: number;
}

export interface ShadowNode {
  nodeno: number;
  data: Buffer;
}

export interface ShadowParent {
  nodeno: number;
  parentnode: number;
}

export interface ShadowRowRef {
  index: number;
  nodeno: number;
}

export interface ShadowPayload {
  nodes: ShadowNode[];
  parents: ShadowParent[];
  rowRefs: ShadowRowRef[];
  nodeSize: number;
  treeDepth: number;
}

interface NodeMbr {
  minx: number;
  maxx: number;
  miny: number;
  maxy: number;
  valid: boolean;
}

function emptyMbr(): NodeMbr {
  return { minx: 0, maxx: 0, miny: 0, maxy: 0, valid: false };
}

/** 与 C++ 分支一致：无效 MBR 在首次赋值时保留，之后仍参与 min/max。 */
function accMbr(mbr: NodeMbr, next: NodeMbr): NodeMbr {
  if (!mbr.valid) return { ...next };
  return {
    minx: Math.min(mbr.minx, next.minx),
    maxx: Math.max(mbr.maxx, next.maxx),
    miny: Math.min(mbr.miny, next.miny),
    maxy: Math.max(mbr.maxy, next.maxy),
    valid: true,
  };
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * STR：先按 layer、中心 X 排序，再按 sqrt(n) 条切片按 layer、中心 Y 排序。
 * 供非空表批量 INSERT 与打包失败后的回退路径使用。
 */
export function sortRtreeRowsStr(rows: RTreeRow[]): void {
  if (rows.length < 2) return;
  const centerX = (row: RTreeRow) => (row.minx + row.maxx) * 0.5;
  const centerY = (row: RTreeRow) => (row.miny + row.maxy) * 0.5;
  rows.sort((left, right) => {
    if (left.layer !== right.layer) return left.layer - right.layer;
    return centerX(left) - centerX(right);
  });
  const sliceCount = Math.max(1, Math.trunc(Math.sqrt(rows.length)));
  const sliceSize = Math.max(1, Math.trunc((rows.length + sliceCount - 1) / sliceCount));
  for (let offset = 0; offset < rows.length; offset += sliceSize) {
    const end = Math.min(offset + sliceSize, rows.length);
    const slice = rows.slice(offset, end);
    slice.sort((left, right) => {
      if (left.layer !== right.layer) return left.layer - right.layer;
      return centerY(left) - centerY(right);
    });
    for (let i = 0; i < slice.length; i++) rows[offset + i] = slice[i]!;
  }
}

export function maxCellsForNodeSize(nodeSize: number): number {
  return Math.trunc((nodeSize - 4) / RTREE_CELL_BYTES);
}

/**
 * 以中心点 Morton 码打包。叶节点按 maxCells 切分，再逐层向上合并到根。
 */
export function buildPackedTree(rows: readonly RTreeRow[], maxCells: number): PackedTree | null {
  const n = rows.length;
  if (n <= 0 || maxCells < 2) return null;

  const rMinx = new Float64Array(n);
  const rMaxx = new Float64Array(n);
  const rMiny = new Float64Array(n);
  const rMaxy = new Float64Array(n);
  let bMinx = rows[0]!.minx;
  let bMaxx = rows[0]!.maxx;
  let bMiny = rows[0]!.miny;
  let bMaxy = rows[0]!.maxy;
  for (let i = 0; i < n; i++) {
    const row = rows[i]!;
    rMinx[i] = rtreeValueDown(row.minx);
    rMaxx[i] = rtreeValueUp(row.maxx);
    rMiny[i] = rtreeValueDown(row.miny);
    rMaxy[i] = rtreeValueUp(row.maxy);
    bMinx = Math.min(bMinx, row.minx);
    bMaxx = Math.max(bMaxx, row.maxx);
    bMiny = Math.min(bMiny, row.miny);
    bMaxy = Math.max(bMaxy, row.maxy);
  }
  const spanX = bMaxx - bMinx > 0 ? bMaxx - bMinx : 1;
  const spanY = bMaxy - bMiny > 0 ? bMaxy - bMiny : 1;

  const sortKeys = new Array<bigint>(n);
  for (let i = 0; i < n; i++) {
    const row = rows[i]!;
    const cx = (row.minx + row.maxx) * 0.5;
    const cy = (row.miny + row.maxy) * 0.5;
    const nx = Math.trunc(clamp01((cx - bMinx) / spanX) * 65535);
    const ny = Math.trunc(clamp01((cy - bMiny) / spanY) * 65535);
    sortKeys[i] = (BigInt(mortonInterleave(nx, ny)) << 32n) | BigInt(i >>> 0);
  }
  const order = sortKeys
    .map((key, index) => ({ key, index }))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
    .map((item) => Number(item.key & 0xffffffffn));

  const nodes: PackNode[] = [];
  let currentLevel: number[] = [];
  for (let offset = 0; offset < n; offset += maxCells) {
    const end = Math.min(offset + maxCells, n);
    const node: PackNode = {
      leaf: true,
      level: 0,
      minx: 0,
      maxx: 0,
      miny: 0,
      maxy: 0,
      nodeno: 0,
      parentIndex: -1,
      entries: [],
      children: [],
    };
    let first = true;
    for (let k = offset; k < end; k++) {
      const idx = order[k]!;
      node.entries.push(idx);
      if (first) {
        node.minx = rMinx[idx]!;
        node.maxx = rMaxx[idx]!;
        node.miny = rMiny[idx]!;
        node.maxy = rMaxy[idx]!;
        first = false;
      } else {
        node.minx = Math.min(node.minx, rMinx[idx]!);
        node.maxx = Math.max(node.maxx, rMaxx[idx]!);
        node.miny = Math.min(node.miny, rMiny[idx]!);
        node.maxy = Math.max(node.maxy, rMaxy[idx]!);
      }
    }
    nodes.push(node);
    currentLevel.push(nodes.length - 1);
  }

  let level = 1;
  while (currentLevel.length > 1) {
    const nextLevel: number[] = [];
    for (let offset = 0; offset < currentLevel.length; offset += maxCells) {
      const end = Math.min(offset + maxCells, currentLevel.length);
      const node: PackNode = {
        leaf: false,
        level,
        minx: 0,
        maxx: 0,
        miny: 0,
        maxy: 0,
        nodeno: 0,
        parentIndex: -1,
        entries: [],
        children: [],
      };
      let first = true;
      for (let k = offset; k < end; k++) {
        const childIndex = currentLevel[k]!;
        node.children.push(childIndex);
        const child = nodes[childIndex]!;
        if (first) {
          node.minx = child.minx;
          node.maxx = child.maxx;
          node.miny = child.miny;
          node.maxy = child.maxy;
          first = false;
        } else {
          node.minx = Math.min(node.minx, child.minx);
          node.maxx = Math.max(node.maxx, child.maxx);
          node.miny = Math.min(node.miny, child.miny);
          node.maxy = Math.max(node.maxy, child.maxy);
        }
      }
      nodes.push(node);
      const parentIndex = nodes.length - 1;
      for (const childIndex of node.children) nodes[childIndex]!.parentIndex = parentIndex;
      nextLevel.push(parentIndex);
    }
    currentLevel = nextLevel;
    level++;
  }

  const rootIndex = currentLevel[0]!;
  return {
    nodes,
    rMinx,
    rMaxx,
    rMiny,
    rMaxy,
    rootIndex,
    treeDepth: nodes[rootIndex]!.level,
  };
}

export function assignPackedNodeNumbers(tree: PackedTree): void {
  const nodes = tree.nodes;
  nodes[tree.rootIndex]!.nodeno = 1;
  let nextNodeNo = 2;
  const bfs = [tree.rootIndex];
  for (let head = 0; head < bfs.length; head++) {
    const node = nodes[bfs[head]!]!;
    if (node.leaf) continue;
    for (const childIndex of node.children) {
      nodes[childIndex]!.nodeno = nextNodeNo++;
      bfs.push(childIndex);
    }
  }
}

function encodeNode(node: PackNode, tree: PackedTree, rows: readonly RTreeRow[], nodeSize: number): Buffer {
  const blob = Buffer.alloc(nodeSize);
  putBE16(blob, 0, node.nodeno === 1 ? tree.treeDepth : 0);
  const cellCount = node.leaf ? node.entries.length : node.children.length;
  putBE16(blob, 2, cellCount);
  let off = 4;
  if (node.leaf) {
    for (const idx of node.entries) {
      const row = rows[idx]!;
      writeCell(blob, off, row.id, tree.rMinx[idx]!, tree.rMaxx[idx]!, tree.rMiny[idx]!, tree.rMaxy[idx]!);
      off += RTREE_CELL_BYTES;
    }
  } else {
    for (const childIndex of node.children) {
      const child = tree.nodes[childIndex]!;
      writeCell(blob, off, child.nodeno, child.minx, child.maxx, child.miny, child.maxy);
      off += RTREE_CELL_BYTES;
    }
  }
  return blob;
}

/** 把内存树编码成 _node / _parent / 叶 rowid 映射。 */
export function buildShadowPayload(rows: readonly RTreeRow[], nodeSize = RTREE_DEFAULT_NODE_SIZE): ShadowPayload | null {
  const maxCells = maxCellsForNodeSize(nodeSize);
  if (maxCells < 2) {
    throw new RTreeError(`Unexpected RTree node size: ${nodeSize}`);
  }
  const tree = buildPackedTree(rows, maxCells);
  if (!tree) return null;
  assignPackedNodeNumbers(tree);

  const nodes = tree.nodes
    .map((node, index) => ({ node, index }))
    .sort((left, right) => left.node.nodeno - right.node.nodeno)
    .map(({ node }) => ({ nodeno: node.nodeno, data: encodeNode(node, tree, rows, nodeSize) }));

  const leafOf = new Array<number>(rows.length).fill(0);
  for (const node of tree.nodes) {
    if (!node.leaf) continue;
    for (const idx of node.entries) leafOf[idx] = node.nodeno;
  }
  const rowRefs = leafOf.map((nodeno, index) => ({ index, nodeno }));
  rowRefs.sort((left, right) => rows[left.index]!.id - rows[right.index]!.id);

  const parents: ShadowParent[] = [];
  for (const node of tree.nodes) {
    if (node.parentIndex < 0) continue;
    parents.push({ nodeno: node.nodeno, parentnode: tree.nodes[node.parentIndex]!.nodeno });
  }
  parents.sort((left, right) => left.nodeno - right.nodeno || left.parentnode - right.parentnode);

  return { nodes, parents, rowRefs, nodeSize, treeDepth: tree.treeDepth };
}

export function indexNodesByHeight(nodeBlobs: Map<number, Buffer>): { treeDepth: number; byHeight: number[][] } {
  const root = nodeBlobs.get(1);
  if (!root || root.length < 4) {
    throw new RTreeError("RTree root node (nodeno=1) missing.");
  }
  const treeDepth = getBE16(root, 0);
  if (treeDepth > RTREE_MAX_DEPTH) {
    throw new RTreeError(`Unexpected RTree depth: ${treeDepth}`);
  }
  const byHeight: number[][] = Array.from({ length: treeDepth + 1 }, () => []);
  byHeight[treeDepth]!.push(1);
  for (let h = treeDepth; h > 0; h--) {
    const nextLevel = byHeight[h - 1]!;
    for (const nodeNo of byHeight[h]!) {
      const blob = nodeBlobs.get(nodeNo);
      if (!blob || blob.length < 4) continue;
      const cellCount = getBE16(blob, 2);
      for (let c = 0; c < cellCount; c++) {
        const off = 4 + c * RTREE_CELL_BYTES;
        if (off + 8 > blob.length) break;
        nextLevel.push(getBE64(blob, off));
      }
    }
  }
  return { treeDepth, byHeight };
}

function cellMbr(blob: Buffer, offset: number): NodeMbr {
  return {
    minx: getBEF32(blob, offset + 8),
    maxx: getBEF32(blob, offset + 12),
    miny: getBEF32(blob, offset + 16),
    maxy: getBEF32(blob, offset + 20),
    valid: true,
  };
}

/**
 * 从叶节点摘除 id，并自底向上重写祖先 MBR。
 * 任一叶被摘空时失败，调用方改为过滤后整表重建。
 */
export function deleteRowsInPlace(
  nodeBlobs: Map<number, Buffer>,
  deleteIds: ReadonlySet<number>,
): { ok: true; blobs: Map<number, Buffer> } | { ok: false; error: string } {
  let indexed: { treeDepth: number; byHeight: number[][] };
  try {
    indexed = indexNodesByHeight(nodeBlobs);
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
  const { treeDepth, byHeight } = indexed;
  const nodeMbr = new Map<number, NodeMbr>();
  const rewritten = new Map<number, Buffer>();

  for (const leafNo of byHeight[0]!) {
    const blob = nodeBlobs.get(leafNo);
    if (!blob || blob.length < 4) continue;
    const cellCount = getBE16(blob, 2);
    const out = Buffer.alloc(blob.length);
    let kept = 0;
    let writeOff = 4;
    let mbr = emptyMbr();
    for (let c = 0; c < cellCount; c++) {
      const off = 4 + c * RTREE_CELL_BYTES;
      if (off + RTREE_CELL_BYTES > blob.length) break;
      const rowId = getBE64(blob, off);
      if (deleteIds.has(rowId)) continue;
      blob.copy(out, writeOff, off, off + RTREE_CELL_BYTES);
      writeOff += RTREE_CELL_BYTES;
      kept++;
      mbr = accMbr(mbr, cellMbr(blob, off));
    }
    if (kept === 0) {
      return { ok: false, error: "empty-leaf-after-delete (fallback to repack)" };
    }
    putBE16(out, 0, 0);
    putBE16(out, 2, kept);
    rewritten.set(leafNo, out);
    nodeMbr.set(leafNo, mbr);
  }

  for (let h = 1; h <= treeDepth; h++) {
    for (const nodeNo of byHeight[h]!) {
      const blob = nodeBlobs.get(nodeNo);
      if (!blob || blob.length < 4) continue;
      const cellCount = getBE16(blob, 2);
      const out = Buffer.alloc(blob.length);
      putBE16(out, 0, nodeNo === 1 ? treeDepth : 0);
      putBE16(out, 2, cellCount);
      let mbr = emptyMbr();
      for (let c = 0; c < cellCount; c++) {
        const off = 4 + c * RTREE_CELL_BYTES;
        if (off + RTREE_CELL_BYTES > blob.length) break;
        const childNo = getBE64(blob, off);
        const child = nodeMbr.get(childNo) ?? emptyMbr();
        writeCell(out, off, childNo, child.minx, child.maxx, child.miny, child.maxy);
        mbr = accMbr(mbr, child);
      }
      nodeMbr.set(nodeNo, mbr);
      rewritten.set(nodeNo, out);
    }
  }
  return { ok: true, blobs: rewritten };
}

/**
 * 按 id 改叶单元包围盒，仅把变脏的节点向上推 MBR。
 * requireFullCoverage 为真时，补丁必须覆盖每一个已有叶单元。
 */
export function updateRowsInPlace(
  nodeBlobs: Map<number, Buffer>,
  patchRows: readonly RTreeRow[],
  requireFullCoverage: boolean,
): { ok: true; dirty: Map<number, Buffer> } | { ok: false; error: string } {
  if (patchRows.length === 0) return { ok: false, error: "No RTree rows to update." };
  let indexed: { treeDepth: number; byHeight: number[][] };
  try {
    indexed = indexNodesByHeight(nodeBlobs);
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }

  const patchById = new Map<number, RTreeRow>();
  for (const row of patchRows) patchById.set(row.id, row);
  const { treeDepth, byHeight } = indexed;
  const nodeMbr = new Map<number, NodeMbr>();
  const dirty = new Map<number, Buffer>();
  const dirtySet = new Set<number>();
  let patchedCells = 0;
  let existingRowCount = 0;

  for (const leafNo of byHeight[0]!) {
    const source = nodeBlobs.get(leafNo);
    if (!source || source.length < 4) continue;
    const blob = Buffer.from(source);
    const cellCount = getBE16(blob, 2);
    let leafDirty = false;
    let mbr = emptyMbr();
    for (let c = 0; c < cellCount; c++) {
      const off = 4 + c * RTREE_CELL_BYTES;
      if (off + RTREE_CELL_BYTES > blob.length) break;
      existingRowCount++;
      const rowId = getBE64(blob, off);
      const patch = patchById.get(rowId);
      if (patch) {
        const minx = rtreeValueDown(patch.minx);
        const maxx = rtreeValueUp(patch.maxx);
        const miny = rtreeValueDown(patch.miny);
        const maxy = rtreeValueUp(patch.maxy);
        writeCell(blob, off, rowId, minx, maxx, miny, maxy);
        leafDirty = true;
        patchedCells++;
      }
      mbr = accMbr(mbr, cellMbr(blob, off));
    }
    nodeMbr.set(leafNo, mbr);
    if (leafDirty) {
      dirty.set(leafNo, blob);
      dirtySet.add(leafNo);
    }
  }

  for (let h = 1; h <= treeDepth; h++) {
    for (const nodeNo of byHeight[h]!) {
      const source = nodeBlobs.get(nodeNo);
      if (!source || source.length < 4) continue;
      const blob = Buffer.from(source);
      const cellCount = getBE16(blob, 2);
      let nodeDirty = false;
      let mbr = emptyMbr();
      for (let c = 0; c < cellCount; c++) {
        const off = 4 + c * RTREE_CELL_BYTES;
        if (off + RTREE_CELL_BYTES > blob.length) break;
        const childNo = getBE64(blob, off);
        const child = nodeMbr.get(childNo) ?? emptyMbr();
        if (dirtySet.has(childNo)) {
          writeCell(blob, off, childNo, child.minx, child.maxx, child.miny, child.maxy);
          nodeDirty = true;
        }
        mbr = accMbr(mbr, child);
      }
      nodeMbr.set(nodeNo, mbr);
      if (nodeDirty) {
        dirty.set(nodeNo, blob);
        dirtySet.add(nodeNo);
      }
    }
  }

  if (requireFullCoverage && (patchedCells !== existingRowCount || patchedCells !== patchById.size)) {
    return {
      ok: false,
      error: `in-place full-coverage not satisfied (patched ${patchedCells} / existing ${existingRowCount} / distinct-patch ${patchById.size})`,
    };
  }
  if (patchedCells === 0) return { ok: true, dirty: new Map() };
  return { ok: true, dirty };
}

/** 从叶单元回填几何。辅助列由调用方从 _rowid 填好。 */
export function fillBoundsFromLeaves(rows: RTreeRow[], nodeBlobs: Map<number, Buffer>): void {
  const { byHeight } = indexNodesByHeight(nodeBlobs);
  const n = rows.length;
  if (n === 0) return;
  const minId = rows[0]!.id;
  const maxId = rows[n - 1]!.id;
  const dense = maxId - minId + 1 === n;
  const idToIndex = new Map<number, number>();
  if (!dense) {
    for (let i = 0; i < n; i++) idToIndex.set(rows[i]!.id, i);
  }
  for (const nodeNo of byHeight[0]!) {
    const blob = nodeBlobs.get(nodeNo);
    if (!blob) continue;
    for (const cell of readCells(blob)) {
      let idx = -1;
      if (dense) {
        if (cell.id < minId || cell.id > maxId) continue;
        idx = cell.id - minId;
      } else {
        const found = idToIndex.get(cell.id);
        if (found === undefined) continue;
        idx = found;
      }
      const row = rows[idx];
      if (!row) continue;
      row.minx = cell.minx;
      row.maxx = cell.maxx;
      row.miny = cell.miny;
      row.maxy = cell.maxy;
    }
  }
  for (const row of rows) normalizeBounds(row);
}

export function cellsOf(blob: Buffer): RTreeCell[] {
  return readCells(blob);
}
