import { isLayout15, isLayout25, isNative16Family, listShift } from "./layout25.js";
/** Decode ordered copper artwork directly from the board's FILM list. */
import { i32, u32 } from "./buf.js";
import type { AllegroBoard } from "./types.js";
import { chain } from "./silkFilm16.js";

export interface CopperFilm {
  name: string;
  negative: boolean;
  /** 静态胶片或板级动态设置要求抑制未连接内层盘。 */
  suppressUnused?: boolean;
  /** 组装层叠时用 2 区分动态连通和逐片静态抑制。 */
  suppressDynamic?: boolean;
  /** Native16 负片组中以数据库单位记录的矩形外扩量。 */
  rectOversize?: number;
  width: number;
  etchAfterPads: boolean;
  /** 仅在负片板框位于所有本层盘类之后时声明。 */
  outlineAfterPads?: boolean;
  outline: boolean;
  tooling: boolean;
  composite: boolean;
  /** 胶片声明了本层 PIN。缺省表示该片不闪元件盘。 */
  pin: boolean;
  /** 胶片声明了本层 VIA CLASS。缺省表示该片不闪过孔。 */
  via: boolean;
  /** 单层正片上按原生制片顺序展开的 VIA CLASS 槽，负数为上下阻焊。 */
  viaMembers?: number[];
  /** 独立铜片明确声明的 DRAWING FORMAT、BOARD、PACKAGE 和 PLATING_BAR 等附加成员。 */
  drawingFormats?: readonly number[];
}

/** 独立技术片必须由同一制片链声明。重名或重复的声明不合并。 */
export interface TechnicalFilms {
  pens: Map<string,number>;
  topSolderPad?: boolean;
}

/** 共用一条制片边界时，负片组须逐片给出一致的外扩量。 */
export function negativeRectOversize(films: readonly (CopperFilm | undefined)[]): number {
  const values = new Set(films.filter(f => f?.negative).map(f => f?.rectOversize));
  return values.size === 1 ? values.values().next().value ?? 0 : 0;
}

/** Only the typed header chain owns films. Subclasses are zero-based physical layer IDs. */
export function copperFilms(data: Buffer, start: number, names: ReadonlyMap<number,string>,
                            layers: readonly string[], technical?: TechnicalFilms,
                            etch?: readonly {name: string; flags: number}[],
                            plotted?: ReadonlyMap<string,boolean>): (CopperFilm | undefined)[] {
  // 默认技术片笔宽来自同一制片链，保留原始数据库单位。
  if (technical) technical.topSolderPad=false;
  const solder: boolean[]=[];
  const pending=new Map<string,number | undefined>();
  const choices: CopperFilm[][] = layers.map(() => []);
  const layout = u32(data,0) & 0xffffff00;
  const header = listShift(layout);
  const offset = isLayout15(layout) || [0x130200,0x130400,0x130c00,0x131000].includes(layout) ? 36 :
    [0x131500,0x140400].includes(layout) || isLayout25(layout) ? 24 : 0;
  if (!offset || data.length < header + 0xb4 || start < 0) return layers.map(() => undefined);
  // +0x190 是设计选项字。仅在已核实的头布局和原生 ETCH 层序下解释动态开关。
  // 16.6 的旧修订与 25.1 都不能按此规则展开内层。
  const magic = u32(data,0);
  const dynamic = (magic === 0x131504 || magic === 0x140400) &&
    start >= 0x194 && data.length >= 0x194 && (u32(data,0x190) & 0x4000) !== 0 &&
    etch?.length === layers.length && etch.every((e,i) => e.name === layers[i]);
  const films = new Map<number,number>(), groups = new Map<number,number>(), members = new Map<number,number>();
  for (let at=start; at+16<=data.length; at+=4) {
    const type = u32(data,at) & 0xffff;
    const table = type === 0x38 ? films : type === 0x39 ? groups : type === 0x3a ? members : undefined;
    if (!table) continue;
    const key = u32(data,at+4);
    if (key) table.set(key,table.has(key) ? -1 : at);
  }
  for (const at of chain(data,films,u32(data, header + 0xac),u32(data, header + 0xb0))) {
    if (at+offset+4 > data.length) continue;
    const group = u32(data,at+12), pos = groups.get(group) ?? -1;
    if (pos < 0 || u32(data,pos+8) !== u32(data,at+4)) continue;
    const entries=chain(data,members,group,u32(data,pos+12));
    const codes = entries.map(m => u32(data,m) >>> 16);
    if (new Set(codes).size !== codes.length) continue;
    const name = offset === 36 ? data.toString("latin1",at+16,at+36).split("\0")[0] : names.get(u32(data,at+16));
    if (technical) {
      // 独立负片只能含 PIN/TOP 和板级参考图元，禁止借用 ETCH 或 VIA 的参数。
      if (name?.trim().toUpperCase()==="TOP_SOLDERPAD")
        solder.push(!!(u32(data,at)&0x10000) && codes.includes(0x0c) &&
          codes.every(code=>code===0x0c || (code&255)===1));
      const top=codes.includes(0xf709) || codes.includes(0xf101);
      const bottom=codes.includes(0xf609) || codes.includes(0xf001);
      const outline=codes.includes(0xfd01) && codes.every(c=>c===0xfd01 || (c&255)===4);
      const target=top!==bottom ? (top?"SILK_TOP":"SILK_BOTTOM") : outline?"OUTLINE":undefined;
      if (target) pending.set(target,pending.has(target)?undefined:i32(data,at+offset));
    }
    // 铜片至少声明本层 ETCH。PIN 与 VIA CLASS 可以缺席，但不能指向其它层。
    // 17.2 FILMMASKBOTTOM 是工艺子类，不是第 249 个导体。独立铜层仍须唯一。
    // 16.6 和 17.2 的 FILMMASKBOTTOM 是工艺子类，同片 PIN/VIA 仍由物理层号唯一确定。
    const filmMask = (c:number) => (magic === 0x131503 || magic === 0x140400) && (c === 0xf80c || c === 0xf812);
    const physical = codes.filter(c => [6,12,18].includes(c & 255) && !filmMask(c));
    // 16.5 单一 ETCH 层可以合印多组 VIA CLASS。仅处理明确的正片、无 PIN、
    // 同一曝光阶段的过孔槽，跨层 ETCH 或未定义子类不能借此确定目标层。
    const etches = codes.filter(c => (c & 255) === 6);
    const viaClasses = codes.filter(c => (c & 255) === 18);
    const target = etches[0]! >>> 8;
    const expand = layout === 0x131000 && !(u32(data,at) & 0x10000) && etches.length === 1
      && viaClasses.length > 1 && viaClasses.includes(target*256+18)
      && codes.every(c => c === etches[0] || c === 0xfd01 || c === 0xfd0e || c === target*256+0x14 ||
        ((c & 255) === 18 && (c === 0xfd12 || c === 0xfc12 || (c >>> 8) < layers.length)))
      && codes.indexOf(viaClasses[viaClasses.length-1]!) < codes.indexOf(etches[0]!);
    const copper = expand ? physical.filter(c => (c >>> 8) === target) : physical;
    const layer = copper[0]! >>> 8;
    const kinds = copper.map(c => c & 255);
    if (!copper.length || !kinds.includes(6) || new Set(kinds).size !== kinds.length ||
        layer >= layers.length || copper.some(c => (c >>> 8) !== layer)) continue;
    // 独立铜片上除本层导体和 OUTLINE 以外的成员，按胶片声明整组发布。
    // Native16 同层 ANTI ETCH 成员同样出片，极性随该铜片。
    const skipAnti = (c: number) => !isNative16Family(layout) && (c & 255) === 0x14 && (c >>> 8) === layer;
    const extras = codes.filter(c => {
      const kind = c & 255;
      if (kind === 6 || kind === 12 || kind === 18) return false;
      if (c === 0xfd01) return false;
      return !skipAnti(c);
    });
    const anti = codes.filter(skipAnti).length;
    const formats = extras.length &&
      codes.length === physical.length + codes.filter(filmMask).length + extras.length + Number(codes.includes(0xfd01)) + anti
      ? extras : undefined;
    // 只读与当前 FILM 双向互指的完整组，成员不得重叠标志字段。
    // +45 控制其他选项，不能把 +44 整个字当作布尔值。
    const suppress=pos+48<=data.length && entries.every(m=>m<pos || m>=pos+48) && data[pos+46]===0;
    // 0x39 +56 是负片外扩量。成员占用组尾、截断和负值都不能解释为距离。
    const margin = isNative16Family(layout) && (u32(data,at) & 0x10000) &&
      pos+60 <= data.length && entries.every(m=>m<pos || m>=pos+60) ? i32(data,pos+56) : -1;
    // 只比较本层实际声明的盘类，忽略同名工艺子类。板框和 ETCH 有独立的成员位置。
    const lastPad = Math.max(codes.indexOf(layer*256+12),codes.indexOf(layer*256+18));
    const lateOutline = !!(u32(data,at)&0x10000) && lastPad>=0 && codes.indexOf(0xfd01)>lastPad;
    choices[layer]!.push({
      ...(lateOutline ? { outlineAfterPads:true } : {}),
      ...(margin >= 0 ? { rectOversize: margin } : {}),
      ...(suppress ? { suppressUnused:true } : {}),
      ...(formats ? { drawingFormats: formats } : {}),
      name: (name ?? "").trim().toUpperCase(), width: i32(data,at+offset),
      negative: !!(u32(data,at) & 0x10000), etchAfterPads: (copper[0]! & 255) !== 6,
      outline: codes.includes(0xfd01), tooling: codes.includes(0xfa01),
      composite: codes.some(c => ![1,4,6,12,18].includes(c & 255)),
      pin: kinds.includes(12), via: kinds.includes(18),
      ...(expand ? { viaMembers:viaClasses.map(c => c===0xfd12 ? -1 : c===0xfc12 ? -2 : c>>>8) } : {}),
    });
  }
  if (technical) technical.topSolderPad=solder.length===1 && solder[0]!;
  for (const [key,width] of pending)
    if (width!==undefined && width>=0) technical?.pens.set(key,width);
  return choices.map((list,i) => {
    // 存在本层的其它候选时，保留既有选择流程，不用复合片打破平局。
    if (list.length > 1) list = list.filter(f=>!f.viaMembers);
    // 同一导体层的多张原生铜片可能极性相反，出片记录必须唯一对应其中一张。
    if (layout === 0x140400 && list.length > 1 && plotted) {
      const selected = list.filter(f => plotted.get(f.name) === f.negative);
      if (selected.length === 1) list = selected;
    }
    // A composite drawing cannot override a dedicated copper film. Never use file order to break ties.
    if (list.some(f => !f.composite)) list = list.filter(f => !f.composite);
    if (list.length > 1) list = list.filter(f => f.name === layers[i]!.trim().toUpperCase());
    const film = list[0];
    if (list.length !== 1 || !film?.name || film.width < 0) return undefined;
    // 板级动态模式覆盖组内的静态开关。此处保留 DYNAMIC 来源，
    // 合并出片声明后再将内层 PIN / VIA 分别投影到工程层叠。
    if (dynamic && i > 0 && i < layers.length - 1) {
      const mask = etch![i]!.flags & 0x600;
      // 仅 PIN 没有可表示的独立模式，不能因此抑制 VIA。
      if (magic === 0x140400 && mask === 0x200) return film;
      return { ...film, suppressUnused: magic === 0x131504 || !!(mask & 0x400), suppressDynamic: true };
    }
    return film;
  });
}

/** 同一 OUTLINE 若由不同制片笔宽描边，单个共享轮廓无法表示。按实际层展开，
 * 保留显式线宽和闭合弧。零宽片仅排除未定义笔宽的段，不影响机械板框。 */
export function resolveOutlinePens(
  board: Pick<AllegroBoard, "units" | "filmOutlines" | "filmOutlineByLayer" | "gfx">,
  films: readonly (CopperFilm | undefined)[],
): void {
  const pens = new Map<number, number>();
  films.forEach((film, layer) => {
    if (film?.outline && board.filmOutlineByLayer[layer]) pens.set(layer, board.units.rawToMm(film.width));
  });
  const paths = board.filmOutlines;
  // 只处理明确来自 BOARD GEOMETRY/OUTLINE 的制片链，无原生笔宽字段的机械候选不参与。
  if (!pens.size || !paths.length || paths.some(p => p.layerIndex !== 0xfd || p.lineWidthMm === undefined || p.pts.length < 2)) return;
  // 共享轮廓的 strokeSegs 对正笔宽规定 0.01 mm 下限。更细的原生笔画只能用
  // 导体层 graphic_path 精确表示，不能把未定义宽或明确停笔也提高到下限。
  const needsPen = paths.some(p => p.lineWidthMm === 0);
  const fine = (w: number) => w > 0 && w < 0.01;
  const exact = paths.some(p => fine(p.lineWidthMm!)) || (needsPen && [...pens.values()].some(fine));
  if (!needsPen && !exact) return;
  // 相同笔宽仍可共享既有板框，但零宽段须写入该片声明的笔宽。不同宽度必须按制片成员逐层保存。
  if (!exact && new Set(pens.values()).size < 2) {
    const pen = pens.values().next().value!;
    if (pen > 0) board.filmOutlines = paths.map(p => p.lineWidthMm ? p : { ...p, lineWidthMm: pen });
    return;
  }
  for (const [layerIndex, pen] of pens) {
    for (const path of paths) {
      const widthMm = path.lineWidthMm || pen;
      if (!widthMm) continue;
      const pts = path.pts, first = pts[0]!, last = pts[pts.length - 1]!;
      const closed = pts.length > 2 && first.xMm === last.xMm && first.yMm === last.yMm;
      // 圆弧随到达点保存。闭环去首点，保留末点的圆心与方向，开链不补边。
      board.gfx.push({ use: "etch", layerIndex, widthMm, closed, filled: false, pts: closed ? pts.slice(1) : pts });
    }
    board.filmOutlineByLayer[layerIndex] = false;
  }
}
