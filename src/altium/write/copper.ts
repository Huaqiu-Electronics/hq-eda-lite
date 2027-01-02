import Clipper from "../../kicadToVenus/vendor/clipper.cjs";
import { arcSweep } from "../../board/copper/fields";
import type { AltiumPt, AltiumSheet } from "../types.js";
import {
  isAltiumCopperLayer,
  isAltiumPlaneStackLayer,
  mapAltiumLayerId,
  mmToStore,
} from "../layers.js";
import { auToMmRaw, auToMmRegion } from "../util.js";
import { TableId, WriteCtx, resolveNetName } from "./context.js";
import { cleanAltiumRing } from "../ringClean.js";
import { AltiumPourOrder } from "./pourOrder.js";

/** `ARCRESOLUTION`≤0.1 mil 时金标铜皮保留 G02/G03（AD005）。 */
const COPPER_KEEP_ARC_RES_MM = 0.00254;

/** 单条无孔实铜的非零填充域先独立成岛，避免其反向子环抵消同网其它实铜。 */
export function solidIslands(points: AltiumPt[]): AltiumPt[][] {
  if (points.length < 4 || points.some(p => p.isArc)) return [points];
  const path = points.map(p => ({ X: mmToStore(p.xMm), Y: mmToStore(p.yMm) }));
  const parts: { X: number; Y: number }[][] = Clipper.Clipper.SimplifyPolygon(path, Clipper.PolyFillType.pftNonZero);
  // 单域保留原序。负向路径是内孔，不能把它当作新的正片岛。
  if (parts.length < 2 || parts.some(p => p.length < 3 || Clipper.Clipper.Area(p) <= 0)) return [points];
  // 只有同时存在正、负绕数才会在同网叠加时相消。仅共用顶点的同向轮廓保持单岛。
  for (const rule of [Clipper.PolyFillType.pftPositive, Clipper.PolyFillType.pftNegative]) {
    if (!Clipper.Clipper.SimplifyPolygon(path, rule).length) return [points];
  }
  return parts.map(part => part.map(p => linePt(p.X / 1e6, p.Y / 1e6)));
}

function linePt(xMm: number, yMm: number): AltiumPt {
  return {
    xMm,
    yMm,
    isArc: false,
    cxMm: 0,
    cyMm: 0,
    radiusMm: 0,
    clockwise: false,
  };
}

/** 按源 ARCRESOLUTION（毫米）离散铜区圆弧。外环和每个孔保持独立，精细弧仍用原生弧。 */
function flattenCopperRegionArcs(
  ring: AltiumPt[],
  arcResolutionMm: number,
): AltiumPt[] {
  if (
    !(arcResolutionMm > COPPER_KEEP_ARC_RES_MM + 1e-9) ||
    ring.length < 2 ||
    !ring.some((p) => p.isArc && p.radiusMm > 1e-9)
  ) {
    return ring;
  }
  const out: AltiumPt[] = [];
  for (let i = 0; i < ring.length; i++) {
    const b = ring[i]!;
    const a = ring[(i - 1 + ring.length) % ring.length]!;
    if (!(b.isArc && b.radiusMm > 1e-9)) {
      out.push(linePt(b.xMm, b.yMm));
      continue;
    }
    const r = Math.hypot(a.xMm - b.cxMm, a.yMm - b.cyMm) || b.radiusMm;
    const a0 = Math.atan2(a.yMm - b.cyMm, a.xMm - b.cxMm);
    const a1 = Math.atan2(b.yMm - b.cyMm, b.xMm - b.cxMm);
    let delta = a1 - a0;
    if (b.clockwise) {
      while (delta > 1e-12) delta -= Math.PI * 2;
      if (Math.abs(delta) < 1e-12) delta = -Math.PI * 2;
    } else {
      while (delta < -1e-12) delta += Math.PI * 2;
      if (Math.abs(delta) < 1e-12) delta = Math.PI * 2;
    }
    // 弦高 e = 2r sin²(步角/4)。按 Regions6 的四点组向上取整，保证弦高不超限。
    const step = 4 * Math.asin(Math.sqrt(Math.min(0.5, arcResolutionMm / (2 * r))));
    const groups = Math.max(1, Math.ceil(Math.abs(delta) / (4 * step)));
    const nSec = 4 * groups;
    for (let k = 0; k < nSec; k++) {
      const ang = a0 + ((k + 0.5) * delta) / nSec;
      out.push(linePt(b.cxMm + r * Math.cos(ang), b.cyMm + r * Math.sin(ang)));
    }
    out.push(linePt(b.xMm, b.yMm));
  }
  return out;
}

function closedPts(pts: AltiumPt[]): AltiumPt[] {
  pts = cleanAltiumRing(pts);
  if (pts.length < 2) return [];
  // 三个不同点仍可能全部共线。只拒绝在整数存储坐标下退化为点或直线的环。
  // 交叉环的有向面积可能相消，不能据此删掉有效的多岛或键孔。原生弧另行处理。
  if (!pts.some(p => p.isArc && p.radiusMm > 0)) {
    const x0 = mmToStore(pts[0]!.xMm), y0 = mmToStore(pts[0]!.yMm);
    let dx = 0, dy = 0, enclosed = false;
    for (const p of pts) {
      const x = mmToStore(p.xMm) - x0, y = mmToStore(p.yMm) - y0;
      if (!dx && !dy) {
        dx = x;
        dy = y;
      } else if (BigInt(dx) * BigInt(y) !== BigInt(dy) * BigInt(x)) {
        enclosed = true;
        break;
      }
    }
    if (!enclosed) return [];
  }
  const out = [...pts];
  const a = out[0]!;
  const b = out[out.length - 1]!;
  // Duplicate close point: keep end-arc on the kept first vertex (segment last→first).
  if (Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) < 1e-6) {
    out.pop();
    if (b.isArc && b.radiusMm > 0) {
      out[0] = {
        ...a,
        isArc: true,
        cxMm: b.cxMm,
        cyMm: b.cyMm,
        radiusMm: b.radiusMm,
        clockwise: b.clockwise,
      };
    }
  }
  // A circular segment can close with only an arc and a chord. Split the
  // chord without changing the exact arc so the three-vertex writer accepts it.
  if (out.length === 2 && out[0]!.isArc !== out[1]!.isArc) {
    const [start, end] = [out[0]!, out[1]!];
    if (Math.hypot(start.xMm - end.xMm, start.yMm - end.yMm) < 1e-6) return [];
    const chordEnd = start.isArc ? 1 : 0;
    out.splice(chordEnd, 0, {
      ...out[chordEnd]!,
      xMm: (start.xMm + end.xMm) / 2,
      yMm: (start.yMm + end.yMm) / 2,
    });
  }
  return out.length >= 3 ? out : [];
}

/** 将 AD 已成面的岛及其孔转换到图纸网格。缓存岛和独立实铜均只投影 ACTUAL，BASE 保留设计精度。 */
export function plotIslandRing(ring: AltiumPt[], sheet: AltiumSheet): AltiumPt[] {
  const origin = sheet.originAu;
  // 没有图纸原点时不推断偏移。
  if (!origin) return ring;
  const relativeMm = (mm: number, originAu: number) => {
    // Regions6 与 ASCII MVX/MVY 保留小数 AU。按扫描器的同一换算式精确核验半格，
    // 避免毫米反算的浮点误差改变平局。先对绝对坐标取偶，再扣原点。
    const value = Math.abs(mm);
    const scaled = value * 10000 / 0.0254;
    const lower = Math.floor(scaled);
    const mid = auToMmRaw(lower + 0.5);
    const units = value === mid ? lower + lower % 2 : value < mid ? lower : lower + 1;
    const au = Math.sign(mm) * units;
    return auToMmRegion(au - originAu);
  };
  const out = ring.map(p => {
    const xMm = sheet.xMm + relativeMm(p.xMm, origin.x);
    const yMm = sheet.yMm + relativeMm(p.yMm, origin.y);
    if (!p.isArc) return { ...p, xMm, yMm };
    // 圆心与端点同属绝对坐标。半径只换算长度，保留源弧方向。
    return { ...p, xMm, yMm, cxMm: sheet.xMm + relativeMm(p.cxMm, origin.x),
      cyMm: sheet.yMm + relativeMm(p.cyMm, origin.y), radiusMm: relativeMm(p.radiusMm, 0) };
  });
  // 量化使短弧两端重合时保留原环，避免被下游解释成一整圈。
  for (const [i, p] of out.entries()) {
    if (!p.isArc) continue;
    const prev = i ? i - 1 : out.length - 1;
    if (!(p.radiusMm > 0) || (out[prev]!.xMm === p.xMm && out[prev]!.yMm === p.yMm &&
      (ring[prev]!.xMm !== ring[i]!.xMm || ring[prev]!.yMm !== ring[i]!.yMm))) return ring;
  }
  return out;
}

function writeRingSegments(
  ctx: WriteCtx,
  ring: AltiumPt[],
  contourId: string,
): void {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const id = ctx.edit.nextId("copper_pour_segment", TableId.CopperPourSegment);
    const row: Record<string, string> = {
      id,
      contour_id: contourId,
      seq_no: String(i),
      segment_type: "1",
      x1: String(mmToStore(a.xMm)),
      y1: String(mmToStore(a.yMm)),
      x2: String(mmToStore(b.xMm)),
      y2: String(mmToStore(b.yMm)),
    };
    if (b.isArc && b.radiusMm > 0) {
      row.segment_type = "2";
      row.cx = String(mmToStore(b.cxMm));
      row.cy = String(mmToStore(b.cyMm));
      row.radius = String(mmToStore(b.radiusMm));
      row.sweep_angle_deg = arcSweep(row, b.clockwise);
    }
    ctx.edit.table("copper_pour_segment").add(row);
  }
}

/** Outer contour_type=1 (seq 0) + holes contour_type=2 (seq 1..); mirrors CopperDtoWrite::shape. */
function writeRegionRings(
  ctx: WriteCtx,
  pourNode: string,
  regionId: string,
  outline: AltiumPt[],
  holes: AltiumPt[][],
): void {
  const { edit } = ctx;
  const contourId = edit.nextId("copper_pour_contour", TableId.CopperPourContour);
  edit.table("copper_pour_contour").add({
    id: contourId,
    region_id: regionId,
    contour_type: "1",
    seq_no: "0",
  });
  edit.addNode(contourId, pourNode);
  writeRingSegments(ctx, outline, contourId);

  let holeSeq = 0;
  for (const holePts of holes) {
    const hole = closedPts(holePts);
    if (hole.length < 3) continue;
    holeSeq++;
    const holeContourId = edit.nextId("copper_pour_contour", TableId.CopperPourContour);
    edit.table("copper_pour_contour").add({
      id: holeContourId,
      region_id: regionId,
      contour_type: "2",
      seq_no: String(holeSeq),
    });
    edit.addNode(holeContourId, pourNode);
    writeRingSegments(ctx, hole, holeContourId);
  }
}

// 与 V5 CopperGeomVer 一致，每个源版本都有一个派生版本。空版本没有 Region，
// 即使整板都未铺铜，光绘也不会因缺少 ACTUAL 而把可编辑的 BASE 当成实铜。
function beginActual(ctx: WriteCtx, pourNode: string, pourId: string, generation: number, origin: string) {
  const { edit } = ctx;
  const id = edit.nextId("copper_pour_geometry", TableId.CopperPourGeometry);
  const actual = edit.table("copper_pour_geometry").add({
    id, pour_id: pourId, geom_role: "ACTUAL", source_rev: "1",
    generation: String(generation), fill_state: "0", origin,
  });
  edit.addNode(id, pourNode);
  return actual;
}

function writeActualIsland(
  ctx: WriteCtx,
  pourNode: string,
  actual: ReturnType<typeof beginActual>,
  seqNo: number,
  outline: AltiumPt[],
  holes: AltiumPt[][],
): void {
  const { edit } = ctx;
  const fRegionId = edit.nextId("copper_pour_region", TableId.CopperPourRegion);
  edit.table("copper_pour_region").add({
    id: fRegionId,
    seq_no: String(seqNo),
    geometry_id: actual.id!,
  });
  edit.addNode(fRegionId, pourNode);
  writeRegionRings(ctx, pourNode, fRegionId, outline, holes);
  actual.fill_state = "2";
}

/** 已成面的岛、孔和热桥只进入 ACTUAL。主表仅保存正式标量，不传递源填充配方。
 * 来源枚举与 V5 的 CopperSourceKind 一致，Polygon=5、Region=6。
 */
function materialProperties(sourceKind: 5 | 6, order = 0) {
  return JSON.stringify({ version: 1, source_kind: sourceKind, fill_mode: 1,
    update_mode: 0, priority: 0, pour_order: order, rule_keys: "" });
}

export function writeCopper(ctx: WriteCtx): void {
  const { src: board, edit, copper, nets, stats } = ctx;
  const stackCu = board.stack.copper;
  let pourWritten = 0;
  let holeContours = 0;
  const order = new AltiumPourOrder();

  for (let polyIndex = 0; polyIndex < board.polys.length; polyIndex++) {
    const poly = board.polys[polyIndex]!;
    if (!isAltiumCopperLayer(poly.altiumLayer, stackCu)) continue;
    // Internal Plane 分割岛写入 copper_pour（正式 Polygon NET/轮廓），供导出按
    // 点含岛判定 Direct 同网。负片 Gerber 仍跳过正片 pour 暗绘（toGerbv）。
    const planeSplit = isAltiumPlaneStackLayer(poly.altiumLayer, stackCu);
    const outline = flattenCopperRegionArcs(closedPts(poly.pts), 0.0127);
    if (outline.length < 3) {
      stats.notes.push(`跳过退化 Polygon BASE poly[${polyIndex}]`);
      continue;
    }
    const layerId = mapAltiumLayerId(poly.altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    const net = resolveNetName(nets, poly.netName);

    let minX = outline[0]!.xMm;
    let minY = outline[0]!.yMm;
    let maxX = minX;
    let maxY = minY;
    for (const p of outline) {
      minX = Math.min(minX, p.xMm);
      minY = Math.min(minY, p.yMm);
      maxX = Math.max(maxX, p.xMm);
      maxY = Math.max(maxY, p.yMm);
    }
    const pourId = edit.nextId("copper_pour", TableId.CopperPour);
    const pour = edit.table("copper_pour").add({
      id: pourId,
      // 保持源记录顺序和岛归属，写完所有源岛后再解析嵌套铜区次序。
      properties_json: materialProperties(5, poly.pourIndex),
      owner_type: "",
      obj_type: "2",
      shape_type: "3",
      figure_name: planeSplit
        ? poly.name || `altium_split_plane_${pourWritten}`
        : poly.name || `ad_poly_${pourWritten}`,
      geometry_type: "4",
      layer_id: String(layerId),
      net_id: net.id > 0 ? String(net.id) : "",
      min_x: String(mmToStore(minX)),
      min_y: String(mmToStore(minY)),
      max_x: String(mmToStore(maxX)),
      max_y: String(mmToStore(maxY)),
    });
    const pourNode = edit.addNode(pourId);
    const geomId = edit.nextId("copper_pour_geometry", TableId.CopperPourGeometry);
    edit.table("copper_pour_geometry").add({
      id: geomId,
      pour_id: pourId,
      geom_role: "BASE",
      source_rev: "1",
      fill_state: "1",
      origin: "altium",
    });
    edit.addNode(geomId, pourNode);
    const regionId = edit.nextId("copper_pour_region", TableId.CopperPourRegion);
    edit.table("copper_pour_region").add({
      id: regionId,
      seq_no: "0",
      geometry_id: geomId,
    });
    edit.addNode(regionId, pourNode);
    const polyHoles = poly.holes.map((h) =>
      flattenCopperRegionArcs(closedPts(h), 0.0127),
    );
    writeRegionRings(ctx, pourNode, regionId, outline, polyHoles);
    holeContours += polyHoles.filter((h) => h.length >= 3).length;

    // All regions of a revision must share one ACTUAL geometry.
    const actual = beginActual(ctx, pourNode, pourId, pourWritten + 1, "altium_island");
    let islandSeq = 0;
    for (const [index, island] of poly.islands.entries()) {
      // 同 V5，未声明网络的岛继承父区。显式异网或异层不可写入这组 ACTUAL。
      const islandNet = island.netName.trim();
      if (mapAltiumLayerId(island.altiumLayer, copper, stackCu) !== layerId ||
          (islandNet && islandNet !== net.name)) {
        stats.notes.push(`跳过与 BASE 层/网不一致的岛 poly[${polyIndex}].island[${index}]`);
        continue;
      }
      const ring = flattenCopperRegionArcs(
        closedPts(island.pts),
        island.arcResolutionMm ?? 0.0127,
      );
      if (ring.length < 3) continue;
      islandSeq++;
      writeActualIsland(
        ctx,
        pourNode,
        actual,
        islandSeq,
        plotIslandRing(ring, board.sheet),
        island.holes.map((h) => plotIslandRing(
          flattenCopperRegionArcs(closedPts(h), island.arcResolutionMm ?? 0.0127),
          board.sheet,
        )),
      );
      holeContours += island.holes.filter((h) => closedPts(h).length >= 3).length;
    }
    // 分割平面常无 ACTUAL 缓存岛：用 BASE 轮廓作 ACTUAL，否则导出只认 ACTUAL 时丢岛。
    if (planeSplit && islandSeq === 0) {
      actual.origin = "altium_split_plane";
      writeActualIsland(ctx, pourNode, actual, 1, outline, polyHoles);
    }
    // BASE 仅存编辑轮廓。是否已填充由 ACTUAL 是否含有效区域决定。
    if (!planeSplit && net.id > 0 && islandSeq > 0 && poly.pourIndex !== undefined)
      order.add(layerId, net.id, poly.pourIndex, outline, polyHoles, pour);
    pourWritten++;
  }
  order.resolve();

  for (const region of board.regions) {
    if (
      region.keepout ||
      region.boardCutout ||
      region.kind !== 0 ||
      region.polyIndex >= 0
    )
      continue;
    if (!isAltiumCopperLayer(region.altiumLayer, stackCu)) continue;
    if (isAltiumPlaneStackLayer(region.altiumLayer, stackCu)) continue;
    const outline = flattenCopperRegionArcs(
      closedPts(region.pts),
      region.arcResolutionMm ?? 0.0127,
    );
    if (outline.length < 3) continue;
    const layerId = mapAltiumLayerId(region.altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    const net = resolveNetName(nets, region.netName);
    const pourId = edit.nextId("copper_pour", TableId.CopperPour);
    edit.table("copper_pour").add({
      id: pourId,
      figure_name: region.name || "ad_region",
      geometry_type: "4",
      layer_id: String(layerId),
      net_id: net.id > 0 ? String(net.id) : "",
      obj_type: "2",
      shape_type: "3",
      // 对齐 V5 AltiumCuWrite 的“静态自由实铜”语义：它已有确定 ACTUAL，
      // 不是可按 Polygon 配方重新生成的动态铺铜，批量重铺必须跳过。
      properties_json: materialProperties(6),
    });
    const pourNode = edit.addNode(pourId);
    const geomId = edit.nextId("copper_pour_geometry", TableId.CopperPourGeometry);
    edit.table("copper_pour_geometry").add({
      id: geomId,
      pour_id: pourId,
      geom_role: "BASE",
      source_rev: "1",
      fill_state: "1",
      origin: "altium_region",
    });
    edit.addNode(geomId, pourNode);
    const regionId = edit.nextId("copper_pour_region", TableId.CopperPourRegion);
    edit.table("copper_pour_region").add({ id: regionId, seq_no: "0", geometry_id: geomId });
    edit.addNode(regionId, pourNode);
    const holes = region.holes.map((h) =>
      flattenCopperRegionArcs(closedPts(h), region.arcResolutionMm ?? 0.0127),
    );
    writeRegionRings(ctx, pourNode, regionId, outline, holes);
    holeContours += holes.filter((h) => h.length >= 3).length;
    // 独立实铜没有父 Polygon，但其 ACTUAL 与缓存岛使用同一原点和制造网格。
    const actual = beginActual(ctx, pourNode, pourId, pourWritten + 1, "altium_region");
    const plotted = closedPts(plotIslandRing(outline, board.sheet));
    const voids = holes.map(h => closedPts(plotIslandRing(h, board.sheet)));
    // 量化使外环或某个孔退化时，整组保留设计坐标，不能只删掉孔。
    const intact = plotted.length >= 3 && holes.every((h, i) => h.length < 3 || voids[i]!.length >= 3);
    const boundary = intact ? plotted : outline;
    const inner = intact ? voids : holes;
    // 只拆分独立实铜的实际外环，显式孔和编辑边界均保持来源关系。
    const domains = inner.length ? [boundary] : solidIslands(boundary);
    domains.forEach((ring, j) => writeActualIsland(ctx, pourNode, actual, j + 1, ring, inner));
    holeContours += holes.filter(h => h.length >= 3).length;
    pourWritten++;
  }

  stats.pourWritten = pourWritten;
  stats.notes.push(`铜区 pours: ${pourWritten}，孔环: ${holeContours}`);
}
