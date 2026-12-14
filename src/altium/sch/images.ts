import { inflateSync } from "node:zlib";
import { PNG } from "pngjs";

const MAX_BYTES = 32 * 1024 * 1024;

/** Altium storage contains length-prefixed, zlib-compressed Windows bitmaps.
 * Preserve placement separately. Never open a path named by an input document. */
function asPng(bytes: Buffer): string | undefined {
  if (bytes.length < 32) return;
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    if (bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > MAX_BYTES / 4) return;
    return bytes.toString("base64");
  }
  if (bytes.length < 54 || bytes.toString("ascii", 0, 2) !== "BM") return;
  const offset = bytes.readUInt32LE(10);
  const header = bytes.readUInt32LE(14);
  const width = bytes.readInt32LE(18), height = Math.abs(bytes.readInt32LE(22));
  const depth = bytes.readUInt16LE(28);
  const stride = Math.ceil(width * depth / 32) * 4;
  if (header < 40 || width <= 0 || !height || width * height > MAX_BYTES / 4 ||
      bytes.readUInt32LE(30) !== 0 || ![1, 4, 8, 24, 32].includes(depth) ||
      offset < 14 + header || offset + stride * height > bytes.length) return;
  const bottomUp = bytes.readInt32LE(22) > 0;
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    const row = offset + (bottomUp ? height - y - 1 : y) * stride;
    for (let x = 0; x < width; x++) {
      let pos = row + Math.floor(x * depth / 8);
      if (depth <= 8) {
        const index = (bytes[pos] >> (8 - depth - x * depth % 8)) & ((1 << depth) - 1);
        pos = 14 + header + 4 * index;
        if (pos + 4 > offset) return;
      }
      const i = (y * width + x) * 4;
      png.data[i] = bytes[pos + 2];
      png.data[i + 1] = bytes[pos + 1];
      png.data[i + 2] = bytes[pos];
      png.data[i + 3] = 255; // BI_RGB has a reserved byte, not an alpha channel.
    }
  }
  return PNG.sync.write(png).toString("base64");
}

export function embeddedBitmaps(storage: Buffer) {
  const images = new Map<string, string>();
  let budget = MAX_BYTES * 2;
  for (let i = 0; i + 4 <= storage.length && budget > 0;) {
    const length = storage.readUInt32LE(i) & 0xffffff;
    const start = i + 4;
    i = start + length;
    if (i > storage.length || length < 6 || storage[start] !== 0xd0) continue;
    const end = start + 2 + storage[start + 1];
    if (end + 4 > i || storage.readUInt32LE(end) !== i - end - 4) continue;
    const name = storage.toString("latin1", start + 2, end).toLowerCase();
    try {
      const raw = inflateSync(storage.subarray(end + 4, i), { maxOutputLength: Math.min(MAX_BYTES, budget) });
      budget -= raw.length;
      const png = asPng(raw);
      if (png) images.set(name, png);
    } catch {
      // A broken image must not prevent the sheet from loading.
    }
  }
  return images;
}
