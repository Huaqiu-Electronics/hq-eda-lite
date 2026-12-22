/**
 * KiCad knockout + render_cache：Pcbnew PlotText 不画字形 cache，
 * 而是 TransformTextToPolySet（cache DrawGlyphs）→ buildBoundingHull → BooleanSubtract。
 * 阴文几何只由源 cache 与 GetKnockoutTextMargin 决定，不重绘字体。
 *
 * 扫描阶段把字形暂存在 text.knockoutGlyphs；封装变换完成后再调用本模块。
 * 旋转与 KiCad RotatePoint 一致（文件 Y 向下）。
 */
import polygonClipping from "polygon-clipping";
import { fractureIsland } from "./fractureRing";
import { mmToStore } from "./layers";
import type { KicadBoard, KicadPoly, KicadPt, KicadText } from "./types";

type Pair = [number, number];
type Ring = Pair[];
type Poly = Ring[];

/** KiCad RotatePoint：x' = y·sin + x·cos，y' = y·cos − x·sin（Y 向下文件系）。 */
function rotateAround(
  x: number,
  y: number,
  cx: number,
  cy: number,
  angleDeg: number,
): Pair {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dx = x - cx;
  const dy = y - cy;
  return [cx + dy * s + dx * c, cy + dy * c - dx * s];
}

function ringOf(pts: KicadPt[]): Ring {
  const ring: Ring = pts.map((p) => [p.xMm, p.yMm]);
  if (
    ring.length &&
    (ring[0][0] !== ring[ring.length - 1][0] ||
      ring[0][1] !== ring[ring.length - 1][1])
  ) {
    ring.push([ring[0][0], ring[0][1]]);
  }
  return ring;
}

function ptsOf(ring: Ring): KicadPt[] {
  const out: KicadPt[] = [];
  for (const [x, y] of ring) {
    if (
      out.length &&
      Math.hypot(out[out.length - 1].xMm - x, out[out.length - 1].yMm - y) <
        1e-12
    ) {
      continue;
    }
    out.push({
      xMm: x,
      yMm: y,
      isArc: false,
      cxMm: 0,
      cyMm: 0,
      radiusMm: 0,
      clockwise: false,
    });
  }
  if (
    out.length >= 2 &&
    Math.hypot(
      out[0].xMm - out[out.length - 1].xMm,
      out[0].yMm - out[out.length - 1].yMm,
    ) < 1e-12
  ) {
    out.pop();
  }
  return out;
}

/** KiCad GetKnockoutTextMargin：max(KiROUND(pen/2), KiROUND(height/9))，IU=1nm。 */
function knockoutMarginMm(text: KicadText): number {
  const height = text.heightMm > 0 ? text.heightMm : 1;
  const pen =
    text.thicknessMm > 0
      ? text.thicknessMm
      : text.bold
        ? height / 5
        : height / 8;
  const halfPen = Math.round((pen * 1e6) / 2);
  const ninth = Math.round((height * 1e6) / 9);
  return Math.max(halfPen, ninth) / 1e6;
}

function hullRing(glyphs: Poly[], text: KicadText, margin: number): Ring | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of glyphs) {
    for (const ring of poly) {
      for (const [x, y] of ring) {
        const [rx, ry] = rotateAround(
          x,
          y,
          text.xMm,
          text.yMm,
          -text.angleDeg,
        );
        minX = Math.min(minX, rx);
        minY = Math.min(minY, ry);
        maxX = Math.max(maxX, rx);
        maxY = Math.max(maxY, ry);
      }
    }
  }
  if (!Number.isFinite(minX)) return null;
  minX -= margin;
  minY -= margin;
  maxX += margin;
  maxY += margin;
  const corners: Pair[] = [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
  ];
  return corners.map(([x, y]) =>
    rotateAround(x, y, text.xMm, text.yMm, text.angleDeg),
  );
}

function islandsFromClip(
  result: Poly[],
): { outer: KicadPt[]; holes: KicadPt[][] }[] {
  const islands: { outer: KicadPt[]; holes: KicadPt[][] }[] = [];
  for (const poly of result) {
    if (!poly.length) continue;
    const outer = ptsOf(poly[0]);
    if (outer.length < 3) continue;
    const holes: KicadPt[][] = [];
    for (let i = 1; i < poly.length; i++) {
      const hole = ptsOf(poly[i]);
      if (hole.length >= 3) holes.push(hole);
    }
    islands.push({ outer, holes });
  }
  return islands;
}

/**
 * 将 knockout 文本上暂存的 cache 字形收成 hull−glyphs 填充岛。
 * 无 cache 的阴文仍走 inverted label。
 */
export function applyKnockoutRenderCaches(board: KicadBoard): void {
  for (const text of board.texts) {
    const glyphs = text.knockoutGlyphs;
    if (!text.knockout || !glyphs?.length) continue;
    text.knockoutGlyphs = undefined;
    const glyphPolys: Poly[] = glyphs
      .map((pts) => ringOf(pts))
      .filter((ring) => ring.length >= 4)
      .map((ring) => [ring]);
    if (!glyphPolys.length) continue;
    let united: Poly[];
    try {
      united = polygonClipping.union(
        glyphPolys[0],
        ...glyphPolys.slice(1),
      ) as Poly[];
    } catch {
      continue;
    }
    if (!united.length) continue;
    const hull = hullRing(united, text, knockoutMarginMm(text));
    if (!hull) continue;
    let cut: Poly[];
    try {
      cut = polygonClipping.difference([hull], ...united) as Poly[];
    } catch {
      continue;
    }
    const polys: KicadPoly[] = [];
    for (const island of islandsFromClip(cut)) {
      // KiCad fractures the text region before plotting. Its holes are local to
      // this region and must not clear any previously drawn artwork.
      const toDbu = (ring: KicadPt[]) => ring.map(p => ({ x: mmToStore(p.xMm), y: mmToStore(p.yMm) }));
      const linked = fractureIsland(toDbu(island.outer), island.holes.map(toDbu));
      if (!linked) {
        text.hasRenderCache = false;
        break;
      }
      const poly: KicadPoly = {
        pts: linked.map(p => ({ xMm: p.x / 1e6, yMm: p.y / 1e6 })),
        widthMm: 0,
        filled: true,
        layer: text.layer,
        ownerRef: text.ownerRef,
        absolute: true,
      };
      polys.push(poly);
    }
    if (text.hasRenderCache) board.polys.push(...polys);
  }
}
