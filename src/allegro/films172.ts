import { isLayout25, listShift } from "./layout25.js";
import { i32, u32 } from "./buf.js";
import { readDrillSymbols172 } from "./drillSymbols172.js";
import { chain, fabricationPages16, processFilm16, type OutlineFilm16 } from "./silkFilm16.js";
import { silkLines16 } from "./silkLines16.js";
import { filmFrameFaces } from "./filmFrames.js";
import { drawingShapes16, nativeOpenings } from "./drawingShapes16.js";
import type { AllegroBoard } from "./types.js";
import type { CopperFilm } from "./copperFilm.js";

type Index = Map<number,number>;
type Film = OutlineFilm16 & { use: "silk" | "soldermask" | "pastemask" | "assembly" | "dimension" | "outline"; copper?: number };
function put(table: Index, key: number, at: number) {
  if (key) table.set(key,table.has(key) ? -1 : at);
}

/** 独立丝印只投影制片实际选中的本面 BOARD、PACKAGE 和可选位号，不能把装配片的 PIN 带进来。 */
export function standaloneSilk172(codes: ReadonlySet<number>) {
  if (codes.size !== 2 && codes.size !== 3) return;
  for (const onBottom of [false, true]) {
    const d = onBottom ? 256 : 0;
    if (codes.has(0xf101-d) && codes.has(0xf709-d) && (codes.size === 2 || codes.has(0xfb0d-d)))
      return {use:"silk", onBottom} as const;
  }
}

/** 17.2 自定义图签的编号随板变化，必须同时核对定位角、图签名称和同面成员。 */
export function cartFilm172(codes: ReadonlySet<number>, names?: readonly string[]) {
  if (!codes.has(0xfa01)) return;
  const standard = new Set<number>(), labels = new Set<string>();
  for (const code of codes) {
    // BOARD SILKSCREEN 的两个系统编号也位于 0xf9 以下。
    if ((code & 255) !== 1 || (code >>> 8) >= 0xf9 || code === 0xf101 || code === 0xf001) {
      standard.add(code);
      continue;
    }
    const name = names?.[code >>> 8];
    if (!name || labels.has(name)) return;
    labels.add(name);
  }
  const exact = (...group: number[]) => standard.size === group.length && group.every(c => standard.has(c));
  for (const onBottom of [false, true]) {
    const d = onBottom ? 256 : 0;
    if (!labels.has(onBottom ? "CART_BOTTOM" : "CART_TOP")) continue;
    if (labels.size === 1 && exact(0xfa01, 0xfb0d-d, 0xf709-d, 0xf101-d))
      return {use:"silk", onBottom} as const;
    // 钢网必须有本面文字、PIN 和 VIA。不能把未选中的封装图形补入片中。
    if (labels.size !== 2 || !labels.has(onBottom ? "TEXT_EBP" : "TEXT_ETP")) continue;
    const paste = [0xfa01, 0xfb0c-d, 0xfb12-d];
    if (exact(...paste) || exact(...paste, 0xed09-d)) return {use:"pastemask", onBottom} as const;
  }
}

/** 17.2 的图签子类号按板分配。只接受同面图签、板框和完整工艺成员。 */
export function titledFilm172(codes: ReadonlySet<number>, formats?: readonly string[], boardNames?: readonly string[]) {
  const frame = [0xfd01, 0xfd07, 0xfd04, 0xfc04];
  if (!frame.every(c => codes.has(c))) return;
  const members = [...codes].filter(c => !frame.includes(c));
  const titles = members.filter(c => (c & 255) === 4 && (c >>> 8) < 0xf9);
  if (titles.length !== 1) return;
  const title = formats?.[titles[0]! >>> 8];
  // 图签名称只限定用途，不能替代同面板级、封装和引脚成员的核对。
  const exact = (...group: number[]) => members.length === group.length + 1 && group.every(k => codes.has(k));
  for (const onBottom of [false, true]) {
    const d = onBottom ? 256 : 0;
    // 装配位号和装配图形只有随本面 BOARD 丝印同时声明才可并入。
    if (title === (onBottom ? "TITLE_DATA_SSB" : "TITLE_DATA_SST") && exact(0xf101-d, 0xfd09-d, 0xfd0d-d))
      return { use: "silk", onBottom } as const;
    if (title === (onBottom ? "TITLE_DATA_SMB" : "TITLE_DATA_SMT") && exact(0xee01-d, 0xf409-d, 0xfd0c-d, 0xfd12-d))
      return { use: "soldermask", onBottom } as const;
    // 钢网允许附带一个明确命名的同面板级开窗，不能按自定义序号猜测。
    if (title !== (onBottom ? "TITLE_DATA_PMB" : "TITLE_DATA_PMT")) continue;
    const paste = [0xed09-d, 0xfb0c-d, 0xfb12-d];
    const board = members.find(c => (c & 255) === 1 && (c >>> 8) < 0xf9 &&
      boardNames?.[c >>> 8] === (onBottom ? "PASTEMASK_BOTTOM" : "PASTEMASK_TOP"));
    if (exact(...paste) || (board !== undefined && exact(...paste, board)))
      return { use: "pastemask", onBottom } as const;
  }
}

/** 识别含 DESIGN_OUTLINE 的单面工艺组。分类后仍按原始成员投影，不能借用普通 OUTLINE。 */
export function framedFilm172(codes: ReadonlySet<number>) {
  if (!codes.has(0xea01)) return;
  // 独立设计框和开槽片可以同时选择旧式 OUTLINE。铜片上的轮廓另按物理层处理。
  // 含两种 KEEPIN/ALL 的复合板框同时选择旧式板框。保留成员自己的描边线宽。
  const keepins = codes.size === 5 && codes.has(0xfd0e) && codes.has(0xfd0a);
  if (codes.has(0xe901) && (codes.size === 2 || (codes.has(0xfd01) && (codes.size === 3 || keepins))))
    return {use:"outline", onBottom:false} as const;
  for (const onBottom of [false,true]) {
    const d = onBottom ? 256 : 0;
    // 带 DRC 成员的阻焊片用 PIN、VIA 和 DRC 三者确定输出面。
    // 板级与封装图形可共同取自另一面，仍按片中实际选择的成员读取。
    if (codes.size === 6 && [0xfd0c-d, 0xfd12-d, 0xfa05-d].every(c => codes.has(c)) &&
        [0, 256].some(side => codes.has(0xee01-side) && codes.has(0xf409-side)))
      return { use: "soldermask", onBottom } as const;
    // 不带图签的属性丝印须同时声明器件类型、数值、公差和用户料号，且与位号同面。
    const silk = [0xfb0d,0xf709,0xf101,0xfb02,0xfb03,0xfb10,0xfb11];
    if (codes.size === silk.length+1 && silk.every(c => codes.has(c-d)))
      return {use:"silk",onBottom} as const;
    // 其他组合必须由同片的 TITLE_DATA 与 PHOTOPLOT_OUTLINE 共同限定。
    if (!codes.has(0xfb04) || !codes.has(0xfd07)) continue;
    const exact = (...group: number[]) => codes.size === group.length+3 && group.every(c=>codes.has(c-d));
    if (exact(0xfb0d,0xf709,0xf101)) return {use:"silk",onBottom} as const;
    if (exact(0xfb0c,0xed09)) return {use:"pastemask",onBottom} as const;
    // PIN 和 VIA CLASS 独立声明，阻焊只允许可选的同面过孔。
    if (exact(0xfd0c,0xf409,0xee01) || exact(0xfd0c,0xf409,0xee01,0xfd12))
      return {use:"soldermask",onBottom} as const;
  }
}

/** 17.2 FILM -> group -> ordered class/subclass list. No name or coordinate inference. */
export function projectFilms172(data: Buffer, start: number, board: AllegroBoard,
                               copperFilms?: readonly (CopperFilm | undefined)[]) {
  if (data.length < 0xb4 || start < 0) return;
  const header = listShift(u32(data,0));
  const newer = isLayout25(u32(data,0));
  if (data.length < 0xb4 + header || (!newer && (u32(data,0) >>> 8) !== 0x1404)) return;
  // UPREV adds a word to STR_WRAP before the text reference, to STR before
  // its string bytes and to the font table before the first 64-byte metric.
  const extra = newer ? 4 : 0;
  const films: Index = new Map(), groups: Index = new Map(), layers: Index = new Map();
  const labels: Index = new Map(), strings: Index = new Map(), instances: Index = new Map();
  // 只有 17.2 铜片明确选中 PACKAGE GEOMETRY/PIN_NUMBER 时，才索引此版 SYMBOL。
  const pinNumbers = u32(data,0) === 0x140400 && copperFilms?.some(f=>f?.drawingFormats?.includes(0xf909));
  const pinSymbols: Index = new Map();
  // 17.2 的放置记录在 +12 引用 FDEF。同键不同定义不能污染当前元件的图形链。
  const definitions = new Map<number,number>();
  for (const c of board.comps) if (c.definitionKey) definitions.set(c.key,c.definitionKey);
  const placed = new Set(board.comps.map(c => c.key).filter(Boolean));
  let font = -1;
  for (let i = start; i+16 <= data.length; i+=4) {
    const h = u32(data,i), type = h & 65535, id = u32(data,i+4);
    // 最高位是状态位，+60 是该引脚的独立文字链头。
    if (pinNumbers && (h & 0x7fffffff) === 0x0c0032 && i+64 <= data.length) put(pinSymbols,id,i);
    if (type === 0x38 && i+28 <= data.length) put(films,id,i);
    if (type === 0x39) put(groups,id,i);
    if (type === 0x3a) put(layers,id,i);
    if (type === 0x2d && placed.has(id) && i+56 <= data.length &&
        (!definitions.has(id) || definitions.get(id) === u32(data,i+12))) put(instances,id,i);
    // STR 的键可能伪装成属性或包装头。只有包装、字串双向互指且原点一致才排除。
    if (!newer && (type === 3 || type === 0x30) && i >= start+4 && (u32(data,i-4)&65535) === 0x31) {
      const wrap = labels.get(id) ?? -1;
      if (wrap >= 0 && wrap+48 <= data.length && u32(data,wrap)+1 === u32(data,i-4) &&
          u32(data,wrap+28) === h && u32(data,wrap+40) === u32(data,i+8) &&
          u32(data,wrap+44) === u32(data,i+12)) continue;
    }
    // 无 class 的载荷不是 STR。只有带所有者的 STR_WRAP 能进入文字链。
    if ((type === 0x30 && (h&0xff0000) && u32(data,i+12)) || type === 3) put(labels,id,i);
    if (type === 0x31 && (h&0xff0000) && i+24+extra <= data.length) put(strings,id,i);
    if (h === 0x80036 && i+32 <= data.length && u32(data,i+16) && i+32+extra+64*u32(data,i+16) <= data.length)
      font = font === -1 ? i : -2;
  }
  const fabrication: Film[]=[];
  const targets = new Map<string, Film | null>();
  for (const at of chain(data,films,u32(data, header + 0xac),u32(data, header + 0xb0))) {
    const group = u32(data,at+12), g = groups.get(group) ?? -1;
    if (g < 0 || u32(data,g+8) !== u32(data,at+4)) continue;
    // A repeated class is an ambiguous declaration, even when all required codes occur.
    const ids = chain(data,layers,group,u32(data,g+12));
    const codes = new Set(ids.map(i => u32(data,i) >>> 16));
    const raw = i32(data,at+24);
    if (raw < 0 || ids.length !== codes.size) continue;
    const member = (!newer ? standaloneSilk172(codes) ?? framedFilm172(codes) ??
      titledFilm172(codes,board.drawingSubNames,board.boardSubNames) ?? cartFilm172(codes,board.boardSubNames) : undefined) ??
      processFilm16(codes,board.boardSubNames,board.drawingSubNames,board.copperCount,board.manufacturingSubNames);
    // 17.2 也允许无板框的技术片。独立丝印的位号可省，制造笔层必须来自当前板。
    function publish(use: Film["use"], onBottom: boolean, copper?: number) {
      if (use==="dimension") {
        fabrication.push({use,onBottom,boardLayers:codes,process:true,widthMm:board.units.rawToMm(raw)});
        return;
      }
      const key = [use,onBottom,copper].join("/");
      targets.set(key,targets.has(key) ? null : { use,onBottom,copper,boardLayers:codes,
        process:copper === undefined,widthMm:board.units.rawToMm(raw) });
    }
    if (member && (member.use === "outline" || member.use === "silk" || member.use === "assembly" ||
        member.use === "pastemask" || member.use === "soldermask" || member.use === "dimension")) {
      publish(member.use,member.onBottom);
      continue;
    }
    // DESIGN_OUTLINE 不是 OUTLINE。只接受同面 BOARD、PACKAGE 和 EA01
    // 组成的完整阻焊片，额外 PIN、跨面组合或缺成员均不使用此路径。
    if (!newer && codes.size === 3 && codes.has(0xea01)) {
      for (const bottom of [false,true]) {
        const side = bottom ? 256 : 0;
        if (codes.has(0xee01-side) && codes.has(0xf409-side)) publish("soldermask",bottom);
      }
    }
    if (!codes.has(0xfd01)) continue;
    function select(use: Film["use"], onBottom: boolean, members: number[], copper?: number) {
      if (codes.size !== members.length+1 || !members.every(k => codes.has(k))) return;
      publish(use,onBottom,copper);
    }
    for (const bottom of [false,true]) {
      const side = bottom ? 256 : 0;
      const art = [...codes].filter(c => !((c&255) === 7 && board.manufacturingSubNames?.[c>>>8]));
      if (art.includes(0xf709-side) && art.includes(0xf101-side) &&
          art.every(c => [0xfd01,0xf709-side,0xf101-side,0xfb0d-side].includes(c)))
        publish("silk",bottom);
    }
    select("silk",false,[0xfb0d,0xf709]);
    select("silk",true,[0xfa0d,0xf609]);
    select("soldermask",false,[0xfd0c,0xf409]);
    select("soldermask",true,[0xfc0c,0xf309]);
    // 主导入已有本层唯一铜片。其它同层 FILM 的板框和笔宽不能混入。
    if (copperFilms) continue;
    for (let j = 0; j < board.copperCount; j++) {
      if (board.plotNegByLayer[j]) continue;
      const etch = [j*256+6,j*256+12,j*256+18];
      select("outline",false,etch,j);
      if (!j) select("outline",false,[...etch,0xf409],j);
    }
  }
  // 17.2 有 FILM 哨兵但首键为空时，按同面 PACKAGE、BOARD 和 REFDES 读取丝印。
  // 有首键的断链不能视作无制片。零宽默认笔径先取整到原板网格。
  if (!newer && u32(data,0xac) && !u32(data,0xb0)) {
    // 无制片声明时读取实例自己的阻焊与钢网实填链，不投影封装定义。
    nativeOpenings(data,start,board,placed,definitions);
    const grid = board.units.rawToMm(1);
    const widthMm = Math.max(1,Math.round(0.1/grid))*grid;
    for (const onBottom of [false,true]) {
      const boardLayers = new Set(onBottom ? [0xf609,0xf001,0xfa0d] : [0xf709,0xf101,0xfb0d]);
      targets.set(["silk",onBottom,undefined].join("/"),{use:"silk",onBottom,process:true,boardLayers,widthMm});
    }
  }
  // 组合铜片的 DRAWING FORMAT 不替代同片的 BOARD GEOMETRY/OUTLINE。
  // 按已解析的物理铜片投影板级与放置实例，定义侧图形不直接进入板坐标。
  copperFilms?.forEach((film,layer) => {
    if (!film?.outline || film.negative) return;
    const outline: Film = { use:"outline",onBottom:false,copper:layer,
      boardLayers:new Set([0xfd01]),widthMm:board.units.rawToMm(film.width) };
    targets.set(["outline",false,layer].join("/"),outline);
  });
  // 同用途的制板图按 MANUFACTURING 声明的 NCLEGEND 物理层跨独立发布。
  for (const page of fabricationPages16(fabrication,board.manufacturingSubNames,board.copperCount)) {
    targets.set("dimension/"+(page.fabSheet ?? 0), {...page,use:"dimension"});
  }
  for (const film of targets.values()) {
    if (!film) continue;
    const members = new Map([...film.boardLayers!].map(k => [k,film]));
    // 只有铜片的轮廓投影限定为旧式 OUTLINE，独立板框片使用完整成员和自己的制片笔宽。
    const view = film.use === "outline" && film.copper !== undefined ? { ...film,boardLayers:new Set([0xfd01]) } : film;
    const lines = silkLines16(data,board,start,placed,new Map(),[],members,view,definitions);
    const use = film.use;
    if (use === "outline" && film.copper !== undefined) {
      // OUTLINE 既可由 LINE 组成，也可由独立闭合 SHAPE 或 RECT 组成。
      const shapes = drawingShapes16(data,start,board,placed,new Map([[0xfd01,view]]),definitions);
      if (!lines.length && !shapes.length) continue;
      board.filmOutlineByLayer[film.copper] = false;
      for (const g of [...lines,...shapes]) board.gfx.push({ ...g, use:"etch", layerIndex:film.copper });
      continue;
    }
    const onBottom = film.onBottom;
    // 同一工艺层上的不同页共用板框，但不能互相清掉已生成的图元。
    const page=film.fabSheet ? {fabSheet:film.fabSheet} : {};
    board.gfx = board.gfx.filter(g => g.use !== use || !!g.onBottom !== onBottom || g.fabSheet!==film.fabSheet);
    board.texts = board.texts.filter(t => t.use !== use || !!t.onBottom !== onBottom || t.fabSheet!==film.fabSheet);
    // PIN 与 VIA CLASS 独立。仅删去未入选的本面工艺槽，保留导体槽。
    if (use === "soldermask" || use === "pastemask") {
      const side=Number(onBottom), paste=use === "pastemask";
      const slot=(paste ? -3 : -1)-side;
      // 图形阻焊片并未选择 PIN。剔除本面对应技术槽，不能影响铜、钢网或背面开窗。
      if (!paste && members.has(0xea01) && !members.has(0xfd0c-256*side))
        for (const pad of board.pads) pad.layerGeometries = pad.layerGeometries.filter(l => l.layerIndex !== slot);
      if (!members.has((paste ? 0xfb12 : 0xfd12)-256*side))
        for (const via of board.vias) via.layerGeometries = via.layerGeometries.filter(l => l.layerIndex !== slot);
    }
    for (const line of lines) board.gfx.push({ ...line,...page,filmMember16:true });
    for (const shape of drawingShapes16(data,start,board,placed,members,definitions)) board.gfx.push({ ...shape,...page,filmMember16:true });
    if (use === "dimension") readDrillSymbols172(data,start,board,film.boardLayers!,film.widthMm,film);
    if (font < 0) continue;
    // STR_WRAP links are anchored by the board or the placed symbol. Check the reverse string link too.
    const heads = new Map([[u32(data, header + 0x8c),u32(data, header + 0x90)]]);
    for (const [id,off] of instances) if (off >= 0) heads.set(id,u32(data,off+52));
    const mm = (addr: number) => board.units.rawToMm(i32(data,addr));
    for (const [owner,head] of heads) {
      const list = chain(data,labels,owner,head);
      for (const at of list) {
        const h = u32(data,at);
        if ((h & 65535) !== 0x30 || !members.has(h >>> 16) || at+extra+56 > data.length || u32(data,at+12) !== owner) continue;
        const str = strings.get(u32(data,at+extra+28)) ?? -1;
        if (str < 0 || u32(data,str) !== h+1 || u32(data,str+8) !== u32(data,at+4) ||
            u32(data,str+12) !== u32(data,at+extra+40) || u32(data,str+16) !== u32(data,at+extra+44)) continue;
        // The length includes a trailing NUL. It contributes no advance to centered text.
        const length = u32(data,str+20) >>> 16, block = data[at+20]!, align = data[at+22]!;
        if (!length || str+24+extra+length > data.length || !block || block > u32(data,font+16) || align < 1 || align > 3) continue;
        const text = data.toString("latin1",str+24+extra,str+24+extra+length).split("\0")[0]!;
        const item = font+32+extra+(block-1)*64, heightMm = mm(item+8), charWidthMm = mm(item+12);
        const advanceMm = charWidthMm+mm(item+16), strokeMm = mm(item+28) || film.widthMm;
        if (!text || heightMm<=0 || charWidthMm<=0 || advanceMm<=0 || strokeMm<=0) continue;
        board.texts.push({ use,onBottom,text,...page,filmMember16:true,refdes:((h>>>16)&255) === 13 ? text : undefined,
          heightMm,charWidthMm,advanceMm,strokeMm,strokeGridMm:board.units.rawToMm(1),
          xMm:mm(at+extra+40),yMm:mm(at+extra+44),angleDeg:i32(data,at+extra+52)/1000,
          // 25.1 镜像标志是样式高字节的 bit 1，bit 0 可以单独置位。
          mirror:newer ? !!(data[at+23]! & 2) : !!data[at+23],
          align:align === 3 ? "center" : align === 2 ? "right" : "left" });
      }
    }
  }
  if (!copperFilms) return;
  const valid = (code: number) => {
    const kind = code & 255, sub = code >>> 8;
    // 内置 BOARD GEOMETRY 子类使用固定编号。0xea01 与 0xe901 不在用户子类表里，同片成员必须整组发布。
    if (kind === 1) return [0xea01, 0xe901, 0xfa01, 0xfc01, 0xfc04, 0xfb01, 0xf901, 0xef01].includes(code) ||
      (sub < 0xf9 && !!board.boardSubNames?.[sub]);
    if (kind === 4) return sub >= 0xf9 || !!board.drawingSubNames?.[sub];
    if (kind === 7) return [0xfd07, 0xf807, 0xf707, 0xf007].includes(code) || !!board.manufacturingSubNames?.[sub];
    // 17.2 的装配面、引脚编号和 KEEPIN/KEEPOUT 属于系统子类，不占用户字典项。
    // 仅承认有明确定义的 class/subclass 对，未知成员仍阻止整组发布。
    if (!newer && [0xf909, 0xfc09, 0xfd09, 0xfd0a, 0xfb0b, 0xfc0b, 0xfd0b,
      0xfc0d, 0xfd0d, 0xfd0e].includes(code)) return true;
    // ROUTE / VIA KEEPOUT 既可选 ALL，也可逐一列出明确的物理铜层。
    if (u32(data,0) === 0x140400 && (kind === 15 || kind === 19))
      return sub === 0xfd || sub < board.copperCount;
    if (kind === 9) return !!board.packageSubNames?.[sub];
    return false;
  };
  // 放置 +48 指向首脚，SYMBOL +24 是后继，+28 回指放置。链不完整时不发布局部结果。
  // 文字已经位于板坐标系，模板中的同名编号不能跟随实例重复出片。
  const pinHeads: Index = new Map();
  if (pinNumbers) for (const [owner,at] of instances) {
    if (at < 0) continue;
    const group = chain(data,pinSymbols,owner,u32(data,at+48),24);
    if (group.some(p=>u32(data,p+28)!==owner || !u32(data,p+36))) continue;
    for (const p of group) pinHeads.set(u32(data,p+4),u32(data,p+60));
  }
  copperFilms.forEach((film, layer) => {
    const formats = film?.drawingFormats;
    if (!film || !formats?.length || layer >= board.copperCount || !formats.every(valid)) return;
    const target: OutlineFilm16 = { use: "etch", onBottom: false, copperLayer: layer, process: true,
      boardLayers: new Set(formats), widthMm: board.units.rawToMm(film.width) };
    // NC 孔标是这张复合片自身的曝光，禁止把制板图整页复制到铜层。
    if (!film.negative) readDrillSymbols172(data,start,board,target.boardLayers!,target.widthMm,target);
    const members = new Map(formats.map(code => [code, target]));
    const lines = silkLines16(data, board, start, placed, new Map(), [], members, target, definitions);
    const shapes = drawingShapes16(data, start, board, placed, members, definitions);
    for (const g of [...(u32(data,0)===0x140400 ? shapes : shapes.flatMap(filmFrameFaces)), ...lines]) board.gfx.push({ ...g, use: "etch", layerIndex: layer, filmMember16: true });
    if (font < 0) return;
    const heads = new Map([[u32(data, header + 0x8c), u32(data, header + 0x90)]]);
    for (const [id, off] of instances) if (off >= 0) heads.set(id, u32(data, off + 52));
    const mm = (addr: number) => board.units.rawToMm(i32(data, addr));
    // 与板级、元件文字分别遍历。引脚只发布本子类，且每个链节点均须回到同一脚。
    const sources = members.has(0xf909) ? [heads,pinHeads] : [heads];
    for (const source of sources) for (const [owner, head] of source) {
      const list = chain(data, labels, owner, head);
      if (source===pinHeads && list.some(at=>u32(data,at+12)!==owner)) continue;
      for (const at of list) {
        const h = u32(data, at);
        if (source===pinHeads && h!==0xf9090030) continue;
        if ((h & 65535) !== 0x30 || !members.has(h >>> 16) || at + extra + 56 > data.length || u32(data, at + 12) !== owner) continue;
        const str = strings.get(u32(data, at + extra + 28)) ?? -1;
        if (str < 0 || u32(data, str) !== h + 1 || u32(data, str + 8) !== u32(data, at + 4) ||
            u32(data, str + 12) !== u32(data, at + extra + 40) || u32(data, str + 16) !== u32(data, at + extra + 44)) continue;
        const length = u32(data, str + 20) >>> 16, block = data[at + 20]!, align = data[at + 22]!;
        if (!length || str + 24 + extra + length > data.length || !block || block > u32(data, font + 16) || align < 1 || align > 3) continue;
        const text = data.toString("latin1", str + 24 + extra, str + 24 + extra + length).split("\0")[0]!;
        const item = font + 32 + extra + (block - 1) * 64, heightMm = mm(item + 8), charWidthMm = mm(item + 12);
        const advanceMm = charWidthMm + mm(item + 16), strokeMm = mm(item + 28) || target.widthMm;
        if (!text || heightMm <= 0 || charWidthMm <= 0 || advanceMm <= 0 || strokeMm <= 0) continue;
        board.texts.push({ use: "etch", onBottom: false, copperLayer: layer, text, filmMember16: true,
          heightMm, charWidthMm, advanceMm, strokeMm, strokeGridMm: board.units.rawToMm(1),
          xMm: mm(at + extra + 40), yMm: mm(at + extra + 44), angleDeg: i32(data, at + extra + 52) / 1000,
          mirror: newer ? !!(data[at + 23]! & 2) : !!data[at + 23],
          align: align === 3 ? "center" : align === 2 ? "right" : "left" });
      }
    }
  });
}
