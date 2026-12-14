/**
 * Altium Designer `.SchDoc` (OLE CFB binary + ASCII) and `.PrjPcb` low-level decoders.
 * Reuses `AltiumCfb` from `../cfb.js`.
 */
import fs from "node:fs";
import path from "node:path";
import { AltiumCfb, isOleCompoundFile } from "../cfb.js";
import type { AltiumSchRecord } from "./types.js";

const ASCII_SCH_PREFIX = "|HEADER=Protel for Windows - Schematic Capture Ascii File";

function decodeWin1252Byte(b: number): string {
  // Windows-1252 C1 range (0x80..0x9F) common glyphs; other bytes match Latin-1.
  const table: Record<number, string> = {
    0x80: "\u20AC",
    0x82: "\u201A",
    0x83: "\u0192",
    0x84: "\u201E",
    0x85: "\u2026",
    0x86: "\u2020",
    0x87: "\u2021",
    0x88: "\u02C6",
    0x89: "\u2030",
    0x8A: "\u0160",
    0x8B: "\u2039",
    0x8C: "\u0152",
    0x8E: "\u017D",
    0x91: "\u2018",
    0x92: "\u2019",
    0x93: "\u201C",
    0x94: "\u201D",
    0x95: "\u2022",
    0x96: "\u2013",
    0x97: "\u2014",
    0x98: "\u02DC",
    0x99: "\u2122",
    0x9A: "\u0161",
    0x9B: "\u203A",
    0x9C: "\u0153",
    0x9E: "\u017E",
    0x9F: "\u0178",
  };
  return table[b] ?? String.fromCharCode(b);
}

function decodeFallbackBytes(buf: Buffer): string {
  let out = "";
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    if (b >= 0x80 && b <= 0x9f) out += decodeWin1252Byte(b);
    else out += String.fromCharCode(b);
  }
  return out;
}

/**
 * Parse one Altium `|KEY=VALUE|...` record from raw bytes.
 * Handles `%UTF8%KEY=VALUE` overrides properly by decoding `%UTF8%` values as UTF-8
 * and preserving them over the legacy single-byte `KEY` fallback.
 */
export function parsePipeRecord(raw: Buffer): AltiumSchRecord {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === 0) end--;
  const slice = raw.subarray(0, end);

  const map: AltiumSchRecord = new Map();
  const utf8Keys = new Set<string>();

  let start = 0;
  while (start <= slice.length) {
    let sep = slice.indexOf(0x7c, start); // '|'
    if (sep === -1) sep = slice.length;
    if (sep > start) {
      const seg = slice.subarray(start, sep);
      const eq = seg.indexOf(0x3d); // '='
      if (eq > 0) {
        const rawKey = seg.subarray(0, eq).toString("latin1").trim().toUpperCase();
        const valBuf = seg.subarray(eq + 1);
        if (rawKey.startsWith("%UTF8%")) {
          const baseKey = rawKey.slice(6);
          if (baseKey) {
            map.set(baseKey, valBuf.toString("utf8"));
            utf8Keys.add(baseKey);
          }
        } else if (rawKey && !utf8Keys.has(rawKey)) {
          map.set(rawKey, decodeFallbackBytes(valBuf));
        }
      }
    }
    start = sep + 1;
  }
  return map;
}

/**
 * Parse a `|KEY=VALUE|...` line from an ASCII `.SchDoc`.
 */
export function parsePipeLine(line: string): AltiumSchRecord {
  const map: AltiumSchRecord = new Map();
  const utf8Keys = new Set<string>();
  const parts = line.split("|");
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const rawKey = part.slice(0, eq).trim().toUpperCase();
    const val = part.slice(eq + 1);
    if (rawKey.startsWith("%UTF8%")) {
      const baseKey = rawKey.slice(6);
      if (baseKey) {
        map.set(baseKey, val);
        utf8Keys.add(baseKey);
      }
    } else if (rawKey && !utf8Keys.has(rawKey)) {
      map.set(rawKey, val);
    }
  }
  return map;
}

/**
 * Decode an Altium binary pin record (`flags === 1`, `payload[0] === 0x02`).
 * Used primarily in `.SchLib` and some `.SchDoc` exports.
 */
export function parseBinaryPinRecord(payload: Buffer): AltiumSchRecord {
  const map: AltiumSchRecord = new Map();
  if (payload.length < 18 || payload[0] !== 2) return map;
  map.set("RECORD", "2");

  const ownerPartId = payload.readInt16LE(2);
  const displayMode = payload[4]!;
  map.set("OWNERPARTID", String(ownerPartId));
  map.set("OWNERPARTDISPLAYMODE", String(displayMode));

  let off = 9;
  const readPascal = (): string => {
    if (off >= payload.length) return "";
    const n = payload[off]!;
    off += 1;
    const take = Math.min(n, payload.length - off);
    const s = decodeFallbackBytes(payload.subarray(off, off + take));
    off += take;
    return s;
  };

  const desc = readPascal();
  if (desc) map.set("DESCRIPTION", desc);
  if (off + 13 > payload.length) return map;

  const formalType = payload[off]!;
  const electrical = payload[off + 1]!;
  const conglomerate = payload[off + 2]!;
  const pinLength = payload.readInt16LE(off + 3);
  const locX = payload.readInt16LE(off + 5);
  const locY = payload.readInt16LE(off + 7);
  const color = payload.readUInt32LE(off + 9);
  off += 13;

  const name = readPascal();
  const designator = readPascal();

  map.set("FORMALTYPE", String(formalType));
  map.set("ELECTRICAL", String(electrical));
  map.set("PINCONGLOMERATE", String(conglomerate));
  map.set("PINLENGTH", String(pinLength));
  map.set("LOCATION.X", String(locX));
  map.set("LOCATION.Y", String(locY));
  map.set("COLOR", String(color));
  if (name) map.set("NAME", name);
  if (designator) map.set("DESIGNATOR", designator);
  return map;
}

/**
 * Decode length-prefixed records from an Altium schematic binary CFB stream
 * (`FileHeader` or `Additional`).
 * The initial `|HEADER=...|WEIGHT=...|` record is skipped so that returned array
 * indices match Altium's 0-based `OWNERINDEX`.
 */
export function decodeBinarySchStream(buf: Buffer): AltiumSchRecord[] {
  const out: AltiumSchRecord[] = [];
  let off = 0;
  let skippedHeader = false;
  while (off + 4 <= buf.length) {
    const hdr = buf.readUInt32LE(off);
    off += 4;
    const len = hdr & 0x00ffffff;
    const flags = (hdr >>> 24) & 0xff;
    if (len === 0 || off + len > buf.length) break;
    const payload = buf.subarray(off, off + len);
    off += len;

    if (!skippedHeader) {
      skippedHeader = true;
      const rec = flags === 0 ? parsePipeRecord(payload) : new Map<string, string>();
      if (rec.has("HEADER") && !rec.has("RECORD")) {
        continue;
      }
      // File lacked a HEADER preamble; keep this record as index 0.
      out.push(flags === 0 ? rec : parseBinaryPinRecord(payload));
      continue;
    }

    if (flags === 0) {
      out.push(parsePipeRecord(payload));
    } else if (flags === 1 && payload.length > 0 && payload[0] === 2) {
      out.push(parseBinaryPinRecord(payload));
    } else {
      out.push(new Map());
    }
  }
  return out;
}

export function isAltiumAsciiSchDoc(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, "r");
    const head = Buffer.alloc(160);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
    const text = head.subarray(0, n).toString("utf8").replace(/^\uFEFF/, "").trimStart();
    return (
      text.startsWith(ASCII_SCH_PREFIX) ||
      (/^\|HEADER=Protel for Windows - Schematic Capture/i.test(text) && !isOleCompoundFile(filePath))
    );
  } catch {
    return false;
  }
}

export function isAltiumSchDoc(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  if (isAltiumAsciiSchDoc(filePath)) return true;
  if (!isOleCompoundFile(filePath)) return false;
  try {
    const cfb = new AltiumCfb();
    cfb.open(filePath);
    if (!cfb.isOpen()) return false;
    const fh = cfb.stream("FileHeader");
    if (fh.length < 12) return false;
    const hdr = fh.readUInt32LE(0);
    const len = hdr & 0x00ffffff;
    if (len <= 0 || 4 + len > fh.length) return false;
    const first = fh.subarray(4, 4 + len).toString("latin1");
    return /Schematic Capture/i.test(first) || /(?:^|\|)RECORD=31(?:\||$)/i.test(first);
  } catch {
    return false;
  }
}

export function isAltiumPrjPcb(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  if (path.extname(filePath).toLowerCase() !== ".prjpcb") return false;
  try {
    const head = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").slice(0, 2048);
    return /^\[Design\]\r?$/m.test(head) || /^DocumentPath=/m.test(head);
  } catch {
    return false;
  }
}

/**
 * Read `FileHeader` and `Additional` record lists from a binary or ASCII `.SchDoc`.
 */
export function readAltiumSchStreams(filePath: string): {
  fileHeader: AltiumSchRecord[];
  additional: AltiumSchRecord[];
  storage?: Buffer;
  storageStreams: string[];
} {
  if (isOleCompoundFile(filePath)) {
    const cfb = new AltiumCfb();
    cfb.open(filePath);
    if (!cfb.isOpen()) {
      throw new Error("failed to open Altium OLE container: " + filePath);
    }
    const fhBuf = cfb.stream("FileHeader");
    if (fhBuf.length === 0) {
      throw new Error("Altium .SchDoc missing FileHeader stream: " + filePath);
    }
    const addBuf = cfb.stream("Additional");
    return {
      fileHeader: decodeBinarySchStream(fhBuf),
      additional: addBuf.length > 0 ? decodeBinarySchStream(addBuf) : [],
      storage: cfb.stream("Storage"),
      storageStreams: cfb.streamNames(),
    };
  }

  if (isAltiumAsciiSchDoc(filePath)) {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const lines = raw.split(/\r?\n/);
    const fileHeader: AltiumSchRecord[] = [];
    let skippedHeader = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes("=")) continue;
      const rec = parsePipeLine(trimmed);
      if (!skippedHeader) {
        skippedHeader = true;
        if (rec.has("HEADER") && !rec.has("RECORD")) continue;
      }
      fileHeader.push(rec);
    }
    return { fileHeader, additional: [], storageStreams: [] };
  }

  throw new Error("not a valid Altium .SchDoc file (neither OLE CFB nor ASCII): " + filePath);
}

/**
 * Parse `[DocumentN]` sections from an Altium `.PrjPcb` file and return resolved
 * paths of `.SchDoc` documents that exist on disk (in declaration order).
 */
export function parsePrjPcbSchDocs(prjPcbPath: string): {
  singlePinNets?: boolean;
  schDocs: string[];
  missing: string[];
} {
  const abs = path.resolve(prjPcbPath);
  const dir = path.dirname(abs);
  const raw = fs.readFileSync(abs, "utf8").replace(/^\uFEFF/, "");
  const schDocs: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();

  let inDocSection = false;
  let inDesign = false;
  let singlePinNets: boolean | undefined;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inDesign = /^\[Design\]$/i.test(trimmed);
      inDocSection = /^\[Document\d+\]$/i.test(trimmed);
      continue;
    }
    if (inDesign && /^NetlistSinglePinNets\s*=\s*[01]$/i.test(trimmed))
      singlePinNets = trimmed.endsWith("1");
    if (!inDocSection) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    if (key !== "documentpath") continue;
    const relRaw = trimmed.slice(eq + 1).trim();
    if (!relRaw || !relRaw.toLowerCase().endsWith(".schdoc")) continue;
    const normRel = relRaw.replace(/\\/g, "/");
    const candidate = path.resolve(dir, normRel);
    const keyPath = candidate.toLowerCase();
    if (seen.has(keyPath)) continue;
    seen.add(keyPath);
    if (fs.existsSync(candidate)) {
      schDocs.push(candidate);
    } else {
      missing.push(relRaw);
    }
  }
  return { schDocs, missing, singlePinNets };
}
