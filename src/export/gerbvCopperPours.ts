import { renderCompositeEtch } from "./gerbvCompositeEtch";
import { indexFixedCopper } from "./midLayerAreas";
import { MidLayerCopper } from "./midLayerCopper";
import { rectClearIndex } from "./gerbvRectClear";
import Clipper from "../kicadToVenus/vendor/clipper.cjs";
import { cellInt } from "../../orm";
import { pinGeometry } from "../board/pinGeometry";
import {
  allegroPourOrder, allegroCircleHole, allegroClearObround, canFlashHole, isOutlineOffset, emitPlaneHoleFlash, planeFlashFromHole, type PourFlash,
} from "./gerbvPourApertures";
import { chainSegments, type SegInput } from "./geomSample";
import { pourLpcOptsFromProfile } from "./gerberExportProfile";
import { benchMark, isHoleContour, dbuMm, mm, BENCH } from "./gerbvCommon";
import {
  segFromRow,
  pointInRing,
  pointInOrOnRing,
  fillRegionWithHoleSegs,
} from "./gerbvShapeGeometry";
import type { GerbvSession } from "./gerbvSession";
import { declaredNegativeDepths, photoplotNestingDepths, projectPhotoplotOutline, renderNestedPhotoplotWindows, renderPhotoplotWindows, solderPadFrame } from "./gerbvPhotoplot";

/** 按铺铜正式段表绘制铜区，保留焊盘及过孔后续使用的铜区索引。 */
export function renderGerbvCopperPours(context: GerbvSession) {
  const {
    proj,
    planeLayerIds,
    planeNegLayerIds,
    viaSuppressLayerIds,
    fromKicad,
    copperLids,
    altiumNegPlaneIds,
    netNameById,
    altiumSplitIslandsByLid,
    sampleOpts,
    exportProfile,
    etchAfterPadsLayerIds,
    ensure,
  } = context;
  let { tBench } = context;
  // —— copper_pour 必须在走线/焊盘之前 ——
  // %LPC*% 挖孔会清掉已画铜；KiCad zone 是后置正极性填充，不伤 trace。
  // —— copper_pour：外环 DARK + 孔 CLEAR；边含弧/贝塞尔 ——
  const pourLayer = new Map<string, number>();
  // Plane dark islands: only pads/vias whose net is in that layer's pour net set
  // (Cadence: GND refills same-net flashes; PWR stays mostly clear antipads).
  const pourNetsByLayer = new Map<number, Set<string>>();
  for (const row of proj.rows("copper_pour")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    const lid = cellInt(row, "layer_id");
    pourLayer.set(id, lid);
    const net = String(row.net_id ?? "").trim();
    if (!net) continue;
    let nets = pourNetsByLayer.get(lid);
    if (!nets) {
      nets = new Set();
      pourNetsByLayer.set(lid, nets);
    }
    nets.add(net);
  }
  // Allegro 内层 planeLayerIds 只认 stack 的 plane 类型 / gnd|pwr|power|plane 别名
  //（见上方 planePadNetFilter 分支）。禁止「凡有 pour 的内层都当 plane」：
  // 46 L3_SIG1/L4_SIG2 为正片 signal+铺铜（ETCH flags bit 0x8000），误入 plane
  // 后 via 大量 CLEAR/dark。导入侧已按 ETCH 标志写 layer_type，不再用 pour 推断。
  const netIdPresent = (netId: string): boolean => {
    const n = String(netId ?? "").trim();
    return n !== "" && n !== "0";
  };
  // Plane dark：只认 photoplot 真标志，不读 fill_options、禁止层名/密度启发式。
  // Plot negative YES → 不 dark 回填（负片胶片）。
  // Suppress NO + 正片 → 全盘 dark（VOID 已由段表挖孔）。
  // Suppress YES → 仅 pour 同网 dark。热焊盘差别由导入 ACTUAL 孔几何承载。
  const planeAllowsDarkNet = (lid: number, netId: string): boolean => {
    if (!planeLayerIds.has(lid)) return true;
    if (planeNegLayerIds.has(lid)) return false;
    if (!viaSuppressLayerIds.has(lid)) return true;
    const nets = pourNetsByLayer.get(lid);
    if (!nets || nets.size === 0) return true;
    if (!netIdPresent(netId)) return false;
    return nets.has(String(netId).trim());
  };
  const geomLayer = new Map<string, number>();
  const geomPour = new Map<string, string>();
  const actualGeom = new Set<string>();
  const baseGeom = new Set<string>();
  for (const row of proj.rows("copper_pour_geometry")) {
    const gid = String(row.id || "").trim();
    const pourId = String(row.pour_id || "").trim();
    if (!gid || gid === "0") continue;
    const role = String(row.geom_role || "").trim().toUpperCase();
    // KiCad BASE is an editable boundary, not plotted copper. A KiCad zone
    // with no cached ACTUAL must not become a solid pour during export.
    // origin===kicad（lite）或 vendor=kicad（V5 曾误写 import: normalized DTO）均跳过。
    if (
      role === "BASE" &&
      (row.origin === "kicad" || fromKicad)
    ) {
      continue;
    }
    geomLayer.set(gid, pourLayer.get(pourId) ?? 0);
    geomPour.set(gid, pourId);
    if (role === "ACTUAL") actualGeom.add(gid);
    else if (role === "BASE") baseGeom.add(gid);
  }
  // AD 的编辑边界没有成品材料含义，即使整板没有 ACTUAL 也不能回填。
  const useGeom = actualGeom.size || context.fromAltiumVendor ? actualGeom : baseGeom.size ? baseGeom : new Set(geomLayer.keys());

  const regionGeom = new Map<string, string>();
  for (const row of proj.rows("copper_pour_region")) {
    const id = String(row.id || "").trim();
    const gid = String(row.geometry_id || "").trim();
    if (!id || id === "0" || !gid || gid === "0") continue;
    regionGeom.set(id, gid);
  }

  type PourContour = {
    regionId: string;
    type: number;
    seq: number;
    segs: (SegInput & { seq: number })[];
  };
  const pourContours: PourContour[] = [];
  const pourContourById = new Map<string, PourContour>();
  for (const row of proj.rows("copper_pour_contour")) {
    const cid = String(row.id || "").trim();
    const rid = String(row.region_id || "").trim();
    if (!cid || cid === "0" || !rid || rid === "0") continue;
    const pc: PourContour = {
      regionId: rid,
      type: cellInt(row, "contour_type", 1),
      seq: cellInt(row, "seq_no"),
      segs: [],
    };
    pourContourById.set(cid, pc);
    pourContours.push(pc);
  }
  for (const row of proj.rows("copper_pour_segment")) {
    const cid = String(row.contour_id || "").trim();
    if (!cid || cid === "0") continue;
    const pc = pourContourById.get(cid);
    if (!pc) continue;
    const seg = segFromRow(
      row,
      "x1",
      "y1",
      "x2",
      "y2",
      "cx",
      "cy",
      "radius",
      "extra_json"
    );
    // CPR1 铜段的类型 3 是有向整圆。通用图形的同号类型表示椭圆，不能混用采样器。
    if (exportProfile.vendor === "allegro" && seg.st === 3 && Math.abs(seg.sweepAngleDeg ?? 0) === 360 && (seg.rad ?? 0) > 0 &&
        seg.x1 === seg.x2 && seg.y1 === seg.y2 && Number.isSafeInteger(seg.cx) && Number.isSafeInteger(seg.cy) &&
        // 有向整圆允许任意合法起点。以整数半径核对正式端点，不由重合点猜测弧型。
        Number.isSafeInteger(seg.x1) && Number.isSafeInteger(seg.y1) && Number.isSafeInteger(seg.rad) &&
        (BigInt(seg.x1)-BigInt(seg.cx!))**2n + (BigInt(seg.y1)-BigInt(seg.cy!))**2n === BigInt(seg.rad!)**2n) {
      seg.st = 2;
    }
    pc.segs.push({ ...seg, seq: cellInt(row, "seq_no") });
  }
  tBench = benchMark("copper_pour index+segs", tBench);

  /** region_id → contours */
  const byRegion = new Map<string, PourContour[]>();
  for (const pc of pourContours) {
    if (!byRegion.has(pc.regionId)) byRegion.set(pc.regionId, []);
    byRegion.get(pc.regionId)!.push(pc);
  }

  const emittedRegions = new Set<string>();
  let pourFillN = 0;
  const pourFillT0 = process.hrtime.bigint();
  // KiCad 先画主铺铜(含清铜孔)、后画无孔碎岛；若碎岛先画再被巨型 %LPC*% 清掉会丢铜。
  // 因此：带孔 region 先写，纯外环碎岛后写。
  type PreparedPour = {
    rid: string;
    lid: number;
    netId: string;
    pourId: string;
    outers: SegInput[][];
    holes: SegInput[][];
  };
  const pourOrder = new Map<string, number>();
  const pourNetById = new Map<string, string>();
  for (const row of proj.rows("copper_pour")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    if (exportProfile.vendor === "allegro") pourOrder.set(id, allegroPourOrder(row.properties_json));
    pourNetById.set(id, String(row.net_id ?? "").trim());
  }
  // 层叠作用于出片，不能破坏原设计的内层盘或按填充面积猜测连通。
  const midCopper = context.fromAltiumVendor && (viaSuppressLayerIds.size || context.pinSuppressLayerIds.size)
    ? new MidLayerCopper() : undefined;
  if (midCopper) indexFixedCopper(proj, new Set([...viaSuppressLayerIds, ...context.pinSuppressLayerIds]), midCopper);
  const prepared: PreparedPour[] = [];
  for (const [rid, list] of byRegion) {
    const gid = regionGeom.get(rid);
    if (gid == null || !useGeom.has(gid)) continue;
    const lid = geomLayer.get(gid) ?? 0;
    const pourId = geomPour.get(gid) ?? "";
    const netId = pourNetById.get(pourId) ?? "";
    list.sort((a, b) => a.seq - b.seq);
    const outers: SegInput[][] = [];
    const holes: SegInput[][] = [];
    for (const c of list) {
      c.segs.sort((a, b) => a.seq - b.seq);
      if (c.segs.length < 1) continue;
      if (isHoleContour(c.type)) holes.push(c.segs);
      else outers.push(c.segs);
    }
    if (!outers.length) continue;
    if (midCopper && (viaSuppressLayerIds.has(lid) || context.pinSuppressLayerIds.has(lid)))
      for (const outer of outers) midCopper.addIsland(lid,netId,outer,holes);
    prepared.push({
      rid,
      lid,
      netId,
      pourId,
      outers,
      holes,
    });
  }

  // Inner-layer via antipads：VOID/LPC 已清孔后再 flash 会复铜。
  // KiCad 的开窗只描述当前铜区，不能据此删除单独存在的过孔铜环。
  // Allegro 正片金标对紧凑 VOID 内 via 仍 Dark；skip 会少 D03（07 SIG / 多板内层）。
  const outerCopper = new Set<number>();
  if (copperLids.length >= 1) outerCopper.add(copperLids[0]!);
  if (copperLids.length >= 2) outerCopper.add(copperLids[copperLids.length - 1]!);
  // Hole rings in mm. Circular antipads use disk test (chord rings under-contain).
  type PourHole = {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    xs: number[];
    ys: number[];
    circle?: { cx: number; cy: number; r: number };
  };
  const pourHolesByLayer = new Map<number, PourHole[]>();
  const holeContains = (h: PourHole, xMm: number, yMm: number): boolean => {
    if (h.circle) {
      const dx = xMm - h.circle.cx;
      const dy = yMm - h.circle.cy;
      return dx * dx + dy * dy <= (h.circle.r + 1e-4) ** 2;
    }
    if (xMm < h.minX || xMm > h.maxX || yMm < h.minY || yMm > h.maxY) return false;
    return pointInOrOnRing(xMm, yMm, h.xs, h.ys);
  };
  /** 铺铜段 → mm 折线（弧按端点；分割平面岛点含用）。 */
  const ringMmFromSegs = (segs: SegInput[]): { xs: number[]; ys: number[] } => {
    const xs: number[] = [];
    const ys: number[] = [];
    if (!segs.length) return { xs, ys };
    xs.push(dbuMm(segs[0]!.x1));
    ys.push(dbuMm(segs[0]!.y1));
    for (const s of segs) {
      const st = s.st | 0;
      if (st === 2 && Number(s.rad) > 0) {
        const cx = dbuMm(s.cx ?? 0);
        const cy = dbuMm(s.cy ?? 0);
        const x1 = dbuMm(s.x1);
        const y1 = dbuMm(s.y1);
        const x2 = dbuMm(s.x2);
        const y2 = dbuMm(s.y2);
        const r = Math.hypot(x1 - cx, y1 - cy);
        let a0 = Math.atan2(y1 - cy, x1 - cx);
        let a1 = Math.atan2(y2 - cy, x2 - cx);
        const cw = !!s.cw;
        let sweep = cw ? a0 - a1 : a1 - a0;
        while (sweep <= 0) sweep += Math.PI * 2;
        const steps = Math.max(4, Math.ceil((sweep / (Math.PI * 2)) * 32));
        for (let i = 1; i < steps; i++) {
          const t = i / steps;
          const a = cw ? a0 - sweep * t : a0 + sweep * t;
          xs.push(cx + r * Math.cos(a));
          ys.push(cy + r * Math.sin(a));
        }
      }
      xs.push(dbuMm(s.x2));
      ys.push(dbuMm(s.y2));
    }
    return { xs, ys };
  };
  for (const p of prepared) {
    if (!altiumNegPlaneIds.has(p.lid)) continue;
    const net = netNameById.get(p.netId) || "";
    if (!net) continue;
    for (const outer of p.outers) {
      const ring = ringMmFromSegs(outer);
      if (ring.xs.length < 3) continue;
      const holes = p.holes
        .map((h) => ringMmFromSegs(h))
        .filter((h) => h.xs.length >= 3);
      let list = altiumSplitIslandsByLid.get(p.lid);
      if (!list) {
        list = [];
        altiumSplitIslandsByLid.set(p.lid, list);
      }
      list.push({ net, xs: ring.xs, ys: ring.ys, holes });
    }
  }
  const circleFromSegs = (segs: SegInput[]): PourHole["circle"] | undefined => {
    // 岛内判定与制片共用完整圆的判据，不能让局部同心弧覆盖热桥。
    if (exportProfile.vendor === "allegro") {
      const circle = allegroCircleHole(segs);
      return circle ? { cx: circle.x, cy: circle.y, r: circle.w / 2 } : undefined;
    }
    const arcs = segs.filter((s) => (s.st | 0) === 2 && Number(s.rad) > 0);
    if (arcs.length < 3) return undefined;
    const r0 = Number(arcs[0]!.rad);
    const cx0 = Number(arcs[0]!.cx ?? 0);
    const cy0 = Number(arcs[0]!.cy ?? 0);
    if (!(r0 > 50)) return undefined;
    if (!arcs.every((s) => Math.abs(Number(s.rad) - r0) <= 1)) return undefined;
    if (
      !arcs.every(
        (s) =>
          Math.abs(Number(s.cx ?? 0) - cx0) <= 1 &&
          Math.abs(Number(s.cy ?? 0) - cy0) <= 1,
      )
    ) {
      return undefined;
    }
    return { cx: mm(cx0), cy: mm(cy0), r: mm(r0) };
  };
  const addHoleCenter = (lid: number, segs: SegInput[]) => {
    if (outerCopper.has(lid) || segs.length < 1) return;
    const poly = chainSegments(segs, sampleOpts);
    if (poly.xs.length < 3) return;
    const xs = poly.xs.map((v) => mm(v));
    const ys = poly.ys.map((v) => mm(v));
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (let i = 0; i < xs.length; i++) {
      minX = Math.min(minX, xs[i]!);
      maxX = Math.max(maxX, xs[i]!);
      minY = Math.min(minY, ys[i]!);
      maxY = Math.max(maxY, ys[i]!);
    }
    if (!(maxX > minX) || !(maxY > minY)) return;
    let list = pourHolesByLayer.get(lid);
    if (!list) {
      list = [];
      pourHolesByLayer.set(lid, list);
    }
    list.push({ minX, minY, maxX, maxY, xs, ys, circle: circleFromSegs(segs) });
  };
  for (const p of prepared) {
    for (const hs of p.holes) addHoleCenter(p.lid, hs);
  }
  // Island pour copper (outers minus that pour's holes) inside large cutouts.
  const pourIslandsByLayer = new Map<
    number,
    Array<{ outers: PourHole[]; holes: PourHole[]; netId: string }>
  >();
  const ringHole = (segs: SegInput[]): PourHole | null => {
    const poly = chainSegments(segs, sampleOpts);
    if (poly.xs.length < 3) return null;
    const xs = poly.xs.map((v) => mm(v));
    const ys = poly.ys.map((v) => mm(v));
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (let i = 0; i < xs.length; i++) {
      minX = Math.min(minX, xs[i]!);
      maxX = Math.max(maxX, xs[i]!);
      minY = Math.min(minY, ys[i]!);
      maxY = Math.max(maxY, ys[i]!);
    }
    return { minX, minY, maxX, maxY, xs, ys, circle: circleFromSegs(segs) };
  };
  // Include outer copper: via_suppressed + pour must gate outer vias too
  // (14 TOP empty-net overflashes). pad suppress still skips outerCopperKeys.
  // pourHolesByLayer / Clear antipad path still skips outer via addHoleCenter.
  for (const p of prepared) {
    const outers = p.outers.map(ringHole).filter((r): r is PourHole => !!r);
    if (!outers.length) continue;
    const holes = p.holes.map(ringHole).filter((r): r is PourHole => !!r);
    let list = pourIslandsByLayer.get(p.lid);
    if (!list) {
      list = [];
      pourIslandsByLayer.set(p.lid, list);
    }
    list.push({ outers, holes, netId: p.netId });
  }
  const viaOnIslandCopper = (
    lid: number,
    xMm: number,
    yMm: number,
    netId?: string,
  ): boolean => {
    const list = pourIslandsByLayer.get(lid);
    if (!list) return false;
    const want =
      netId != null && netIdPresent(netId) ? String(netId).trim() : null;
    for (const pour of list) {
      if (want && pour.netId && pour.netId !== want) continue;
      let inOuter = false;
      for (const o of pour.outers) {
        if (xMm < o.minX || xMm > o.maxX || yMm < o.minY || yMm > o.maxY) continue;
        if (pointInOrOnRing(xMm, yMm, o.xs, o.ys)) {
          inOuter = true;
          break;
        }
      }
      if (!inOuter) continue;
      if (pour.holes.some((h) => holeContains(h, xMm, yMm))) continue;
      return true;
    }
    return false;
  };
  /**
   * Compact antipad → skip Dark flash. Large cutout + via on island copper → flash.
   * Circular holes use disk containment so Clear antipads are not missed.
   * Same-net island Dark is decided here via viaOnIslandCopper (do not bypass
   * skip with a layer-wide same-net check — that re-flashes every antipad).
   */
  const skipViaInPourHole = (lid: number, netId: string, xMm: number, yMm: number): boolean => {
    if (fromKicad || !exportProfile.skipViaInPourHole) return false;
    const list = pourHolesByLayer.get(lid);
    if (!list) return false;
    let inCompact = false;
    let inLarge = false;
    for (const h of list) {
      if (!holeContains(h, xMm, yMm)) continue;
      const span = Math.max(h.maxX - h.minX, h.maxY - h.minY);
      if (span > 3) inLarge = true;
      else inCompact = true;
    }
    if (inCompact) return true;
    if (inLarge) return !viaOnIslandCopper(lid, xMm, yMm, netId);
    return false;
  };
  /** Compact VOID 已挖孔 → 跳过负片 CLEAR 再闪（避免双开窗）。正片 plane dark 不走此跳过。 */
  const viaInCompactPourHole = (lid: number, xMm: number, yMm: number): boolean => {
    const list = pourHolesByLayer.get(lid);
    if (!list) return false;
    for (const h of list) {
      if (!holeContains(h, xMm, yMm)) continue;
      if (Math.max(h.maxX - h.minX, h.maxY - h.minY) <= 3) return true;
    }
    return false;
  };
  /** Any pour hole (incl. >3 mm cutouts / thermals) — do not dark-fill antipads. */
  const viaInAnyPourHole = (lid: number, xMm: number, yMm: number): boolean => {
    const list = pourHolesByLayer.get(lid);
    if (!list) return false;
    return list.some((h) => holeContains(h, xMm, yMm));
  };

  // 铺铜只消费 copper_pour_* 表段；禁止 sibling filled_polygon / raw_geom_json 旁路。
  // Allegro「全 Dark→再 Clear」曾试：邻网带孔外环重叠时延后 LPC 会误清邻铜
  //（06 0.5→142 / 24→1546），且 16 仍 ~420；保持内联 VOID + 带孔先画。
  const orderPours = (a: PreparedPour, b: PreparedPour) => {
    // 带孔主铺铜先画，避免后画碎岛被巨型 LPC 清掉。
    const ah = a.holes.length > 0 ? 0 : 1;
    const bh = b.holes.length > 0 ? 0 : 1;
    if (ah !== bh) return ah - bh;
    const bboxOf = (p: PreparedPour) => {
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (const ring of p.outers) {
        for (const s of ring) {
          minX = Math.min(minX, s.x1, s.x2);
          minY = Math.min(minY, s.y1, s.y2);
          maxX = Math.max(maxX, s.x1, s.x2);
          maxY = Math.max(maxY, s.y1, s.y2);
        }
      }
      return { minX, minY, maxX, maxY };
    };
    const areaApprox = (p: PreparedPour) => {
      const b = bboxOf(p);
      if (!Number.isFinite(b.minX)) return 0;
      return (b.maxX - b.minX) * (b.maxY - b.minY);
    };
    return areaApprox(b) - areaApprox(a);
  };
  const pins = pinGeometry(proj, { formalPadsOnly: fromKicad || context.fromAltiumVendor || exportProfile.vendor === "allegro" });
  const deferredClears: Array<{ lid: number; flash: PourFlash; rid: string }> = [];

  // 仅合成同层、同网的 ACTUAL 实铜曝光。不得根据编辑框猜测岛的归属。
  // 所有权和导入时的独立区域保持不变，其他网的孔也不参与此布尔运算。
  if (exportProfile.vendor === "altium") {
    type StorePt = { X: number; Y: number };
    // 在整数 DBU 上计算两倍有向面积，避免大坐标小孔的乘积相消。
    const twiceArea = (ring: StorePt[]): bigint => {
      let a = 0n;
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i]!;
        const q = ring[(i + 1) % ring.length]!;
        a += BigInt(p.X) * BigInt(q.Y) - BigInt(q.X) * BigInt(p.Y);
      }
      return a;
    };
    const orient = (ring: StorePt[], ccw: boolean): StorePt[] => {
      const a = twiceArea(ring);
      if (ccw ? a >= 0n : a <= 0n) return ring;
      return ring.slice().reverse();
    };
    // 直接使用正式直线段的整数端点。含弧或不闭合的轮廓走原生段输出。
    const closedLines = (segs: SegInput[]) => segs.length >= 3 && segs.every((edge,i) => {
      const next = segs[(i + 1) % segs.length]!;
      return edge.st === 1 && Number.isSafeInteger(edge.x1) && Number.isSafeInteger(edge.y1)
        && edge.x2 === next.x1 && edge.y2 === next.y1;
    });
    const segsToStoreRing = (segs: SegInput[]) => segs.map(e => ({X:e.x1,Y:e.y1}));
    const ringToSegs = (ring: StorePt[]): SegInput[] => {
      const segs: SegInput[] = [];
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i]!;
        const b = ring[(i + 1) % ring.length]!;
        segs.push({
          st: 1,
          x1: a.X,
          y1: a.Y,
          x2: b.X,
          y2: b.Y,
        });
      }
      return segs;
    };
    const groups = new Map<string, PreparedPour[]>();
    for (const item of prepared) {
      if (!netIdPresent(item.netId) || altiumNegPlaneIds.has(item.lid)) continue;
      if (!actualGeom.has(regionGeom.get(item.rid) ?? "")) continue;
      const key = item.lid + "/" + item.netId;
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }
    const drop = new Set<PreparedPour>();
    const added: PreparedPour[] = [];
    for (const items of groups.values()) {
      const pourIds = new Set(items.map((p) => p.pourId));
      if (pourIds.size < 2) continue;
      if (items.some(p => !p.outers.every(closedLines) || !p.holes.every(closedLines))) continue;
      const paths: StorePt[][] = [];
      for (const item of items) {
        for (const outer of item.outers) {
          const ring = segsToStoreRing(outer);
          if (ring.length >= 3) paths.push(orient(ring, true));
        }
        for (const hole of item.holes) {
          const ring = segsToStoreRing(hole);
          if (ring.length >= 3) paths.push(orient(ring, false));
        }
      }
      if (!paths.length) continue;
      const engine = new Clipper.Clipper();
      engine.AddPaths(paths, Clipper.PolyType.ptSubject, true);
      const tree = new Clipper.PolyTree();
      const ok = engine.Execute(
        Clipper.ClipType.ctUnion,
        tree,
        Clipper.PolyFillType.pftNonZero,
        Clipper.PolyFillType.pftNonZero,
      );
      type PolyNode = {
        Contour: () => StorePt[];
        Childs: () => PolyNode[];
        IsHole: () => boolean;
      };
      // 只有成功构造完整输出后才替换原曝光集合。
      if (!ok || !tree.Childs().length) continue;
      for (const item of items) drop.add(item);
      const sample = items[0]!;
      let seq = 0;
      // 非零并集的输入绕向与 AD 出片顺序分开处理。Gerber 坐标中外环顺时针、
      // 孔环逆时针，孔内的岛递归按外环输出。曝光极性仍由外环与孔的角色决定。
      const walk = (node: PolyNode) => {
        const contour = node.Contour() || [];
        if (contour.length < 3) return;
        const holes: SegInput[][] = [];
        const islands: PolyNode[] = [];
        for (const child of node.Childs()) {
          if (!child.IsHole()) continue;
          const hc = child.Contour() || [];
          if (hc.length >= 3) holes.push(ringToSegs(orient(hc, true)));
          for (const island of child.Childs()) {
            if (!island.IsHole()) islands.push(island);
          }
        }
        added.push({
          rid: `altium-union-${sample.lid}-${sample.netId}-${seq++}`,
          lid: sample.lid,
          netId: sample.netId,
          pourId: sample.pourId,
          outers: [ringToSegs(orient(contour, false))],
          holes,
        });
        for (const island of islands) walk(island);
      };
      for (const child of tree.Childs() as PolyNode[]) {
        if (!child.IsHole()) walk(child);
      }
    }
    if (drop.size) {
      const kept = prepared.filter((p) => !drop.has(p));
      prepared.length = 0;
      prepared.push(...kept, ...added);
    }
  }

  prepared.sort(orderPours);
  const photoplot = exportProfile.vendor === "allegro" && planeNegLayerIds.size
    ? projectPhotoplotOutline(proj)
    : undefined;
  const negativeLevels = new Map<number, PreparedPour[][]>();
  if (photoplot) {
    for (const lid of planeNegLayerIds) {
      const islands = prepared.filter((p) => p.lid === lid && actualGeom.has(regionGeom.get(p.rid) ?? ""));
      const windows = islands.flatMap((p) => p.outers);
      if (!windows.length) {
        // 没有任何铜形的负片仍铺满暗底。
        if (!prepared.some((p) => p.lid === lid)) renderPhotoplotWindows(ensure(lid), photoplot, []);
        continue;
      }
      const depths = declaredNegativeDepths(islands.map(p=>pourOrder.get(p.pourId) ?? 0)) ??
        photoplotNestingDepths(islands.map((p) => ({
          outers: p.outers.map(ringMmFromSegs), holes: p.holes.map(ringMmFromSegs),
        })));
      if (depths.some((d) => d > 0)) {
        const levels: PreparedPour[][] = [];
        islands.forEach((p, i) => (levels[depths[i]!] ??= []).push(p));
        negativeLevels.set(lid, levels);
        renderPhotoplotWindows(ensure(lid), photoplot, levels[0]!.flatMap((p) => p.outers));
      } else renderPhotoplotWindows(ensure(lid), photoplot, windows);
    }
  }

  // 仅共边的矩形开窗随相邻 DARK 完成后曝光，其余矩形维持内联顺序。
  // 导入器已将板框和 ACTUAL 分别落成正式段。闭合板框的等距外扩保留为区域，
  // 不把轮廓重新量化为一个中心点和两项光圈尺寸。负片及其它来源维持原路径。
  const frame = exportProfile.vendor === "allegro" ? solderPadFrame(proj) : undefined;
  const pendingRects = new Map<number, PourFlash[]>();
  // 已由导入声明在 CLEAR 后绘制的实心岛只入队一次。不同源实例即使同位也各画一次。
  const lateIslands: PreparedPour[] = [];
  for (const [index, item] of prepared.entries()) {
    const { rid, lid, outers, holes } = item;
    // Altium 负片平面：仍跳过正片铺铜（开窗走 AD 规则路径）。
    if (altiumNegPlaneIds.has(lid)) continue;
    // 负片暗孔在全部 ACTUAL 开窗之后曝光，盘闪仍由 padstack 路径负责。
    if (planeNegLayerIds.has(lid)) {
      if (negativeLevels.get(lid)?.some((level) => level.some((p) => p.rid === rid))) continue;
      const img = ensure(lid);
      const cadenceLpc = {
        ...pourLpcOptsFromProfile(exportProfile),
        // 勿硬覆盖为 allegro：劣弧纠正仅 Altium（pourLpcOptsFromProfile）；Allegro 开则扭外环。
        sample: sampleOpts,
      };
      for (const hs of holes) {
        const flash = planeFlashFromHole(hs, context);
        if (flash && canFlashHole(img, flash)) {
          emitPlaneHoleFlash(img, flash, false);
        } else {
          fillRegionWithHoleSegs(img, hs, [], false, 0.1, false, cadenceLpc);
        }
      }
      emittedRegions.add(rid);
      continue;
    }
    const img = ensure(lid);
    const polyHoles: SegInput[][] = [];
    const clearFlashes: PourFlash[] = [];
    // Plane + outer: circular antipads → CLEAR flash (gold TOP has ~92 Clear).
    // Allegro signal: same Clear D03 (gold SIG1 ≈192)；KiCad/Altium 信号层仍 LPC。
    const useClearAntipad =
      planeLayerIds.has(lid) ||
      outerCopper.has(lid) ||
      exportProfile.signalClearAntipad;
    if (useClearAntipad) {
      for (const hs of holes) {
        // ACTUAL defines the void independently of nearby pads, nets and thermal connectivity.
        const flash = planeFlashFromHole(hs, context) ??
          (exportProfile.vendor === "allegro" ? allegroClearObround(hs) : null);
        if (!flash || !canFlashHole(img, flash)) polyHoles.push(hs);
        else if (flash.shape === "rect" && exportProfile.vendor === "allegro") {
          if (frame && isOutlineOffset(hs, frame)) {
            polyHoles.push(hs);
            continue;
          }
          const at = rectClearIndex(hs, prepared, index);
          const list = pendingRects.get(at) ?? [];
          list.push(flash);
          pendingRects.set(at, list);
        } else clearFlashes.push(flash);
      }
    } else {
      polyHoles.push(...holes);
    }
    // Dark pour + 内联复杂 VOID；圆 antipad 延后统一 Clear（防后画碎岛盖回）。
    // 铺铜 LPC：走 pourLpcOptsFromProfile（Allegro 真弧、无劣弧扭向；Altium 劣弧纠正）。
    const cadenceLpc = {
      ...pourLpcOptsFromProfile(exportProfile),
      sample: sampleOpts,
    };
    if (exportProfile.vendor === "allegro" && !holes.length &&
        (etchAfterPadsLayerIds.has(lid) || (pourOrder.get(item.pourId) ?? 0) > 0)) {
      lateIslands.push(item);
    } else {
      fillRegionWithHoleSegs(img, outers[0], polyHoles, false, 0.1, false, cadenceLpc);
      for (let i = 1; i < outers.length; i++) {
        fillRegionWithHoleSegs(img, outers[i], [], false, 0.1, false, cadenceLpc);
      }
    }
    // 共边矩形按原索引完成清除，不能因该序号的暗岛延后而漏掉。
    for (const flash of pendingRects.get(index) ?? []) emitPlaneHoleFlash(img, flash, true);
    for (const flash of clearFlashes) {
      if (flash.shape === "rect") emitPlaneHoleFlash(img, flash, true);
      else deferredClears.push({ lid, flash, rid });
    }
    // 每条铺铜的进度记账属于本循环（rid/holes 只在此作用域有效）。
    emittedRegions.add(rid);
    pourFillN++;
    if (BENCH && (pourFillN % 50 === 0 || holes.length > 500)) {
      const ms = Number(process.hrtime.bigint() - pourFillT0) / 1e6;
      console.error(
        `[gerber-bench] copper_pour fill ${pourFillN} regions (+${holes.length} holes) ${ms.toFixed(0)}ms`
      );
    }
  }
  for (const [lid, levels] of negativeLevels) {
    const img = ensure(lid);
    const cadenceLpc = { ...pourLpcOptsFromProfile(exportProfile), sample: sampleOpts };
    levels.forEach((level, depth) => {
      if (depth) renderNestedPhotoplotWindows(img, level.flatMap((p) => p.outers));
      for (const { rid, holes } of level) {
        for (const hs of holes) {
          const flash = planeFlashFromHole(hs, context);
          if (flash && canFlashHole(img, flash)) emitPlaneHoleFlash(img, flash, false);
          else fillRegionWithHoleSegs(img, hs, [], false, 0.1, false, cadenceLpc);
        }
        emittedRegions.add(rid);
      }
    });
  }
  // 此批次只有 CLEAR，之间没有 DARK。完全相同的圆形指令是幂等的。
  // 保留工程中各岛的孔和归属，仅在同一层的连续清除批次内消除重复闪盘。
  // 同一 ACTUAL 内的独立 VOID 仍逐个曝光。不同区域的相同批次取重数并集。
  const cleared = new Map<string, number>();
  const local = new Map<string, number>();
  let region: string | undefined;
  for (const { lid, flash, rid } of deferredClears) {
    if (exportProfile.vendor === "allegro" && flash.shape === "circle") {
      const key = [lid, flash.x, flash.y, flash.w].join("/");
      if (region!==rid) {
        local.clear();
        region=rid;
      }
      const count=(local.get(key) ?? 0)+1;
      local.set(key,count);
      if ((cleared.get(key) ?? 0)>=count) continue;
      cleared.set(key,count);
    }
    emitPlaneHoleFlash(ensure(lid), flash, true);
  }
  if (exportProfile.vendor === "allegro") renderCompositeEtch(context);
  if (lateIslands.length) {
    const islandLpc = { ...pourLpcOptsFromProfile(exportProfile), sample: sampleOpts };
    // 同序保留原来的遍历次序，不从几何或网络推测岛孔归属。
    lateIslands.sort((a,b) => (pourOrder.get(a.pourId) ?? 0) - (pourOrder.get(b.pourId) ?? 0));
    for (const p of lateIslands) {
      const img = ensure(p.lid);
      for (const outer of p.outers) {
        fillRegionWithHoleSegs(img, outer, [], false, 0.1, false, islandLpc);
      }
    }
  }

  tBench = benchMark("copper_pour fill regions", tBench);

  // 故意不走 copper_pour.raw_geom_json 兜底：轮廓以 copper_pour_* 表段为准。
  // raw JSON 易与 ACTUAL 切铜不一致，且丝印/Logo 应走 area_figure 段表而非 raw。
  tBench = benchMark("copper_pour skip raw_geom_json", tBench);

  return {
    netIdPresent,
    midCopper,
    viaOnIslandCopper,
    pins,
    pourIslandsByLayer,
      holeContains,
    planeAllowsDarkNet,
    skipViaInPourHole,
    outerCopper,
    tBench,
  };
}

export type GerbvCopperState = Omit<ReturnType<typeof renderGerbvCopperPours>, "tBench">;
