/**
 * @file drcRtree.js
 * @brief DRC 检查对象的内存 RTree：按最小包络框做邻域查询，坐标保持 DBU 精度。
 *
 * 板上 SQLite RTree 使用 float32，且索引的是原始表对象；DRC 会把焊盘按层展开、
 * 铜皮按实际填充外形建框，因此这里对本次检查对象单独建树。
 */

"use strict";

const NODE_SIZE = 16;

function unionBox(entries) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const e of entries) {
    if (e.minX < minX) minX = e.minX;
    if (e.minY < minY) minY = e.minY;
    if (e.maxX > maxX) maxX = e.maxX;
    if (e.maxY > maxY) maxY = e.maxY;
  }
  return { minX, minY, maxX, maxY };
}

function intersects(a, minX, minY, maxX, maxY) {
  return a.minX <= maxX && a.maxX >= minX && a.minY <= maxY && a.maxY >= minY;
}

/**
 * @param {Array<{ minX: number, minY: number, maxX: number, maxY: number }>} items
 * @returns {{ root: object|null, size: number }}
 */
function buildRTree(items) {
  const entries = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    const minX = Number(it.minX);
    const minY = Number(it.minY);
    const maxX = Number(it.maxX);
    const maxY = Number(it.maxY);
    if (![minX, minY, maxX, maxY].every(Number.isFinite)) continue;
    entries.push({
      i,
      minX: Math.min(minX, maxX),
      minY: Math.min(minY, maxY),
      maxX: Math.max(minX, maxX),
      maxY: Math.max(minY, maxY),
    });
  }
  if (!entries.length) return { root: null, size: 0 };

  const sorted = entries.slice().sort((a, b) => a.minX - b.minX || a.minY - b.minY);
  const leafCount = Math.ceil(sorted.length / NODE_SIZE);
  const sliceCount = Math.max(1, Math.ceil(Math.sqrt(leafCount)));
  const sliceSize = Math.ceil(sorted.length / sliceCount);
  let nodes = [];
  for (let s = 0; s < sorted.length; s += sliceSize) {
    const slice = sorted.slice(s, Math.min(sorted.length, s + sliceSize));
    slice.sort((a, b) => a.minY - b.minY || a.minX - b.minX);
    for (let i = 0; i < slice.length; i += NODE_SIZE) {
      const group = slice.slice(i, i + NODE_SIZE);
      nodes.push({ leaf: true, box: unionBox(group), entries: group });
    }
  }

  while (nodes.length > 1) {
    const packed = [];
    const nextCount = Math.ceil(nodes.length / NODE_SIZE);
    const nextSlice = Math.max(1, Math.ceil(Math.sqrt(nextCount)));
    const nextSize = Math.ceil(nodes.length / nextSlice);
    const level = nodes.map((node) => ({ ...node.box, child: node }));
    level.sort((a, b) => a.minX - b.minX || a.minY - b.minY);
    for (let s = 0; s < level.length; s += nextSize) {
      const slice = level.slice(s, Math.min(level.length, s + nextSize));
      slice.sort((a, b) => a.minY - b.minY || a.minX - b.minX);
      for (let i = 0; i < slice.length; i += NODE_SIZE) {
        const group = slice.slice(i, i + NODE_SIZE);
        packed.push({
          leaf: false,
          box: unionBox(group),
          children: group.map((g) => g.child),
        });
      }
    }
    nodes = packed;
  }
  return { root: nodes[0], size: entries.length };
}

function queryNode(node, minX, minY, maxX, maxY, out) {
  if (!node || !intersects(node.box, minX, minY, maxX, maxY)) return;
  if (node.leaf) {
    for (const e of node.entries) {
      if (intersects(e, minX, minY, maxX, maxY)) out.push(e.i);
    }
    return;
  }
  for (const child of node.children) queryNode(child, minX, minY, maxX, maxY, out);
}

/**
 * 查询与 `[minX,maxX] × [minY,maxY]` 相交的对象下标。
 * @param {{ root: object|null }} tree
 * @returns {number[]}
 */
function queryRTree(tree, minX, minY, maxX, maxY) {
  const out = [];
  if (!tree || !tree.root) return out;
  queryNode(tree.root, Math.min(minX, maxX), Math.min(minY, maxY), Math.max(minX, maxX), Math.max(minY, maxY), out);
  return out;
}

/** 当前对象包络框向外扩 margin 后的邻域查询。 */
function queryNeighbors(tree, item, margin) {
  const pad = Number.isFinite(margin) ? Math.max(0, margin) : 0;
  return queryRTree(tree, item.minX - pad, item.minY - pad, item.maxX + pad, item.maxY + pad);
}

function pairKey(i, j) {
  return i < j ? `${i}:${j}` : `${j}:${i}`;
}

module.exports = {
  NODE_SIZE,
  buildRTree,
  queryRTree,
  queryNeighbors,
  pairKey,
};
