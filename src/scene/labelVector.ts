import { difference, union, type MultiPolygon, type Ring } from "polygon-clipping";
import type { GerbvTextOptions } from "../export/gerbvTextOptions";
import { kicadOvalRing } from "../kicad/customPadUnion";

type Point = { x: number; y: number };
type TextFilm = { x: number; y: number; scale: number };

/** 世界坐标为毫米，Y 轴向上。每五个数为一条圆头笔画 x1、y1、x2、y2、直径。 */
export type LabelVector = {
  bounds: [number, number, number, number];
  lines?: number[];
  /** 每个实心岛首环为外边界，其后为透明内孔。 */
  faces?: MultiPolygon;
};

// 与工程坐标精度一致，避免把三角函数产生的浮点尾数写入离线文件。
const nm = (v: number) => Math.round(v * 1e6) / 1e6;
const toRing = (points: Point[]): Ring => points.map(p => [nm(p.x), nm(p.y)]);

/** 直接接收 js-gerbv 排好版的图元，镜像、角度和基线都不在浏览器重复应用。 */
export function labelVector(
  x: number, y: number, text: string, opts: GerbvTextOptions, film?: TextFilm,
): LabelVector | undefined {
  const lines: number[] = [];
  let faces: MultiPolygon = [];
  const cuts: MultiPolygon = [];
  const bounds: LabelVector["bounds"] = [Infinity, Infinity, -Infinity, -Infinity];
  function include(px: number, py: number, r = 0) {
    bounds[0] = Math.min(bounds[0], px - r);
    bounds[1] = Math.min(bounds[1], py - r);
    bounds[2] = Math.max(bounds[2], px + r);
    bounds[3] = Math.max(bounds[3], py + r);
  }

  // 反白的连续清除笔画需先求并；下一枚 DARK 可能是 O、8 等字的内岛。
  function flushCuts() {
    if (!cuts.length) return;
    faces = difference(faces, cuts);
    cuts.length = 0;
  }

  const image = {
    addLine(ax: number, ay: number, bx: number, by: number, w: number, clear = false) {
      if (clear) {
        const ring = toRing(kicadOvalRing(ax, ay, bx, by, w));
        if (ring.length >= 3) cuts.push([ring]);
        return;
      }
      lines.push(nm(ax), nm(ay), nm(bx), nm(by), nm(w));
      include(ax, ay, w / 2);
      include(bx, by, w / 2);
    },
    addRect(x0: number, y0: number, w: number, h: number) {
      flushCuts();
      faces.push([[[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h]]]);
    },
    __drawContour(points: Point[], clear: boolean) {
      const ring = toRing(points);
      if (ring.length < 3) return;
      if (clear) {
        // 普通 TTF 按外环、直属孔的顺序回调。反白字则从公共底框中逐组扣除。
        if (!opts.inverted && faces.length) faces[faces.length - 1].push(ring);
        else cuts.push([ring]);
        return;
      }
      flushCuts();
      // KiCad 出片可能把孔通过一条往返切线连入外环；还原成独立环再三角化。
      if (opts.layout !== "altium" && (opts.inverted || opts.kicadGlyphRegions)) {
        faces.push(...union([ring]));
      } else {
        faces.push([ring]);
      }
    },
    __fillWithHoles(outer: Point[], holes: Point[][]) {
      flushCuts();
      faces.push([toRing(outer), ...holes.map(toRing)]);
    },
  };
  const { addText } = require("@huaqiu/js-gerbv/lib/add-text.js") as {
    addText(target: typeof image, x: number, y: number, text: string,
      options: GerbvTextOptions, film?: TextFilm): void;
  };
  addText(image, x, y, text, opts, film);
  flushCuts();
  for (const face of faces) {
    for (const ring of face) for (const p of ring) {
      p[0] = nm(p[0]);
      p[1] = nm(p[1]);
      include(p[0], p[1]);
    }
  }
  if (!bounds.every(Number.isFinite)) return;
  return { bounds, ...(lines.length && { lines }), ...(faces.length && { faces }) };
}
