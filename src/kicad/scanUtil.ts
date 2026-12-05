/** Helpers: child named, xy/at/arc/net/width/stroke parsing. */

import {
  KicadNode,
  atomAt,
  child,
  children,
  head,
  prop1,
} from "./sexp";
import type { KicadArc, KicadCircle, KicadPad, KicadPt, KicadSheetMeta } from "./types";
import { emptyPt } from "./types";
import { unionRings } from "./customPadUnion";

export function numReal(text: string, fallback = 0): number {
  const v = Number.parseFloat(String(text).trim());
  return Number.isFinite(v) ? v : fallback;
}

export function numInt(text: string, fallback = 0): number {
  const v = Number.parseInt(String(text).trim(), 10);
  return Number.isFinite(v) ? v : fallback;
}

export function readNet(
  net: KicadNode,
): { netId: number; netName: string } {
  const first = atomAt(net, 1).trim();
  const second = atomAt(net, 2).trim();
  if (/^-?\d+$/.test(first)) {
    return { netId: Number.parseInt(first, 10), netName: second };
  }
  return { netId: 0, netName: first };
}

export function readAt(
  node: KicadNode,
): { x: number; y: number; angle: number } | undefined {
  const at = head(node) === "at" ? node : child(node, "at");
  if (!at) return undefined;
  return {
    x: numReal(atomAt(at, 1)),
    y: numReal(atomAt(at, 2)),
    angle: numReal(atomAt(at, 3), 0),
  };
}

export function readXy(
  parent: KicadNode,
  name: string,
): { x: number; y: number } | undefined {
  const n = child(parent, name);
  if (!n) return undefined;
  return { x: numReal(atomAt(n, 1)), y: numReal(atomAt(n, 2)) };
}

export function readWidth(parent: KicadNode, fallback: number): number {
  const stroke = child(parent, "stroke");
  if (stroke) {
    const w = prop1(stroke, "width");
    if (w) return numReal(w, fallback);
  }
  const w = prop1(parent, "width");
  if (w) return numReal(w, fallback);
  return fallback;
}

export function circleFrom3(
  sx: number,
  sy: number,
  mx: number,
  my: number,
  ex: number,
  ey: number,
): { cx: number; cy: number; radius: number; clockwise: boolean } | undefined {
  const determinant = sx * (my - ey) + mx * (ey - sy) + ex * (sy - my);
  if (Math.abs(determinant) < 1e-12) return undefined;
  const startNorm = sx * sx + sy * sy;
  const midNorm = mx * mx + my * my;
  const endNorm = ex * ex + ey * ey;
  const cx =
    (startNorm * (my - ey) + midNorm * (ey - sy) + endNorm * (sy - my)) /
    (2 * determinant);
  const cy =
    (startNorm * (ex - mx) + midNorm * (sx - ex) + endNorm * (mx - sx)) /
    (2 * determinant);
  const radius = Math.hypot(sx - cx, sy - cy);
  if (!(radius > 0) || !Number.isFinite(radius) || !Number.isFinite(cx) || !Number.isFinite(cy)) {
    return undefined;
  }
  const cross = (mx - sx) * (ey - sy) - (my - sy) * (ex - sx);
  return { cx, cy, radius, clockwise: cross < 0 };
}

export function fontHeight(parent: KicadNode, fallback: number): number {
  const effects = child(parent, "effects");
  const font = effects && child(effects, "font");
  const size = font && child(font, "size");
  if (!size) return fallback;
  return numReal(atomAt(size, 1), fallback);
}

export function fontWidth(parent: KicadNode, fallback: number): number {
  const effects = child(parent, "effects");
  const font = effects && child(effects, "font");
  const size = font && child(font, "size");
  if (!size) return fallback;
  const w = atomAt(size, 2);
  return w ? numReal(w, fallback) : fallback;
}

export function fontStroke(parent: KicadNode, fallback: number): number {
  const effects = child(parent, "effects");
  const font = effects && child(effects, "font");
  if (!font) return fallback;
  const stroke = prop1(font, "thickness");
  return stroke ? numReal(stroke, fallback) : fallback;
}

export function parseArc(node: KicadNode): KicadArc | undefined {
  const s = readXy(node, "start");
  const m = readXy(node, "mid");
  const e = readXy(node, "end");
  if (!s || !m || !e) return undefined;
  const c = circleFrom3(s.x, s.y, m.x, m.y, e.x, e.y);
  if (!c) return undefined;
  return {
    x1Mm: s.x,
    y1Mm: s.y,
    x2Mm: e.x,
    y2Mm: e.y,
    cxMm: c.cx,
    cyMm: c.cy,
    radiusMm: c.radius,
    clockwise: c.clockwise,
    widthMm: 0.15,
    layer: "",
    ownerRef: "",
  };
}

export function parseCircle(node: KicadNode): KicadCircle | undefined {
  const center = readXy(node, "center");
  const end = readXy(node, "end");
  if (!center || !end) return undefined;
  const radiusMm = Math.hypot(end.x - center.x, end.y - center.y);
  if (!(radiusMm > 0)) return undefined;
  const fill = prop1(node, "fill").toLowerCase();
  return {
    cxMm: center.x,
    cyMm: center.y,
    radiusMm,
    widthMm: readWidth(node, 0.15),
    filled: fill === "solid" || fill === "yes" || fill === "true",
    layer: prop1(node, "layer"),
    ownerRef: "",
  };
}

export function resolveText(raw: string, refdes: string, value: string): string {
  return raw.replaceAll("${REFERENCE}", refdes).replaceAll("${VALUE}", value);
}

export function resolveBoardText(
  raw: string,
  sheet: KicadSheetMeta,
  sourcePath: string,
): string {
  if (!raw.includes("$")) return raw;
  let output = raw
    .replaceAll("${TITLE}", sheet.title)
    .replaceAll("${REVISION}", sheet.revision)
    .replaceAll("${REV}", sheet.revision)
    .replaceAll("${DATE}", sheet.date)
    .replaceAll("${ISSUE_DATE}", sheet.date)
    .replaceAll("${COMPANY}", sheet.company);
  sheet.comments.forEach((c, i) => {
    output = output.replaceAll(`\${COMMENT${i + 1}}`, c);
  });
  if (sourcePath) {
    const fileName = sourcePath.split(/[/\\]/).pop() ?? "";
    const project = fileName.includes(".")
      ? fileName.replace(/\.[^.]+$/, "")
      : fileName;
    output = output
      .replaceAll("${FILENAME}", fileName)
      .replaceAll("${FILE}", fileName)
      .replaceAll("${PROJECTNAME}", project)
      .replaceAll("${PROJECT}", project);
  }
  return output;
}

export function readTextEffects(node: KicadNode): {
  mirrored: boolean;
  textAlign: string;
  textBaseline: string;
} {
  let mirrored = false;
  let textAlign = "center";
  let textBaseline = "middle";
  const effects = child(node, "effects");
  if (!effects) return { mirrored, textAlign, textBaseline };
  if (child(effects, "mirror") || prop1(effects, "mirror")) mirrored = true;
  for (const kid of effects.kids) {
    if (!kid.isList) continue;
    const h = head(kid);
    if (h === "justify") {
      for (let i = 1; i < kid.kids.length; i++) {
        const a = atomAt(kid, i).toLowerCase();
        if (a === "left" || a === "right" || a === "center") textAlign = a;
        if (a === "top" || a === "bottom" || a === "middle") textBaseline = a;
        if (a === "mirror") mirrored = true;
      }
    }
  }
  return { mirrored, textAlign, textBaseline };
}

/** custom：全部 gr_poly 布尔并集（对齐 V5 / KiCad MergePrimitivesAsPolygon）。 */
export function parsePad(padNode: KicadNode): KicadPad | undefined {
  if (!padNode.isList) return undefined;
  const pad: KicadPad = {
    number: atomAt(padNode, 1),
    attr: atomAt(padNode, 2),
    shape: atomAt(padNode, 3),
    xMm: 0,
    yMm: 0,
    angleDeg: 0,
    sizeXMm: 0,
    sizeYMm: 0,
    drillMm: 0,
    drillXMm: 0,
    drillYMm: 0,
    drillOval: false,
    drillOffsetXMm: 0,
    drillOffsetYMm: 0,
    roundRatio: 0,
    layers: [],
    netId: 0,
    netName: "",
    zoneConnect: -1,
    thermalGapMm: -1,
    thermalWidthMm: -1,
    hasSolderMaskMargin: false,
    solderMaskMarginMm: 0,
    hasSolderPasteMargin: false,
    solderPasteMarginMm: 0,
    hasSolderPasteRatio: false,
    solderPasteRatio: 0,
    customAnchor: "",
    customPts: [],
  };
  const at = readAt(padNode);
  if (at) {
    pad.xMm = at.x;
    pad.yMm = at.y;
    pad.angleDeg = at.angle;
  }
  const size = child(padNode, "size");
  if (size) {
    pad.sizeXMm = numReal(atomAt(size, 1));
    pad.sizeYMm = numReal(atomAt(size, 2), pad.sizeXMm);
  }
  const drill = child(padNode, "drill");
  if (drill) {
    if (atomAt(drill, 1).toLowerCase() === "oval") {
      pad.drillOval = true;
      pad.drillXMm = numReal(atomAt(drill, 2));
      pad.drillYMm = numReal(atomAt(drill, 3), pad.drillXMm);
      pad.drillMm = Math.max(pad.drillXMm, pad.drillYMm);
    } else {
      pad.drillMm = numReal(atomAt(drill, 1));
    }
    const offset = child(drill, "offset");
    if (offset) {
      pad.drillOffsetXMm = numReal(atomAt(offset, 1));
      pad.drillOffsetYMm = numReal(atomAt(offset, 2));
    }
  }
  pad.roundRatio = numReal(prop1(padNode, "roundrect_rratio"), 0);
  const layers = child(padNode, "layers");
  if (layers) {
    for (let i = 1; i < layers.kids.length; i++) {
      const layer = atomAt(layers, i);
      if (layer) pad.layers.push(layer);
    }
  }
  const net = child(padNode, "net");
  if (net) {
    const n = readNet(net);
    pad.netId = n.netId;
    pad.netName = n.netName;
  }
  const options = child(padNode, "options");
  if (options) {
    const anchor = prop1(options, "anchor").toLowerCase();
    if (anchor === "circle" || anchor === "rect") pad.customAnchor = anchor;
  }
  if (pad.shape.toLowerCase() === "custom" && !pad.customAnchor) {
    pad.customAnchor = "rect";
  }
  const primitives = child(padNode, "primitives");
  if (primitives) {
    const rings: { x: number; y: number }[][] = [];
    for (const kid of primitives.kids) {
      if (!kid.isList || head(kid) !== "gr_poly") continue;
      const pts = child(kid, "pts");
      if (!pts) continue;
      const ring: { x: number; y: number }[] = [];
      for (const xy of pts.kids) {
        if (!xy.isList || head(xy) !== "xy") continue;
        ring.push({
          x: numReal(atomAt(xy, 1)),
          y: numReal(atomAt(xy, 2)),
        });
      }
      if (ring.length >= 3) rings.push(ring);
    }
    pad.customPts = unionRings(rings).map((p) => emptyPt(p.x, p.y));
  }
  return pad;
}

export function mapLocal(
  lx: number,
  ly: number,
  ox: number,
  oy: number,
  angleDeg: number,
  mirrorX: boolean,
): { x: number; y: number } {
  if (mirrorX) lx = -lx;
  const rad = angleDeg * 0.017453292519943295;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: ox + lx * c + ly * s, y: oy - lx * s + ly * c };
}


/** Compatibility aliases for scan.ts variants. */
export function numAtom(text: string, fallback = 0): number {
  return numReal(text, fallback);
}
export function readStrokeWidth(node: KicadNode, fallback = 0.15): number {
  return readWidth(node, fallback);
}
export function readLayer(node: KicadNode): string {
  return prop1(node, "layer");
}
export function readNetId(node: KicadNode): number {
  const net = child(node, "net");
  return net ? readNet(net).netId : numInt(prop1(node, "net"));
}
export function readNetName(node: KicadNode): string {
  const net = child(node, "net");
  return net ? readNet(net).netName : "";
}
export function readYes(node: KicadNode, name: string): boolean {
  const v = prop1(node, name).toLowerCase();
  if (!v) {
    // bare atom flag
    for (const kid of node.kids) {
      if (!kid.isList && kid.atom.toLowerCase() === name.toLowerCase()) return true;
      if (kid.isList && head(kid).toLowerCase() === name.toLowerCase()) {
        const a = atomAt(kid, 1).toLowerCase();
        return !a || a === "yes" || a === "true";
      }
    }
    return false;
  }
  return v === "yes" || v === "true";
}
export function propertyValue(fp: KicadNode, key: string): string {
  for (const prop of fp.kids) {
    if (!prop.isList || head(prop) !== "property") continue;
    if (atomAt(prop, 1) === key) return atomAt(prop, 2);
  }
  return "";
}
export function layerHasKnockout(parent: KicadNode): boolean {
  const layer = child(parent, "layer");
  if (!layer) return false;
  for (let i = 2; i < layer.kids.length; i++) {
    if (atomAt(layer, i).toLowerCase() === "knockout") return true;
  }
  return false;
}
export function arcFromSME(node: KicadNode): KicadArc | undefined {
  return parseArc(node);
}
export function readPts(ptsNode: KicadNode): KicadPt[] {
  const out: KicadPt[] = [];
  if (!ptsNode?.isList) return out;
  // Accept (pts …) or a parent that contains (pts …) such as polygon / filled_polygon / gr_poly.
  const node =
    head(ptsNode) === "pts" ? ptsNode : child(ptsNode, "pts") || ptsNode;
  for (const kid of node.kids) {
    if (!kid.isList) continue;
    if (head(kid) === "xy") {
      out.push(emptyPt(numReal(atomAt(kid, 1)), numReal(atomAt(kid, 2))));
      continue;
    }
    if (head(kid) === "arc") {
      const arc = parseArc(kid);
      if (!arc) continue;
      out.push({
        xMm: arc.x2Mm,
        yMm: arc.y2Mm,
        isArc: true,
        cxMm: arc.cxMm,
        cyMm: arc.cyMm,
        radiusMm: arc.radiusMm,
        clockwise: arc.clockwise,
      });
    }
  }
  return out;
}
