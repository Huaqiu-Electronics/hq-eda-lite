import { KicadNode, atomAt, child, prop1 } from "./sexp";
import { arcFromSME, parseArc, parseCircle, readLayer, readStrokeType, readStrokeWidth, readXy } from "./scanUtil";
import { cubicBezierPolylineMaxError } from "../geometry/bezier";
import { KicadArc, KicadBoard, KicadCircle } from "./types";
import { calcArcCenterIu, iuToMm, kiRound, mmToIu } from "./kicadGerberPlot";

/** `gr_curve` / `fp_curve` 控制点 → graphics 折线段（KiCad Gerber 弦高 10nm）。 */
export function pushCubicCurveLines(
  board: KicadBoard,
  ctrl: { xMm: number; yMm: number }[],
  widthMm: number,
  layer: string,
  ownerRef: string,
): void {
  if (ctrl.length < 4) return;
  const p0 = ctrl[0];
  const p1 = ctrl[1];
  const p2 = ctrl[2];
  const p3 = ctrl[3];
  const edgeCuts = /edge\.cuts/i.test(layer);
  // Edge.Cuts：端点拓扑边只拼板框；折线出图且 isTarget，避免短边与拼接容差互伤。
  if (edgeCuts) {
    board.graphics.push({
      x1Mm: p0.xMm,
      y1Mm: p0.yMm,
      x2Mm: p3.xMm,
      y2Mm: p3.yMm,
      widthMm,
      layer,
      ownerRef,
      outlineOnly: true,
    });
  }
  const poly = cubicBezierPolylineMaxError(
    p0.xMm,
    p0.yMm,
    p1.xMm,
    p1.yMm,
    p2.xMm,
    p2.yMm,
    p3.xMm,
    p3.yMm,
  );
  for (let i = 1; i < poly.xs.length; i++) {
    board.graphics.push({
      x1Mm: poly.xs[i - 1],
      y1Mm: poly.ys[i - 1],
      x2Mm: poly.xs[i],
      y2Mm: poly.ys[i],
      widthMm,
      layer,
      ownerRef,
      isTarget: edgeCuts || undefined,
    });
  }
}

export function numProp(node: KicadNode, name: string, fallback = 0): number {
  const v = Number(prop1(node, name));
  return Number.isFinite(v) ? v : fallback;
}

/**
 * `(layer X)` 或 `(layers A B …)`；多一层推一条。
 * 走线（0765）与图元（0060/0599 Cu+Mask）共用。
 */
export function readLayerList(node: KicadNode): string[] {
  const layersN = child(node, "layers");
  if (layersN) {
    const out: string[] = [];
    for (let i = 1; i < layersN.kids.length; i++) {
      const a = atomAt(layersN, i);
      if (a) out.push(a);
    }
    if (out.length) return out;
  }
  const one = prop1(node, "layer");
  return one ? [one] : [];
}

/** 多层层表展开时必须拷点环：共享 pts 会被 flipKicadBoardYToHq 翻两次回到原 Y（0969）。 */
export function clonePts(pts: { xMm: number; yMm: number; isArc?: boolean; cxMm?: number; cyMm?: number; radiusMm?: number; clockwise?: boolean }[]) {
  return pts.map((p) => ({ ...p }));
}

export function parseArcNode(node: KicadNode): KicadArc | null {
  const pts = ["start", "mid", "end"].map(name => readXy(node, name));
  // PCB_SHAPE::GetRadius 对重合的三点弧也返回至少 1 IU，描边端帽仍有铜。
  // 先按 KiCad 的整数纳米解析，再判断同点，不能按毫米距离设置容差。
  if (pts.every(p => p != null)) {
    const points = pts.map(p => ({ x: mmToIu(p!.x), y: mmToIu(p!.y) }));
    const first = points[0];
    if (points.every(p => p.x === first.x && p.y === first.y)) {
      const x = iuToMm(first.x), y = iuToMm(first.y);
      return { x1Mm: x, y1Mm: y, x2Mm: x, y2Mm: y, mxMm: x, myMm: y,
        cxMm: x, cyMm: y, radiusMm: iuToMm(1), clockwise: false, fullCircle: true,
        widthMm: readStrokeWidth(node, 0.15), strokeType: readStrokeType(node),
        layer: readLayer(node) || prop1(node, "layer"), ownerRef: "" };
    }
  }
  const parsed = parseArc(node) || arcFromSME(node);
  if (!parsed) return null;
  // PCB_SHAPE 在读入局部三点时就固定整数圆心；之后只做刚体变换。
  // 若等到板坐标再求圆，平移和旋转会改变 CalcArcCenter 的误差取整。
  if (parsed.mxMm != null && parsed.myMm != null && !parsed.fullCircle) {
    const center = calcArcCenterIu(mmToIu(parsed.x1Mm), mmToIu(parsed.y1Mm),
      mmToIu(parsed.mxMm), mmToIu(parsed.myMm), mmToIu(parsed.x2Mm), mmToIu(parsed.y2Mm));
    parsed.cxMm = iuToMm(kiRound(center.x));
    parsed.cyMm = iuToMm(kiRound(center.y));
    parsed.radiusMm = Math.hypot(parsed.x1Mm - parsed.cxMm, parsed.y1Mm - parsed.cyMm);
  }
  return {
    ...parsed,
    widthMm: readStrokeWidth(node, 0.15),
    strokeType: readStrokeType(node),
    // 层由调用方按 readLayerList 展开；此处仅保留单层兼容字段。
    layer: readLayer(node) || prop1(node, "layer"),
    ownerRef: parsed.ownerRef || "",
  };
}

/** 仅三种显式填充方式生成网格，空白与实心沿用原入口。 */
export function readHatch(node: KicadNode): import("./types").HatchMode | undefined {
  const mode = prop1(node, "fill");
  return mode === "hatch" || mode === "reverse_hatch" || mode === "cross_hatch" ? mode : undefined;
}

export function readFilled(node: KicadNode): boolean {
  const fill = child(node, "fill");
  return (
    !!fill &&
    (atomAt(fill, 1) === "yes" ||
      atomAt(fill, 1) === "solid" ||
      atomAt(fill, 1) === "true")
  );
}

/** 单个外层铜图元同时开窗时，阻焊描边使用两侧外扩量。显式零覆盖板级设置。 */
export function polygonPlotWidth(node: KicadNode, layers: string[], layer: string,
  widthMm: number, boardMarginMm: number): number {
  const copper = layer === "F.Mask" ? "F.Cu" : layer === "B.Mask" ? "B.Cu" : "";
  if (!copper || !layers.includes(copper)) return widthMm;
  const margin = child(node, "solder_mask_margin")
    ? numProp(node, "solder_mask_margin") : boardMarginMm;
  // 与 PCB_SHAPE 一样按整数纳米计算，空心图形不能产生负笔宽。
  return Math.max(0, Math.round(widthMm * 1e6) + 2 * Math.round(margin * 1e6)) / 1e6;
}

/** KiCad 圆和矩形的初始笔宽为零。只有省略 fill 时才由零宽决定实心。 */
export function closedShapePaint(node: KicadNode) {
  const widthMm = readStrokeWidth(node, 0);
  const filled = child(node, "fill") ? readFilled(node) : widthMm === 0;
  const hatch = readHatch(node);
  // 显式空心图形不能用零宽笔画。与 KiCad DEFAULT_LINE_WIDTH 一致。
  return { filled, hatch, widthMm: !filled && !hatch && widthMm <= 0 ? 0.1 : widthMm };
}

export function parseCircleNode(node: KicadNode): KicadCircle | null {
  const parsed = parseCircle(node);
  if (!parsed) return null;
  return {
    ...parsed,
    ...closedShapePaint(node),
    strokeType: readStrokeType(node),
    // 层由调用方按 readLayerList 展开。
    layer: readLayer(node) || prop1(node, "layer"),
    ownerRef: "",
  };
}
