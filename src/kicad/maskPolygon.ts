import { assembleRingsMm } from "./fillRings";
import { KICAD_ARC_HIGH_DEF_IU, kicadInflatePathsRoundMm, padUnionMm } from "./kicadClipperSync";
import { mmToStore } from "./layers";
import type { KicadBoard, KicadPoly, KicadPt } from "./types";

const xy = (p: KicadPt) => ({ x: p.xMm, y: p.yMm });

/**
 * KiCad GenerateLayerPoly 对带描边的实心多边形使用 ROUND 外扩和 ERROR_OUTSIDE。
 * 在转换为正式面之前处理线宽。后续整层最小阻焊桥合并只接收一次开窗。
 */
export function normalizeMaskPolygons(board: KicadBoard): void {
  if (!(board.setup.solderMaskMinWidthMm > 0)) return;
  board.polys = board.polys.flatMap((poly): KicadPoly[] => {
    // 矩形、文字和弧段具有独立的出图规则，不能把弧段转成弦。
    if ((poly.layer !== "F.Mask" && poly.layer !== "B.Mask") ||
        !poly.filled || poly.fromRect || poly.isRenderCache || poly.widthMm < 0 ||
        poly.pts.length < 3 || poly.pts.some(pt => pt.isArc)) return [poly];
    const outer = poly.pts.map(xy);
    const holes = (poly.holes ?? []).map(h => h.map(xy));
    const amount = Math.trunc(mmToStore(poly.widthMm) / 2) + KICAD_ARC_HIGH_DEF_IU;
    // 零线宽实心面已经包含开窗。按整数非零绕数消除往返割线，分离内孔，不再外扩。
    const paths = poly.widthMm === 0
      ? padUnionMm([outer], new Map([[outer, holes]]))
      : kicadInflatePathsRoundMm([{ outer, holes }], amount / 1e6);
    // 偏移可能产生多个岛。按闭环层级建立面和直属孔，子岛单独写入。
    const islands = assembleRingsMm(paths.map(ring => ring.map(p => ({ xMm: p.x, yMm: p.y }))));
    if (!islands) throw new Error("KiCad 阻焊实心多边形无法组成闭合面");
    return islands.map(({ outer, holes }) => ({ ...poly, pts: outer, holes, widthMm: 0 }));
  });
}
