/**
 * @file drcShapes.js
 * @brief 铺铜与 DRC 共用的几何形状构造方法（零长走线圆盘、精确解析圆弧、异形焊盘、槽孔、铜区轮廓）。
 */

"use strict";

const { arcFromThreePoints, arcPoints } = require("./drcGeometry");

const num = (value, fallback = 0) => {
  if (value == null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

function capShape(ax, ay, bx, by, r) {
  return { parts: [{ t: "cap", ax, ay, bx, by, r }] };
}

function arcShape(cx, cy, radius, start, sweep, r) {
  return { parts: [{ t: "arc", cx, cy, radius, start, sweep, r }] };
}

function polyShape(rings, holes = []) {
  return { parts: [{ t: "poly", rings, holes }] };
}

/** 与铺铜的 trace_path 继承规则一致。第 0 层是有效层，不能用真值判断。 */
function effectiveTrack(segment, path) {
  if (!path) return segment;
  const layer = segment.layer_id;
  const inheritedLayer = layer == null || layer === "" || Number(layer) === -1;
  const inheritedWidth = segment.width_mm == null || Number(segment.width_mm) === 0;
  if (!inheritedLayer && !inheritedWidth) return segment;
  return {
    ...segment,
    layer_id: inheritedLayer ? path.layer_id : layer,
    width_mm: inheritedWidth ? path.width_mm : segment.width_mm,
  };
}

/**
 * 走线段 → 形状：
 * - 零长正宽走线：按直径等于线宽的圆形导体处理（与铺铜引擎一致）；
 * - 圆弧走线：构造精确解析 `{ t: "arc" }`，退化微弧/共线时回退胶囊线段；
 * - 直线走线：构造 `{ t: "cap" }` 胶囊。
 */
function trackShape(seg) {
  const width = num(seg.width_mm);
  if (!(width > 0)) return null;
  const x1 = num(seg.x1_mm);
  const y1 = num(seg.y1_mm);
  const x2 = num(seg.x2_mm);
  const y2 = num(seg.y2_mm);
  const half = width / 2;
  if (num(seg.segment_type) === 2 && num(seg.radius_mm) > 0) {
    const mx = num(seg.cx_mm);
    const my = num(seg.cy_mm);
    const arc = arcFromThreePoints(x1, y1, mx, my, x2, y2);
    if (arc) {
      return arcShape(arc.cx, arc.cy, arc.radius, arc.start, arc.sweep, half);
    }
  }
  return capShape(x1, y1, x2, y2, half);
}

/** 计算走线形状中心线总长度（DBU），精确累加解析圆弧弧长。 */
function trackLengthDbu(shape) {
  let sum = 0;
  for (const p of shape?.parts || []) {
    if (p.t === "arc") sum += Math.abs(p.sweep) * p.radius;
    else if (p.t === "cap") sum += Math.hypot(p.bx - p.ax, p.by - p.ay);
  }
  return sum;
}

/** 焊盘局部坐标 → 世界坐标（与 pinGeometry 轮廓变换一致：x 先镜像再旋转）。 */
function padTransform(p, clockwise) {
  const theta = (num(p.angle) * (clockwise ? -1 : 1) * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const sign = p.mirrored ? -1 : 1;
  const cx = num(p.x);
  const cy = num(p.y);
  return (lx, ly) => ({
    x: cx + sign * lx * cos - ly * sin,
    y: cy + sign * lx * sin + ly * cos,
  });
}

/** 焊盘 → 形状；尺寸无效返回 null。 */
function padShape(p, isKicad = false) {
  if (Array.isArray(p.outline) && p.outline.length >= 3) {
    return polyShape([p.outline.map((pt) => ({ x: pt.x, y: pt.y }))]);
  }
  if (Array.isArray(p.customPts) && p.customPts.length >= 3) {
    // 自定义轮廓保留原有局部坐标变换，不套用标准焊盘的角度约定。
    const tf = padTransform(p, false);
    return polyShape([p.customPts.map((pt) => tf(pt.x, pt.y))]);
  }
  // KiCad 导入已翻转 Y 和角度。标准焊盘与铺铜及 Gerber 一致，在板坐标中顺时针旋转。
  // FPT 使用编辑器的逆时针角度，世界坐标轮廓在上方直接使用。
  const tf = padTransform(p, isKicad && !p.isFpt);
  const w = num(p.w);
  const h = num(p.h);
  if (!(w > 0) || !(h > 0)) return null;
  const shape = String(p.shape || "rect").toLowerCase();
  const cx = num(p.x);
  const cy = num(p.y);
  if (shape === "circle" && Math.abs(w - h) < 1) {
    return capShape(cx, cy, cx, cy, Math.max(w, h) / 2);
  }
  if (shape === "circle" || shape === "ellipse") {
    const ring = [];
    for (let i = 0; i < 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      ring.push(tf((w / 2) * Math.cos(a), (h / 2) * Math.sin(a)));
    }
    return polyShape([ring]);
  }
  if (shape === "oval") {
    // 长圆（stadium）：沿长轴一条中心线 + 半短边半径，与铺铜一致。
    if (Math.abs(w - h) < 1) return capShape(cx, cy, cx, cy, Math.max(w, h) / 2);
    if (w > h) {
      const a = tf(-(w - h) / 2, 0);
      const b = tf((w - h) / 2, 0);
      return capShape(a.x, a.y, b.x, b.y, h / 2);
    }
    const a = tf(0, -(h - w) / 2);
    const b = tf(0, (h - w) / 2);
    return capShape(a.x, a.y, b.x, b.y, w / 2);
  }
  if (shape === "octagon" || shape === "octagonal") {
    // 与 Gerber 导出一致：先在局部坐标中对四角做等长切角，再旋转到板坐标。
    const hw = w / 2;
    const hh = h / 2;
    const cut = Math.min(hw, hh) / 2;
    const octTf = padTransform(p, !p.isFpt);
    return polyShape([[
      [-hw + cut, -hh],
      [hw - cut, -hh],
      [hw, -hh + cut],
      [hw, hh - cut],
      [hw - cut, hh],
      [-hw + cut, hh],
      [-hw, hh - cut],
      [-hw, -hh + cut],
    ].map(([x, y]) => octTf(x, y))]);
  }
  if (shape === "regularpolygon") {
    const sides = Math.max(3, Math.round(num(p.polygonSides, 8)));
    const ring = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      ring.push(tf((w / 2) * Math.cos(a), (h / 2) * Math.sin(a)));
    }
    return polyShape([ring]);
  }
  if (shape === "rounded_rectangle" || shape === "roundrect") {
    const r = Math.max(0, Math.min(num(p.radius), w / 2, h / 2));
    if (r > 0) {
      const ring = [];
      const corners = [
        [w / 2 - r, h / 2 - r, 0],
        [-(w / 2 - r), h / 2 - r, Math.PI / 2],
        [-(w / 2 - r), -(h / 2 - r), Math.PI],
        [w / 2 - r, -(h / 2 - r), (Math.PI * 3) / 2],
      ];
      for (const [ox, oy, a0] of corners) {
        for (let i = 0; i <= 8; i++) {
          const a = a0 + (i / 8) * (Math.PI / 2);
          ring.push(tf(ox + r * Math.cos(a), oy + r * Math.sin(a)));
        }
      }
      return polyShape([ring]);
    }
  }
  // rect / square / 未知：矩形四角。
  return polyShape([[tf(-w / 2, -h / 2), tf(w / 2, -h / 2), tf(w / 2, h / 2), tf(-w / 2, h / 2)]]);
}

/**
 * 钻孔/槽孔 → 精确形状（对齐 src/service/copper/padStacks.ts drillAt）：
 * - 矩形槽孔：旋转矩形；
 * - 椭圆/腰圆槽孔：旋转胶囊（cap）；
 * - 圆孔：半径为 dia/2 的圆盘（cap）。
 */
function drillShape(drill, x, y, angleDeg = 0) {
  if (!drill || typeof drill !== "object") return null;
  const slotW = num(drill.slot_width_mm);
  const slotH = num(drill.slot_height_mm);
  const dia = num(drill.diameter_mm || drill.diameter);
  const shapeName = String(drill.shape_name || "");
  if (slotW > 0 && slotH > 0) {
    const kind = /rect|square/i.test(shapeName) ? "rect" : "oval";
    return padShape({ shape: kind, x, y, w: slotW, h: slotH, angle: angleDeg }, false);
  }
  if (dia > 0) {
    return capShape(x, y, x, y, dia / 2);
  }
  return null;
}

/** 铜区/区域轮廓段 → 点环（兼容新版 sweep_angle_deg、整圆段型 3 及旧版 clockwise）。 */
function segmentsToRing(segments) {
  const ring = [];
  for (const s of segments || []) {
    const st = num(s.segmentType ?? s.segment_type, 1);
    const x1 = num(s.x1);
    const y1 = num(s.y1);
    const rad = num(s.radius);
    if (st === 3 && rad > 0) {
      const cx = num(s.cx);
      const cy = num(s.cy);
      const steps = 48;
      for (let i = 0; i < steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        ring.push({ x: cx + rad * Math.cos(a), y: cy + rad * Math.sin(a) });
      }
      continue;
    }
    if (st !== 1 && rad > 0) {
      const sweepRaw = s.sweepAngleDeg ?? s.sweep_angle_deg;
      const clockwise =
        sweepRaw != null && String(sweepRaw) !== ""
          ? num(sweepRaw) < 0
          : !!num(s.clockwise);
      const pts = arcPoints(x1, y1, num(s.x2), num(s.y2), num(s.cx), num(s.cy), clockwise);
      for (let i = 0; i < pts.length - 1; i++) ring.push(pts[i]);
    } else {
      ring.push({ x: x1, y: y1 });
    }
  }
  return ring.length >= 3 ? ring : null;
}

/**
 * 非导体图形段（graphic_path_segment / line_figure_segment）→ 形状。
 * 与走线不同，图形段的 cx_mm/cy_mm 始终表示圆心，而不是弧上中点。
 */
function graphicSegmentShape(seg) {
  const width = num(seg.width_mm);
  if (!(width > 0)) return null;
  const x1 = num(seg.x1_mm);
  const y1 = num(seg.y1_mm);
  const x2 = num(seg.x2_mm);
  const y2 = num(seg.y2_mm);
  const half = width / 2;
  const st = num(seg.segment_type, 1);
  if (st === 3) {
    const cx = num(seg.cx_mm);
    const cy = num(seg.cy_mm);
    const rad = num(seg.radius_mm) || Math.hypot(x2 - cx, y2 - cy);
    return rad > 0 ? arcShape(cx, cy, rad, 0, Math.PI * 2, half) : null;
  }
  if (st === 2) {
    const cx = num(seg.cx_mm);
    const cy = num(seg.cy_mm);
    const r1 = Math.hypot(x1 - cx, y1 - cy);
    const r2 = Math.hypot(x2 - cx, y2 - cy);
    const rawRad = num(seg.radius_mm);
    const cw = !!num(seg.clockwise);
    if (x1 === x2 && y1 === y2) {
      if (r1 > 0) {
        return arcShape(cx, cy, r1, Math.atan2(y1 - cy, x1 - cx), cw ? -Math.PI * 2 : Math.PI * 2, half);
      }
      if (rawRad > 0) {
        return arcShape(cx, cy, rawRad, 0, cw ? -Math.PI * 2 : Math.PI * 2, half);
      }
      return capShape(x1, y1, x1, y1, half);
    }
    if (!(r1 > 0) || !(r2 > 0)) return capShape(x1, y1, x2, y2, half);
    const radius = rawRad > 0 ? rawRad : (r1 + r2) / 2;
    const a0 = Math.atan2(y1 - cy, x1 - cx);
    const a1 = Math.atan2(y2 - cy, x2 - cx);
    const TWO_PI = Math.PI * 2;
    let sweep = a1 - a0;
    while (sweep <= -TWO_PI) sweep += TWO_PI;
    while (sweep > TWO_PI) sweep -= TWO_PI;
    if (cw && sweep >= 0) sweep -= TWO_PI;
    else if (!cw && sweep <= 0) sweep += TWO_PI;
    return arcShape(cx, cy, radius, a0, sweep, half);
  }
  return capShape(x1, y1, x2, y2, half);
}

/**
 * graphic_path（source_shape_type === 4 整圆）→ 解析整圆环形状。
 * Altium 导入的 origin 为包围盒左下角，其余（KiCad/Allegro/原生）origin 为圆心。
 */
function graphicCircleShape(row, segs) {
  const width = num(row.line_width_mm);
  if (!(width > 0)) return null;
  const half = width / 2;
  const w = num(row.width_mm);
  const h = num(row.height_mm);
  const diam = w > 0 && h > 0 ? Math.min(w, h) : Math.max(w, h);
  const usage = String(row.usage_raw || "").toLowerCase();
  const arcSeg = (segs || []).find(
    (s) => (num(s.segment_type) === 2 || num(s.segment_type) === 3) && num(s.radius_mm) > 0,
  );
  let cx;
  let cy;
  let radius;
  if (diam > 0) {
    radius = diam / 2;
    if (usage.includes("altium")) {
      cx = arcSeg ? num(arcSeg.cx_mm) : num(row.origin_x_mm) + radius;
      cy = arcSeg ? num(arcSeg.cy_mm) : num(row.origin_y_mm) + radius;
    } else {
      cx = num(row.origin_x_mm);
      cy = num(row.origin_y_mm);
    }
  } else if (arcSeg) {
    radius = num(arcSeg.radius_mm);
    cx = num(arcSeg.cx_mm);
    cy = num(arcSeg.cy_mm);
  } else {
    return null;
  }
  return radius > 0 ? arcShape(cx, cy, radius, 0, Math.PI * 2, half) : null;
}

module.exports = {
  effectiveTrack,
  capShape,
  arcShape,
  polyShape,
  trackShape,
  graphicSegmentShape,
  graphicCircleShape,
  trackLengthDbu,
  padShape,
  drillShape,
  segmentsToRing,
};
