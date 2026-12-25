import { assembleRingsMm } from "./fillRings";
import { KICAD_ARC_HIGH_DEF_IU, kicadInflatePathsRoundMm } from "./kicadClipperSync";
import { mmToStore } from "./layers";
import type { KicadBoard, KicadPoly, KicadPt } from "./types";

const xy = (p: KicadPt) => ({ x: p.xMm, y: p.yMm });

/**
 * KiCad GenerateLayerPoly 在 min_width>0 时以 clearance=min_width/2−1 调用
 * TransformShapeToPolygon。实心多边形因此 width=2×clearance>0，即使源线宽为 0
 * 也走 Inflate(width/2+maxError)。整层再 Deflate 并 BooleanAdd 精确面，留下
 * ERROR_OUTSIDE 外扩。导入侧先写入该外扩面，后续最小桥合并只收一次开窗。
 */
export function normalizeMaskPolygons(board: KicadBoard): void {
  if (!(board.setup.solderMaskMinWidthMm > 0)) return;
  const maxErrorIu =
    board.setup.maxErrorIu && board.setup.maxErrorIu > 0
      ? board.setup.maxErrorIu
      : KICAD_ARC_HIGH_DEF_IU;
  board.polys = board.polys.flatMap((poly): KicadPoly[] => {
    // 矩形、文字和弧段具有独立的出图规则，不能把弧段转成弦。
    if ((poly.layer !== "F.Mask" && poly.layer !== "B.Mask") ||
        !poly.filled || poly.fromRect || poly.isRenderCache || poly.widthMm < 0 ||
        poly.pts.length < 3 || poly.pts.some(pt => pt.isArc)) return [poly];
    const outer = poly.pts.map(xy);
    const holes = (poly.holes ?? []).map(h => h.map(xy));
    const amount = Math.trunc(mmToStore(poly.widthMm) / 2) + maxErrorIu;
    const paths = kicadInflatePathsRoundMm([{ outer, holes }], amount / 1e6, maxErrorIu);
    // 偏移可能产生多个岛。按闭环层级建立面和直属孔，子岛单独写入。
    const islands = assembleRingsMm(paths.map(ring => ring.map(p => ({ xMm: p.x, yMm: p.y }))));
    if (!islands) throw new Error("KiCad 阻焊实心多边形无法组成闭合面");
    return islands.map(({ outer, holes }) => ({ ...poly, pts: outer, holes, widthMm: 0 }));
  });
}
