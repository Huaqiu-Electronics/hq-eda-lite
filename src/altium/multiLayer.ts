import { bindInnerContours } from "./innerPad.js";
import type { AltiumBoard, AltiumSeg } from "./types.js";
import type { AltiumCuSlot } from "./layers.js";

/** MultiLayer 是跨层作用域。按 NEXT 链的物理顺序只投放正片走线，保留原网络。 */
function signals(count: number, stack: readonly AltiumCuSlot[] | null | undefined,
  emit: (index: number, layer: number) => void) {
  for (let i = 0; i < count; i++) {
    if (stack && stack.length >= 2) {
      const cu = stack[i];
      if (cu && !cu.isPlane) emit(i, cu.altiumIndex);
    } else {
      // 无显式叠层时与 altiumCopperIndex 的经典层序一致。
      emit(i, i === count - 1 ? 32 : i + 1);
    }
  }
}

/** ASCII 的空字段不等于零号铺铜，0xffff 为无父对象。 */
export function polygonOwner(row: ReadonlyMap<string, string>): number | undefined {
  const raw = row.get("POLYGON")?.trim();
  if (!raw || !/^\d+$/.test(raw) || row.get("NET")?.trim()) return;
  const slot = Number(raw);
  return slot < 0xffff ? slot : undefined;
}

/** 已避让的 Track/Arc 保留原笔画。网络来自同层有效的父槽，禁止按点落在 BASE 内补网。 */
export function bindPolygonNets(board: AltiumBoard): AltiumBoard {
  if (!board.polys.length) return board;
  const layers: number[] = [];
  signals(board.copperCount, board.stack.copper, (index, layer) => { layers[index] = layer; });
  const inherit = (p: { polyIndex?: number; netName: string; keepout?: boolean }, layer?: number) => {
    if (p.netName || p.keepout || p.polyIndex == null || p.polyIndex === 0xffff) return;
    const parent = board.polys[p.polyIndex];
    if (parent && parent.pts.length >= 3 && parent.altiumLayer === layer) p.netName = parent.netName;
  };
  for (const seg of board.segs) inherit(seg, layers[seg.layerIndex]);
  for (const arc of board.arcs) if (layers.includes(arc.altiumLayer)) inherit(arc, arc.altiumLayer);
  return board;
}

/** 普通铜段已有有效物理索引。只有非禁布跨层线才以未映射索引进入。 */
export function appendTrack(segs: AltiumSeg[], seg: AltiumSeg, count: number, stack?: readonly AltiumCuSlot[] | null) {
  if (seg.layerIndex >= 0) segs.push(seg);
  else signals(count, stack, layerIndex => segs.push({ ...seg, layerIndex }));
}

/** MultiLayer 的制造文字、矩形和自由实铜与走线共享物理正片层序。
 * 板框、挖槽、禁区、父铺铜和焊盘所属区域继续由各自的所有者消费。
 */
export function expandMultiGraphics(board: AltiumBoard): void {
  function expand<T extends { altiumLayer: number }>(rows: T[], accept: (r: T) => boolean): T[] {
    const multi = (r: T) => r.altiumLayer === 74 && accept(r);
    if (!rows.some(multi)) return rows;
    const result: T[] = [];
    for (const row of rows) {
      if (multi(row)) signals(board.copperCount, board.stack.copper, (_, altiumLayer) => result.push({ ...row, altiumLayer }));
      else result.push(row);
    }
    return result;
  }
  board.texts = expand(board.texts, () => true);
  board.fills = expand(board.fills, f => !f.keepout);
  board.regions = expand(board.regions, r => !r.keepout && !r.boardCutout && !r.boardOutline &&
    r.kind === 0 && r.polyIndex < 0 && r.padIndex == null);
}

/** 弧在导入时保留中心、半径、扫角和线宽，由走线写入器解析逻辑层号。 */
export function expandMultiArcs(board: AltiumBoard) {
  bindInnerContours(board);
  expandMultiGraphics(board);
  if (!board.arcs.some(a => a.altiumLayer === 74 && !a.keepout)) return board;
  const arcs: AltiumBoard["arcs"] = [];
  for (const arc of board.arcs) {
    if (arc.altiumLayer !== 74 || arc.keepout) arcs.push(arc);
    else signals(board.copperCount, board.stack.copper, (_, altiumLayer) => arcs.push({ ...arc, altiumLayer }));
  }
  board.arcs = arcs;
  return board;
}
