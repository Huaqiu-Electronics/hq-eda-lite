import crypto from "crypto";
import { mapLocalIuMm } from "../kicadGerberPlot";
import type { KicadBoard, KicadFp, KicadPad, KicadSeg } from "../types";
import { LayerType, mapKicadLayer, mmToStore, mmToStoreGerber6 } from "../layers";
import { linkedFace } from "../padFace";
import { KICAD_ARC_HIGH_DEF_IU, kicadInflatePathsRoundMm, padUnionMm, type Pt2 } from "../kicadClipperSync";
import { growOutlineRound, mergeCustomPadOutline } from "../customPadUnion";
import { writePadGeometryContour } from "../../board/padContour";
import { TBL } from "./ids";
import { WriteCtx, resolveNet } from "./context";
import { padGeomOnCopperName, padGeomOnSide } from "../padstack";

function geomType(shape: string): number {
  const s = shape.toLowerCase();
  if (s === "rect" || s === "rectangle" || s === "square") return 1;
  if (s === "circle") return 2;
  if (s === "roundrect") return 3;
  if (s === "oval" || s === "ellipse") return 4;
  if (s === "custom") return 5;
  return 1;
}

function shapeClassOf(gtype: number): string {
  switch (gtype) {
    case 2:
      return "circle";
    case 3:
      return "roundrect";
    case 4:
      return "oval";
    case 5:
      return "custom";
    default:
      return "rect";
  }
}

function padstackKey(
  pad: KicadPad,
  omitPaste = false,
  copperLayerIds?: number[],
): string {
  const payload = JSON.stringify({
    attr: pad.attr,
    shape: pad.shape,
    sizeX: pad.sizeXMm,
    sizeY: pad.sizeYMm,
    drill: pad.drillMm,
    drillX: pad.drillXMm,
    drillY: pad.drillYMm,
    drillOval: pad.drillOval,
    offX: pad.drillOffsetXMm,
    offY: pad.drillOffsetYMm,
    round: pad.roundRatio,
    angle: pad.angleDeg,
    layers: [...pad.layers].sort(),
    removeUnused: pad.removeUnusedLayers || undefined,
    keepEnds: pad.removeUnusedLayers ? pad.keepEndLayers : undefined,
    zlc: pad.removeUnusedLayers
      ? [...pad.zoneLayerConnections].sort()
      : undefined,
    copperLids: copperLayerIds,
    padstackMode: pad.padstackMode || undefined,
    padstackLayers: pad.padstackLayers,
    mask: pad.hasSolderMaskMargin ? pad.solderMaskMarginMm : null,
    pasteMargin: pad.hasSolderPasteMargin ? pad.solderPasteMarginMm : null,
    pasteRatio: pad.hasSolderPasteRatio ? pad.solderPasteRatio : null,
    anchor: pad.customAnchor,
    polygonFromStandardPad: pad.polygonFromStandardPad || undefined,
    pts: pad.customPts,
    strokes: pad.maskStrokes?.length ? pad.maskStrokes : undefined,
    // DNP 封装与可贴装封装不得共享含锡膏的 padstack。
    omitPaste: omitPaste || undefined,
  });
  return "kicad_" + crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/** 自定义盘的有符号偏移。仅阻焊最小桥宽流程把外侧公差加到余量，负余量可能使开窗消失。 */
function offsetCustomFace(base: Pt2[], marginMm: number, errorIu: number, outsideIu = 0): Pt2[] {
  const marginIu = Math.sign(marginMm) * mmToStore(Math.abs(marginMm));
  const deltaIu = marginIu + outsideIu;
  if (deltaIu === 0) return base;
  const paths = kicadInflatePathsRoundMm([{ outer: base, holes: [] }], deltaIu / 1e6, errorIu);
  if (paths.length <= 1) return paths[0] ?? [];

  // Clipper 输出各岛的外环和反向孔。逐环闭合，保持原绕向，不按面积筛除任何子环。
  // FreePoly 最后一条边由写入器闭合，往返割线的绕数相消。
  const joined: Pt2[] = [];
  for (const ring of paths) {
    if (ring.length < 3) continue;
    if (joined.length) joined.push(joined[0]!);
    for (const pt of ring) joined.push(pt);
    joined.push(ring[0]!);
  }
  return joined;
}

type Point = { x: number; y: number };
const sub = (a: Point, b: Point) => ({ x: a.x - b.x, y: a.y - b.y });
const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y;
const cross = (a: Point, b: Point) => a.x * b.y - a.y * b.x;
const iu = (x: number, y: number) => ({ x: mmToStore(x), y: mmToStore(y) });

/** KiCad PAD::GetEffectiveHoleShape。槽孔是中轴线加两个圆头，孔位不含铜心偏置。 */
function trackHitsHole(pad: KicadPad, x: number, y: number, angle: number, seg: KicadSeg): boolean {
  const hx = Math.trunc(mmToStore(pad.drillOval ? pad.drillXMm : pad.drillMm) / 2);
  const hy = Math.trunc(mmToStore(pad.drillOval ? pad.drillYMm : pad.drillMm) / 2);
  const radius = Math.min(hx, hy);
  const reach = radius + Math.ceil(mmToStore(seg.widthMm) / 2);
  const origin = iu(x, y);
  const offset = mapLocal(0, 0, angle, (hx - radius) / 1e6, (hy - radius) / 1e6);
  const half = iu(offset.x, offset.y);
  const a = sub(origin, half), b = { x: origin.x + half.x, y: origin.y + half.y };
  const s = iu(seg.x1Mm, seg.y1Mm), t = iu(seg.x2Mm, seg.y2Mm);
  const near = (p: Point, start: Point, end: Point) => {
    const d = sub(end, start), u = sub(p, start), v = sub(p, end);
    const e = dot(u, d), f = dot(d, d);
    const d2 = e <= 0 ? dot(u, u) : e >= f ? dot(v, v) : dot(u, u) - e * e / f;
    return Math.round(Math.max(0, d2)) < reach * reach;
  };
  if (near(s, a, b) || near(t, a, b)) return true;
  const axis = sub(b, a);
  if (!seg.isArc) {
    if (near(a, s, t) || near(b, s, t)) return true;
    // 两条中轴在内部相交时，两对端点都可能在对方笔画之外。
    const line = sub(t, s);
    return cross(axis, sub(s, a)) * cross(axis, sub(t, a)) < 0
      && cross(line, sub(a, s)) * cross(line, sub(b, s)) < 0;
  }
  const c = iu(seg.cxMm, seg.cyMm), r = mmToStore(seg.radiusMm);
  const u = sub(s, c), v = sub(t, c), sign = seg.clockwise ? -1 : 1;
  const onArc = (p: Point) => {
    const after = sign * cross(u, p) >= 0, before = sign * cross(p, v) >= 0;
    return sign * cross(u, v) < 0 ? after || before : after && before;
  };
  // 槽端、圆心在槽轴上的垂足及圆与槽轴的交点覆盖所有内部极值。
  const w = sub(a, c), len2 = dot(axis, axis);
  const touches = (p: Point) => onArc(p) && Math.abs(Math.hypot(p.x, p.y) - r) < reach;
  if (touches(w) || touches(sub(b, c))) return true;
  if (!len2) return false;
  const k = -dot(w, axis) / len2;
  const at = (f: number) => ({ x: w.x + f * axis.x, y: w.y + f * axis.y });
  const foot = at(k);
  if (k > 0 && k < 1 && touches(foot)) return true;
  const discriminant = r * r - dot(foot, foot);
  if (discriminant < 0) return false;
  const offsetT = Math.sqrt(discriminant / len2);
  return [k - offsetT, k + offsetT].some(f => f >= 0 && f <= 1 && onArc(at(f)));
}

/** 只对可移除的 PTH 铜环检查同网走线与孔壁的接触，显式层连接优先。 */
function padCopperLayerIds(
  pad: KicadPad,
  copper: number,
  copperNames: readonly string[],
  segments: KicadSeg[],
  worldXMm: number,
  worldYMm: number,
  worldAngleDeg: number,
): number[] {
  const top = 0;
  const bot = copper - 1;
  const enabled = new Set<number>();
  const joined = pad.layers.join(",").toLowerCase();
  const starCu = joined.includes("*.cu") || joined.includes("*.*");
  // KiCad 解析器：PTH 在读完 (layers) 后强制并上 AllCuMask。
  // 文件写 F&B.Cu 或漏掉 InN.Cu 时，铺铜/出图仍按全部铜层；NPTH 不走这条。
  const pth = pad.attr.trim().toLowerCase() === "thru_hole";
  if (pth || starCu || pad.layers.length === 0) {
    for (let i = top; i <= bot; i++) enabled.add(i);
  } else {
    if (wantsCopper(pad.layers, "top", copperNames)) enabled.add(top);
    if (wantsCopper(pad.layers, "bottom", copperNames)) enabled.add(bot);
    for (const raw of pad.layers) {
      const lid = mapKicadLayer(raw.trim(), copper, copperNames);
      if (lid != null && lid >= top && lid <= bot) enabled.add(lid);
    }
  }
  if (!pth || !pad.removeUnusedLayers) {
    return [...enabled].sort((a, b) => a - b);
  }
  const keep = new Set<number>();
  if (pad.keepEndLayers) {
    if (enabled.has(top)) keep.add(top);
    if (bot !== top && enabled.has(bot)) keep.add(bot);
  }
  for (const name of pad.zoneLayerConnections) {
    const lid = mapKicadLayer(name, copper, copperNames);
    if (lid != null && enabled.has(lid)) keep.add(lid);
  }
  const padNetName = (pad.netName || "").trim();
  for (const seg of segments) {
    // 旧板常 `(net "GND")` 无数字 id：按名称匹配；有 id 时优先 id。
    if (pad.netId > 0 && seg.netId > 0) {
      if (seg.netId !== pad.netId) continue;
    } else {
      const segNetName = (seg.netName || "").trim();
      if (!padNetName || !segNetName || padNetName !== segNetName) continue;
    }
    const lid = mapKicadLayer(seg.layer, copper, copperNames);
    if (lid == null || !enabled.has(lid)) continue;
    if (!keep.has(lid) && trackHitsHole(pad, worldXMm, worldYMm, worldAngleDeg, seg)) keep.add(lid);
  }
  // remove_unused_layers=yes 且 keep_end_layers=no 时，空集是合法的。
  // 钻孔和技术层各自写入，不能为了保留它们而补造端层铜。
  return [...keep].sort((a, b) => a - b);
}

function wantsCopper(
  layers: string[],
  which: "top" | "bottom" | "inner",
  copperNames: readonly string[] = [],
): boolean {
  // 空 layers 仅兼容旧源；现代 KiCad 总有列表。不能因 thru/NPTH 推断铜层，
  // 否则仅 `*.Mask` 的机械孔会在全铜层打 Ø 盘（021/059 F.Cu 等）。
  if (layers.length === 0) return true;
  const joined = layers.join(",").toLowerCase();
  if (joined.includes("*.cu") || joined.includes("*.*")) return true;
  if (which !== "inner" && layers.some((l) => /^f&b\.cu$/i.test(l))) return true;
  if (which === "top") {
    if (layers.some((l) => /^f\.cu$/i.test(l))) return true;
    // 叠构物理序首层（Front_1.Cu / TOP.Cu…），禁止按名字猜。
    const topName = copperNames.length >= 2 ? copperNames[0].trim().toLowerCase() : "";
    return !!topName && layers.some((l) => l.trim().toLowerCase() === topName);
  }
  if (which === "bottom") {
    if (layers.some((l) => /^b\.cu$/i.test(l))) return true;
    const botName =
      copperNames.length >= 2
        ? copperNames[copperNames.length - 1].trim().toLowerCase()
        : "";
    return !!botName && layers.some((l) => l.trim().toLowerCase() === botName);
  }
  // 显式 InN.Cu，或叠构内层名；*.Cu 已在上方命中
  if (which === "inner") {
    if (layers.some((l) => /^in\d+\.cu$/i.test(l))) return true;
    if (copperNames.length > 2) {
      const mid = new Set(
        copperNames.slice(1, -1).map((n) => n.trim().toLowerCase()),
      );
      return layers.some((l) => mid.has(l.trim().toLowerCase()));
    }
  }
  return false;
}

function wantsMask(layers: string[], which: "top" | "bottom"): boolean {
  const joined = layers.join(",").toLowerCase();
  if (joined.includes("*.mask")) return true;
  return layers.some((l) =>
    which === "top" ? /f\..*mask/i.test(l) : /b\..*mask/i.test(l),
  );
}

function wantsPaste(layers: string[], which: "top" | "bottom"): boolean {
  const joined = layers.join(",").toLowerCase();
  if (joined.includes("*.paste")) return true;
  return layers.some((l) =>
    which === "top" ? /f\..*paste/i.test(l) : /b\..*paste/i.test(l),
  );
}

function wantsSilk(layers: string[], which: "top" | "bottom"): boolean {
  if (layers.some((l) => /^\*\.silks?$/i.test(l))) return true;
  return layers.some((l) =>
    which === "top" ? /^f\.silks?$/i.test(l) : /^b\.silks?$/i.test(l),
  );
}

function ensurePadstack(
  ctx: WriteCtx,
  cache: Map<string, string>,
  pad: KicadPad,
  omitPaste = false,
  copperLayerIds?: number[],
): string {
  const key = padstackKey(pad, omitPaste, copperLayerIds);
  if (cache.has(key)) return cache.get(key)!;
  const thru = /thru/i.test(pad.attr);
  const topCu = 0;
  const botCu = ctx.copper - 1;
  const stackId = ctx.board.nextId("padstack_def", TBL.PadstackDef);
  ctx.board.table("padstack_def").add({
    id: stackId,
    padstack_name: key,
    definition_key: key,
    unit_name: "mm",
    object_type: thru ? "2" : "1",
    drill_type: thru && pad.drillMm > 0 ? "1" : "0",
    layer_from_id: String(topCu),
    layer_to_id: String(thru ? botCu : topCu),
  });
  const node = ctx.board.addNode(stackId);
  const gt = geomType(pad.shape);
  const w = mmToStore(pad.sizeXMm);
  const h = mmToStore(pad.sizeYMm);
  const corner =
    gt === 3
      ? mmToStoreGerber6(Math.min(pad.sizeXMm, pad.sizeYMm) * pad.roundRatio)
      : 0;
  const offX = mmToStore(pad.drillOffsetXMm);
  const offY = mmToStore(pad.drillOffsetYMm);
  /** FreePoly：scan 已做 anchor∪prims；margin>0 外扩、margin<0 内缩（锡膏）。 */
  const customOutlinePts = (marginMm: number, layer: "copper" | "mask" | "paste", points: KicadPad["customPts"], polygonFromStandardPad = false): { x: number; y: number }[] => {
    const base = points.map((p) => ({ x: p.xMm, y: p.yMm }));
    if (base.length < 3) return [];
    // PAD::TransformShapeToPolygon 在最小桥宽流程中给原生 custom 加一次 ERROR_OUTSIDE。
    // 先将有符号余量取整到纳米，再叠加工差。零余量也要参与计算。
    if (layer === "mask" && !polygonFromStandardPad && ctx.src.setup.solderMaskMinWidthMm > 0) {
      const errorIu = ctx.src.setup.maxErrorIu ?? KICAD_ARC_HIGH_DEF_IU;
      // EDA_SHAPE 先对各实心描边加外侧误差，再由 PAD 对并集施加开窗余量。
      // 零宽原语、锚盘和其余图元只参与原有并集，不能整体重复外扩。
      if (pad.maskStrokes?.length) {
        const strokes = pad.maskStrokes.flatMap(({ widthIu, points }) => {
          const outer = points.map(p => ({ x: p.xMm, y: p.yMm }));
          const delta = Math.trunc(widthIu / 2) + errorIu;
          return kicadInflatePathsRoundMm([{ outer, holes: [] }], delta / 1e6, errorIu);
        });
        const merged = linkedFace(padUnionMm([base, ...strokes]));
        if (!merged) throw new Error("自定义焊盘的阻焊描边并集无法闭合");
        return offsetCustomFace(merged, marginMm, errorIu, errorIu);
      }
      return offsetCustomFace(base, marginMm, errorIu, errorIu);
    }
    if (!(Math.abs(marginMm) > 1e-12)) return base;
    // 已成面的铜轮廓直接偏移，不能再次按图元并集或简化。
    if (marginMm < 0) {
      // 锡膏直接内缩成面后的轮廓，工程公差只控制圆角离散，不额外扩大开窗。
      const errorIu = layer === "paste" ? ctx.src.setup.maxErrorIu : undefined;
      return offsetCustomFace(base, marginMm, errorIu ?? KICAD_ARC_HIGH_DEF_IU);
    }
    return growOutlineRound(base, marginMm);
  };

  const addGeom = (
    scope: string,
    layer: number,
    ww: number,
    hh: number,
    gtype: number,
    cr: number,
    outlinePts?: { x: number; y: number }[],
    geomOffX = offX,
    geomOffY = offY,
  ) => {
    const gid = ctx.board.nextId("pad_geometry", TBL.PadGeometry);
    const hasOutline = !!(outlinePts && outlinePts.length >= 3);
    ctx.board.table("pad_geometry").add({
      id: gid,
      layer_scope: scope,
      layer_id: String(layer),
      pad_use_type: "1",
      geometry_type: String(gtype),
      shape_class: shapeClassOf(gtype),
      width_mm: String(ww),
      height_mm: String(hh),
      diameter_mm: gtype === 2 ? String(Math.max(ww, hh)) : "0",
      corner_radius_mm: String(cr),
      offset_x_mm: String(geomOffX),
      offset_y_mm: String(geomOffY),
      rotation_deg: "0",
    });
    ctx.board.addNode(gid, node);
    if (hasOutline && outlinePts) {
      writePadGeometryContour(
        ctx.board,
        gid,
        outlinePts.map((p) => ({
          x: mmToStore(p.x),
          y: mmToStore(p.y),
        })),
      );
    }
  };

  // remove_unused：只落计算出的铜层；否则按 layers / *.Cu 全开。
  const lids =
    copperLayerIds ??
    padCopperLayerIds(
      pad,
      ctx.copper,
      ctx.copperNames,
      ctx.src.segments,
      pad.xMm,
      pad.yMm,
      pad.angleDeg,
    );
  for (const lid of lids) {
    let scope = `Inner_${lid}`;
    if (lid === topCu) scope = "Begin";
    else if (lid === botCu && botCu !== topCu) scope = "End";
    const layerName = ctx.copperNames[lid] || (lid === topCu ? "F.Cu" : lid === botCu ? "B.Cu" : `In${lid}.Cu`);
    const lg = padGeomOnCopperName(pad, layerName, ctx.copperNames);
    const lgt = geomType(lg.shape);
    const lw = mmToStore(lg.sizeXMm);
    const lh = mmToStore(lg.sizeYMm);
    const lcr =
      lgt === 3
        ? mmToStoreGerber6(Math.min(lg.sizeXMm, lg.sizeYMm) * lg.roundRatio)
        : 0;
    const layerOutline = lgt === 5 ? customOutlinePts(0, "copper", lg.customPts ?? []) : undefined;
    addGeom(
      scope,
      lid,
      lw,
      lh,
      lgt,
      lcr,
      layerOutline,
      mmToStore(lg.drillOffsetXMm),
      mmToStore(lg.drillOffsetYMm),
    );
  }

  // KiCad plot：mask = 铜尺寸+2×margin；rect+margin→roundrect(r=margin)；
  // roundrect：mask_r = copper_r + margin（与 V5 KicadPadWrite 一致）。
  // 仅 Mask 层焊盘（无铜）不套 pad_to_mask_clearance，按原尺寸开窗。
  const padHasCopper = lids.length > 0;
  const margin =
    padHasCopper && pad.hasSolderMaskMargin ? pad.solderMaskMarginMm : 0;
  // PAD::GetSolderMaskExpansion：负 margin 不得小于 -min(size.x,size.y)/2（custom 取锚点 size）。
  const effMargin = (side: "top" | "bottom"): number => {
    if (!(margin < 0)) return margin;
    const lg = padGeomOnSide(pad, side, ctx.copperNames);
    const minSize = Math.min(lg.sizeXMm, lg.sizeYMm || lg.sizeXMm);
    return Math.max(margin, -minSize / 2);
  };
  const maskGeom = (side: "top" | "bottom") => {
    const margin = effMargin(side);
    const lg = padGeomOnSide(pad, side, ctx.copperNames);
    const lgt = geomType(lg.shape);
    let sizeX = lg.sizeXMm + 2 * margin;
    let sizeY = (lg.sizeYMm || lg.sizeXMm) + 2 * margin;
    if (sizeX < 0) sizeX = 0;
    if (sizeY < 0) sizeY = 0;
    let gtype = lgt;
    let cr =
      lgt === 3
        ? mmToStoreGerber6(Math.min(lg.sizeXMm, lg.sizeYMm) * lg.roundRatio)
        : 0;
    if (margin > 0 && lgt === 1) {
      // KiCad：矩形阻焊开窗 → roundrect，圆角半径=margin。
      gtype = 3;
      cr = mmToStore(margin);
    } else if (lgt === 3) {
      // KiCad plot：mask 圆角 = 铜圆角 + margin（非外扩后短边×ratio）。
      const copperR = Math.min(lg.sizeXMm, lg.sizeYMm || lg.sizeXMm) * lg.roundRatio;
      cr = mmToStoreGerber6(copperR + margin);
    }
    return {
      sizeX,
      sizeY,
      gtype,
      cr,
      shapeGt: lgt,
      offX: mmToStore(lg.drillOffsetXMm),
      offY: mmToStore(lg.drillOffsetYMm),
    };
  };
  // 与 V5 KicadPadWrite：仅当 layers **声明了** Mask 才写阻焊。
  // 空 `(layers)` 不得臆造开窗（0463 NPTH Ø1.2954 四孔：金标无 Mask，曾 +4×1.49）。
  // 仅 `*.Cu` 的通孔不因 solder_mask_margin 补开窗（jetson 23×Ø0.45 B Mask XOR）。
  const joinedLayers = pad.layers.join(",").toLowerCase();
  const wantMask =
    joinedLayers.includes("*.mask") ||
    pad.layers.some((l) => /[fb]\..*mask/i.test(l));
  if (wantMask) {
    const starMask = joinedLayers.includes("*.mask");
    // 严格按 layers 落阻焊：`*.Cu`+`F.Mask` 不得因 solder_mask_margin 补 B.Mask
    // （015 通孔方垫仅 F.Mask → 曾误开 B Mask ≈3.88 mm²）。
    const maskTop = starMask || wantsMask(pad.layers, "top");
    const maskBot = starMask || wantsMask(pad.layers, "bottom");
    if (maskTop) {
      const m = maskGeom("top");
      const sideGeom = padGeomOnSide(pad, "top", ctx.copperNames);
      const outline = m.shapeGt === 5 ? customOutlinePts(effMargin("top"), "mask",
        sideGeom.customPts ?? [], sideGeom.polygonFromStandardPad) : undefined;
      let mw = mmToStore(m.sizeX);
      let mh = mmToStore(m.sizeY);
      if (outline && outline.length >= 3) {
        const xs = outline.map((p) => p.x);
        const ys = outline.map((p) => p.y);
        mw = mmToStore(Math.max(...xs) - Math.min(...xs));
        mh = mmToStore(Math.max(...ys) - Math.min(...ys));
      }
      if (!outline || outline.length >= 3) addGeom(
        "Solder_Top",
        1000,
        mw,
        mh,
        m.gtype,
        m.cr,
        outline,
        m.offX,
        m.offY,
      );
    }
    if (maskBot) {
      const m = maskGeom("bottom");
      const sideGeom = padGeomOnSide(pad, "bottom", ctx.copperNames);
      const outline = m.shapeGt === 5 ? customOutlinePts(effMargin("bottom"), "mask",
        sideGeom.customPts ?? [], sideGeom.polygonFromStandardPad) : undefined;
      let mw = mmToStore(m.sizeX);
      let mh = mmToStore(m.sizeY);
      if (outline && outline.length >= 3) {
        const xs = outline.map((p) => p.x);
        const ys = outline.map((p) => p.y);
        mw = mmToStore(Math.max(...xs) - Math.min(...xs));
        mh = mmToStore(Math.max(...ys) - Math.min(...ys));
      }
      if (!outline || outline.length >= 3) addGeom(
        "Solder_Bottom",
        1001,
        mw,
        mh,
        m.gtype,
        m.cr,
        outline,
        m.offX,
        m.offY,
      );
    }
  }
  // KiCad PAD::GetSolderPasteMargin：无铜层的纯锡膏焊盘 clearance=0，尺寸即开窗。
  // custom：与铜/阻焊一样必须写入 FreePoly 轮廓；仅靠 size（常为 ~0 锚点）会丢锡膏。
  const pasteAbs = padHasCopper && pad.hasSolderPasteMargin ? pad.solderPasteMarginMm : 0;
  const pasteRatio = padHasCopper && pad.hasSolderPasteRatio ? pad.solderPasteRatio : 0;
  const pasteFromSide = (side: "top" | "bottom") => {
    const lg = padGeomOnSide(pad, side, ctx.copperNames);
    const lgt = geomType(lg.shape);
    const copperWmm = lg.sizeXMm;
    const copperHmm = lg.sizeYMm || lg.sizeXMm;
    const marginX = pasteAbs + pasteRatio * copperWmm;
    const marginY = pasteAbs + pasteRatio * copperHmm;
    const pasteWmm = Math.max(0, copperWmm + 2 * marginX);
    const pasteHmm = Math.max(0, copperHmm + 2 * marginY);
    const pasteMin = Math.min(pasteWmm, pasteHmm);
    let pasteGt = lgt;
    let pasteCorner =
      lgt === 3
        ? mmToStoreGerber6(Math.min(lg.sizeXMm, lg.sizeYMm) * lg.roundRatio)
        : 0;
    if (lgt === 1 && marginX > 1e-12 && marginY > 1e-12) {
      pasteGt = 3;
      pasteCorner = mmToStoreGerber6(Math.min(marginX, pasteMin * 0.5));
    } else if (lgt === 3) {
      const sameXY = Math.abs(marginX - marginY) <= 1e-12;
      const copperR = Math.min(copperWmm, copperHmm) * lg.roundRatio;
      const r = sameXY
        ? Math.max(0, Math.min(copperR + marginX, pasteMin * 0.5))
        : Math.max(0, Math.min(lg.roundRatio * pasteMin, pasteMin * 0.5));
      pasteCorner = mmToStoreGerber6(r);
    }
    // KiCad PlotSolderPasteLayer：custom 只能各向同性胀缩，取 GetSolderPasteMargin().x
    // （abs + ratio×size.x）。勿用 (margin.x+margin.y)/2——0708 0.45×0.8 + ratio −0.05
    // 均值 −0.03125 会把 FreePoly 缩到 0.3875×0.7375，金标是 margin.x=−0.0225 → 0.405×0.755。
    const pasteCustomMargin = pasteAbs + pasteRatio * copperWmm;
    let pasteOutline = lgt === 5 ? customOutlinePts(pasteCustomMargin, "paste", lg.customPts ?? []) : undefined;
    // 负锡膏余量时 KiCad 把 dummy custom 的锚盘改成 padPlotsSize（两轴各自
    // size+2×margin）。FlashPadCustom 再 MergePrimitives，把内缩轮廓与该锚盘求并。
    // 0242 J4：各向同性 −0.12 后 Y 到 0.980，并上 2.16×1.98 锚盘后 Y 回到 0.990。
    if (
      pasteOutline &&
      pasteOutline.length >= 3 &&
      pasteCustomMargin < -1e-12 &&
      !lg.polygonFromStandardPad
    ) {
      const anchor = mergeCustomPadOutline(
        pad.customAnchor || "rect",
        pasteWmm,
        pasteHmm,
        [],
      );
      if (anchor.length >= 3) {
        const united = linkedFace(padUnionMm([pasteOutline, anchor]));
        if (united && united.length >= 3) pasteOutline = united;
      }
    }
    let pasteW = mmToStore(pasteWmm);
    let pasteH = mmToStore(pasteHmm);
    if (pasteOutline && pasteOutline.length >= 3) {
      const xs = pasteOutline.map((p) => p.x);
      const ys = pasteOutline.map((p) => p.y);
      pasteW = mmToStore(Math.max(...xs) - Math.min(...xs));
      pasteH = mmToStore(Math.max(...ys) - Math.min(...ys));
    }
    const pasteOk =
      !omitPaste
      && ((pasteOutline && pasteOutline.length >= 3) || (pasteW > 0 && pasteH > 0));
    return {
      pasteW,
      pasteH,
      pasteGt,
      pasteCorner,
      pasteOutline,
      pasteOk,
      offX: mmToStore(lg.drillOffsetXMm),
      offY: mmToStore(lg.drillOffsetYMm),
    };
  };
  if (wantsPaste(pad.layers, "top")) {
    const p = pasteFromSide("top");
    if (p.pasteOk) {
      addGeom(
        "Paste_Top",
        1002,
        p.pasteW,
        p.pasteH,
        p.pasteGt,
        p.pasteCorner,
        p.pasteOutline,
        p.offX,
        p.offY,
      );
    }
  }
  if (wantsPaste(pad.layers, "bottom")) {
    const p = pasteFromSide("bottom");
    if (p.pasteOk) {
      addGeom(
        "Paste_Bottom",
        1003,
        p.pasteW,
        p.pasteH,
        p.pasteGt,
        p.pasteCorner,
        p.pasteOutline,
        p.offX,
        p.offY,
      );
    }
  }
  // KiCad permits pad flashes on manufacturing artwork layers. These are
  // intentional (test matrices and legends), not ordinary copper-pad silk.
  if (wantsSilk(pad.layers, "top")) {
    addGeom("Silk_Top", LayerType.SilkTop, w, h, gt, corner);
  }
  if (wantsSilk(pad.layers, "bottom")) {
    addGeom("Silk_Bottom", LayerType.SilkBottom, w, h, gt, corner);
  }

  if (thru && pad.drillMm > 0) {
    const did = ctx.board.nextId("drill_geometry", TBL.DrillGeometry);
    if (pad.drillOval) {
      ctx.board.table("drill_geometry").add({
        id: did,
        drill_name: key,
        drill_type: "2",
        shape_name: "oval",
        diameter_mm: String(mmToStore(pad.drillMm)),
        slot_width_mm: String(mmToStore(pad.drillXMm || pad.drillMm)),
        slot_height_mm: String(mmToStore(pad.drillYMm || pad.drillMm)),
      });
    } else {
      ctx.board.table("drill_geometry").add({
        id: did,
        drill_name: key,
        drill_type: "1",
        diameter_mm: String(mmToStore(pad.drillMm)),
      });
    }
    ctx.board.addNode(did, node);
  }

  cache.set(key, stackId);
  return stackId;
}

function mapLocal(
  ox: number,
  oy: number,
  angleDeg: number,
  lx: number,
  ly: number,
): { x: number; y: number } {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return {
    x: ox + lx * c + ly * s,
    y: oy - lx * s + ly * c,
  };
}

export function writeComponents(ctx: WriteCtx, src: KicadBoard, purpose: "edit" | "gerber" = "edit") {
  const padCache = new Map<string, string>();
  const bot = ctx.copper - 1;

  src.footprints.forEach((fp, index) => {
    const compId = ctx.board.nextId("component_instance", TBL.ComponentInstance);
    ctx.board.table("component_instance").add({
      id: compId,
      refdes: fp.refdes,
      instance_name: fp.value,
      package_name: fp.libId,
      symbol_def_id: "0",
      com_def_id: "0",
      x_mm: String(mmToStore(fp.xMm)),
      y_mm: String(mmToStore(fp.yMm)),
      angle_deg: String(fp.angleDeg),
      is_mirrored: fp.onBottom ? "1" : "0",
      layer_id: String(fp.onBottom ? bot : 0),
      placed_flag: "1",
    });
    const compNode = ctx.board.addNode(compId);
    if (fp.refdes) ctx.parentByRef.set(fp.refdes, compNode);
    ctx.parentByRef.set("\x1finstance:" + index, compNode);
    ctx.stats.placeWritten++;

    // symbol_def per instance
    const symId = ctx.board.nextId("symbol_def", TBL.SymbolDef);
    ctx.board.table("symbol_def").add({
      id: symId,
      footprint_name: fp.libId,
      package_name: fp.libId,
      definition_key: fp.libId,
    });
    const symNode = ctx.board.addNode(symId);

    for (const pad of fp.pads) {
      // 返回 KiCad 源坐标系，局部旋转先取整到 IU，再加封装原点。
      // 焊盘连通检查和最终实例必须共享同一个整数中心。
      const pos = mapLocalIuMm(pad.xMm, -pad.yMm, fp.xMm, -fp.yMm, -fp.angleDeg);
      const abs = { x: pos.x, y: -pos.y };
      const copperLids = padCopperLayerIds(
        pad,
        ctx.copper,
        ctx.copperNames,
        src.segments,
        abs.x,
        abs.y,
        fp.angleDeg + pad.angleDeg,
      );
      // 随包 Gerber 多数仍含 DNP 锡膏（KiCad plot 选项因板而异）；为压参考差，DNP 仍写 Paste。
      const stackId = ensurePadstack(ctx, padCache, pad, false, copperLids);
      const pinDefId = ctx.board.nextId("symbol_pin_def", TBL.SymbolPinDef);
      const thru = /thru/i.test(pad.attr);
      // 仅 np_thru_hole 为机械/非镀。空编号 thru_hole（084 RJ1 Ø3.25）仍是 PTH，KiCad 会 flash 铜。
      const mechanical = /np_thru/i.test(pad.attr) ? "1" : "0";
      ctx.board.table("symbol_pin_def").add({
        id: pinDefId,
        padstack_def_id: stackId,
        pin_number: pad.number,
        pin_name: pad.number,
        loc_x_mm: String(mmToStore(pad.xMm)),
        loc_y_mm: String(mmToStore(pad.yMm)),
        rotation_deg: String(pad.angleDeg),
        is_mechanical: mechanical,
        padstack_object_type: thru ? "2" : "1",
        // 只有编辑用途保留源属性，制造路径直接消费正式几何。
        raw_pin_obj: purpose === "edit" ? JSON.stringify({
          number: pad.number,
          padstackName: padstackKey(pad, false, copperLids),
          offsetXMm: pad.drillOffsetXMm,
          offsetYMm: pad.drillOffsetYMm,
          rotationDeg: pad.angleDeg,
          widthMm: pad.sizeXMm,
          heightMm: pad.sizeYMm,
          zoneConnection: pad.zoneConnect,
          thermalGapMm: pad.thermalGapMm,
          thermalWidthMm: pad.thermalWidthMm,
        }) : "",
      });
      ctx.board.addNode(pinDefId, symNode);

      let netId = 0;
      if (pad.netName) {
        netId = ctx.nets.idByName.get(pad.netName.trim()) || 0;
      } else if (pad.netId) {
        netId = resolveNet(ctx.nets, pad.netId).id;
      }
      const pinId = ctx.board.nextId("component_pin", TBL.ComponentPin);
      const padTop = copperLids.includes(0);
      const padBottom = copperLids.includes(bot);
      const from = thru || padTop ? 0 : padBottom ? bot : fp.onBottom ? bot : 0;
      const to = thru || (padTop && padBottom) ? bot : from;
      ctx.board.table("component_pin").add({
        id: pinId,
        symbol_pin_def_id: pinDefId,
        net_id: String(netId),
        abs_x_mm: String(mmToStore(abs.x)),
        abs_y_mm: String(mmToStore(abs.y)),
        layer_from_id: String(from),
        layer_to_id: String(to),
        is_mechanical: mechanical,
      });
      ctx.board.addNode(pinId, compNode);
      ctx.stats.padWritten++;
    }

    // update component with symbol_def_id
    const row = ctx.board.rows("component_instance").find((r) => r.id === compId);
    if (row) row.symbol_def_id = symId;
  });
}
