/**
 * KiCad custom pad: MergePrimitivesAsPolygon(anchor ∪ primitives)，可选 ROUND 外扩阻焊。
 * primitives 含 gr_poly（填充）以及带 width 的 gr_line / gr_arc / gr_circle / gr_rect（描边并集）。
 * 对齐 V5 KicadScanUtil / inflateCustomMaskUnion。
 */
import polygonClipping from "polygon-clipping";

export type Pt2 = { x: number; y: number };

function closeRing(ring: [number, number][]): [number, number][] {
  if (ring.length < 3) return ring;
  const a = ring[0];
  const b = ring[ring.length - 1];
  if (a[0] !== b[0] || a[1] !== b[1]) return [...ring, [a[0], a[1]]];
  return ring;
}

function ringArea(ring: [number, number][]): number {
  let a = 0;
  for (let i = 0; i + 1 < ring.length; i++) {
    a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(a) * 0.5;
}

/** 取并集结果中面积最大的外环（去掉闭合重复点）。 */
function largestOuter(multi: polygonClipping.MultiPolygon): Pt2[] {
  let best: [number, number][] | null = null;
  let bestA = 0;
  for (const poly of multi) {
    if (!poly?.length) continue;
    const outer = poly[0];
    if (!outer || outer.length < 3) continue;
    const a = ringArea(outer as [number, number][]);
    if (a > bestA) {
      bestA = a;
      best = outer as [number, number][];
    }
  }
  if (!best) return [];
  const out = best.map(([x, y]) => ({ x, y }));
  if (
    out.length >= 2 &&
    out[0].x === out[out.length - 1].x &&
    out[0].y === out[out.length - 1].y
  ) {
    out.pop();
  }
  return out;
}

function toMulti(ringPts: Pt2[]): polygonClipping.MultiPolygon {
  if (ringPts.length < 3) return [];
  const ring = closeRing(ringPts.map((p) => [p.x, p.y] as [number, number]));
  return [[ring]];
}

/** 多个点环布尔并集 → 最大外环。 */
export function unionRings(rings: Pt2[][]): Pt2[] {
  const valid = rings.filter((r) => r.length >= 3);
  if (!valid.length) return [];
  let acc = toMulti(valid[0]);
  for (let i = 1; i < valid.length; i++) {
    try {
      acc = polygonClipping.union(acc, toMulti(valid[i]));
    } catch {
      /* skip bad ring */
    }
  }
  return largestOuter(acc);
}

function circleRing(cx: number, cy: number, r: number, n = 64): Pt2[] {
  const out: Pt2[] = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * Math.PI * 2;
    out.push({ x: cx + r * Math.cos(t), y: cy + r * Math.sin(t) });
  }
  return out;
}

function rectRing(w: number, h: number): Pt2[] {
  const hx = w * 0.5;
  const hy = h * 0.5;
  return [
    { x: -hx, y: -hy },
    { x: hx, y: -hy },
    { x: hx, y: hy },
    { x: -hx, y: hy },
  ];
}

/**
 * KiCad `(chamfer_ratio …)(chamfer corner…)`：在矩形角切出斜角。
 * 角名相对焊盘局部坐标（+X 右、+Y 上；与 Gerber FreePoly/Outline5P 一致）。
 */
export function chamferedRectPts(
  wMm: number,
  hMm: number,
  chamferRatio: number,
  corners: Iterable<string>,
): Pt2[] {
  const hx = wMm * 0.5;
  const hy = hMm * 0.5;
  if (!(hx > 0) || !(hy > 0)) return [];
  const cut = Math.max(0, chamferRatio) * Math.min(wMm, hMm);
  const set = new Set(
    [...corners].map((c) => c.toLowerCase().replace(/-/g, "_")),
  );
  if (!(cut > 1e-12) || set.size === 0) return rectRing(wMm, hMm);

  const bl = set.has("bottom_left") || set.has("left_bottom");
  const br = set.has("bottom_right") || set.has("right_bottom");
  const tr = set.has("top_right") || set.has("right_top");
  const tl = set.has("top_left") || set.has("left_top");

  // CCW from bottom-left；切角处拆成两顶点。
  // 角名按 KiCad Y 向上。点环先按 Y 向下写出：随后 flipKicadBoardYToHq
  // 会再取反 Y，使段表与 Outline5P 局部（Y 向上）一致；而 primitives 并集
  // 仍走「Y 向上 → flip → Y 向下」以匹配 Gerber FreePoly 导出（010/084）。
  const pts: Pt2[] = [];
  // bottom edge in KiCad Y-up ≡ top edge after this pre-flip
  if (bl) {
    pts.push({ x: -hx, y: hy - cut });
    pts.push({ x: -hx + cut, y: hy });
  } else {
    pts.push({ x: -hx, y: hy });
  }
  if (br) {
    pts.push({ x: hx - cut, y: hy });
    pts.push({ x: hx, y: hy - cut });
  } else {
    pts.push({ x: hx, y: hy });
  }
  if (tr) {
    pts.push({ x: hx, y: -hy + cut });
    pts.push({ x: hx - cut, y: -hy });
  } else {
    pts.push({ x: hx, y: -hy });
  }
  if (tl) {
    pts.push({ x: -hx + cut, y: -hy });
    pts.push({ x: -hx, y: -hy + cut });
  } else {
    pts.push({ x: -hx, y: -hy });
  }
  return pts;
}

function rectFromCorners(x1: number, y1: number, x2: number, y2: number): Pt2[] {
  const xa = Math.min(x1, x2);
  const xb = Math.max(x1, x2);
  const ya = Math.min(y1, y2);
  const yb = Math.max(y1, y2);
  return [
    { x: xa, y: ya },
    { x: xb, y: ya },
    { x: xb, y: yb },
    { x: xa, y: yb },
  ];
}

/** 折线按圆头线宽胀成面（KiCad thick segment / arc 描边）。 */
export function strokePolyline(pts: Pt2[], widthMm: number, capSegs = 16): Pt2[] {
  if (pts.length < 2 || !(widthMm > 1e-12)) return [];
  const hw = widthMm * 0.5;
  const grow: Pt2[][] = [];
  for (const p of pts) {
    grow.push(circleRing(p.x, p.y, hw, Math.max(8, capSegs)));
  }
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-12) continue;
    const nx = (-dy / len) * hw;
    const ny = (dx / len) * hw;
    grow.push([
      { x: a.x + nx, y: a.y + ny },
      { x: b.x + nx, y: b.y + ny },
      { x: b.x - nx, y: b.y - ny },
      { x: a.x - nx, y: a.y - ny },
    ]);
  }
  return unionRings(grow);
}

function angleOf(cx: number, cy: number, x: number, y: number): number {
  return Math.atan2(y - cy, x - cx);
}

/** start/mid/end 圆弧采样（含端点）。 */
export function sampleArcSME(
  sx: number,
  sy: number,
  mx: number,
  my: number,
  ex: number,
  ey: number,
  maxSegLenMm = 0.05,
): Pt2[] {
  const det = sx * (my - ey) + mx * (ey - sy) + ex * (sy - my);
  if (Math.abs(det) < 1e-12) {
    return [
      { x: sx, y: sy },
      { x: mx, y: my },
      { x: ex, y: ey },
    ];
  }
  const sn = sx * sx + sy * sy;
  const mn = mx * mx + my * my;
  const en = ex * ex + ey * ey;
  const cx =
    (sn * (my - ey) + mn * (ey - sy) + en * (sy - my)) / (2 * det);
  const cy =
    (sn * (ex - mx) + mn * (sx - ex) + en * (mx - sx)) / (2 * det);
  const r = Math.hypot(sx - cx, sy - cy);
  if (!(r > 0) || !Number.isFinite(r)) {
    return [
      { x: sx, y: sy },
      { x: ex, y: ey },
    ];
  }
  let a0 = angleOf(cx, cy, sx, sy);
  let am = angleOf(cx, cy, mx, my);
  let a1 = angleOf(cx, cy, ex, ey);
  const cross = (mx - sx) * (ey - sy) - (my - sy) * (ex - sx);
  const clockwise = cross < 0;
  const norm = (a: number) => {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
  };
  const sweep = (from: number, to: number, cw: boolean) => {
    let d = norm(to - from);
    if (cw && d > 0) d -= Math.PI * 2;
    if (!cw && d < 0) d += Math.PI * 2;
    return d;
  };
  // 走经 mid 的那段扫角
  const s0 = sweep(a0, am, clockwise);
  const s1 = sweep(am, a1, clockwise);
  const total = s0 + s1;
  const arcLen = Math.abs(total) * r;
  const n = Math.max(4, Math.ceil(arcLen / Math.max(1e-3, maxSegLenMm)));
  const out: Pt2[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const a = a0 + total * t;
    out.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  return out;
}

/**
 * 将单个 primitive 节点转成一个或多个点环（已是局部 mm）。
 * 供 scan 侧把 sexp kids 转成 merge 输入。
 */
export function ringsFromPrimitiveKind(
  kind: string,
  opts: {
    pts?: Pt2[];
    widthMm?: number;
    filled?: boolean;
    start?: Pt2;
    mid?: Pt2;
    end?: Pt2;
    center?: Pt2;
    /** gr_circle 的 end 点，用于半径 */
    circleEnd?: Pt2;
  },
): Pt2[][] {
  const w = opts.widthMm ?? 0;
  if (kind === "gr_poly" || kind === "fp_poly") {
    const ring = opts.pts || [];
    if (ring.length < 3) return [];
    if (opts.filled === false && w > 1e-12) {
      const closed = [...ring, ring[0]];
      const stroked = strokePolyline(closed, w);
      return stroked.length >= 3 ? [stroked] : [];
    }
    // fill+stroke：实心 ∪ 描边（与 gr_circle/gr_rect、KiCad MergePrimitivesAsPolygon 一致）
    if (opts.filled !== false && w > 1e-12) {
      const closed = [...ring, ring[0]];
      const stroked = strokePolyline(closed, w);
      return stroked.length >= 3 ? [ring, stroked] : [ring];
    }
    return [ring];
  }
  if (kind === "gr_line" || kind === "fp_line") {
    const a = opts.start;
    const b = opts.end;
    if (!a || !b || !(w > 1e-12)) return [];
    const stroked = strokePolyline([a, b], w);
    return stroked.length >= 3 ? [stroked] : [];
  }
  if (kind === "gr_arc" || kind === "fp_arc") {
    const a = opts.start;
    const m = opts.mid;
    const b = opts.end;
    if (!a || !m || !b || !(w > 1e-12)) return [];
    const samples = sampleArcSME(a.x, a.y, m.x, m.y, b.x, b.y);
    const stroked = strokePolyline(samples, w);
    return stroked.length >= 3 ? [stroked] : [];
  }
  if (kind === "gr_circle" || kind === "fp_circle") {
    const c = opts.center;
    const e = opts.circleEnd;
    if (!c || !e) return [];
    const r = Math.hypot(e.x - c.x, e.y - c.y);
    if (!(r > 0)) return [];
    if (opts.filled !== false) {
      // 实心圆：半径 + 半线宽（与 KiCad fill+stroke 一致）
      return [circleRing(c.x, c.y, r + Math.max(0, w) * 0.5, 64)];
    }
    if (w > 1e-12) {
      // 空心环：外径 r+w/2，内孔由并集自然形成较难；用描边圆周近似
      const n = 64;
      const pts: Pt2[] = [];
      for (let i = 0; i <= n; i++) {
        const t = (i / n) * Math.PI * 2;
        pts.push({ x: c.x + r * Math.cos(t), y: c.y + r * Math.sin(t) });
      }
      const stroked = strokePolyline(pts, w);
      return stroked.length >= 3 ? [stroked] : [];
    }
    return [circleRing(c.x, c.y, r, 64)];
  }
  if (kind === "gr_rect" || kind === "fp_rect") {
    const a = opts.start;
    const b = opts.end;
    if (!a || !b) return [];
    const ring = rectFromCorners(a.x, a.y, b.x, b.y);
    if (opts.filled === false && w > 1e-12) {
      const closed = [...ring, ring[0]];
      const stroked = strokePolyline(closed, w);
      return stroked.length >= 3 ? [stroked] : [];
    }
    if (w > 1e-12 && opts.filled !== false) {
      // fill+stroke：外扩半宽
      const hw = w * 0.5;
      return [
        rectFromCorners(
          Math.min(a.x, b.x) - hw,
          Math.min(a.y, b.y) - hw,
          Math.max(a.x, b.x) + hw,
          Math.max(a.y, b.y) + hw,
        ),
      ];
    }
    return [ring];
  }
  return [];
}

/** 简单多边形面积（|∑| / 2）；用于比较 anchor∪prims 与纯 prims 谁更大。 */
function ptsArea(pts: Pt2[]): number {
  if (pts.length < 3) return 0;
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) * 0.5;
}

function anchorRing(
  anchor: string,
  sizeXMm: number,
  sizeYMm: number,
): Pt2[] | null {
  const ax = sizeXMm > 0 ? sizeXMm : 0;
  const ay = sizeYMm > 0 ? sizeYMm : ax;
  if (!(ax > 1e-12 && ay > 1e-12)) return null;
  const anchorLower = (anchor || "rect").toLowerCase();
  if (anchorLower === "circle" && Math.abs(ax - ay) < 1e-9) {
    return circleRing(0, 0, ax * 0.5, 64);
  }
  if (anchorLower === "circle") {
    const n = 64;
    const rx = ax * 0.5;
    const ry = ay * 0.5;
    const ell: Pt2[] = [];
    for (let i = 0; i < n; i++) {
      const t = (i / n) * Math.PI * 2;
      ell.push({ x: rx * Math.cos(t), y: ry * Math.sin(t) });
    }
    return ell;
  }
  return rectRing(ax, ay);
}

/**
 * anchor(size) ∪ primitives。
 * marginMm>0 时用圆盘 Minkowski（离散）近似 KiCad ROUND_ALL_CORNERS 外扩。
 *
 * polygon-clipping 在锚区边与 prim 圆弧端点共线时易退化：外环面积变小、
 * 左腰内凹或圆弧被切成直角（016 FreePoly）。KiCad 正确结果是锚区左直边
 * 封住双圆腰部。若精确并集面积小于纯 prims，则对锚区微外扩 1e-5 mm 再并。
 */
export function mergeCustomPadOutline(
  anchor: string,
  sizeXMm: number,
  sizeYMm: number,
  primRings: Pt2[][],
  marginMm = 0,
): Pt2[] {
  const prims = primRings.filter((r) => r.length >= 3);
  const aRing = anchorRing(anchor, sizeXMm, sizeYMm);
  const primOnly = prims.length ? unionRings(prims) : [];
  let withAnchor = aRing ? unionRings([aRing, ...prims]) : primOnly;
  // 共边退化：精确并集反而小于纯 prims → 微外扩锚区再并（对 2540DPI 不可见）。
  if (aRing && primOnly.length >= 3 && ptsArea(withAnchor) < ptsArea(primOnly) * 0.999) {
    const nudged = anchorRing(anchor, sizeXMm + 2e-5, sizeYMm + 2e-5);
    if (nudged) {
      const retry = unionRings([nudged, ...prims]);
      if (ptsArea(retry) >= ptsArea(withAnchor)) withAnchor = retry;
    }
  }
  // 面积更大优先；接近相等时偏好 anchor∪prims（封住双圆腰，对齐 KiCad）。
  let outline: Pt2[] = [];
  if (primOnly.length >= 3 && withAnchor.length >= 3) {
    const ap = ptsArea(primOnly);
    const aw = ptsArea(withAnchor);
    if (ap > aw * 1.001) outline = primOnly;
    else outline = withAnchor;
  } else {
    outline = withAnchor.length >= 3 ? withAnchor : primOnly;
  }
  if (!outline.length) return [];
  if (Math.abs(marginMm) <= 1e-12) return outline;
  if (marginMm > 0) return growOutlineRound(outline, marginMm);
  // 负 margin（锡膏 solder_paste_margin<0）：内缩。用「外框膨胀后再从原轮廓扣除」逼近
  // KiCad Inflate(-abs)；011 VQFN custom 曾因未收缩 FreePoly 整块落墨失败。
  return shrinkOutlineRound(outline, -marginMm);
}

/** ROUND_ALL_CORNERS 外扩：顶点圆盘 + 边矩形 Minkowski ∪。 */
function growOutlineRound(outline: Pt2[], m: number): Pt2[] {
  const grow: Pt2[][] = [outline];
  for (const p of outline) {
    grow.push(circleRing(p.x, p.y, m, 48));
  }
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i]!;
    const b = outline[(i + 1) % outline.length]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-12) continue;
    const nx = (-dy / len) * m;
    const ny = (dx / len) * m;
    grow.push([
      { x: a.x + nx, y: a.y + ny },
      { x: b.x + nx, y: b.y + ny },
      { x: b.x - nx, y: b.y - ny },
      { x: a.x - nx, y: a.y - ny },
    ]);
  }
  return unionRings(grow);
}

/**
 * ROUND 内缩：顶点圆盘+边矩形并成边界带（环带，含内孔），再 outline\band。
 * 必须保留 MultiPolygon 孔洞；若先 largestOuter 只留外环，difference 会得到空集。
 */
function shrinkOutlineRound(outline: Pt2[], m: number): Pt2[] {
  if (!(m > 1e-12) || outline.length < 3) return outline;
  try {
    const parts: polygonClipping.MultiPolygon[] = [];
    for (const p of outline) {
      const c = circleRing(p.x, p.y, m, 48);
      if (c.length >= 3) parts.push(toMulti(c));
    }
    for (let i = 0; i < outline.length; i++) {
      const a = outline[i]!;
      const b = outline[(i + 1) % outline.length]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-12) continue;
      const nx = (-dy / len) * m;
      const ny = (dx / len) * m;
      parts.push(
        toMulti([
          { x: a.x + nx, y: a.y + ny },
          { x: b.x + nx, y: b.y + ny },
          { x: b.x - nx, y: b.y - ny },
          { x: a.x - nx, y: a.y - ny },
        ]),
      );
    }
    if (!parts.length) return outline;
    let band = parts[0]!;
    for (let i = 1; i < parts.length; i++) {
      try {
        band = polygonClipping.union(band, parts[i]!);
      } catch {
        /* skip */
      }
    }
    const shrunk = polygonClipping.difference(toMulti(outline), band);
    const out = largestOuter(shrunk);
    return out.length >= 3 ? out : outline;
  } catch {
    return outline;
  }
}
