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
  // 先相加还原两倍的 AU 中心，整除时保留低端。宽高独立量化。
  const mid = (a: number, b: number) => Math.floor(Math.round((a + b) * 10000 / 0.0254) / 2);
  const centerAu = { x: mid(x1, x2), y: mid(y1, y2) };
  return { centerAu, x1Mm: cx - halfWidth, y1Mm: cy - halfHeight, x2Mm: cx + halfWidth, y2Mm: cy + halfHeight };
}

/** 英制 2.5 矩形闪点与焊盘使用同一张图纸的相对坐标。只平移，不重算光圈。 */
export function alignAltiumFillCenters(
  fills: import("./types.js").AltiumFill[], origin: AltiumOriginQuant | null,
): void {
  if (origin?.gridNm !== 254) return;
  for (const fill of fills) {
    if (!fill.centerAu || fill.keepout) continue;
    const x = auToMmFromOrigin(fill.centerAu.x, origin.xAu, origin.xMm, origin.gridNm);
    const y = auToMmFromOrigin(fill.centerAu.y, origin.yAu, origin.yMm, origin.gridNm);
    const dx = x - (fill.x1Mm + fill.x2Mm) / 2;
    const dy = y - (fill.y1Mm + fill.y2Mm) / 2;
    fill.x1Mm += dx;
    fill.x2Mm += dx;
    fill.y1Mm += dy;
    fill.y2Mm += dy;
    delete fill.centerAu;
  }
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
    // 光圈尺寸独立于闪点坐标，不能随盘心一起量化。
    pad.xMm = origin.xMm + auToMmTrack(x - origin.xAu, origin.gridNm);
    pad.yMm = origin.yMm + auToMmTrack(y - origin.yAu, origin.gridNm);
  }
}

export function auToMmRaw(au: number): number {
  return (au / 10000.0) * 0.0254;
}

/** 先保留中心的原始 AU 精度，读取图纸原点后再统一定位。 */
export function auToMmFlash(au: number): number {
  return auToMmRaw(au);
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

/** 成面点先求相对 X45 坐标，再按单精度绘图坐标输出五位小数。 */
export function auToMmRegion(au: number): number {
  return roundPlotMm(altiumPlotMmFromAu(au));
}

/** 走线端点和闪点按同一制片单位投影，区域轮廓仍按定点换算。 */
export function auToMmTrack(au: number, gridNm = 0): number {
  // 相对英制 2.5 的中间坐标以微英寸表示。1 微英寸为 10 AU。
  if (gridNm === 254) {
    // 先将双精度 mil 写成三位小数。半微英寸处不能先乘 1000，
    // 否则浮点尾数会消失，所有中点都会被推往同一侧。
    const a = Math.abs(au);
    const mil = a % 10 === 5 ? Number((a / 10000).toFixed(3)) : Math.round(a / 10) / 1000;
    const inch = Math.fround(mil / 1000);
    return Math.sign(au) * Math.round(inch * 1e5) * 0.000254;
  }
  // 非半格时两者一致。半格直接转十进制，避免乘 1e5 二次舍入。
  if (Math.abs(au) % 500 !== 250) return auToMmRegion(au);
  return roundPlotMm(Number((au * 0.0254 / 10000).toFixed(5)));
}

function roundPlotMm(mm: number): number {
  const plotted = Math.fround(mm);
  return Math.sign(plotted) * Math.round(Math.abs(plotted) * 100000) / 100000;
}

/** 图纸原点仅在相对坐标完成换算后加回。 */
export function auToMmFromOrigin(au: number, originAu: number, originMm: number, gridNm = 0): number {
  return auToMmTrack(au - originAu, gridNm) + originMm;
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
  gridNm?: number;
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
  gridNm = 0,
): AltiumOriginQuant | null {
  if (!boardProps.has("ORIGINX") || !boardProps.has("ORIGINY")) return null;
  return {
    ...(gridNm ? { gridNm } : {}),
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