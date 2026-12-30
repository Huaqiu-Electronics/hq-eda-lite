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

/** 普通铜段已有有效物理索引。只有非禁布跨层线才以未映射索引进入。 */
export function appendTrack(segs: AltiumSeg[], seg: AltiumSeg, count: number, stack?: readonly AltiumCuSlot[] | null) {
  if (seg.layerIndex >= 0) segs.push(seg);
  else signals(count, stack, layerIndex => segs.push({ ...seg, layerIndex }));
}

/** 弧在导入时保留中心、半径、扫角和线宽，由走线写入器解析逻辑层号。 */
export function expandMultiArcs(board: AltiumBoard) {
  if (!board.arcs.some(a => a.altiumLayer === 74 && !a.keepout)) return board;
  const arcs: AltiumBoard["arcs"] = [];
  for (const arc of board.arcs) {
    if (arc.altiumLayer !== 74 || arc.keepout) arcs.push(arc);
    else signals(board.copperCount, board.stack.copper, (_, altiumLayer) => arcs.push({ ...arc, altiumLayer }));
  }
  board.arcs = arcs;
  return board;
}
