/** Read Allegro BRD color palette (COLOR_1..192) and map layers to RGB. */

export type Rgba = [number, number, number, number];

export type AllegroPalette = {
  /** Palette index 1..192 → RGB (0..255). Index 0 unused (Skill background). */
  byIndex: Map<number, [number, number, number]>;
  /** Background slot RGB when present (named "Background" entry). */
  background: [number, number, number] | null;
};

/** Layer id → RGBA for layer_configuration / view push. */
export type AllegroLayerColors = {
  palette: AllegroPalette;
  /** Conductor layer index 0..copper-1 → RGBA. */
  conductors: Rgba[];
  byLayerId: Map<number, Rgba>;
  background: Rgba;
  rats: Rgba;
  notes: string[];
};

const kRec = 28;

function clampByte(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, Math.round(n)));
}

function rgba(r: number, g: number, b: number, a = 255): Rgba {
  return [clampByte(r), clampByte(g), clampByte(b), clampByte(a)];
}

function readRgb(data: Buffer, recOff: number): [number, number, number] | null {
  if (recOff + 28 > data.length) return null;
  const r = data.readUInt16LE(recOff + 22);
  const g = data.readUInt16LE(recOff + 24);
  const b = data.readUInt16LE(recOff + 26);
  if (r > 255 || g > 255 || b > 255) return null;
  return [r, g, b];
}

function recName(data: Buffer, recOff: number): string {
  const raw = data.subarray(recOff, recOff + 12);
  const z = raw.indexOf(0);
  return raw.subarray(0, z < 0 ? 12 : z).toString("latin1");
}

/**
 * Parse the embedded 192-color palette starting at the Background record.
 *
 * Records are 28 bytes: name[12] + id:u32 + id:u32 + flag:u16 + R:u16 + G:u16 + B:u16.
 * Skill color index = id−1 (id=1 → Background/index0; id=2 → index1). Some boards
 * name early slots White/LtBlue/… instead of COLOR_n; id still keys the slot.
 */
export function readAllegroPalette(data: Buffer): AllegroPalette | null {
  const bgAt = data.indexOf(Buffer.from("Background\0"));
  if (bgAt < 0 || bgAt + kRec > data.length) return null;
  // Confirm color-object header: 192 @ +12 from the 0x21 that owns Background.
  const hdr = bgAt - 40;
  if (hdr < 0 || data[hdr] !== 0x21) {
    // Still try walking from Background when header shape differs.
  } else {
    const ncolors = data.readUInt32LE(hdr + 12);
    if (ncolors !== 192 && ncolors !== 0xc0) {
      /* keep walking; some builds leave other counts */
    }
  }

  const byIndex = new Map<number, [number, number, number]>();
  let background: [number, number, number] | null = null;
  for (let i = 0; i < 260; i++) {
    const off = bgAt + i * kRec;
    if (off + kRec > data.length) break;
    const name = recName(data, off);
    const id = data.readUInt32LE(off + 12);
    const flag = data.readUInt16LE(off + 20);
    const rgb = readRgb(data, off);
    if (!rgb || flag !== 1 || id < 1 || id > 250) break;
    if (i === 0 && name !== "Background") break;
    if (name === "Background" || id === 1) {
      background = rgb;
      continue;
    }
    const index = id - 1; // Skill: 0=background, 1..192 assignable
    if (index < 1 || index > 192) continue;
    byIndex.set(index, rgb);
    if (byIndex.size >= 192) break;
  }
  if (byIndex.size < 24) return null;
  return { byIndex, background };
}

function paletteRgb(
  palette: AllegroPalette,
  index: number,
  fallback: [number, number, number],
): [number, number, number] {
  return palette.byIndex.get(index) ?? fallback;
}

/** Hue buckets for matching Allegro etch defaults inside the board palette. */
function isYellow(rgb: [number, number, number]): boolean {
  const [r, g, b] = rgb;
  return r >= 180 && g >= 160 && b <= 80 && Math.abs(r - g) <= 80;
}

function isMagenta(rgb: [number, number, number]): boolean {
  const [r, g, b] = rgb;
  return r >= 160 && b >= 160 && g <= 80;
}

function isBlue(rgb: [number, number, number]): boolean {
  const [r, g, b] = rgb;
  return b >= 160 && b >= r + 40 && b >= g + 40;
}

function isGreen(rgb: [number, number, number]): boolean {
  const [r, g, b] = rgb;
  return g >= 140 && g >= r + 30 && g >= b + 30;
}

/**
 * Collect ~256-slot solid color runs from the (flag,color) visibility table.
 * Empirically: u16 pairs (flag∈{5,7}, paletteIndex) in long same-color streaks.
 */
function distinctiveColorIndices(data: Buffer, palette: AllegroPalette): number[] {
  const counts = new Map<number, number>();
  let at = 0;
  while (at + 4 <= data.length) {
    const flag = data.readUInt16LE(at);
    const color = data.readUInt16LE(at + 2);
    if ((flag !== 5 && flag !== 7) || color < 1 || color > 192 || !palette.byIndex.has(color)) {
      at += 2;
      continue;
    }
    let j = at;
    let n = 0;
    while (j + 4 <= data.length) {
      const f = data.readUInt16LE(j);
      const c = data.readUInt16LE(j + 2);
      if ((f !== 5 && f !== 7) || c !== color) break;
      n++;
      j += 4;
    }
    if (n >= 240 && n <= 260) {
      counts.set(color, (counts.get(color) ?? 0) + n);
    }
    at = j > at ? j : at + 2;
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return [];
  const filler = ranked[0]![0];
  const out: number[] = [];
  for (const [color] of ranked) {
    if (color === filler && ranked.length > 1) continue;
    out.push(color);
  }
  return out;
}

function pickIndex(
  palette: AllegroPalette,
  candidates: number[],
  pred: (rgb: [number, number, number]) => boolean,
  fallback: number,
): number {
  for (const c of candidates) {
    const rgb = palette.byIndex.get(c);
    if (rgb && pred(rgb)) return c;
  }
  // Prefer fallback only when its RGB actually matches the requested hue.
  const fb = palette.byIndex.get(fallback);
  if (fb && pred(fb)) return fallback;
  // Otherwise scan the whole board palette for a matching swatch.
  for (const [idx, rgb] of palette.byIndex) {
    if (pred(rgb)) return idx;
  }
  // Last resort: use fallback index even if hue drifted (keeps import deterministic).
  return fallback;
}

/**
 * Build layer RGBA from BRD palette (+ optional assignment runs).
 * Copper TOP/BOTTOM resolve through the board palette (not hardcoded RGB).
 */
export function buildAllegroLayerColors(
  data: Buffer,
  copperCount: number,
): AllegroLayerColors | null {
  const palette = readAllegroPalette(data);
  if (!palette) return null;
  const notes: string[] = [];
  const copper = Math.max(2, copperCount);
  const distinctive = distinctiveColorIndices(data, palette);
  if (distinctive.length) {
    notes.push("allegro color runs: " + distinctive.join(","));
  }

  const topIdx = pickIndex(palette, distinctive, isYellow, 16);
  const botIdx = pickIndex(
    palette,
    distinctive.filter((c) => c !== topIdx),
    isMagenta,
    30,
  );
  const innerPool = distinctive.filter((c) => c !== topIdx && c !== botIdx);
  // Common Allegro inner defaults when runs are sparse.
  for (const fb of [48, 54, 27, 35, 24, 32, 8]) {
    if (!innerPool.includes(fb) && palette.byIndex.has(fb)) innerPool.push(fb);
  }

  const conductors: Rgba[] = [];
  for (let i = 0; i < copper; i++) {
    let idx: number;
    if (i <= 0) idx = topIdx;
    else if (i >= copper - 1) idx = botIdx;
    else idx = innerPool[(i - 1) % Math.max(1, innerPool.length)] ?? 48;
    const [r, g, b] = paletteRgb(palette, idx, i <= 0 ? [255, 255, 0] : [255, 0, 255]);
    conductors.push(rgba(r, g, b, 255));
  }
  notes.push(`allegro etch palette idx top=${topIdx} bottom=${botIdx}`);

  const silkTop = paletteRgb(palette, pickIndex(palette, distinctive, (c) => c[0] >= 230 && c[1] >= 230 && c[2] >= 230, 192), [255, 255, 255]);
  const silkBot = paletteRgb(palette, 81, [192, 192, 192]);
  const maskIdx = pickIndex(palette, distinctive, isGreen, 24);
  const mask = paletteRgb(palette, maskIdx, [0, 180, 0]);
  const paste = paletteRgb(palette, 17, [160, 160, 160]);
  const outline = paletteRgb(palette, 17, [200, 200, 200]);
  const via = paletteRgb(palette, 192, [220, 220, 220]);
  const dim = paletteRgb(palette, 64, [220, 80, 255]);
  const bgRgb = palette.byIndex.get(1) ?? palette.background ?? [0, 0, 0];

  const byLayerId = new Map<number, Rgba>();
  for (let i = 0; i < copper; i++) byLayerId.set(i, conductors[i]!);
  byLayerId.set(1000, rgba(mask[0], mask[1], mask[2], 160));
  byLayerId.set(1001, rgba(mask[0], Math.max(0, mask[1] - 40), mask[2], 160));
  byLayerId.set(1002, rgba(paste[0], paste[1], paste[2], 220));
  byLayerId.set(1003, rgba(Math.max(0, paste[0] - 40), Math.max(0, paste[1] - 40), Math.max(0, paste[2] - 40), 220));
  byLayerId.set(1004, rgba(silkTop[0], silkTop[1], silkTop[2], 255));
  byLayerId.set(1005, rgba(silkBot[0], silkBot[1], silkBot[2], 255));
  byLayerId.set(3000, rgba(outline[0], outline[1], outline[2], 255));
  byLayerId.set(3001, rgba(via[0], via[1], via[2], 255));
  byLayerId.set(6000, rgba(dim[0], dim[1], dim[2], 255));
  byLayerId.set(6001, rgba(Math.max(0, dim[0] - 40), Math.max(0, dim[1] - 20), Math.max(0, dim[2] - 55), 255));
  byLayerId.set(2002, rgba(186, 176, 138, 255));
  byLayerId.set(2003, rgba(160, 140, 120, 255));
  byLayerId.set(2004, rgba(90, 140, 200, 255));
  byLayerId.set(2005, rgba(70, 110, 170, 255));
  byLayerId.set(2006, rgba(110, 160, 210, 255));

  return {
    palette,
    conductors,
    byLayerId,
    background: rgba(bgRgb[0], bgRgb[1], bgRgb[2], 255),
    rats: rgba(255, 255, 128, 191),
    notes,
  };
}

/** Rewrite layer_configuration r/g/b/a from Allegro BRD colors. */
export function applyAllegroColorsToEdit(
  edit: { rows(name: string): Array<Record<string, string>> },
  colors: AllegroLayerColors,
): number {
  let n = 0;
  for (const row of edit.rows("layer_configuration")) {
    const id = Number(row.id);
    if (!Number.isFinite(id)) continue;
    const rgba = colors.byLayerId.get(id);
    if (!rgba) continue;
    row.r = String(rgba[0]);
    row.g = String(rgba[1]);
    row.b = String(rgba[2]);
    row.a = String(rgba[3]);
    n++;
  }
  return n;
}
