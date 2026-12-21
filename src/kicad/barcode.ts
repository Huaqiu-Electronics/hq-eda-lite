/**
 * KiCad `(barcode …)` → 填充多边形。
 *
 * Pcbnew `PlotBarCode` 只看层掩码，不看 `(hide yes)`：hide 只关 human-readable 文字。
 * 符号几何对齐 `PCB_BARCODE::AssembleBarcode`：QR 矩阵铺进 size 框、背面层绕中心镜像 X、再旋转。
 * 矩阵优先走与 KiCad 相同的 Zint `--dump`；无 Zint 时回退 Nayuki 自动 mask。
 * 禁 raw/fill_options；非 QR 类型暂不猜矩阵。
 */
import { execFileSync } from "child_process";
import polygonClipping from "polygon-clipping";
import { qrcodegen } from "./qrcodegen";
import { atomAt, child, children, type KicadNode } from "./sexp";
import { readAt, readYes } from "./scanUtil";
import type { KicadBoard, KicadPoly, KicadPt } from "./types";
import { emptyPt } from "./types";

type Pair = [number, number];
type Ring = Pair[];
type Poly = Ring[];

type QrMatrix = {
  size: number;
  getModule(x: number, y: number): boolean;
};

/** `(layer "B.SilkS")` 等背面层：AssembleBarcode 绕中心 Mirror LEFT_RIGHT。 */
function isBackLayer(layer: string): boolean {
  return /^B\./i.test(layer) || /bottom/i.test(layer);
}

function zintSecure(token: string): number {
  const t = token.trim().toUpperCase();
  if (t === "M") return 2;
  if (t === "Q") return 3;
  if (t === "H") return 4;
  return 1;
}

/** 解析 `zint --dump` 的十六进制行，行数即 QR 边长。 */
function parseZintDump(dump: string): QrMatrix | null {
  const rows = dump
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!rows.length) return null;
  const size = rows.length;
  const bits: boolean[][] = [];
  for (const line of rows) {
    // Zint `txt_hex_plot`：每个 hex 字符是 4 个模块，末尾不足 4 位左移补齐。
    const nibbles = line.replace(/\s+/g, "");
    let rowBits = "";
    for (const hex of nibbles) {
      const v = Number.parseInt(hex, 16);
      if (!Number.isFinite(v)) return null;
      rowBits += v.toString(2).padStart(4, "0");
    }
    if (rowBits.length < size) return null;
    bits.push([...rowBits.slice(0, size)].map((ch) => ch === "1"));
  }
  return {
    size,
    getModule(x: number, y: number): boolean {
      return y >= 0 && y < size && x >= 0 && x < size && bits[y][x];
    },
  };
}

/** KiCad `ComputeBarcode` 走 Zint；本机有 zint 时用同一 CLI 出矩阵。 */
function encodeQrWithZint(text: string, eccTok: string): QrMatrix | null {
  try {
    const dump = execFileSync(
      "zint",
      ["-b", "QRCODE", `--secure=${zintSecure(eccTok)}`, "-d", text, "--dump"],
      { encoding: "utf8", timeout: 4000 },
    );
    return parseZintDump(String(dump || ""));
  } catch {
    return null;
  }
}

function encodeQrMatrix(text: string, eccTok: string): QrMatrix | null {
  const zint = encodeQrWithZint(text, eccTok);
  if (zint) return zint;
  try {
    const segs = qrcodegen.QrSegment.makeSegments(text);
    return qrcodegen.QrCode.encodeSegments(
      segs,
      eccOf(eccTok),
      1,
      40,
      -1,
      false,
    );
  } catch {
    return null;
  }
}

function eccOf(token: string): qrcodegen.QrCode.Ecc {
  const t = token.trim().toUpperCase();
  if (t === "M") return qrcodegen.QrCode.Ecc.MEDIUM;
  if (t === "Q") return qrcodegen.QrCode.Ecc.QUARTILE;
  if (t === "H") return qrcodegen.QrCode.Ecc.HIGH;
  return qrcodegen.QrCode.Ecc.LOW;
}

/** KiCad RotatePoint，文件 Y 向下。 */
function rotateAround(
  x: number,
  y: number,
  cx: number,
  cy: number,
  angleDeg: number,
): Pair {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dx = x - cx;
  const dy = y - cy;
  return [cx + dy * s + dx * c, cy + dy * c - dx * s];
}

function ptsOf(ring: Ring): KicadPt[] {
  const out: KicadPt[] = [];
  for (const [x, y] of ring) {
    if (
      out.length &&
      Math.hypot(out[out.length - 1].xMm - x, out[out.length - 1].yMm - y) <
        1e-12
    ) {
      continue;
    }
    out.push(emptyPt(x, y));
  }
  if (
    out.length >= 2 &&
    Math.hypot(
      out[0].xMm - out[out.length - 1].xMm,
      out[0].yMm - out[out.length - 1].yMm,
    ) < 1e-12
  ) {
    out.pop();
  }
  return out;
}

function ringOf(pts: KicadPt[]): Ring {
  const ring: Ring = pts.map((p) => [p.xMm, p.yMm]);
  if (
    ring.length &&
    (ring[0][0] !== ring[ring.length - 1][0] ||
      ring[0][1] !== ring[ring.length - 1][1])
  ) {
    ring.push([ring[0][0], ring[0][1]]);
  }
  return ring;
}

/**
 * 将 QR 暗模块铺进 `[cx±w/2] × [cy±h/2]`（KiCad Y 向下，行 0 在上）。
 * 同行相邻暗模块合成一条矩形，贴近 Zint vector rectangles。
 */
function qrSymbolPolys(
  qr: QrMatrix,
  cx: number,
  cy: number,
  widthMm: number,
  heightMm: number,
): KicadPoly[] {
  const n = qr.size;
  if (!(n > 0) || !(widthMm > 0) || !(heightMm > 0)) return [];
  const left = cx - widthMm / 2;
  const top = cy - heightMm / 2;
  const dx = widthMm / n;
  const dy = heightMm / n;
  const out: KicadPoly[] = [];
  for (let row = 0; row < n; row++) {
    let col = 0;
    while (col < n) {
      if (!qr.getModule(col, row)) {
        col++;
        continue;
      }
      let end = col + 1;
      while (end < n && qr.getModule(end, row)) end++;
      const x0 = left + col * dx;
      const x1 = left + end * dx;
      const y0 = top + row * dy;
      const y1 = top + (row + 1) * dy;
      out.push({
        pts: [
          emptyPt(x0, y0),
          emptyPt(x1, y0),
          emptyPt(x1, y1),
          emptyPt(x0, y1),
        ],
        widthMm: 0,
        filled: true,
        layer: "",
        ownerRef: "",
        absolute: true,
      });
      col = end;
    }
  }
  return out;
}

function transformPoly(
  poly: KicadPoly,
  cx: number,
  cy: number,
  angleDeg: number,
  mirrorX: boolean,
): KicadPoly {
  const map = (p: KicadPt): KicadPt => {
    let x = p.xMm;
    let y = p.yMm;
    if (mirrorX) x = 2 * cx - x;
    if (angleDeg) {
      const r = rotateAround(x, y, cx, cy, angleDeg);
      x = r[0];
      y = r[1];
    }
    return emptyPt(x, y);
  };
  return {
    ...poly,
    pts: poly.pts.map(map),
    holes: poly.holes?.map((h) => h.map(map)),
  };
}

/**
 * knockout：符号并集的 bbox 外扩 max(margin, ceil(minSide×10%) 到 0.1mm) 后减去符号。
 * 对齐 PCB_BARCODE::AssembleBarcode 的 inversion rectangle。
 */
function knockoutPolys(
  symbols: KicadPoly[],
  marginX: number,
  marginY: number,
  widthMm: number,
  heightMm: number,
): KicadPoly[] {
  const subjects: Poly[] = symbols
    .map((p) => ringOf(p.pts))
    .filter((r) => r.length >= 4)
    .map((r) => [r]);
  if (!subjects.length) return [];
  let united: Poly[];
  try {
    united = polygonClipping.union(
      subjects[0],
      ...subjects.slice(1),
    ) as Poly[];
  } catch {
    return [];
  }
  if (!united.length) return [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of united) {
    for (const ring of poly) {
      for (const [x, y] of ring) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
  }
  // KiCad：ceil(minSide×0.1) 再收到 0.1mm 网格。
  const minSide = Math.min(widthMm, heightMm);
  const tenPercent = Math.ceil((minSide * 0.1) / 0.1 - 1e-12) * 0.1;
  const padX = Math.max(marginX, tenPercent);
  const padY = Math.max(marginY, tenPercent);
  const hull: Ring = [
    [minX - padX, minY - padY],
    [maxX + padX, minY - padY],
    [maxX + padX, maxY + padY],
    [minX - padX, maxY + padY],
    [minX - padX, minY - padY],
  ];
  let cut: Poly[];
  try {
    cut = polygonClipping.difference([hull], ...united) as Poly[];
  } catch {
    return [];
  }
  const out: KicadPoly[] = [];
  for (const island of cut) {
    if (!island.length) continue;
    const outer = ptsOf(island[0]);
    if (outer.length < 3) continue;
    const holes: KicadPt[][] = [];
    for (let i = 1; i < island.length; i++) {
      const hole = ptsOf(island[i]);
      if (hole.length >= 3) holes.push(hole);
    }
    out.push({
      pts: outer,
      holes,
      widthMm: 0,
      filled: true,
      layer: "",
      ownerRef: "",
      absolute: true,
    });
  }
  return out;
}

function readMargin(node: KicadNode): { x: number; y: number } {
  const m = child(node, "margins");
  if (!m) return { x: 0, y: 0 };
  return {
    x: Number(atomAt(m, 1)) || 0,
    y: Number(atomAt(m, 2)) || 0,
  };
}

/**
 * 解析单个 barcode 节点并追加填充岛。
 * `(hide yes)` 只隐藏 HRT，符号仍出图（0162 金标 F.Silk G36）。
 */
export function appendKicadBarcode(
  board: KicadBoard,
  node: KicadNode,
  ownerRef: string,
  place?: { xMm: number; yMm: number; angleDeg: number },
): void {
  const at = readAt(node);
  if (!at) return;
  const size = child(node, "size");
  const widthMm = size ? Number(atomAt(size, 1)) || 0 : 0;
  const heightMm = size ? Number(atomAt(size, 2)) || widthMm : 0;
  if (!(widthMm > 0) || !(heightMm > 0)) return;
  const textNode = child(node, "text");
  const text = textNode ? atomAt(textNode, 1) : "";
  if (!text) return;
  const layerNode = child(node, "layer");
  const layer = layerNode ? atomAt(layerNode, 1) : "F.SilkS";
  const typeNode = child(node, "type");
  const kind = (typeNode ? atomAt(typeNode, 1) : "qr").trim().toLowerCase();
  // 样例集 4 板均为 QR；其它 symbology 待与 Zint 同口径再补。
  if (kind && kind !== "qr" && kind !== "qrcode") return;
  const eccNode = child(node, "ecc_level");
  const eccTok = eccNode ? atomAt(eccNode, 1) : "L";
  const qr = encodeQrMatrix(text, eccTok);
  if (!qr) return;
  let cx = at.x;
  let cy = at.y;
  let angle = at.angle;
  if (place) {
    const rad = (place.angleDeg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    cx = place.xMm + at.x * c + at.y * s;
    cy = place.yMm - at.x * s + at.y * c;
    angle = at.angle + place.angleDeg;
  }
  let polys = qrSymbolPolys(qr, cx, cy, widthMm, heightMm);
  if (readYes(node, "knockout")) {
    const margin = readMargin(node);
    polys = knockoutPolys(polys, margin.x, margin.y, widthMm, heightMm);
  }
  const mirrorX = isBackLayer(layer);
  for (const poly of polys) {
    const placed = transformPoly(poly, cx, cy, angle, mirrorX);
    placed.layer = layer;
    placed.ownerRef = ownerRef;
    placed.absolute = true;
    board.polys.push(placed);
  }
}

/** 扫描节点下全部 `(barcode …)`。 */
export function appendKicadBarcodes(
  board: KicadBoard,
  parent: KicadNode,
  ownerRef: string,
  place?: { xMm: number; yMm: number; angleDeg: number },
): void {
  for (const node of children(parent, "barcode")) {
    appendKicadBarcode(board, node, ownerRef, place);
  }
}
