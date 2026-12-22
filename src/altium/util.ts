/** Binary / property helpers (mirrors AltiumPcbScan.cpp utilities). */

export type PropMap = Map<string, string>;

const LEN_RE = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-zA-Z]*)\s*$/;

/** mil/AU→mm 浮点噪声处理：
 *  - 距 1e-4 格点 ≤1.5e-5：收成 1e-4（68.699987→68.7，抑 AD001 描边 1px）
 *  - 否则保留 1e-5（60.44495 不丢半 ulp；−sheet+format5 后 AD003 竖线 35.045） */
function snapGerberMm(mm: number): number {
  const r4 = Math.round(mm * 1e4) / 1e4;
  if (Math.abs(mm - r4) <= 1.5e-5) return r4;
  return Math.round(mm * 1e5) / 1e5;
}

/**
 * 将轴对齐 Fill 转成 Gerber X/Y 4.5 的矩形闪点尺寸。
 * 中心和宽高各舍入一次；斜转 Fill 仍按轮廓的角点坐标导入。
 */
export function altiumFillBounds(x1: number, y1: number, x2: number, y2: number, angleDeg: number) {
  if (angleDeg % 90 !== 0) {
    return { x1Mm: snapGerberMm(x1), y1Mm: snapGerberMm(y1), x2Mm: snapGerberMm(x2), y2Mm: snapGerberMm(y2) };
  }
  const roundCoordinate = (mm: number) => Math.sign(mm) * Math.round(Math.abs(mm) * 1e5) / 1e5;
  const cx = roundCoordinate((x1 + x2) / 2);
  const cy = roundCoordinate((y1 + y2) / 2);
  const halfWidth = roundCoordinate(x2 - x1) / 2;
  const halfHeight = roundCoordinate(y2 - y1) / 2;
  return { x1Mm: cx - halfWidth, y1Mm: cy - halfHeight, x2Mm: cx + halfWidth, y2Mm: cy + halfHeight };
}

/** X45 的每个刻度为 0.00001 mm，1 AU 等于 127/500 个刻度。正负半格均远离零。 */
export function altiumPlotMmFromAu(au: number): number {
  const ticks = Math.floor((Math.abs(au) * 127 + 250) / 500);
  return Math.sign(au) * ticks / 100000;
}

// Legacy HQPCBX snapshots predate plot-grid alignment. Keep the original
// coordinates for read-only identity matching without changing serialized pads.
const originalCenters = new WeakMap<object, { xMm: number; yMm: number }>();
export function originalPadCenter(pad: object) {
  return originalCenters.get(pad);
}

/** 盘心与原点均为原始 AU。只量化两者的差，再放回工程图纸坐标系。 */
export function alignAltiumPadCenters(
  pads: Array<{ xMm: number; yMm: number }>,
  origin: AltiumOriginQuant | null,
): void {
  if (!origin) return;
  for (const pad of pads) {
    if (!originalCenters.has(pad)) originalCenters.set(pad, { xMm: pad.xMm, yMm: pad.yMm });
    // 两种扫描器的盘心都经过 auToMmFlash，无损还原为整数 AU。
    const x = Math.round(pad.xMm * 10000 / 0.0254);
    const y = Math.round(pad.yMm * 10000 / 0.0254);
    pad.xMm = origin.xMm + altiumPlotMmFromAu(x - origin.xAu);
    pad.yMm = origin.yMm + altiumPlotMmFromAu(y - origin.yAu);
  }
}

export function auToMmRaw(au: number): number {
  return (au / 10000.0) * 0.0254;
}

/**
 * Pads6/Vias6 中心 / hole_offset：裸 AU→mm（不经 1e-4 snap）。
 * 1e-4 round 会把 167.924955→167.925 → Paste 大毛刺。
 * load 末再经 `quantizeFlashXyAltiumF32`（相对 sheet 的 f32 mil×0.0254）对齐金标 X45。
 */
export function auToMmFlash(au: number): number {
  return auToMmRaw(au);
}

/** 与 run_ad100_dual sheet snap（1e-4）一致。 */
export function snapSheetMm(mm: number): number {
  return Math.round(mm * 1e4) / 1e4;
}

export type FlashQuantMode = "squareDiv" | "rectMul";

/**
 * Pads flash 相对 sheet 的 float32 微调（scan 按外形门控）：
 * - `squareDiv`：`f32((f32(relAu)/10000)*0.0254)` 下溢 → 方焊盘 B Mask
 * - `rectMul`：`f32((relAu/10000)*0.0254)` → 矩形锡膏（174.52499 与 171.425 同组混用）
 */
export function quantizeFlashXyAltiumF32(
  xMm: number,
  yMm: number,
  sheetXMm: number,
  sheetYMm: number,
  mode: FlashQuantMode = "squareDiv",
): { xMm: number; yMm: number } {
  const f32 = Math.fround;
  const sx = snapSheetMm(sheetXMm);
  const sy = snapSheetMm(sheetYMm);
  const sheetAuX = Math.round((sx / 0.0254) * 10000);
  const sheetAuY = Math.round((sy / 0.0254) * 10000);
  const xAu = Math.round((xMm / 0.0254) * 10000);
  const yAu = Math.round((yMm / 0.0254) * 10000);
  const r5 = (v: number) => Number(v.toFixed(5));
  const t5 = (v: number) => Math.trunc(v * 1e5) / 1e5;
  // 门控未命中时必须退回**输入** mm：AU 往返 `rel64+sheet` 会把
  // 62.999996→62.999994…，−sheet 后 format5 从 37.6 掉成 37.59999（AD004 B Mask 1px）。
  const pick = (
    au: number,
    sheetAu: number,
    sheetMm: number,
    origMm: number,
  ): number => {
    const relAu = au - sheetAu;
    const rel64 = (relAu / 10000) * 0.0254;
    if (mode === "rectMul") {
      // 仅当 f32(rel×0.0254) 把 format5 从 round 拉到 trunc（金标 174.52499 /
      // 140.77499）；171.425 等同组 round 保持原坐标。
      const mul = f32((relAu / 10000) * 0.0254);
      if (r5(rel64) !== t5(rel64) && r5(mul) === t5(rel64)) {
        return mul + sheetMm;
      }
      return origMm;
    }
    const div = f32((f32(relAu) / f32(10000)) * f32(0.0254));
    return div < rel64 ? div + sheetMm : origMm;
  };
  return {
    xMm: pick(xAu, sheetAuX, sx, xMm),
    yMm: pick(yAu, sheetAuY, sy, yMm),
  };
}

/**
 * 过孔铜盘直径 AU→mm：金标光圈直接取 5 位小数（17.716mil→0.44999）。
 * 不经 `snapGerberMm` 的 1e-4 吸附（会收成 0.45，圆盘栅格化整圈差 ~0.005mm²/个，AD034 ~4mm²）。
 */
export function auToMmDia(au: number): number {
  return Math.round(auToMmRaw(au) * 1e5) / 1e5;
}

export function auToMm(au: number): number {
  return snapGerberMm(auToMmRaw(au));
}

/**
 * 铜走线 AU→mm：Altium Gerber 用 float32(mil×0.0254) 再写 5 位小数。
 * f64 会把 6038.022mil 收成 153.36576，金标为 153.36575（AD009 In3）。
 */
export function auToMmTrack(au: number): number {
  return snapGerberMm(Math.fround(auToMmRaw(au)));
}

/**
 * 铜走线坐标：先减 Board ORIGIN 再 snapGerberMm，对齐 Altium GerberX2「板坐标 − ORIGIN」。
 * 绝对 AU 直接 snap 会在 −sheet 后落到相邻 1e-5（AD020 B.Cu 1523.2304mil）。
 */
export function auToMmFromOrigin(au: number, originAu: number, originMm: number): number {
  return auToMmTrack(au - originAu) + originMm;
}

/** 长度属性 → Altium AU（1/10000 mil）。无法解析为 0。 */
export function parseLenAu(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  const m = LEN_RE.exec(t);
  if (!m) return 0;
  const v = Number.parseFloat(m[1]!);
  const u = (m[2] ?? "").toLowerCase();
  if (!u || u === "mm") return Math.round((v / 0.0254) * 10000);
  if (u === "mil" || u === "mils") return Math.round(v * 10000);
  if (u === "in" || u === "inch" || u === "inches") return Math.round(v * 1000 * 10000);
  if (u === "cm") return Math.round((v * 10) / 0.0254 * 10000);
  return Math.round(v * 10000);
}

export type AltiumOriginQuant = {
  xAu: number;
  yAu: number;
  xMm: number;
  yMm: number;
};

/** Board ORIGINX/Y 存在时给出 Gerber 相对原点量化参数。 */
export function altiumOriginQuant(
  boardProps: PropMap,
  sheetXMm: number,
  sheetYMm: number,
): AltiumOriginQuant | null {
  if (!boardProps.has("ORIGINX") || !boardProps.has("ORIGINY")) return null;
  return {
    xAu: parseLenAu(boardProps.get("ORIGINX") ?? ""),
    yAu: parseLenAu(boardProps.get("ORIGINY") ?? ""),
    xMm: sheetXMm,
    yMm: sheetYMm,
  };
}

export function auToMmFromDouble(au: number): number {
  return snapGerberMm(auToMmRaw(au));
}

/**
 * Altium Gerber half-to-even 0.001 mil（仅 AU≡5 mod 10）。
 * 全量套到铺铜会毁掉短弦/圆角上的半 mil 顶点（AD003 F.Cu）；只对长轴对齐边用。
 */
export function altiumAuBankersMil001(au: number): number {
  if (!Number.isFinite(au)) return au;
  const nearest = Math.round(au);
  if (Math.abs(au - nearest) >= 1e-6 || Math.abs(nearest % 10) !== 5) return au;
  const milThou = nearest / 10;
  const flo = Math.floor(milThou);
  const frac = milThou - flo;
  let rounded: number;
  if (frac < 0.5) rounded = flo;
  else if (frac > 0.5) rounded = flo + 1;
  else rounded = flo % 2 === 0 ? flo : flo + 1;
  return rounded * 10;
}

export function altiumAuToMmPour(au: number): number {
  return (altiumAuBankersMil001(au) / 10000.0) * 0.0254;
}

export function rd16(buf: Buffer, off: number): number {
  return buf.readUInt16LE(off);
}

export function rd32(buf: Buffer, off: number): number {
  return buf.readUInt32LE(off);
}

export function rdI32(buf: Buffer, off: number): number {
  return buf.readInt32LE(off);
}

export function rd64(buf: Buffer, off: number): bigint {
  return buf.readBigUInt64LE(off);
}

export function rdF64(buf: Buffer, off: number): number {
  return buf.readDoubleLE(off);
}

export function parseProps(text: string): PropMap {
  const out: PropMap = new Map();
  for (const part of text.split("|")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toUpperCase();
    out.set(key, part.slice(eq + 1).trim());
  }
  return out;
}

export function propGet(props: PropMap, key: string, fallback = ""): string {
  const u = key.toUpperCase();
  if (props.has(u)) return props.get(u)!;
  for (const [k, v] of props) {
    if (k.toUpperCase() === u) return v;
  }
  return fallback;
}

export function propsToObject(props: PropMap): Record<string, string> {
  const o: Record<string, string> = {};
  for (const [k, v] of props) o[k] = v;
  return o;
}

export function objectToProps(o: Record<string, string>): PropMap {
  const m: PropMap = new Map();
  for (const [k, v] of Object.entries(o)) m.set(k.toUpperCase(), v);
  return m;
}

export function readPropRecords(data: Buffer): PropMap[] {
  const rows: PropMap[] = [];
  let pos = 0;
  while (pos + 4 <= data.length) {
    const len = rd32(data, pos);
    if (len === 0 || pos + 4 + len > data.length) break;
    let payload = data.subarray(pos + 4, pos + 4 + len);
    const z = payload.indexOf(0);
    if (z >= 0) payload = payload.subarray(0, z);
    rows.push(parseProps(payload.toString("latin1")));
    pos += 4 + len;
  }
  return rows;
}

export function parseLenMm(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  const m = LEN_RE.exec(t);
  if (!m) return 0;
  const v = Number.parseFloat(m[1]);
  const u = (m[2] ?? "").toLowerCase();
  if (!u || u === "mm") return snapGerberMm(v);
  if (u === "mil" || u === "mils") return snapGerberMm(v * 0.0254);
  if (u === "in" || u === "inch" || u === "inches") return snapGerberMm(v * 25.4);
  if (u === "cm") return snapGerberMm(v * 10);
  return snapGerberMm(v);
}

export function isTrue(text: string): boolean {
  return text.trim().toUpperCase() === "TRUE";
}

export function decodePackedName(raw: string): string {
  if (!raw.includes(",")) return raw;
  const bytes: number[] = [];
  for (const part of raw.split(",")) {
    const v = Number.parseInt(part.trim(), 10);
    if (!Number.isFinite(v) || v < 0 || v > 255) return raw;
    bytes.push(v);
  }
  return Buffer.from(bytes).toString("latin1");
}

export function utf16leString(buf: Buffer, byteOff: number, maxChars: number): string {
  let s = "";
  for (let i = 0; i < maxChars; i++) {
    const o = byteOff + i * 2;
    if (o + 2 > buf.length) break;
    const cu = buf.readUInt16LE(o);
    if (cu === 0) break;
    s += String.fromCharCode(cu);
  }
  return s;
}