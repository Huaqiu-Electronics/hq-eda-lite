/** Binary / property helpers (mirrors AltiumPcbScan.cpp utilities). */

export type PropMap = Map<string, string>;

const LEN_RE = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-zA-Z]*)\s*$/;

/** mil/AU→mm 浮点噪声（如 68.699987 vs 68.7）在 −sheet + format5 后
 *  会让整条描边偏 1px（AD001 F Silk ~+25 mm²）。1e-5 仍留 68.69999；
 *  对齐到 1e-4 mm（仍远小于 2540DPI 像素 0.01mm）。 */
function snapGerberMm(mm: number): number {
  return Math.round(mm * 1e4) / 1e4;
}

export function auToMm(au: number): number {
  return snapGerberMm((au / 10000.0) * 0.0254);
}

export function auToMmFromDouble(au: number): number {
  return snapGerberMm((au / 10000.0) * 0.0254);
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