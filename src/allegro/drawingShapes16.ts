import { isLayout25, listShift } from "./layout25.js";
import { mergeDrawingCaps } from "./drawingCaps16.js";
import { i32, u32 } from "./buf.js";
import { readBoundaryRing } from "./ring16.js";
import { rectangle } from "./filmShapes16.js";
import { emptyPt, type AllegroBoard, type AllegroGfx } from "./types.js";

/** Native16 has separate unfilled and filled drawing lists.
 * SHAPE flags at +40 are independent of the width of the first segment. */
export function drawingShapes16(data: Buffer, start: number, board: Pick<AllegroBoard, "units">,
                                placed: ReadonlySet<number>, films: ReadonlyMap<number, import("./silkFilm16.js").OutlineFilm16>,
                                compKeys?: ReadonlyMap<number,number>, nativeOpenings = false): AllegroGfx[] {
  const result: AllegroGfx[] = [];
  if (!films.size || start < 0 || data.length < 0x7c) return result;
  // 17.2 RECT gains one word, instance list and SHAPE first-edge fields gain two.
  const header = listShift(u32(data,0));
  const v17 = (u32(data,0) >>> 16) === 0x14 || isLayout25(u32(data,0));
  if (data.length < header + 0x7c) return result;
  const shift = v17 ? 4 : 0;
  const hatches = new Map<number,number>();
  const voids = new Map<number, number>();
  const figures = new Map<number,Map<number,number>>();
  const edgesByParent = new Map<number,Map<number,number>>(), instances = new Map<number,number>();
  function put(map: Map<number,number>, at: number) {
    const key = u32(data,at+4);
    if (key) map.set(key,map.has(key) ? -1 : at);
  }
  for (let i = start; i + 16 <= data.length; i += 4) {
    const tag = u32(data,i), type = tag & 65535;
    const id = u32(data,i+4);
    if (type === 0x2d && placed.has(id) && i+56+shift*2 <= data.length &&
        (!compKeys?.has(id) || compKeys.get(id) === u32(data,i+12))) put(instances,i);
    if (!v17 && type === 0x20 && films.has(tag >>> 16)) put(hatches,i);
    if (type === 0x34 && i+24+shift <= data.length) put(voids,i);
    // 状态位 0x02 不改变父键和 next。非成员 RECT 也须参与整链校验。
    if (type === 0x28 || type === 0x24 || type === 0x0e || type === 0x228 || type === 0x20e || type === 0x224) {
      const parent = u32(data,i+12);
      if (placed.has(parent) || parent === u32(data, header + 0x54) || parent === u32(data, header + 0x74)) {
        if (!figures.has(parent)) figures.set(parent,new Map());
        put(figures.get(parent)!,i);
      }
    }
    // 16.x 的直线段也可能保留位 30。仅在判型时去掉该位，弧方向仍从源记录读取。
    const edgeType = !v17 ? tag & ~0x40000000 : tag;
    if (tag === 1 || tag === 0x40000001 || (edgeType >= 21 && edgeType <= 23)) {
      // 段键只在本 SHAPE、VOID 或填充线链内解析。不同父键的载荷不能遮掉有效段。
      const parent = u32(data,i+12);
      if (!parent) continue;
      let bucket = edgesByParent.get(parent);
      if (!bucket) edgesByParent.set(parent,bucket = new Map());
      put(bucket,i);
    }
  }
  // 交叉填充的外框与内部笔画各自成链。内部笔画可以不相接，不补线、不重算间距。
  function strokes(owner: number, first: number, film: AllegroGfx, boundary: boolean) {
    const edges = edgesByParent.get(owner);
    if (!edges) return;
    const seen = new Set<number>(), paths: AllegroGfx[] = [];
    for (let k = first; k !== owner;) {
      const at = edges.get(k) ?? -1;
      if (!k || at < 0 || seen.has(k) || at+40 > data.length || u32(data,at+12) !== owner) return;
      seen.add(k);
      const width = i32(data,at+20);
      if (width <= 0 || (u32(data,at) & 255) === 1) return;
      const mm = (offset: number) => board.units.rawToMm(i32(data,at+offset));
      const a = { ...emptyPt(), xMm:mm(24), yMm:mm(28) };
      const b = { ...emptyPt(), xMm:mm(32), yMm:mm(36) };
      const prev = paths.at(-1)?.pts[1];
      if (boundary && prev && (prev.xMm !== a.xMm || prev.yMm !== a.yMm)) return;
      paths.push({ ...film, widthMm:board.units.rawToMm(width), closed:false, filled:false, pts:[a,b] });
      k = u32(data,at+8);
    }
    if (!paths.length) return;
    const a = paths[0]!.pts[0]!, b = paths.at(-1)!.pts[1]!;
    if (boundary && (paths.length < 3 || a.xMm !== b.xMm || a.yMm !== b.yMm)) return;
    return paths;
  }
  function list(owner: number, key: number, pkg: boolean, filled: boolean) {
    const seen = new Set<number>(), batch: AllegroGfx[] = [];
    const shapes = new Map<number,AllegroGfx[]>();
    if (!owner || !key) return;
    while (key !== owner) {
      const at = figures.get(owner)?.get(key) ?? -1;
      if (at < 0 || seen.has(key) || u32(data,at+12) !== owner) return;
      seen.add(key);
      const tag = u32(data,at), layer = tag >>> 16, type = tag & 65535;
      const id = key;
      key = u32(data,at+8);
      // 无工艺片时只补已验证的实填 SHAPE。16.6 使用板头链，17.2 使用已放置实例链。
      if (nativeOpenings && (!filled || pkg !== v17 || type !== 0x28 || at+44 > data.length || u32(data,at+(v17 ? 20 : 40)) !== 1)) continue;
      const film = films.get(layer), cls = layer & 255;
      if (!film) continue;
      // 16.x 板级实填链可以直接持有同面的封装丝印，坐标已在板上，不再套实例变换。
      const boardSilk = (u32(data,0) >>> 16) === 0x13 && filled && type === 0x28 &&
        film.use === "silk" && layer === (film.onBottom ? 0xf609 : 0xf709);
      if (!film.process && !boardSilk && cls !== 1 && cls !== 15 && ((!pkg && !v17) || (cls !== 9 && cls !== 13))) continue;
      const { use, onBottom } = film;
      if (at + (type === 0x24 ? 52+shift : 44+shift*2) > data.length) return;
      const widthMm = filled ? 0 : film.widthMm;
      const gfx: AllegroGfx = { layerIndex: 0, use, onBottom, widthMm, closed: true,
        filled, pts: [] };
      // 模式 2 只用同层互指的 0x20 和完整直线链。带 VOID 或未知载荷不作实填。
      if (!v17 && filled && type === 0x28 && u32(data,at+40) === 2) {
        const hatch = u32(data,at+36), pos = hatches.get(hatch) ?? -1;
        if (u32(data,at+28) || pos < 0 || (u32(data,pos) >>> 16) !== layer || u32(data,pos+8) !== id) continue;
        const frame = strokes(id,u32(data,at+32),gfx,true);
        const lines = strokes(hatch,u32(data,pos+12),gfx,false);
        if (frame && lines) {
          for (const item of frame) batch.push(item);
          for (const item of lines) batch.push(item);
        }
        continue;
      }
      // 原生丝印的填充矩形与贴装片共用 0x0e，不能沿用空心 RECT 的描边路径。
      const silkRect = !v17 && use === "silk" && type === 0x0e;
      if ((type === 0x0e || type === 0x20e) && filled && (use === "placement" || film.process || silkRect)) {
        // 与 ETCH FRECT 共用 17.2 布局，角度是末尾的有符号毫度字。
        const native172=(u32(data,0)&0xffffff00)===0x140400;
        if (at + (native172 ? 68 : v17 ? 52 : 60) > data.length) return;
        const mm = (off: number) => board.units.rawToMm(i32(data,at+off));
        // 原生对角点相对于首角旋转，不能绕外包中心旋转。
        const origin = v17 ? 36 : 28;
        const x = mm(origin), y = mm(origin+4), u = mm(origin+8), v = mm(origin+12);
        if (x === u || y === v) return;
        const rad = v17 && !native172 ? 0 : i32(data,at+origin+28) * Math.PI / 180000;
        const c = Math.cos(rad), s = Math.sin(rad);
        const pt = (a: number, b: number) => ({ ...emptyPt(),
          xMm: x + (a-x)*c - (b-y)*s, yMm: y + (a-x)*s + (b-y)*c });
        gfx.pts = [pt(x,v),pt(u,v),pt(u,y),pt(x,y)];
        gfx.holes = [];
      } else if (type === 0x24 && !filled) {
        const rect = rectangle(data,at+shift,board.units,true);
        if (!rect) return;
        // The stored diagonal is in the unrotated frame. Rotate around the first corner.
        const rad = i32(data,at+48+shift) * Math.PI / 180000;
        const a = rect[0]!, c = Math.cos(rad), s = Math.sin(rad);
        gfx.pts = rect.slice(1).map(p => {
          const x = p.xMm - a.xMm, y = p.yMm - a.yMm;
          return { ...p, xMm: a.xMm + x*c - y*s, yMm: a.yMm + x*s + y*c };
        });
      } else if ((type === 0x28 || ((use === "placement" || film.process) && type === 0x228)) && u32(data,at+(v17 ? 20 : 40)) === Number(filled)) {
        const first = u32(data,at+32+shift*2);
        const edges = edgesByParent.get(id);
        if (!edges) return;
        // 仅板框制片上的 CUTOUT 描边可用两条对弧。保留原始弧端点和方向。
        const cutout = (u32(data,0) >>> 8) === 0x1404 && layer === 0xe901 && use === "outline" && !filled;
        // 17.2 实填丝印允许一弧一弦闭合，保留内孔。普通板框和铜层仍须满足原有条件。
        const chord = (u32(data,0) >>> 8) === 0x1404 && filled && use === "silk";
        const role = cutout ? "cutout" : chord ? "drawingChord" : "outline";
        const ring = readBoundaryRing(data,board.units,edges,id,first,role,shift,false);
        if (!ring) return;
        // +28 is the VOID list, distinct from the outer segment key at +32.
        gfx.holes = [];
        const visited = new Set<number>();
        for (let k = u32(data,at+28+shift*2); k && k !== id;) {
          const hole = voids.get(k) ?? -1;
          if (hole < 0 || visited.has(k) || u32(data,hole+12) !== id || (u32(data,hole) >>> 16) !== layer) return;
          visited.add(k);
          const holeEdges = edgesByParent.get(k);
          if (!holeEdges) return;
          const inner = readBoundaryRing(data,board.units,holeEdges,k,u32(data,hole+20+shift),"drawingChord",shift,false);
          if (!inner) return;
          const firstHole = holeEdges.get(u32(data,hole+20+shift))!;
          gfx.holes.push(u32(data,firstHole+8) === k && inner[1]!.isArc ? inner.slice(-1) : inner.slice(1));
          k = u32(data,hole+8);
          if (!k) return;
        }
        // G36 uses the source start point for a full turn. A standalone
        // stroked circle instead uses the centre and the native radius.
        const edge = edges.get(first)!;
        if (filled && (film.process || use === "silk" || use === "placement") && u32(data,edge+8) === id && ring[1]!.isArc) {
          gfx.pts = ring.slice(-1);
        } else if (!gfx.holes.length && u32(data,edge+8) === id && ring[1]!.isArc) {
          const p = ring[1]!;
          gfx.pts = [{ ...emptyPt(), xMm: p.cxMm, yMm: p.cyMm }];
          gfx.radiusMm = p.radiusMm;
        } else gfx.pts = ring.slice(1);
      } else continue;
      // 只在同一父链的同一源层内合并，禁止跨放置或跨胶片借用图形。
      if (filled && !v17 && type===0x28 && (use==="silk" || use==="assembly" || use==="placement")) {
        if (!shapes.has(layer)) shapes.set(layer,[]);
        shapes.get(layer)!.push(gfx);
      }
      if (filled || widthMm > 0) batch.push(gfx);
    }
    const merged = new Map<AllegroGfx,AllegroGfx | undefined>();
    for (const group of shapes.values()) {
      // 先剔除与整圆严格分离的线性轮廓。其余候选交给几何核验，外接框只用于排除。
      const disk=group.find(g=>g.pts.length===1 && g.pts[0]!.isArc && g.holes?.length);
      if (!disk) continue;
      const {cxMm:x,cyMm:y,radiusMm:r}=disk.pts[0]!;
      const local=group.filter(g=>g.pts.some(p=>p.isArc) ||
        !(g.pts.every(p=>p.xMm<x-r) || g.pts.every(p=>p.xMm>x+r) ||
          g.pts.every(p=>p.yMm<y-r) || g.pts.every(p=>p.yMm>y+r)));
      const face=mergeDrawingCaps(local);
      if (!face) continue;
      for (const g of local) merged.set(g,g===local[0] ? face : undefined);
    }
    for (const g of batch) {
      const item=merged.has(g) ? merged.get(g) : g;
      if (item) result.push(item);
    }
  }
  list(u32(data, header + 0x74),u32(data, header + 0x78),false,false);
  list(u32(data, header + 0x54),u32(data, header + 0x58),false,true);
  for (const [id,at] of instances) {
    if (at < 0) continue;
    list(id,u32(data,at+48+shift*2),true,false);
    list(id,u32(data,at+52+shift*2),true,true);
  }
  return result;
}

/** 仅供已确认无独立工艺片的原板使用。复用父键、闭环和孔洞校验，绝不移除 PIN 或 VIA 的工艺槽。 */
export function nativeOpenings(data: Buffer, start: number, board: Pick<AllegroBoard,"units" | "gfx">,
                               placed: ReadonlySet<number>, definitions?: ReadonlyMap<number,number>) {
  const modern = (u32(data,0) >>> 8) === 0x1404;
  const layers = new Map<number,import("./silkFilm16.js").OutlineFilm16>();
  for (const onBottom of [false,true]) {
    const side = onBottom ? 256 : 0;
    for (const use of ["soldermask","pastemask"] as const) {
      if (!modern && use === "pastemask") continue;
      // 已由通用图形扫描发布的封装开窗不可再次落到同面。
      if (modern && board.gfx.some(g => g.use === use && !!g.onBottom === onBottom && g.filled)) continue;
      const code = (modern ? use === "pastemask" ? 0xed09 : 0xf409 : 0xee01) - side;
      if (data.indexOf(Buffer.from([0x28,0,code & 255,code >>> 8]),start) >= 0)
        layers.set(code,{ use, onBottom, widthMm:0, process:true });
    }
  }
  // 原生实填开窗沿用正式外环和内环写入路径，不生成描边。
  for (const g of drawingShapes16(data,start,board,placed,layers,definitions,true))
    board.gfx.push({ ...g, filmMember16:true });
}

/** 无本面制片声明时，读取放置实例填充链中以弧起笔的阻焊开窗。
 * 通用直段索引不能从 ARC 键起步。复用原生闭链和孔验证，不从相邻禁布图形推算开窗。
 */
export function placedMaskArcs16(data: Buffer, start: number, board: Pick<AllegroBoard,"units">,
                                 film: ReturnType<typeof import("./silkFilm16.js").silkFilm16>): AllegroGfx[] {
  if (!film.placed.size) return [];
  const layers = new Map<number, import("./silkFilm16.js").OutlineFilm16>();
  for (const onBottom of [false,true]) {
    const code = onBottom ? 0xf309 : 0xf409;
    const key = ["soldermask",onBottom,undefined,undefined].join("/");
    // 已选工艺片有独立的成员、孔和面别规则。歧义胶片也不应绕过其排除条件。
    if (film.drawingFilms.has(code) || film.processFilms?.has(key)) continue;
    if (data.indexOf(Buffer.from([0x28,0,9,code >>> 8]),start) < 0) continue;
    layers.set(code, { use:"soldermask", onBottom, widthMm:0 });
  }
  // 非工艺片模式只接受 PACKAGE 实例，首点携带从末点到首点的原生闭合边。
  const paths = drawingShapes16(data,start,board,film.placed,layers,film.compKeys);
  return paths.filter(g => g.filled && g.closed && g.pts.length > 1 && g.pts[0]!.isArc);
}
