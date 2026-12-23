import { i32, u32 } from "./buf.js";
import { readFilmShapes16 } from "./filmShapes16.js";
import { kSubDesignOut } from "./scanLimits.js";
import type { AllegroBoard, AllegroGfx } from "./types.js";

type Index = Map<number, number>;
export type OutlineFilm16 = {
  copperLayer?: number;
  use: "etch" | "dimension" | "placement" | "assembly" | "outline" | "silk" | "soldermask" | "pastemask";
  onBottom: boolean;
  widthMm: number;
  process?: boolean;
  placementAll?: boolean;
  boardLayers?: ReadonlySet<number>;
};

/** DRAWING FORMAT 图签与工艺图元各有独立的层号。只按完整成员集合映射用途。 */
export function processFilm16(codes: ReadonlySet<number>, names: readonly string[] | undefined, formats: readonly string[] | undefined, copperCount: number):
    Omit<OutlineFilm16,"widthMm"> | undefined {
  if (!codes.has(0xfd01)) return;
  const labels = [...codes].filter(c => (c & 255) === 4);
  if (!labels.length || !labels.every(c => (c >>> 8) >= 0xf9 || formats?.[c >>> 8])) return;
  // PIN 与 BOARD 必须指向同一面。PACKAGE 和 VIA 是独立成员，图签名不决定用途。
  for (const onBottom of [false,true]) {
    const shift = onBottom ? 0x100 : 0;
    if (!codes.has(0xfd0c-shift) || !codes.has(0xee01-shift)) continue;
    const allowed = new Set([0xfd01,0xfd0c-shift,0xfd12-shift,0xf409-shift,0xee01-shift,...labels]);
    // 只允许在本板 BOARD 子类表中有定义的附加绘图。
    if ([...codes].every(c => allowed.has(c) || ((c & 255) === 1 && names?.[c >>> 8])))
      return { use:"soldermask", onBottom };
  }
  if (!labels.some(c => formats?.[c >>> 8] === "FILM_LABEL_OUTLINE")) return;
  // FAB 的钻孔图和图例都须为制片成员。保留图框、制造和 BOARD 子类。
  if (codes.has(0xf707) && codes.has(0xf807) && labels.some(c => formats?.[c >>> 8] === "FAB") &&
      [...codes].every(c => [1,4,7].includes(c & 255))) return { use:"dimension", onBottom:false };
  const content = [...codes].filter(c => c !== 0xfd01 && (c & 255) !== 4);
  // 用户自定义的 BOARD 层按原表名称参与匹配，不能把某块板的下标当作固定子类。
  const board = (name: string) => content.find(c => (c & 255) === 1 && names?.[c >>> 8] === name);
  const matches = (...required: (number | undefined)[]) => content.length === required.length &&
    required.every(c => c !== undefined && content.includes(c));
  // 铜片中的 DRAWING FORMAT 是附加绘图，不能替代原有走线、铺铜和板框。
  for (let layer=0; layer<copperCount; layer++) {
    if (matches(layer*256+6,layer*256+12,layer*256+18))
      return { use:"etch", onBottom:false, copperLayer:layer };
  }
  for (const onBottom of [false,true]) {
    const side = onBottom ? "BOTTOM" : "TOP";
    const n = Number(onBottom);
    if (matches(0xfb0c-n*256,0xed09-n*256)) return { use:"pastemask", onBottom };
    if (matches(0xfd0d-n*256,0xfd09-n*256,board("ASSEMBLY_"+side)) ||
        matches(0xfd0d-n*256,0xfd09-n*256,0xfd02-n*256)) return { use:"assembly", onBottom };
    if (matches(0xfb0d-n*256,0xf709-n*256,0xf101-n*256) ||
        matches(0xfb0d-n*256,0xf709-n*256,0xf101-n*256,0xfb02-n*256) ||
        matches(0xfb0d-n*256,0xf709-n*256,0xf101-n*256,0xfb02-n*256,0x0007)) return { use:"silk", onBottom };
  }
  // PIN 物理层从零编号，底层取原叠层的最后一层。
  const bottomPin = (copperCount - 1) * 256 + 0x0c;
  if (matches(board("PLACEMENT_TOP"),0xfd0a,0x000c,0xfd09,0xfb09,0xf709))
    return { use:"placement", onBottom:false };
  if (matches(board("PLACEMENT_BOTTOM"),0xfd0a,bottomPin,0xfa09,0xf609))
    return { use:"placement", onBottom:true };
  if (matches(board("PLACEMENT_ALL"),0xfd0a,bottomPin,0x000c,0xfb09,0xfa09,0xf709,0xf609))
    return { use:"placement", onBottom:false, placementAll:true };
}

/** Follow a single typed list. Ambiguous, cyclic or truncated input cannot prove membership. */
export function chain(data: Buffer, table: Index, root: number, first: number, next = 8): number[] {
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
export function silkFilm16(data: Buffer, start: number, board: Pick<AllegroBoard, "comps" | "units" | "copperCount" | "plotNegByLayer" | "filmOutlineByLayer"> & Partial<Pick<AllegroBoard, "boardSubNames" | "drawingSubNames">>,
                           widths: Map<string, number>) {
  const placed = new Set(board.comps.map(c => c.key).filter(Boolean));
  const outlines: AllegroGfx[] = [];
  const silkFaces = new Map<boolean, boolean>();
  const outlineFilms: OutlineFilm16[] = [];
  let placementFilm: OutlineFilm16 | undefined;
  const processFilms = new Map<string, OutlineFilm16 | null>();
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
  // 原生铜片内嵌名称占 20 字节。只对已核验的记录布局读取零宽文字的笔宽。
  const layout = u32(data,0) & 0xffffff00;
  const penOffset = [0x130200,0x130c00,0x131000].includes(layout) ? 36 : layout === 0x131500 ? 24 : 0;
  const etchWidths = new Map<number,number>();
  for (const film of chain(data, films, u32(data,0xac), u32(data,0xb0))) {
    const group = u32(data,film+12), at = groups.get(group) ?? -1;
    if (at < 0 || u32(data,at+8) !== u32(data,film+4)) continue;
    const members = chain(data, layers, group, u32(data,at+12));
    const codes = new Set(members.map(i => u32(data,i) >>> 16));
    if (members.length !== codes.size) continue;
    // 同一物理层的 ETCH、PIN、VIA CLASS 三者必须齐全。混层片和重复声明不提供默认值。
    if (penOffset && film+penOffset+4 <= data.length) {
      const copper = [...codes].filter(c => [6,12,18].includes(c & 255));
      const layer = copper[0]! >>> 8;
      if (copper.length === 3 && layer < board.copperCount && copper.every(c => (c >>> 8) === layer)) {
        etchWidths.set(layer,etchWidths.has(layer) ? -1 : i32(data,film+penOffset));
      }
    }
    const target = processFilm16(codes,board.boardSubNames, board.drawingSubNames, board.copperCount);
    if (target) {
      const id = [target.use, target.onBottom, target.placementAll, target.copperLayer].join("/");
      // 内嵌名称布局的工艺笔宽在 +36，字符串键布局在 +24。
      const offset = target.use === "soldermask" ? penOffset : widthOffset;
      if (!offset || film+offset+4 > data.length) continue;
      const raw = i32(data,film+offset);
      const boardLayers = target.use === "etch" ? new Set([...codes].filter(c => (c & 255) === 4)) : codes;
      processFilms.set(id, raw < 0 || processFilms.has(id) ? null :
        { ...target, process: true, boardLayers, widthMm: board.units.rawToMm(raw) });
      continue;
    }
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
  // 与其余胶片选项一致，widths 用板单位，转为毫米只在生成文字时进行。
  for (const [layer,raw] of etchWidths) {
    if (raw >= 0) widths.set(`ETCH/${layer}`,raw / board.units.unitsDiv);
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
  // 无图签的普通片与带图签的工艺片指向同一面时，不能任选其一清除 VIA。
  for (const film of selected.values()) {
    if (film.use === "soldermask") processFilms.delete([film.use,film.onBottom,undefined,undefined].join("/"));
  }
  return { placed, outlines, silkFaces, outlineFilms, drawingFilms, placementFilm, processFilms };
}
