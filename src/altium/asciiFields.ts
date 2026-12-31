/** ASCII 属性单位、网络引用和层号。无单位的长度使用 mil。 */
import { auToMm, auToMmDia, auToMmFlash, type PropMap } from "./util.js";

const LEN_RE =
  /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-zA-Z]*)\s*$/;

/** mil → 四舍五入 AU → `auToMm`（与二进制 Tracks6 对齐，抑 9.8425mil→0.2499995）。 */
function milToMmAu(mil: number): number {
  if (!Number.isFinite(mil) || mil === 0) return 0;
  return auToMm(Math.round(mil * 10000));
}

/** 焊盘/过孔中心：AU 后裸→mm，对齐二进制 `auToMmFlash`（勿 snapGerberMm）。 */
export function asciiLenMmFlash(text: string): number {
  return auToMmFlash(asciiLenAu(text));
}

/** ASCII 长度 → AU；无单位按 mil。 */
export function asciiLenAu(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  const m = LEN_RE.exec(t);
  if (!m) return 0;
  const v = Number.parseFloat(m[1]!);
  if (!Number.isFinite(v) || v === 0) return 0;
  const u = (m[2] ?? "").toLowerCase();
  if (!u) return Math.round(v * 10000);
  if (u === "mm") return Math.round((v / 0.0254) * 10000);
  if (u === "mil" || u === "mils") return Math.round(v * 10000);
  if (u === "in" || u === "inch" || u === "inches") return Math.round(v * 1000 * 10000);
  return Math.round(v * 10000);
}

/**
 * ASCII `REMOVEDPADS=SerializeLayerHash…,16777218=1,…`
 * → `unusedMidRemoved[copperIdx]`（copperIdx = layer−1；1=Top→0）。
 */
export function parseRemovedPadsUm(rem: string): boolean[] | undefined {
  if (!rem.includes("1677721") && !rem.includes("CustomLayerHash")) return undefined;
  const um = new Array<boolean>(32).fill(false);
  let any = false;
  for (const m of rem.matchAll(/(\d{5,})=1/g)) {
    const id = Number.parseInt(m[1]!, 10);
    const layer = id >= 0x01000000 ? id - 0x01000000 : id;
    // 信号组末端是 Bottom，电源层的键属于另一个组。
    const copperIdx = id === 0x0100ffff ? 31 : layer - 1;
    if (copperIdx >= 0 && copperIdx < um.length) {
      um[copperIdx] = true;
      any = true;
    }
  }
  return any ? um : undefined;
}

/** 过孔铜盘直径：AU 量化后按 5 位小数（不吸附 1e-4）。 */
export function asciiLenMmDia(text: string): number {
  return auToMmDia(asciiLenAu(text));
}

/** 无单位 → mil；显式 mm/mil/in。mil/裸数字经 AU 量化。 */
export function asciiLenMm(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  const m = LEN_RE.exec(t);
  if (!m) return 0;
  const v = Number.parseFloat(m[1]!);
  const u = (m[2] ?? "").toLowerCase();
  if (!u) return milToMmAu(v);
  if (u === "mm") return auToMm(Math.round((v / 0.0254) * 10000));
  if (u === "mil" || u === "mils") return milToMmAu(v);
  if (u === "in" || u === "inch" || u === "inches") return milToMmAu(v * 1000);
  return milToMmAu(v);
}

export function asciiBool(text: string): boolean {
  const t = text.trim().toUpperCase();
  return t === "TRUE" || t === "1" || t === "YES";
}

export function asciiNetName(netNames: string[], netToken: string): string {
  let t = netToken.trim();
  while (t.endsWith("\r") || t.endsWith("\n")) t = t.slice(0, -1);
  t = t.trim();
  if (!t || t.toLowerCase() === "none") return "";
  const idx = Number.parseInt(t, 10);
  if (!Number.isNaN(idx) && String(idx) === t) {
    if (idx < 0 || idx >= netNames.length) return "";
    return netNames[idx] ?? "";
  }
  return t;
}

export function asciiSaveIndex(props: PropMap, fallback: number): number {
  const raw = (props.get("INDEXFORSAVE") ?? "").trim();
  if (!raw) return Math.max(0, fallback);
  const idx = Number.parseInt(raw, 10);
  if (!Number.isFinite(idx) || idx < 0) return Math.max(0, fallback);
  return idx;
}

export function asciiCopperNeed(
  fallback: number,
  maxMidIdx: number,
  hasBottom: boolean,
): number {
  let need = Math.max(2, fallback);
  if (maxMidIdx >= 0) {
    need = Math.max(need, maxMidIdx + 1 + (hasBottom ? 1 : 0));
  } else if (hasBottom) {
    need = Math.max(need, 2);
  }
  return need;
}

export function noteCopperLayer(
  altiumLayer: number,
  state: { maxMidIdx: number; hasBottom: boolean },
): void {
  if (altiumLayer === 1) {
    state.maxMidIdx = Math.max(state.maxMidIdx, 0);
    return;
  }
  if (altiumLayer === 32) {
    state.hasBottom = true;
    return;
  }
  if (altiumLayer >= 2 && altiumLayer <= 31) {
    state.maxMidIdx = Math.max(state.maxMidIdx, altiumLayer - 1);
  }
}
