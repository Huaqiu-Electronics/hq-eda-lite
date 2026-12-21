import crypto from "crypto";
import type { KicadBoard, KicadFp, KicadPad, KicadSeg } from "../types";
import { LayerType, mapKicadLayer, mmToStore, mmToStoreGerber6 } from "../layers";
import { mergeCustomPadOutline } from "../customPadUnion";
import {
  padCustomMetaJson,
  writePadGeometryContour,
} from "../../board/padContour";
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
    pts: pad.customPts,
    // DNP 封装与可贴装封装不得共享含锡膏的 padstack。
    omitPaste: omitPaste || undefined,
  });
  return "kicad_" + crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/** 判断走线铜形与局部坐标中的圆角矩形相交，所有长度以毫米计。 */
function trackTouchesRoundRect(
  x1: number, y1: number, x2: number, y2: number,
  halfX: number, halfY: number, radius: number, trackRadius: number,
): boolean {
  const dx = x2 - x1, dy = y2 - y1;
  const coreX = halfX - radius, coreY = halfY - radius;
  const reach = radius + trackRadius;
  // 外扩后的圆角矩形是两条正交矩形带与四个角圆盘的并集。
  const hitsStrip = (width: number, height: number): boolean => {
    let enter = 0, exit = 1;
    for (const [start, direction, half] of [[x1, dx, width], [y1, dy, height]]) {
      if (direction === 0) {
        if (Math.abs(start) > half) return false;
        continue;
      }
      const a = (-half - start) / direction, b = (half - start) / direction;
      enter = Math.max(enter, Math.min(a, b));
      exit = Math.min(exit, Math.max(a, b));
    }
    return enter <= exit;
  };
  if (hitsStrip(coreX, coreY + reach) || hitsStrip(coreX + reach, coreY)) return true;
  const len2 = dx * dx + dy * dy;
  for (const x of [-coreX, coreX]) for (const y of [-coreY, coreY]) {
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2)) : 0;
    const u = x1 + t * dx - x, v = y1 + t * dy - y;
    if (u * u + v * v <= reach * reach) return true;
  }
  return false;
}

/**
 * KiCad pad FlashLayer（remove_unused_layers）：端层 + zone_layer_connections +
 * 走线端点落入焊盘铜半径的层。与 viaPadLayers 同口径，不含 via-via 全跨度。
 */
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
  if (!pad.removeUnusedLayers) {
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
  const padR = Math.max(pad.sizeXMm, pad.sizeYMm || pad.sizeXMm, 0.02) * 0.5;
  const padR2 = padR * padR;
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
    const layerName = copperNames[lid] || (lid === top ? "F.Cu" : lid === bot ? "B.Cu" : `In${lid}.Cu`);
    const geometry = padGeomOnCopperName(pad, layerName, copperNames);
    if (geometry.shape.toLowerCase() === "roundrect") {
      const local = (x: number, y: number) => {
        const point = mapLocal(0, 0, -worldAngleDeg, x - worldXMm, y - worldYMm);
        return { x: point.x - geometry.drillOffsetXMm, y: point.y - geometry.drillOffsetYMm };
      };
      const a = local(seg.x1Mm, seg.y1Mm), b = local(seg.x2Mm, seg.y2Mm);
      const halfX = geometry.sizeXMm * 0.5, halfY = geometry.sizeYMm * 0.5;
      const radius = Math.min(halfX, halfY) * Math.max(0, Math.min(1, 2 * geometry.roundRatio));
      if (trackTouchesRoundRect(a.x, a.y, b.x, b.y, halfX, halfY, radius, Math.max(0, seg.widthMm) * 0.5)) {
        keep.add(lid);
      }
      continue;
    }
    const d1 =
      (seg.x1Mm - worldXMm) * (seg.x1Mm - worldXMm) +
      (seg.y1Mm - worldYMm) * (seg.y1Mm - worldYMm);
    const d2 =
      (seg.x2Mm - worldXMm) * (seg.x2Mm - worldXMm) +
      (seg.y2Mm - worldYMm) * (seg.y2Mm - worldYMm);
    // A same-net track can cross a round pad with both endpoints outside it.
    // Copper touches when the segment centerline is within both copper radii.
    const dx = seg.x2Mm - seg.x1Mm;
    const dy = seg.y2Mm - seg.y1Mm;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0
      ? Math.max(0, Math.min(1, ((worldXMm - seg.x1Mm) * dx + (worldYMm - seg.y1Mm) * dy) / len2))
      : 0;
    const sx = seg.x1Mm + t * dx - worldXMm;
    const sy = seg.y1Mm + t * dy - worldYMm;
    const touchR = pad.sizeXMm * 0.5 + Math.max(0, seg.widthMm) * 0.5;
    const crossesRoundPad = pad.shape.toLowerCase() === "circle" && sx * sx + sy * sy <= touchR * touchR;
    if (d1 > padR2 && d2 > padR2 && !crossesRoundPad) continue;
    keep.add(lid);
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
  const customOutlinePts = (marginMm: number): { x: number; y: number }[] => {
    if (gt !== 5) return [];
    const base = pad.customPts.map((p) => ({ x: p.xMm, y: p.yMm }));
    if (base.length < 3) return [];
    if (!(Math.abs(marginMm) > 1e-12)) return base;
    // size=0：不再叠锚点，只对已合并轮廓做 ROUND 胀/缩。
    let outline = mergeCustomPadOutline("rect", 0, 0, [base], marginMm);
    if (outline.length < 3) {
      // 负 margin 内缩到空：KiCad 不出锡膏。勿回退铜轮廓
      // （0701 pad 41 chamfer + solder_paste_margin -0.75 曾多闪 FreePoly）。
      if (marginMm < -1e-12) return [];
      outline = base;
    }
    // solder_mask_min_width>0：GenerateLayerPoly 的 exactPolys 用 ERROR_OUTSIDE
    // （m_MaxError≈0.005），custom ROUND(clearance) 后再外扩一圈才齐金标
    // （002 SOT-89：5.302→5.312）。min_width=0（059）勿加。
    // 勿对全部开窗做此外扩——会桥接邻近焊盘（001/097 曾炸到数十 mm²）。
    const minW = ctx.src.setup?.plotParams?.solderMaskMinWidthMm ?? 0;
    if (marginMm > 1e-12 && minW > 1e-12) {
      const outer = mergeCustomPadOutline("rect", 0, 0, [outline], 0.005);
      if (outer.length >= 3) outline = outer;
    }
    return outline;
  };

  const addGeom = (
    scope: string,
    layer: number,
    ww: number,
    hh: number,
    gtype: number,
    cr: number,
    outlinePts?: { x: number; y: number }[],
    meta?: { merged?: boolean },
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
      // 仅存 FreePoly 元数据；点环在 pad_geometry_contour(_segment)。
      raw_geom_json:
        gtype === 5 || hasOutline
          ? padCustomMetaJson({
              anchor: pad.customAnchor || "rect",
              merged: !!meta?.merged || hasOutline,
            })
          : "",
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

  const copperOutline = gt === 5 ? customOutlinePts(0) : undefined;
  const copperMeta = copperOutline?.length
    ? { merged: true as const }
    : undefined;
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
    const layerOutline = lgt === 5 ? copperOutline : undefined;
    addGeom(
      scope,
      lid,
      lw,
      lh,
      lgt,
      lcr,
      layerOutline,
      copperMeta,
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
      const outline = m.shapeGt === 5 ? customOutlinePts(effMargin("top")) : undefined;
      let mw = mmToStore(m.sizeX);
      let mh = mmToStore(m.sizeY);
      if (outline && outline.length >= 3) {
        const xs = outline.map((p) => p.x);
        const ys = outline.map((p) => p.y);
        mw = mmToStore(Math.max(...xs) - Math.min(...xs));
        mh = mmToStore(Math.max(...ys) - Math.min(...ys));
      }
      addGeom(
        "Solder_Top",
        1000,
        mw,
        mh,
        m.gtype,
        m.cr,
        outline,
        outline?.length ? { merged: true } : undefined,
        m.offX,
        m.offY,
      );
    }
    if (maskBot) {
      const m = maskGeom("bottom");
      const outline = m.shapeGt === 5 ? customOutlinePts(effMargin("bottom")) : undefined;
      let mw = mmToStore(m.sizeX);
      let mh = mmToStore(m.sizeY);
      if (outline && outline.length >= 3) {
        const xs = outline.map((p) => p.x);
        const ys = outline.map((p) => p.y);
        mw = mmToStore(Math.max(...xs) - Math.min(...xs));
        mh = mmToStore(Math.max(...ys) - Math.min(...ys));
      }
      addGeom(
        "Solder_Bottom",
        1001,
        mw,
        mh,
        m.gtype,
        m.cr,
        outline,
        outline?.length ? { merged: true } : undefined,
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
    const pasteOutline = lgt === 5 ? customOutlinePts(pasteCustomMargin) : undefined;
    let pasteW = mmToStore(pasteWmm);
    let pasteH = mmToStore(pasteHmm);
    if (pasteOutline && pasteOutline.length >= 3) {
      const xs = pasteOutline.map((p) => p.x);
      const ys = pasteOutline.map((p) => p.y);
      pasteW = mmToStore(Math.max(...xs) - Math.min(...xs));
      pasteH = mmToStore(Math.max(...ys) - Math.min(...ys));
    }
    const pasteMeta = pasteOutline?.length ? { merged: true as const } : undefined;
    const pasteOk =
      !omitPaste
      && ((pasteOutline && pasteOutline.length >= 3) || (pasteW > 0 && pasteH > 0));
    return {
      pasteW,
      pasteH,
      pasteGt,
      pasteCorner,
      pasteOutline,
      pasteMeta,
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
        p.pasteMeta,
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
        p.pasteMeta,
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

export function writeComponents(ctx: WriteCtx, src: KicadBoard) {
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
      const abs = mapLocal(fp.xMm, fp.yMm, fp.angleDeg, pad.xMm, pad.yMm);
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
        raw_pin_obj: JSON.stringify({
          number: pad.number,
          padstackName: padstackKey(pad, false, copperLids),
          offsetXMm: pad.drillOffsetXMm,
          offsetYMm: pad.drillOffsetYMm,
          rotationDeg: pad.angleDeg,
          widthMm: pad.sizeXMm,
          heightMm: pad.sizeYMm,
          // oval 即使长宽相同也保留源形状，避免按显示圆形误判热桥方向。
          kicadPadShape: pad.shape,
          thermalBridgeAngle: pad.thermalBridgeAngle,
          zoneConnection: pad.zoneConnect,
          thermalGapMm: pad.thermalGapMm,
          thermalWidthMm: pad.thermalWidthMm,
        }),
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
