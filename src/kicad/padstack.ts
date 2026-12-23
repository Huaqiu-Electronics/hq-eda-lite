/** KiCad padstack 分层尺寸：front 用焊盘顶层，inner/back 或 custom 层覆盖。 */

import { atomAt, child, children, type KicadNode } from "./sexp";
import { padFace } from "./padFace";
import { numReal, parseArc, readWidth } from "./scanUtil";
import type { KicadPad, KicadPadLayerGeom } from "./types";

export type ResolvedPadGeom = {
  customPts?: KicadPadLayerGeom["customPts"];
  shape: string;
  /** 标记由标准几何展开的多边形，仅在继承顶层几何时保留。 */
  polygonFromStandardPad?: boolean;
  sizeXMm: number;
  sizeYMm: number;
  roundRatio: number;
  drillOffsetXMm: number;
  drillOffsetYMm: number;
};

function defaultGeom(pad: KicadPad): ResolvedPadGeom {
  const sizeY = pad.sizeYMm || pad.sizeXMm;
  return {
    customPts: pad.customPts,
    shape: pad.shape,
    polygonFromStandardPad: pad.polygonFromStandardPad,
    sizeXMm: pad.sizeXMm,
    sizeYMm: pad.shape.toLowerCase() === "circle" ? pad.sizeXMm : sizeY,
    roundRatio: pad.roundRatio,
    drillOffsetXMm: pad.drillOffsetXMm,
    drillOffsetYMm: pad.drillOffsetYMm,
  };
}

function applyOverride(base: ResolvedPadGeom, ov?: KicadPadLayerGeom): ResolvedPadGeom {
  if (!ov) return base;
  const shape = (ov.shape || base.shape).toLowerCase();
  const sizeX = ov.sizeXMm != null && ov.sizeXMm > 0 ? ov.sizeXMm : base.sizeXMm;
  let sizeY = ov.sizeYMm != null && ov.sizeYMm > 0 ? ov.sizeYMm : base.sizeYMm;
  if (shape === "circle") sizeY = sizeX;
  return {
    customPts: ov.customPts ?? base.customPts,
    shape: ov.shape || base.shape,
    polygonFromStandardPad: ov.shape ? false : base.polygonFromStandardPad,
    sizeXMm: sizeX,
    sizeYMm: sizeY,
    roundRatio: ov.roundRatio != null ? ov.roundRatio : base.roundRatio,
    drillOffsetXMm: ov.drillOffsetXMm != null ? ov.drillOffsetXMm : base.drillOffsetXMm,
    drillOffsetYMm: ov.drillOffsetYMm != null ? ov.drillOffsetYMm : base.drillOffsetYMm,
  };
}

/** 解析 `(padstack …)`；无节点则返回空。 */
export function parsePadstack(node: KicadNode, width = 0, height = 0): {
  mode: "" | "front_inner_back" | "custom";
  layers: Record<string, KicadPadLayerGeom>;
} {
  const modeRaw = (child(node, "mode") ? atomAt(child(node, "mode")!, 1) : "").toLowerCase();
  const mode =
    modeRaw === "front_inner_back" || modeRaw === "custom" ? modeRaw : "";
  const layers: Record<string, KicadPadLayerGeom> = {};
  for (const layer of children(node, "layer")) {
    const name = atomAt(layer, 1).trim();
    if (!name) continue;
    const geom: KicadPadLayerGeom = {};
    const shape = child(layer, "shape");
    if (shape) geom.shape = atomAt(shape, 1);
    const size = child(layer, "size");
    if (size) {
      geom.sizeXMm = numReal(atomAt(size, 1));
      geom.sizeYMm = numReal(atomAt(size, 2), geom.sizeXMm);
    }
    const rr = child(layer, "roundrect_rratio");
    if (rr) geom.roundRatio = numReal(atomAt(rr, 1));
    const offset = child(layer, "offset");
    if (offset) {
      geom.drillOffsetXMm = numReal(atomAt(offset, 1));
      geom.drillOffsetYMm = numReal(atomAt(offset, 2));
    }
    // 分层自定义原语使用本层锚区。与顶层复用同一整数成面过程。
    const primitives = child(layer, "primitives");
    if (geom.shape === "custom" && primitives) {
      const options = child(layer, "options");
      const anchor = options ? child(options, "anchor") : undefined;
      const points = padFace(primitives, anchor ? atomAt(anchor, 1) : "rect",
        geom.sizeXMm ?? width, geom.sizeYMm ?? height, readWidth, parseArc);
      if (points) geom.customPts = points.map(p => ({ xMm: p.x, yMm: p.y, isArc: false }));
    }
    layers[name] = geom;
  }
  return { mode, layers };
}

/**
 * 按铜层名解析外形。front_inner_back：Inner 覆盖全部内层，B.Cu 覆盖底层。
 * custom：F.Cu 仍用顶层，其余层按名覆盖。
 */
export function padGeomOnCopperName(
  pad: KicadPad,
  layerName: string,
  copperNames: readonly string[],
): ResolvedPadGeom {
  const base = defaultGeom(pad);
  const mode = pad.padstackMode || "";
  if (!mode || !pad.padstackLayers) return base;
  const front = (copperNames[0] || "F.Cu").trim();
  const back = (copperNames[copperNames.length - 1] || "B.Cu").trim();
  const name = layerName.trim();
  const isFront = name.toLowerCase() === front.toLowerCase() || /^f\.cu$/i.test(name);
  const isBack = name.toLowerCase() === back.toLowerCase() || /^b\.cu$/i.test(name);
  if (mode === "front_inner_back") {
    if (isFront) return base;
    if (isBack) return applyOverride(base, pad.padstackLayers["B.Cu"] || pad.padstackLayers[back]);
    return applyOverride(base, pad.padstackLayers.Inner);
  }
  if (isFront) return base;
  return applyOverride(
    base,
    pad.padstackLayers[name] || pad.padstackLayers[isBack ? "B.Cu" : name],
  );
}

/** 阻焊/锡膏跟同侧铜皮：顶用 F.Cu，底用 B.Cu。 */
export function padGeomOnSide(
  pad: KicadPad,
  side: "top" | "bottom",
  copperNames: readonly string[],
): ResolvedPadGeom {
  const name =
    side === "top"
      ? copperNames[0] || "F.Cu"
      : copperNames[copperNames.length - 1] || "B.Cu";
  return padGeomOnCopperName(pad, name, copperNames);
}
