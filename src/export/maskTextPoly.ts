/**
 * KiCad PlotSolderMaskLayer 在 min_width>0 时把笔画字收成多边形：
 * 每段 TransformOvalToPolygon（弦误差 0.005mm），Simplify，
 * 再按 ERROR_OUTSIDE 外扩 maxError。合并开窗另外外扩半桥宽。
 * 线段排版走与丝印相同的 addText，避免另写一套 Newstroke 锚点。
 */
import { assembleRingsMm } from "../kicad/fillRings";
import { kicadInflatePathsRoundMm, padUnionMm } from "../kicad/kicadClipperSync";
import { kicadOvalRing } from "../kicad/customPadUnion";

type Pt = { x: number; y: number };
type Island = { outer: Pt[]; holes: Pt[][] };

export type MaskTextStrokeOpts = {
  height: number;
  charWidth: number;
  strokeWidth: number;
  align: "left" | "center" | "right";
  valign: "baseline" | "bottom" | "center" | "top";
  angle: number;
  italic?: boolean;
  mirrorX?: boolean;
  layout: "kicad";
};

function captureStrokeSegments(
  xMm: number,
  yMm: number,
  text: string,
  opts: MaskTextStrokeOpts,
): Array<[number, number, number, number]> {
  const { addText } = require("@huaqiu/js-gerbv/lib/add-text.js") as {
    addText: (
      img: { addLine: (x1: number, y1: number, x2: number, y2: number, w: number) => void },
      x: number,
      y: number,
      text: string,
      opts: MaskTextStrokeOpts,
    ) => void;
  };
  const segs: Array<[number, number, number, number]> = [];
  addText(
    {
      addLine(x1, y1, x2, y2) {
        segs.push([x1, y1, x2, y2]);
      },
    },
    xMm,
    yMm,
    text,
    opts,
  );
  return segs;
}

function islandsFromRings(rings: Pt[][]): Island[] {
  const assembled = assembleRingsMm(
    rings.map((ring) => ring.map((p) => ({ xMm: p.x, yMm: p.y }))),
  );
  if (!assembled) return [];
  return assembled.map((island) => ({
    outer: island.outer.map((p) => ({ x: p.xMm, y: p.yMm })),
    holes: island.holes.map((hole) => hole.map((p) => ({ x: p.xMm, y: p.yMm }))),
  }));
}

function inflateIslands(islands: Island[], amountMm: number): Island[] {
  if (!(amountMm > 0) || !islands.length) return islands;
  const inflated = kicadInflatePathsRoundMm(
    islands.map((island) => ({
      outer: island.outer,
      holes: island.holes,
    })),
    amountMm,
  );
  return islandsFromRings(inflated);
}

/** 精确开窗已含 ERROR_OUTSIDE 的 maxError；外扩开窗再加半桥宽。 */
export function maskTextIslands(
  xMm: number,
  yMm: number,
  text: string,
  opts: MaskTextStrokeOpts,
  maskHalfNm: number,
  maxErrorNm: number,
): { exact: Island[]; inflated: Island[] } {
  const rings = captureStrokeSegments(xMm, yMm, text, opts)
    .map((s) => kicadOvalRing(s[0], s[1], s[2], s[3], opts.strokeWidth))
    .filter((ring) => ring.length >= 3)
    .map((ring) => ring.map((p) => ({ x: p.x, y: p.y })));
  if (!rings.length) return { exact: [], inflated: [] };
  const united = padUnionMm(rings);
  const base = islandsFromRings(united);
  const maxErrorMm = maxErrorNm / 1e6;
  const exact = inflateIslands(base, maxErrorMm);
  const inflated = inflateIslands(base, maskHalfNm / 1e6 + maxErrorMm);
  return { exact, inflated };
}
