import type { CopperFilm } from "./copperFilm.js";
import { i32, u32 } from "./buf.js";
import { isLayout15, isNative16Family } from "./layout25.js";
import { drawingPlot16, readFilmShapes16, type PlotBox16 } from "./filmShapes16.js";
import { kSubDesignOut } from "./scanLimits.js";
import type { AllegroBoard, AllegroGfx } from "./types.js";

type Index = Map<number, number>;
export type OutlineFilm16 = {
  fabSheet?: number;
  drillSpan?: readonly [number,number];
  copperLayer?: number;
  use: "etch" | "dimension" | "placement" | "assembly" | "outline" | "silk" | "soldermask" | "pastemask";
  onBottom: boolean;
  widthMm: number;
  process?: boolean;
  plot?: PlotBox16;
  /** 通过本板 MANUFACTURING 成员表完整匹配，独立于放置片。 */
  manufacturing?: boolean;
  placementAll?: boolean;
  boardLayers?: ReadonlySet<number>;
};

/** 多张制板图须有唯一全跨页，各页只允许一个已登记的 NCLEGEND 层跨。
 * 按物理层排序，使页码与 FILM 链的先后顺序无关。 */
export function fabricationPages16(films: OutlineFilm16[], names: readonly string[] | undefined,
                                    copperCount: number): OutlineFilm16[] {
  if (films.length < 2) return films;
  if (films.length > 17) return [];
  const pages = new Map<string, OutlineFilm16>();
  for (const film of films) {
    if (!(film.widthMm > 0)) return [];
    let span: [number,number] | undefined;
    for (const code of film.boardLayers ?? []) {
      if ((code & 255) !== 7) continue;
      const name = names?.[code >>> 8];
      if (!name?.startsWith("NCLEGEND")) continue;
      const match = /^NCLEGEND-([1-9][0-9]*)-([1-9][0-9]*)$/.exec(name);
      if (!match || span) return [];
      const a = Number(match[1]), b = Number(match[2]);
      if (a >= b || b > copperCount) return [];
      span = [a-1,b-1];
    }
    // 全部通过后才分配正式用户层，同跨多份声明不取其中任一份。
    if (!span || pages.has(span.join("/"))) return [];
    pages.set(span.join("/"),{ ...film, drillSpan:span });
  }
  const through = pages.get("0/"+(copperCount-1));
  if (!through) return [];
  const rest = [...pages.values()].filter(p => p !== through);
  rest.sort((a,b) => a.drillSpan![0]-b.drillSpan![0] || a.drillSpan![1]-b.drillSpan![1]);
  return [through, ...rest.map((page,i) => ({...page, fabSheet:i+1}))];
}

/** 16.x 的用户制造子类按本板编号解析。完整片与多出板级标注的复合片不能互相替代。 */
export function manufacturingFilm16(codes: ReadonlySet<number>, names?: readonly string[]):
    Omit<OutlineFilm16,"widthMm"> | undefined {
  const members = [...codes];
  const manufacturing = members.filter(c => (c & 255) === 7);
  if (manufacturing.length !== 1) return;
  const member = manufacturing[0]!;
  // PHOTOPLOT_OUTLINE 是系统成员。用户图签和标记只认实际登记的名称。
  const photo = member === 0xfd07;
  const name = photo ? undefined : names?.[member >>> 8];
  const labels = members.filter(c => (c & 255) === 4);
  if (photo && !(codes.has(0xfd01) && labels.length && labels.every(c => (c >>> 8) >= 0xf9))) return;
  const art = members.filter(c => c !== member && !(photo && (c === 0xfd01 || labels.includes(c))));
  const exact = (...set: number[]) => art.length === set.length && set.every(c => art.includes(c));
  for (const onBottom of [false,true]) {
    const d = onBottom ? 256 : 0;
    const mask = [0xfd0c-d,0xf409-d,0xee01-d];
    // 带标记的独立阻焊要求同面的 PIN、VIA、PACKAGE、BOARD，不能接收另一面标记。
    if (name === (onBottom ? "MARK_RB" : "MARK_RA") && exact(...mask,0xfd12-d))
      return {use:"soldermask",onBottom};
    // 只投影实际声明的成员。独立丝印允许不选 PACKAGE，不能补上封装丝印。
    if (name === (onBottom ? "MARK_SB" : "MARK_SA") &&
        (exact(0xfb0d-d,0xf101-d) || exact(0xfb0d-d,0xf101-d,0xf709-d)))
      return {use:"silk",onBottom};
    if (name === (onBottom ? "MARK_MB" : "MARK_MA") && exact(0xfb0c-d,0xed09-d))
      return {use:"pastemask",onBottom};
    if (!photo && name !== "TITLEBLOCK") continue;
    if (exact(...mask) || exact(...mask,0xfd12-d)) return {use:"soldermask",onBottom};
    if (exact(0xfb0c-d,0xed09-d) || (photo && exact(0xfb0c-d,0xfb12-d)))
      return {use:"pastemask",onBottom};
    // 位号、封装与板级丝印同面。附加属性也必须属于本面丝印而非装配字。
    const silk = [0xfb0d-d,0xf709-d,0xf101-d];
    const attrs = [0xfb02-d,0xfb03-d,0xfb10-d,0xfb11-d];
    if (silk.every(c => codes.has(c)) && art.every(c => silk.includes(c) || attrs.includes(c)))
      return {use:"silk",onBottom};
  }
}

/** DRAWING FORMAT 图签与工艺图元各有独立的层号。只按完整成员集合映射用途。 */
export function processFilm16(codes: ReadonlySet<number>, names: readonly string[] | undefined, formats: readonly string[] | undefined, copperCount: number,
                              manufacturing?: readonly string[], packages?: readonly string[]):
    Omit<OutlineFilm16,"widthMm"> | undefined {
  const labels = [...codes].filter(c => (c & 255) === 4);
  if (!labels.every(c => (c >>> 8) >= 0xf9 || formats?.[c >>> 8])) return;
  // 图签可以共用，板级自定义图形须在当前板的子类表中有定义。
  const tooling = codes.has(0xfa01);
  const art = [...codes].filter(c => !labels.includes(c) && c !== 0xfd01 && c !== 0xfa01 &&
    !((c & 255) === 1 && names?.[c >>> 8]) && !((c & 255) === 7 && manufacturing?.[c >>> 8] === "DETAILS"));
  const exact = (...set: number[]) => art.length === set.length && set.every(c => art.includes(c));
  const outline = codes.has(0xfd01);
  // 带板框的技术片可以将标题栏直接声明为自定义 BOARD 成员。
  const artwork = outline && [...codes].some(c => (c&255)===1 && c!==0xfd01 && names?.[c>>>8]);
  // 钻孔图与图例可成对声明，也可仅选有层跨的 NCLEGEND。附加子类必须在板内登记。
  // 制造图签可替代 DRAWING FORMAT。只接受板框、尺寸及唯一全跨孔表和备注。
  if (outline && codes.has(0xf901) && codes.size === 5 && copperCount >= 2) {
    const registered = new Set([...codes].filter(c => (c & 255) === 7).map(c => manufacturing?.[c >>> 8]));
    if (registered.has("TITLEBLOCK") && registered.has("NOTES") && registered.has(`NCLEGEND-1-${copperCount}`))
      return { use:"dimension", onBottom:false };
  }
  const legend = [...codes].some(c => (c & 255) === 7 &&
    /^NCLEGEND-[1-9][0-9]*-[1-9][0-9]*$/.test(manufacturing?.[c >>> 8] ?? ""));
  const fab = codes.has(0xf707) && codes.has(0xf807) &&
    labels.some(c => formats?.[c >>> 8] === "FAB") && labels.some(c => formats?.[c >>> 8] === "FILM_LABEL_OUTLINE");
  if (outline && labels.length && (legend || fab) && codes.has(0xf707) === codes.has(0xf807) &&
      [...codes].every(c => (c & 255) === 4 || ((c & 255) === 1 && ([0xfd01,0xfc01,0xfb01,0xfa01,0xf901,0xef01].includes(c) || names?.[c >>> 8])) ||
        ((c & 255) === 7 && ([0xfd07,0xf807,0xf707,0xf007].includes(c) || manufacturing?.[c >>> 8]))))
    return { use:"dimension", onBottom:false };
  for (const onBottom of [false,true]) {
    const shift = onBottom ? 256 : 0;
    const pin = (onBottom ? copperCount-1 : 0)*256+12;
    const ref = 0xfb0d-shift, pkg = 0xf709-shift, silk = 0xf101-shift;
    const assy = 0xfd09-shift, designator = 0xfd0d-shift;
    // 普通制片与带图签制片共用同一成员校验。钢网、阻焊的 PIN 和 VIA 子类不同。
    const paste = 0xfb0c-shift, pastePkg = 0xed09-shift;
    const mask = 0xfd0c-shift, maskBoard = 0xee01-shift;
    const only = (...allowed: number[]) => [...codes].every(c => c === 0xfd01 || c === 0xfa01 ||
      labels.includes(c) || ((c & 255) === 1 && names?.[c >>> 8]) || allowed.includes(c));
    // PLATING_BAR 是实际绘图成员。只接收板框与电镀边同时声明的完整同面组合。
    if (outline && codes.has(0xfc01)) {
      const plated = (...members:number[]) => codes.size === members.length + 2 && members.every(c => codes.has(c));
      if (plated(ref,pkg,silk)) return { use:"silk", onBottom };
      // 技术过孔槽必须与 PIN 和封装同面，不能借用物理铜层的 VIA。
      if (plated(mask,maskBoard,0xf409-shift,0xfd12-shift)) return { use:"soldermask", onBottom };
      if (plated(paste,pastePkg,0xfb12-shift)) return { use:"pastemask", onBottom };
    }
    // 钢网可只含本面 PIN 和图签。USER PART NUMBER 的 DISPLAY 必须与本面一致。
    if (codes.has(paste) && (codes.has(pastePkg) || labels.length || artwork) &&
        only(paste,pastePkg,0xfb12-shift,0xf911-shift)) return { use:"pastemask", onBottom };
    // 自定义 CTEXT 编号由当前板定义。仅接受同面自动丝印，可同时选择板级丝印。
    const auto = 0xf407-shift;
    // 独立 AUTOSILK 只绘制源制造层。板框与 PIN 组成的阻焊片可再包括本面 VIA。
    // 无位号的组合片必须同时选中本面板级和封装丝印，不能补画未选中的 REF DES。
    if (codes.has(auto) && (codes.size === 1 || (codes.size === 3 && codes.has(silk) && codes.has(pkg))))
      return { use:"silk", onBottom };
    if (outline && codes.has(mask) && (codes.size === 2 || (codes.size === 3 && codes.has(0xfd12-shift))))
      return { use:"soldermask", onBottom };
    const ctext = onBottom ? "CTEXT_BOTTOM" : "CTEXT_TOP";
    if (codes.has(auto) && (codes.size === 2 || (codes.size === 3 && codes.has(silk))) &&
        [...codes].some(c => (c&255) === 1 && c !== silk && c !== 0xfd01 && names?.[c>>>8] === ctext))
      return { use:"silk", onBottom };
    // 带双图签的自动丝印须完整选择 BOARD、PACKAGE 和位号，器件类型独立可选。
    if (outline && codes.has(auto) && codes.has(silk) && codes.has(pkg) && codes.has(ref) &&
        codes.has(0xfb04) && codes.has(0xfc04) &&
        (codes.size === 7 || (codes.size === 8 && codes.has(0xfb03-shift))))
      return { use:"silk", onBottom };
    // OUTLINE 加本面 AUTOSILK 可选 DEVICE TYPE 或 COMPONENT VALUE。与含 BOARD 或 PIN 的片分开匹配。
    if (outline && (codes.size === 4 || (codes.size === 5 && (codes.has(0xfb03-shift) || codes.has(0xfb02-shift)))) &&
        codes.has(ref) && codes.has(pkg) && codes.has(0xf407-shift))
      return { use:"silk", onBottom };
    // 自动丝印片使用 DISPLAY 和 AUTOSILK，两者均须与板级丝印及位号同面。
    if (tooling && labels.length && exact(ref,silk,0xf209-shift,0xf407-shift))
      return { use:"silk", onBottom };
    // 同时声明 VIA CLASS 的物理外层和阻焊层时，两组开窗独立成像。
    // 跨面或内层 VIA 不是本面成员，不能只看 class。
    if (copperCount > 1 && labels.length && exact(mask,maskBoard,0xf409-shift,0xfd12-shift,pin+6))
      return { use:"soldermask", onBottom };
    if (codes.has(mask) && codes.has(maskBoard) && only(mask,maskBoard,0xf409-shift,0xfd12-shift))
      return { use:"soldermask", onBottom };
    // 两种外框和本面两类丝印可以独立成片。不能隐式附加位号，也不能吸收带 PIN 的装配片。
    if (codes.size === 4 && outline && codes.has(0xfd07) && codes.has(pkg) && codes.has(silk))
      return { use:"silk", onBottom };
    // TOOLING_CORNERS 是独立的板级成员。保留其原始层号参与绘图。
    if (tooling && outline && exact(ref,pkg,silk)) return { use:"silk", onBottom };
    // 无板框时，定位角与同面三项丝印可另选一个具名封装机械子类。
    if (tooling && !outline && codes.has(ref) && codes.has(pkg) && codes.has(silk) &&
        (codes.size === 4 || (codes.size === 5 && [...codes].some(c =>
          c !== pkg && (c & 255) === 9 && packages?.[c >>> 8] === "ASSEMBLY_MECH"))))
      return { use:"silk", onBottom };
    if (tooling && outline && exact(designator,assy,0xfb01)) return { use:"assembly", onBottom };
    if (tooling) continue;
    // 独立丝印可以不带板框。PIN 必须指向对应的物理外层，禁止混入 ETCH 或 VIA。
    if (artwork && exact(ref,pkg,silk)) return { use:"silk", onBottom };
    if (labels.length && (exact(ref,pkg,silk) || exact(ref,pkg,silk,0xfb02-shift) ||
        exact(ref,pkg,silk,0xfb02-shift,0x0007))) return { use:"silk", onBottom };
    if (!outline) continue;
    if (exact(designator,assy) || exact(designator,assy,pin) ||
        (labels.length && (exact(designator,assy,0xfd02-shift) || exact(ref,assy,pin))) ||
        exact(ref,pkg,silk,pin) || exact(ref,pkg,silk,pin,assy)) return { use:"assembly", onBottom };
  }
  // 带 ROUTE KEEPOUT 的贴装片，PIN、禁布层、装配和放置边界必须逐面配对。
  if (!tooling && outline && copperCount>1 && !labels.length &&
      ![...codes].some(c => (c&255)===7)) {
    const end=(copperCount-1)*256;
    const common=[0xfd0f,0xfd0a,0xfb01];
    const side=(bottom:boolean) => {
      const delta=bottom ? 256 : 0, layer=bottom ? end : 0;
      return [layer+15,layer+12,0xfd09-delta,0xfb09-delta];
    };
    // 自定义封装图形仍按原成员出图。无声明的子类不能被当作附加图形。
    const extra=art.filter(c => (c&255)===9 && packages?.[c>>>8]);
    if (exact(...common,...side(false),...side(true),...extra))
      return { use:"placement", onBottom:false, placementAll:true };
    for (const onBottom of [false,true])
      if (exact(...common,...side(onBottom),...extra)) return { use:"placement", onBottom };
  }
  // 双面贴装图逐面声明外层 PIN 及板级、封装丝印，不包含独立位号层。
  if (!tooling && outline && copperCount > 1 && exact(12,(copperCount-1)*256+12,0xf709,0xf609,0xf101,0xf001))
    return { use:"placement", onBottom:false, placementAll:true };
  if (!outline || !labels.length) return;
  if (!labels.some(c => formats?.[c >>> 8] === "FILM_LABEL_OUTLINE")) return;
  const content = [...codes].filter(c => c !== 0xfd01 && (c & 255) !== 4);
  // 用户自定义的 BOARD 层按原表名称参与匹配，不能把某块板的下标当作固定子类。
  const board = (name: string) => content.find(c => (c & 255) === 1 && names?.[c >>> 8] === name);
  const matches = (...required: (number | undefined)[]) => content.length === required.length &&
    required.every(c => c !== undefined && content.includes(c));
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
export function silkFilm16(data: Buffer, start: number, board: Pick<AllegroBoard, "comps" | "units" | "copperCount" | "plotNegByLayer" | "filmOutlineByLayer"> & Partial<Pick<AllegroBoard, "boardSubNames" | "drawingSubNames" | "manufacturingSubNames" | "packageSubNames" | "filmToolingByLayer">>,
                           widths: Map<string, number>, copper: readonly (CopperFilm | undefined)[] = []) {
  const placed = new Set(board.comps.map(c => c.key).filter(Boolean));
  // 坐标或对象数组内也可能存在 0x2D 和相同实例键，必须同时指向已验证的 COMP。
  const compKeys = new Map<number,number>();
  for (const c of board.comps) if (c.componentKey) compKeys.set(c.key,c.componentKey);
  const outlines: AllegroGfx[] = [];
  const silkFaces = new Map<boolean, boolean>();
  const outlineFilms: OutlineFilm16[] = [];
  let placementFilm: OutlineFilm16 | undefined;
  const fabrication: OutlineFilm16[] = [];
  const processFilms = new Map<string, OutlineFilm16 | null>();
  const drawingFilms = new Map<number, OutlineFilm16>();
  const layout0 = data.length >= 4 ? u32(data,0) & 0xffffff00 : 0;
  // 16.0/16.2/16.3/16.4 胶片名内联 20 字节，笔宽在 +36。16.3 若仍读 +24 会得到 0。
  const inline = isLayout15(layout0) || layout0 === 0x130200 || layout0 === 0x130400 || layout0 === 0x130c00 || layout0 === 0x131000;
  const widthOffset = inline ? 36 : 24;
  if (data.length < 0xb4 || start < 0 || !isNative16Family(u32(data,0))) return { placed, compKeys, outlines, silkFaces, outlineFilms, drawingFilms };
  const defs: Index = new Map(), inst: Index = new Map(), films: Index = new Map();
  const groups: Index = new Map(), layers: Index = new Map();
  for (let i = start; i + 16 <= data.length; i += 4) {
    const type = u32(data, i) & 0xffff;
    const map = type === 0x38 && i + widthOffset + 4 <= data.length ? films
      : type === 0x39 ? groups : type === 0x3a ? layers
      : type === 0x2b && i + 40 <= data.length ? defs : type === 0x2d && i + 48 <= data.length ? inst : undefined;
    if (!map) continue;
    const id = u32(data, i+4);
    if (map === inst && compKeys.has(id) && compKeys.get(id) !== u32(data,i+12)) continue;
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
  const penOffset = isLayout15(layout) || [0x130200,0x130400,0x130c00,0x131000].includes(layout) ? 36 : layout === 0x131500 ? 24 : 0;
  // 铜片和图签共用同一份选择结果及原始笔宽，不能从被排除的同层候选借用成员。
  for (const [copperLayer,film] of copper.entries()) {
    const formats = film?.drawingFormats;
    if (!film || !formats?.length || copperLayer >= board.copperCount) continue;
    // 内置子类有固定编号。用户子类必须全部登记，不能只发布可识别的子集。
    if (!formats.every(c => {
      const kind = c & 255, sub = c >>> 8;
      // 内置 BOARD GEOMETRY 子类使用固定编号。0xea01 与 0xe901 不能因为不在用户子类表里而丢掉同片图形。
      if (kind === 1) return [0xea01, 0xe901, 0xfa01, 0xfc01, 0xfc04, 0xfb01, 0xf901, 0xef01].includes(c) ||
        (sub < 0xf9 && !!board.boardSubNames?.[sub]);
      if (kind === 4) return sub >= 0xf9 || !!board.drawingSubNames?.[sub];
      if (kind === 7) return [0xfd07, 0xf807, 0xf707, 0xf007].includes(c) || !!board.manufacturingSubNames?.[sub];
      // 16.6 原生组合片中的 KEEPIN 与 KEEPOUT 为系统子类。按成员逐项校验，
      // ALL 与逐层成员可以共存，越界的物理层不能展开。
      if (u32(data,0) === 0x131503) {
        if ([0xfd0a,0xfb0b,0xfc0b,0xfd0b,0xfd0e].includes(c)) return true;
        if (kind === 15 || kind === 19) return sub === 0xfd || sub < board.copperCount;
      }
      // 16.5 ROUTE KEEPIN/ALL 及上下 PACKAGE 丝印是固定子类，无需用户层名。
      if (layout === 0x131000 && (c === 0xfd0e || c === 0xf709 || c === 0xf609)) return true;
      // 16.6 DISPLAY_TOP/BOTTOM 是 PACKAGE GEOMETRY 的内置子类。
      // 成员面别只选择图元，出片目标仍是这张 FILM 的 ETCH 层。
      if (layout === 0x131500 && (c === 0xf209 || c === 0xf109)) return true;
      if (kind === 9) return !!board.packageSubNames?.[sub];
      if (kind === 0x14) return sub === copperLayer;
      // DRC ERROR CLASS 与本层铜成员同片声明时一并出图。AL0192 内层因此才能带上 TITLE_BLOCK。
      if (kind === 5) return true;
      return false;
    })) continue;
    processFilms.set("etch/"+copperLayer,{ use:"etch", onBottom:false, copperLayer,
      process:true, boardLayers:new Set(formats), widthMm:board.units.rawToMm(film.width) });
    // TOOLING_CORNERS 已由本层完整成员链读取。通用工具角标路径不能再用字块缺省宽度叠印。
    if (formats.includes(0xfa01) && board.filmToolingByLayer) board.filmToolingByLayer[copperLayer]=false;
  }
  const etchWidths = new Map<number,number>();
  const filmList = chain(data, films, u32(data,0xac), u32(data,0xb0));
  // 成对的制造图签若完全没有选择原生丝印，编辑视图仍须按放置实例读取两面的原生图形。
  // 先验证所有组链。任一链断开、混入原生丝印或重复自动片都不能证明这一条件。
  let nativeFree = 0, autoTop = 0, autoBottom = 0;
  const nativeSilk = [0xf101,0xf001,0xf709,0xf609,0xfb0d,0xfa0d];
  // 另一种没有独立丝印的情况是每个物理层各有一张纯铜片。
  const plainCopper = new Set<number>();
  for (const film of filmList) {
    const group = u32(data,film+12), at = groups.get(group) ?? -1;
    if (at < 0 || u32(data,at+8) !== u32(data,film+4)) continue;
    const members = chain(data, layers, group, u32(data,at+12));
    const codes = new Set(members.map(i => u32(data,i) >>> 16));
    if (members.length !== codes.size) continue;
    if (codes.size && !nativeSilk.some(code => codes.has(code))) nativeFree++;
    const top = codes.has(0xf407), bottom = codes.has(0xf307);
    if (top || bottom) {
      // 自动丝印是制造片，不把其图签或工艺字复制到普通丝印。两个面分别且唯一。
      if (top) autoTop++;
      if (bottom) autoBottom++;
      if (top === bottom || !codes.has(0xfd01) || !codes.has(0xfd04) ||
          ![...codes].some(c => (c&255) === 7 && board.manufacturingSubNames?.[c>>>8] === "DETAILS"))
        nativeFree = -1;
    }
    if (codes.size === 3) {
      const layer = data[members[0]! + 3]!;
      if (layer < board.copperCount && [6,12,18].every(cls => codes.has(layer*256 + cls)))
        plainCopper.add(layer);
    }
    // 同一物理层的 ETCH、PIN、VIA CLASS 三者必须齐全。混层片和重复声明不提供默认值。
    if (penOffset && film+penOffset+4 <= data.length) {
      const copper = [...codes].filter(c => [6,12,18].includes(c & 255));
      const layer = copper[0]! >>> 8;
      if (copper.length === 3 && layer < board.copperCount && copper.every(c => (c >>> 8) === layer)) {
        etchWidths.set(layer,etchWidths.has(layer) ? -1 : i32(data,film+penOffset));
      }
    }
    const native = (layout0 >>> 16) === 0x13 ? manufacturingFilm16(codes,board.manufacturingSubNames) : undefined;
    const target = native ?? processFilm16(codes,board.boardSubNames, board.drawingSubNames, board.copperCount, board.manufacturingSubNames, board.packageSubNames);
    if (target) {
      const id = [target.use, target.onBottom, target.placementAll, target.copperLayer].join("/");
      // 内嵌名称布局的工艺笔宽在 +36，字符串键布局在 +24。
      if (!penOffset || film+penOffset+4 > data.length) continue;
      const raw = i32(data,film+penOffset);
      const boardLayers = codes;
      if (target.use === "dimension") {
        fabrication.push({...target, process:true, boardLayers, widthMm:board.units.rawToMm(raw)});
        continue;
      }
      processFilms.set(id, raw < 0 || processFilms.has(id) ? null :
        { ...target, process: true, manufacturing: !!native, boardLayers, widthMm: board.units.rawToMm(raw) });
      continue;
    }
    const withOutline = codes.has(0xfd01);
    function select(use: Target["use"], onBottom: boolean, layerIndex: number, ...required: number[]) {
      if (codes.size !== required.length + Number(withOutline) || !required.every(code => codes.has(code))) return;
      const id = [use, onBottom, layerIndex].join("/");
      // 独立板框使用本片零宽笔。内嵌名称布局的 +24 仍在名称内部。
      const off = use === "outline" ? penOffset : widthOffset;
      if (!off || film+off+4 > data.length) return;
      const raw = i32(data, film + off);
      const prior = selected.get(id);
      // 纯板框被钻孔图复用时，同一成员和同一笔宽只投影一次。异宽冲突始终保留。
      if (use === "outline" && prior?.raw === raw) return;
      selected.set(id, { use, onBottom, layerIndex, codes, raw: prior ? -1 : raw });
    }
    if (!withOutline) {
      // Separate positive silk and mask films without a board outline.
      select("silk", false, 0, 0xfb0d, 0xf709, 0xf101);
      select("silk", true, 0, 0xfa0d, 0xf609, 0xf001);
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
    // ETCH, PIN and VIA CLASS must all name the same physical layer.
    for (let i = 0; i < board.copperCount; i++) {
      if (!board.plotNegByLayer[i]) select("etch", false, i, i*256+6, i*256+12, i*256+18);
    }
  }
  // 实例链保留弧和孔，并排除未放置的封装定义。不能借用制造片的笔宽或附加成员。
  const autoPair = layout === 0x131500 && nativeFree === filmList.length && autoTop === 1 && autoBottom === 1;
  const onlyCopper = plainCopper.size && plainCopper.size === filmList.length && plainCopper.size === board.copperCount;
  // 16.6 可以仅保存两张外层纯铜片。必须一顶一底，不接受两张同面片、内层片或断链。
  const outerPair = layout === 0x131500 && filmList.length === 2 && plainCopper.size === 2 &&
    plainCopper.has(0) && plainCopper.has(board.copperCount - 1);
  // 缺省显示笔宽与无制片定义一致，按原板格点量化。制片宽度和显式段宽仍优先。
  if ((onlyCopper || outerPair || autoPair) &&
      (layout0 >>> 16) === 0x13 && board.units.rawToMm(1) > 0) {
    const raw = Math.max(1, Math.round(0.1 / board.units.rawToMm(1)));
    for (const onBottom of [false,true]) {
      const codes = new Set(onBottom ? [0xf609,0xf001,0xfa0d] : [0xf709,0xf101,0xfb0d]);
      selected.set(["silk",onBottom,0].join("/"), {use:"silk",onBottom,layerIndex:0,raw,codes});
    }
  }
  for (const page of fabricationPages16(fabrication,board.manufacturingSubNames,board.copperCount)) {
    if (page.widthMm >= 0) processFilms.set("dimension/"+(page.fabSheet ?? 0),page);
  }
  // 独立丝印与 PIN 片共用封装图形时，丝印也按自身成员单独展开。
  {
    const both = [...processFilms.values()].some(f => f?.placementAll && f.boardLayers?.has(12));
    for (const [id,film] of selected) {
      if (film.use !== "silk") continue;
      const assembly = processFilms.get(["assembly",film.onBottom,undefined,undefined].join("/"));
      const shared = assembly?.boardLayers;
      const pin = (film.onBottom ? board.copperCount-1 : 0)*256+12;
      // 装配成员恰为本面丝印加 PIN 时，只投影各自的完整集合。
      if (!(both && film.codes.size === 3 && !film.codes.has(0xfd01)) &&
          !(shared?.has(pin) && shared.size === film.codes.size+1 && [...film.codes].every(c => shared.has(c)))) continue;
      const key = [film.use,film.onBottom,undefined,undefined].join("/");
      if (film.raw < 0 || processFilms.has(key)) continue;
      processFilms.set(key,{ use:"silk",onBottom:film.onBottom,process:true,
        boardLayers:film.codes,widthMm:board.units.rawToMm(film.raw) });
      selected.delete(id);
    }
  }
  // 与其余胶片选项一致，widths 用板单位，转为毫米只在生成文字时进行。
  for (const [layer,raw] of etchWidths) {
    if (raw >= 0) widths.set(`ETCH/${layer}`,raw / board.units.unitsDiv);
  }
  if (selected.size || board.filmOutlineByLayer.some(Boolean)) {
    const allShapes = readFilmShapes16(data, start, board.units);
    // 板级形状存在时，机械扫描只收板级 LINE。实例 FD01 线另按铜片声明展开。
    // 复合视图也能含同一层的 ETCH、PIN、VIA。只投影已选定的铜片及其本片笔宽，
    // 不能把另一张视图片计为同层重键，或把视图片的板框带入未声明 OUTLINE 的铜片。
    if (allShapes.length) for (const [copperLayer,film] of copper.entries()) {
      if (!board.filmOutlineByLayer[copperLayer] || !film?.outline || film.width < 0) continue;
      outlineFilms.push({use:"etch",onBottom:false,copperLayer,widthMm:board.units.rawToMm(film.width)});
    }
    const shapes = allShapes.filter(p => p.layerIndex === kSubDesignOut);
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
        } else if (!codes.has(0xfd01) || use === "silk") {
          // 板框是附加成员。内联名和字符串键布局都须独立解析丝印 SHAPE 外环与孔。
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
    if (film.use === "soldermask" || film.use === "assembly" || film.use === "silk")
      processFilms.delete([film.use,film.onBottom,undefined,undefined].join("/"));
  }
  // 仅随本片明确指定的出片框约束 DRAWING FORMAT。多张片共享同一板级框。
  let plot: PlotBox16 | undefined, checked = false;
  for (const film of processFilms.values()) {
    if (!film?.boardLayers?.has(0xfd07) || ![...film.boardLayers].some(c => (c&255) === 4)) continue;
    if (!checked) {
      plot = drawingPlot16(data,start,board.units);
      checked = true;
    }
    if (plot) film.plot = plot;
  }
  return { placed, compKeys, outlines, silkFaces, outlineFilms, drawingFilms, placementFilm, processFilms, outerPair };
}
