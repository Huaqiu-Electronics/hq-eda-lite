import { i32, readArcTriple, u32 } from "./buf.js";
import { emptyPt, type AllegroPt } from "./types.js";
import type { AllegroUnits } from "./units.js";

/** 三等分圆的两个非轴向端点共用横坐标，避免 cos 在半 DBU 上的舍入分歧。 */
export function voidCirclePoint(cx: number, cy: number, radius: number, index: number) {
  const i = index % 3;
  if (!i) return {xMm:cx+radius, yMm:cy};
  const dy = radius * (Math.sqrt(3)/2);
  return {xMm:cx-radius/2, yMm:i === 1 ? cy+dy : cy-dy};
}

/** 单段整圆 VOID 与原生 ScanVoids 等价，从 +X 起按逆时针写三段同心弧。 */
export function voidCircle(cxMm: number, cyMm: number, radMm: number, widthMm: number) {
  const pts: AllegroPt[] = [];
  for (let i = 0; i < 3; i++) {
    const pt = {...emptyPt(), ...voidCirclePoint(cxMm,cyMm,radMm,i)};
    pt.isArc = true;
    pt.cxMm = cxMm;
    pt.cyMm = cyMm;
    pt.radiusMm = radMm;
    pt.clockwise = false;
    pt.widthMm = widthMm;
    pts.push(pt);
  }
  pts.push({ ...pts[0]! });
  return pts;
}

/** 只沿同父键的有向段读取，端点和尾键必须同时闭合。 */
export function readRing16(data: Buffer, units: AllegroUnits, edges: ReadonlyMap<number,number>,
                           parent: number, key: number, role: "outline" | "void" = "outline") {
  return readBoundaryRing(data, units, edges, parent, key, role, 0, false);
}

/** 17.2 段头多一个字，父键与下一段的位置不变。 */
export function readBoundaryRing(data: Buffer, units: AllegroUnits, edges: ReadonlyMap<number,number>,
                                 parent: number, key: number, role: "outline" | "void" | "drawingHole" | "cutout", shift: 0 | 4,
                                 requireZeroWidth = true) {
  const points: AllegroPt[] = [], seen = new Set<number>();
  while (key !== parent) {
    const at = edges.get(key) ?? -1;
    if (at < 0 || at + shift + 40 > data.length || seen.has(key) || u32(data, at + 12) !== parent) return;
    seen.add(key);
    // Only copper BOUNDARY and its permanent VOID require zero width.
    // LINE artwork and thermal symbols use the generic readRing16 wrapper.
    if (requireZeroWidth && u32(data, at + shift + 20) !== 0) return;
    const xy = at + shift + 24;
    const xMm = units.rawToMm(i32(data, xy)), yMm = units.rawToMm(i32(data, xy + 4));
    if (!points.length) points.push({ ...emptyPt(), xMm, yMm });
    if (points.at(-1)!.xMm !== xMm || points.at(-1)!.yMm !== yMm) return;
    const end = emptyPt();
    end.xMm = units.rawToMm(i32(data, xy + 8));
    end.yMm = units.rawToMm(i32(data, xy + 12));
    if (data[at] === 1) {
      const arc = readArcTriple(data, xy + 16);
      if (!arc) return;
      // 源端点按整数 DBU 量化，圆心和半径保留浮点精度。
      for (const j of [24 + shift, 32 + shift]) {
        const r = Math.hypot(i32(data, at + j) - arc.x, i32(data, at + j + 4) - arc.y);
        if (Math.abs(r - arc.r) > 1) return;
      }
      end.isArc = true;
      // 永久整圆与 ScanVoids、ACTUAL 使用同一换算顺序。
      // 先换算一个源单位，再乘圆心，避免半 DBU 端点因乘除顺序不同跨过舍入边界。
      const circle = role === "void" && points.length === 1 && u32(data,at+8) === parent &&
        xMm === end.xMm && yMm === end.yMm;
      end.cxMm = circle ? arc.x * units.rawToMm(1) : units.rawToMm(arc.x);
      end.cyMm = circle ? arc.y * units.rawToMm(1) : units.rawToMm(arc.y);
      end.radiusMm = units.rawToMm(arc.r);
      end.clockwise = !!(u32(data, at) & 0x40000000);
    }
    points.push(end);
    key = u32(data, at + 8);
  }
  // 单条同端点 ARC 表示整圆。四个有向四分之一弧保持同一圆心、半径及方向。
  if (points.length === 2 && points[1]!.isArc && points[0]!.xMm === points[1]!.xMm &&
      points[0]!.yMm === points[1]!.yMm) {
    const e = points.pop()!, sign = e.clockwise ? -1 : 1;
    // 板框和热符号保留原有方向，永久孔使用与实际铜孔相同的整圆表示。
    if (role === "void") return voidCircle(e.cxMm, e.cyMm, e.radiusMm, e.widthMm);
    // 零笔宽铜区 BOUNDARY 的整周方向独立于 ETCH。板框、热符号和工艺孔不取此标记。
    if (role === "outline" && requireZeroWidth) e.singleCircle = true;
    let x = e.xMm - e.cxMm, y = e.yMm - e.cyMm;
    for (let i = 1; i < 4; i++) {
      [x, y] = [-sign * y, sign * x];
      points.push({ ...e, xMm: e.cxMm + x, yMm: e.cyMm + y });
    }
    points.push(e);
  }
  // 两段对弧也能围成永久孔。拒绝同一支撑圆上的原路折返和零长度弦。
  if (role === "void" && points.length === 3) {
    const [a,b,c] = points as [AllegroPt,AllegroPt,AllegroPt];
    if (!b.isArc || !c.isArc || (a.xMm === b.xMm && a.yMm === b.yMm) ||
        (b.cxMm === c.cxMm && b.cyMm === c.cyMm && b.radiusMm === c.radiusMm &&
         b.clockwise !== c.clockwise)) return;
  } else if (role === "cutout" && points.length === 3) {
    // 17.2 的圆槽可拆成两条同向弧。必须同圆且使用两个不同端点，不接受原路折返。
    const [a,b,c] = points as [AllegroPt,AllegroPt,AllegroPt];
    if (requireZeroWidth || shift !== 4 || !b.isArc || !c.isArc || b.clockwise !== c.clockwise ||
        b.cxMm !== c.cxMm || b.cyMm !== c.cyMm || b.radiusMm !== c.radiusMm ||
        (a.xMm === b.xMm && a.yMm === b.yMm)) return;
  } else if (role === "drawingHole" && points.length === 3) {
    // 工艺图形的内环可由一条有向弧与其非零弦闭合，顺序由源链决定。
    const [a,b,c] = points as [AllegroPt,AllegroPt,AllegroPt];
    if (b.isArc === c.isArc || (a.xMm === b.xMm && a.yMm === b.yMm)) return;
  } else if (points.length < 4) return;
  if (points[0]!.xMm !== points.at(-1)!.xMm ||
      points[0]!.yMm !== points.at(-1)!.yMm) return;
  return points;
}
