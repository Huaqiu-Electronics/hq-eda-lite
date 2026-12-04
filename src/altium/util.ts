/** Binary / property helpers (mirrors AltiumPcbScan.cpp utilities). */

export type PropMap = Map<string, string>;

const LEN_RE = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-zA-Z]*)\s*$/;

export function auToMm(au: number): number {
  return (au / 10000.0) * 0.0254;
}

export function auToMmFromDouble(au: number): number {
  return (au / 10000.0) * 0.0254;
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
  if (!u || u === "mm") return v;
  if (u === "mil" || u === "mils") return v * 0.0254;
  if (u === "in" || u === "inch" || u === "inches") return v * 25.4;
  if (u === "cm") return v * 10;
  return v;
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