import { i32, u32 } from "./buf.js";
import { readFilmShapes16 } from "./filmShapes16.js";
import { kSubDesignOut } from "./scanLimits.js";
import type { AllegroBoard, AllegroGfx } from "./types.js";

type Index = Map<number, number>;
export type OutlineFilm16 = {
  use: "placement" | "assembly" | "outline" | "silk" | "soldermask" | "pastemask";
  onBottom: boolean;
  widthMm: number;
  boardLayers?: ReadonlySet<number>;
};

/** Follow a single typed list. Ambiguous, cyclic or truncated input cannot prove membership. */
function chain(data: Buffer, table: Index, root: number, first: number, next = 8): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  if (!root) return [];
  for (let key = first; key !== root;) {
    const at = table.get(key) ?? -1;
    if (at < 0 || seen.has(key)) return [];
    seen.add(key);
    out.push(at);
    key = u32(data, at + next);
  }
  return out;
}

/** Native16 artwork uses a film list, a per-film layer list and separate placed symbol chains. */
export function silkFilm16(data: Buffer, start: number, board: Pick<AllegroBoard, "comps" | "units" | "copperCount" | "plotNegByLayer" | "filmOutlineByLayer">,
                           widths: Map<string, number>) {
  const placed = new Set(board.comps.map(c => c.key).filter(Boolean));
  const outlines: AllegroGfx[] = [];
  const silkFaces = new Map<boolean, boolean>();
  const outlineFilms: OutlineFilm16[] = [];
  let placementFilm: OutlineFilm16 | undefined;
  const drawingFilms = new Map<number, OutlineFilm16>();
  const inline = data.length >= 4 && (u32(data,0) & 0xffffff00) === 0x130200;
  const widthOffset = inline ? 36 : 24;
  if (data.length < 0xb4 || start < 0 || (u32(data,0) >>> 16) !== 0x13) return { placed, outlines, silkFaces, outlineFilms, drawingFilms };
  const defs: Index = new Map(), inst: Index = new Map(), films: Index = new Map();
  const groups: Index = new Map(), layers: Index = new Map();
  for (let i = start; i + 16 <= data.length; i += 4) {
    const type = u32(data, i) & 0xffff;
    const map = type === 0x38 && i + widthOffset + 4 <= data.length ? films
      : type === 0x39 ? groups : type === 0x3a ? layers
      : type === 0x2b && i + 40 <= data.length ? defs : type === 0x2d && i + 48 <= data.length ? inst : undefined;
    if (!map) continue;
    const id = u32(data, i+4);
    if (id) map.set(id, map.has(id) ? -1 : i);
  }
  // Symbols without a COMP record can still own printed artwork. Require both complete lists.
  for (const def of chain(data, defs, u32(data,0x84), u32(data,0x88), 32)) {
    for (const at of chain(data, inst, u32(data,def+4), u32(data,def+36))) {
      if (!u32(data,at+12)) placed.add(u32(data,at+4));
    }
  }
  // Match complete class/subclass sets, including the BOARD GEOMETRY/OUTLINE member.
  type Target = { use: "etch" | OutlineFilm16["use"]; onBottom: boolean; layerIndex: number };
  const selected = new Map<string, Target & { raw: number; codes: Set<number> }>();
  for (const film of chain(data, films, u32(data,0xac), u32(data,0xb0))) {
    const group = u32(data,film+12), at = groups.get(group) ?? -1;
    if (at < 0 || u32(data,at+8) !== u32(data,film+4)) continue;
    const members = chain(data, layers, group, u32(data,at+12));
    const codes = new Set(members.map(i => u32(data,i) >>> 16));
    if (members.length !== codes.size) continue;
    const withOutline = codes.has(0xfd01);
    function select(use: Target["use"], onBottom: boolean, layerIndex: number, ...required: number[]) {
      if (codes.size !== required.length + Number(withOutline) || !required.every(code => codes.has(code))) return;
      const id = [use, onBottom, layerIndex].join("/");
      selected.set(id, { use, onBottom, layerIndex, codes, raw: selected.has(id) ? -1 : i32(data,film+widthOffset) });
    }
    if (!withOutline) {
      // Separate positive silk and mask films without a board outline.
      select("silk", false, 0, 0xfb0d, 0xf709, 0xf101);
      select("silk", true, 0, 0xfa0d, 0xf609, 0xf001);
      select("soldermask", false, 0, 0xfd12, 0xfd0c, 0xf409, 0xee01);
      select("soldermask", true, 0, 0xfc12, 0xfc0c, 0xf309, 0xed01);
      select("soldermask", false, 0, 0xfd12, 0xfd0c, 0xee01);
      select("soldermask", true, 0, 0xfc12, 0xfc0c, 0xed01);
      select("soldermask", false, 0, 0xfd12, 0xfd0c, 0xf409, 0xfa05, 0xee01);
      select("soldermask", true, 0, 0xfc12, 0xfc0c, 0xf309, 0xf905, 0xed01);
      select("silk", false, 0, 0xfb11, 0xfb0d, 0xf709, 0xfb03, 0xfb02);
      select("silk", true, 0, 0xfa11, 0xfa0d, 0xf609, 0xfa03, 0xfa02);
      continue;
    }
    select("outline", false, 0);
    // Composite placement film: top PIN, route keepouts, both designators,
    // package drawing classes and board geometry, including OUTLINE.
    select("placement", false, 0, 0xfd0f, 0x000f, 0xfd0d, 0xfb0d, 0x000c, 0xfd09,
      0xfb09, 0xf709, 0xf209, 0xf901, 0xf101);
    select("assembly", false, 0, 0xfd0d, 0xfd09);
    select("assembly", true, 0, 0xfc0d, 0xfc09, 0xee01);
    select("silk", false, 0, 0xfb0d, 0xf709, 0xfb02, 0xf101);
    select("silk", true, 0, 0xfa0d, 0xf609, 0xfa02, 0xf001);
    // BOARD and PACKAGE silk may be plotted without the separate REFDES subclass.
    select("silk", false, 0, 0xf709, 0xf101);
    select("silk", true, 0, 0xf609, 0xf001);
    select("silk", false, 0, 0xfb0d, 0xf709, 0xf101);
    select("silk", true, 0, 0xfa0d, 0xf609, 0xf001);
    select("soldermask", false, 0, 0xfd12, 0xfd0c, 0xf409, 0xee01);
    select("soldermask", true, 0, 0xfc12, 0xfc0c, 0xf309, 0xed01);
    // PIN-only films and PIN + VIA films declare different sets of members.
    select("soldermask", false, 0, 0xfd0c, 0xf409, 0xee01);
    select("soldermask", true, 0, 0xfc0c, 0xf309, 0xed01);
    select("pastemask", false, 0, 0xfb0c, 0xed09);
    select("pastemask", true, 0, 0xfa0c, 0xec09);
    select("pastemask", false, 0, 0xfb12, 0xfb0c, 0xed09);
    select("pastemask", true, 0, 0xfa12, 0xfa0c, 0xec09);
    // ETCH, PIN and VIA CLASS must all name the same physical layer.
    for (let i = 0; i < board.copperCount; i++) {
      if (!board.plotNegByLayer[i]) select("etch", false, i, i*256+6, i*256+12, i*256+18);
    }
  }
  if (selected.size) {
    const shapes = readFilmShapes16(data, start, board.units).filter(p => p.layerIndex === kSubDesignOut);
    for (const {use, onBottom, layerIndex, raw, codes} of selected.values()) {
      if (raw < 0) continue;
      let widthMm = board.units.rawToMm(raw);
      if (use === "silk") {
        silkFaces.set(onBottom, codes.has(onBottom ? 0xfa0d : 0xfb0d));
        const name = onBottom ? "SILK_BOTTOM" : "SILK_TOP";
        if (!widths.has(name)) widths.set(name, raw / board.units.unitsDiv);
        widthMm = widths.get(name)! * board.units.unitToMm();
      }
      if (use !== "etch") {
        const target = { use, onBottom, widthMm };
        if (use === "placement") {
          placementFilm = { ...target, boardLayers: codes };
          continue;
        }
        if (use === "assembly") {
          // A BOARD mask subclass can be shared across multiple films.
          for (const code of codes) if ((code & 255) !== 1) drawingFilms.set(code, target);
        } else if (!codes.has(0xfd01) || (use === "silk" && inline)) {
          for (const code of codes) if (code !== 0xfd01) drawingFilms.set(code, target);
        }
        if (!codes.has(0xfd01)) continue;
        outlineFilms.push(use === "assembly" ? { ...target, boardLayers: codes } : target);
      }
      // A resolved outline replaces the shared legacy stroke, including explicit zero (no stroke).
      if (shapes.length && use === "etch") board.filmOutlineByLayer[layerIndex] = false;
      if (!(widthMm > 0)) continue;
      for (const shape of shapes) {
        // The final point carries the closing edge's arc data. Retain it exactly once.
        const pts = shape.pts.slice(1);
        outlines.push({ layerIndex, use, closed: true, filled: false, onBottom, widthMm, pts });
      }
    }
  }
  return { placed, outlines, silkFaces, outlineFilms, drawingFilms, placementFilm };
}
