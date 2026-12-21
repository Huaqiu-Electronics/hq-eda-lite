import Clipper from "../kicadToVenus/vendor/clipper.cjs";
import { cellInt, cellNum } from "../../orm";
import { pinGeometry } from "../board/pinGeometry";
import {
  allegroClearObround, canFlashHole, emitPlaneHoleFlash, planeFlashFromHole, type PourFlash,
} from "./gerbvPourApertures";
import { chainSegments, type SegInput } from "./geomSample";
import { pourLpcOptsFromProfile } from "./gerberExportProfile";
import { MM_TO_DBU, benchMark, isHoleContour, dbuMm, mm, BENCH } from "./gerbvCommon";
import {
  segFromRow,
  pointInRing,
  pointInOrOnRing,
  segsToLpcCmds,
  fillRegionWithHoleSegs,
} from "./gerbvShapeGeometry";
import type { GerbvSession } from "./gerbvSession";
import { projectPhotoplotOutline, renderPhotoplotWindows } from "./gerbvPhotoplot";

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
  const useGeom = actualGeom.size ? actualGeom : baseGeom.size ? baseGeom : new Set(geomLayer.keys());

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
    pourBox: { minX: number; minY: number; maxX: number; maxY: number } | null;
    outers: SegInput[][];
    holes: SegInput[][];
  };
  const pourNetById = new Map<string, string>();
  const pourBoxById = new Map<string, { minX: number; minY: number; maxX: number; maxY: number }>();
  for (const row of proj.rows("copper_pour")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    pourNetById.set(id, String(row.net_id ?? "").trim());
    const minX = cellNum(row, "min_x");
    const minY = cellNum(row, "min_y");
    const maxX = cellNum(row, "max_x");
    const maxY = cellNum(row, "max_y");
    if (maxX > minX && maxY > minY) {
      pourBoxById.set(id, { minX, minY, maxX, maxY });
    }
  }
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
    prepared.push({
      rid,
      lid,
      netId,
      pourId,
      pourBox: pourBoxById.get(pourId) ?? null,
      outers,
      holes,
    });
  }

  // Inner-layer via antipads：VOID/LPC 已清孔后再 flash 会复铜。
  // 是否跳过由 exportProfile.skipViaInPourHole 决定（KiCad=true；Allegro/Altium=false）。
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
    if (!exportProfile.skipViaInPourHole) return false;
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
  prepared.sort((a, b) => {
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
    // Altium 同层同 BASE 外框的后写 Polygon 必须后画：后铺岛盖住先铺 LPC 孔环
    //（AD090 顶层两枚同轮廓，孔半径 2.297 再 2.220）。ACTUAL 岛框可因挖孔略有差别。
    if (
      exportProfile.vendor === "altium" &&
      a.lid === b.lid &&
      a.pourId !== b.pourId &&
      a.pourBox &&
      b.pourBox &&
      a.pourBox.minX === b.pourBox.minX &&
      a.pourBox.minY === b.pourBox.minY &&
      a.pourBox.maxX === b.pourBox.maxX &&
      a.pourBox.maxY === b.pourBox.maxY
    ) {
      return 0;
    }
    return areaApprox(b) - areaApprox(a);
  });
  const pins = pinGeometry(proj);
  const deferredClears: Array<{ lid: number; flash: PourFlash }> = [];

  // Altium 同层同 BASE 外框的多枚 Polygon：金标是岛铜并集。后写岛的 LPC 孔
  // 不得清掉先写岛仍保留的铜（AD090 顶层热焊盘辐条 vs 后铺圆孔）。
  if (exportProfile.vendor === "altium") {
    type StorePt = { X: number; Y: number };
    const ringArea = (ring: StorePt[]): number => {
      let a = 0;
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i]!;
        const q = ring[(i + 1) % ring.length]!;
        a += p.X * q.Y - q.X * p.Y;
      }
      return a * 0.5;
    };
    const orient = (ring: StorePt[], ccw: boolean): StorePt[] => {
      const a = ringArea(ring);
      if (ccw ? a >= 0 : a <= 0) return ring;
      return ring.slice().reverse();
    };
    const segsToStoreRing = (segs: SegInput[]): StorePt[] => {
      const cmds = segsToLpcCmds(segs, {
        ...pourLpcOptsFromProfile(exportProfile),
        altiumProfile: true,
        sample: sampleOpts,
      });
      const ring: StorePt[] = [];
      const pushMm = (x: number, y: number) => {
        const X = Math.round(x * MM_TO_DBU);
        const Y = Math.round(y * MM_TO_DBU);
        const last = ring[ring.length - 1];
        if (last && last.X === X && last.Y === Y) return;
        ring.push({ X, Y });
      };
      for (const raw of cmds) {
        const c = raw as {
          t: string;
          x: number;
          y: number;
          cx?: number;
          cy?: number;
          cw?: boolean;
        };
        if (c.t === "A" && c.cx != null && c.cy != null) {
          const x1 = ring.length ? ring[ring.length - 1]!.X / MM_TO_DBU : c.x;
          const y1 = ring.length ? ring[ring.length - 1]!.Y / MM_TO_DBU : c.y;
          const r = Math.hypot(x1 - c.cx, y1 - c.cy);
          const a0 = Math.atan2(y1 - c.cy, x1 - c.cx);
          const a1 = Math.atan2(c.y - c.cy, c.x - c.cx);
          let delta = a1 - a0;
          if (c.cw) {
            while (delta > 0) delta -= Math.PI * 2;
            if (delta === 0) delta = -Math.PI * 2;
          } else {
            while (delta < 0) delta += Math.PI * 2;
            if (delta === 0) delta = Math.PI * 2;
          }
          const nCh = Math.max(
            8,
            Math.min(64, Math.ceil((r * Math.abs(delta)) / 0.05)),
          );
          for (let i = 1; i <= nCh; i++) {
            if (i === nCh) pushMm(c.x, c.y);
            else {
              const a = a0 + (delta * i) / nCh;
              pushMm(c.cx + r * Math.cos(a), c.cy + r * Math.sin(a));
            }
          }
        } else {
          pushMm(c.x, c.y);
        }
      }
      if (
        ring.length >= 2 &&
        ring[0]!.X === ring[ring.length - 1]!.X &&
        ring[0]!.Y === ring[ring.length - 1]!.Y
      ) {
        ring.pop();
      }
      return ring;
    };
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
    const boxKey = (
      lid: number,
      box: { minX: number; minY: number; maxX: number; maxY: number } | null,
    ): string | null => {
      if (!box || !(box.maxX > box.minX) || !(box.maxY > box.minY)) return null;
      return `${lid}|${box.minX}|${box.minY}|${box.maxX}|${box.maxY}`;
    };
    const groups = new Map<string, PreparedPour[]>();
    for (const item of prepared) {
      const key = boxKey(item.lid, item.pourBox);
      if (!key) continue;
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }
    const drop = new Set<PreparedPour>();
    const added: PreparedPour[] = [];
    for (const items of groups.values()) {
      const pourIds = new Set(items.map((p) => p.pourId));
      if (pourIds.size < 2) continue;
      const paths: StorePt[][] = [];
      for (const item of items) {
        drop.add(item);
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
      engine.Execute(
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
      const sample = items[0]!;
      let seq = 0;
      const walk = (node: PolyNode) => {
        const contour = node.Contour() || [];
        if (contour.length < 3) return;
        const holes: SegInput[][] = [];
        const islands: PolyNode[] = [];
        for (const child of node.Childs()) {
          if (!child.IsHole()) continue;
          const hc = child.Contour() || [];
          if (hc.length >= 3) holes.push(ringToSegs(orient(hc, false)));
          for (const island of child.Childs()) {
            if (!island.IsHole()) islands.push(island);
          }
        }
        added.push({
          rid: `altium-union-${sample.lid}-${seq++}`,
          lid: sample.lid,
          netId: sample.netId,
          pourId: sample.pourId,
          pourBox: sample.pourBox,
          outers: [ringToSegs(orient(contour, true))],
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

  const photoplot = exportProfile.vendor === "allegro" && planeNegLayerIds.size
    ? projectPhotoplotOutline(proj)
    : undefined;
  if (photoplot) {
    for (const lid of planeNegLayerIds) {
      const windows = prepared
        .filter((p) => p.lid === lid && actualGeom.has(regionGeom.get(p.rid) ?? ""))
        .flatMap((p) => p.outers);
      if (windows.length) renderPhotoplotWindows(ensure(lid), photoplot, windows);
    }
  }

  for (const { rid, lid, outers, holes } of prepared) {
    // Altium 负片平面：仍跳过正片铺铜（开窗走 AD 规则路径）。
    if (altiumNegPlaneIds.has(lid)) continue;
    // 负片暗孔在全部 ACTUAL 开窗之后曝光，盘闪仍由 padstack 路径负责。
    if (planeNegLayerIds.has(lid)) {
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
        if (flash && canFlashHole(img, flash)) clearFlashes.push(flash);
        else polyHoles.push(hs);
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
    fillRegionWithHoleSegs(img, outers[0], polyHoles, false, 0.1, false, cadenceLpc);
    for (let i = 1; i < outers.length; i++) {
      fillRegionWithHoleSegs(img, outers[i], [], false, 0.1, false, cadenceLpc);
    }
    // Later pours repaint earlier clears (TOP square pads sat in a 1.5 mm clear
    // that the next island covered). Punch every circular antipad after all pours.
    for (const flash of clearFlashes) deferredClears.push({ lid, flash });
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
  for (const { lid, flash } of deferredClears) {
    emitPlaneHoleFlash(ensure(lid), flash, true);
  }
  // 金标胶片 ETCH 在 PIN/VIA 之后时，无孔碎岛画在 antipad Clear 之后（45 L2 / 12 TOP）。
  // ETCH 先于盘孔的胶片（07 BOTTOM）不重铺，否则会盖回金标开窗。
  if (exportProfile.vendor === "allegro") {
    const islandLpc = {
      ...pourLpcOptsFromProfile(exportProfile),
      sample: sampleOpts,
    };
    for (const p of prepared) {
      if (p.holes.length > 0) continue;
      if (!etchAfterPadsLayerIds.has(p.lid)) continue;
      // Plot negative 胶片：金标岛是 LPC 窗口（反相），主循环已刻意不画正片铜；
      // 这里再画 LPD 岛会整岛 XOR（19 L6/L7 约 1860 mm²）。
      if (planeNegLayerIds.has(p.lid)) continue;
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
