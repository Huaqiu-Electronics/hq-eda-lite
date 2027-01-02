import { isLayout25, isNative16Family } from "./layout25.js";
import { parallelOffset172 } from "./parallelOffset172.js";
import { u32 } from "./buf.js";
import { readBoundaryRing } from "./ring16.js";
import type { AllegroBoard, AllegroPoly, AllegroPt } from "./types.js";

type CopperBoard = Pick<AllegroBoard, "units" | "pours" | "nets" | "copperCount">
  & Partial<Pick<AllegroBoard, "segs" | "vias">>;

/** Native16 PTR_ARRAY has 100 physical slots. Its free list uses one-based links. */
function liveKeys(data: Buffer, at: number) {
  if (at < 0 || at + 428 > data.length) return;
  const capacity = u32(data, at + 16), count = u32(data, at + 20);
  if (capacity > 100 || count > capacity) return;
  const slot = (i: number) => u32(data, at + 28 + i * 4);
  const free = new Set<number>();
  for (let link = u32(data, at + 24); link; link = slot(link - 1)) {
    if (link > count || free.has(link - 1)) return;
    free.add(link - 1);
  }
  const keys = new Set<number>();
  for (let j = 0; j < count; j++) {
    if (free.has(j)) continue;
    const key = slot(j);
    if (!key || keys.has(key)) return;
    keys.add(key);
  }
  return keys;
}

/** 首个数组回指 TABLE，后续页逐一回指前驱。每一页独立排除空闲槽。 */
export function groupKeys(data: Buffer, arrays: ReadonlyMap<number,number>, table: number) {
  const pages = new Set<number>(), keys = new Set<number>();
  let previous = u32(data,table+4), key = u32(data,table+20);
  while (key) {
    const at = arrays.get(key) ?? -1;
    if (at < 0 || pages.has(key) || u32(data,at+8) !== previous) return;
    const page = liveKeys(data,at);
    if (!page) return;
    for (const member of page) {
      if (keys.has(member)) return;
      keys.add(member);
    }
    pages.add(key);
    previous = key;
    key = u32(data,at+12);
  }
  return keys;
}

/** 17.2 固定槽还包含版本索引，只有明确的 NET 与 ETCH 对象才参与分组。 */
function members172(data: Buffer, arrays: ReadonlyMap<number,number>, table: number,
                    shapes: ReadonlyMap<number,number>, nets: ReadonlyMap<number,string>) {
  if (table + 32 > data.length) return;
  const extra = isLayout25(u32(data,0)) ? 4 : 0;
  let page = u32(data,table+28), previous = u32(data,table+4);
  const pages = new Set<number>(), keys = new Set<number>();
  while (page) {
    const at = arrays.get(page) ?? -1;
    // 首个 PTR_ARRAY 回指 TABLE，续页回指上一页。页间按键连接，已用范围可以不满。
    if (at < 0 || at+extra+428 > data.length || pages.has(page) || u32(data,at+8)!==previous) return;
    const capacity = u32(data,at+16), count = u32(data,at+20);
    if (capacity > 100 || count > capacity) return;
    for (let j=0; j<count; ++j) {
      const k = u32(data,at+28+extra+4*j);
      // 版本索引和空槽可重复。物理岛与网络键则必须在整条链中唯一。
      if (!k || (!shapes.has(k) && !nets.has(k))) continue;
      if (keys.has(k) || (shapes.has(k) && nets.has(k))) return;
      keys.add(k);
    }
    pages.add(page);
    previous = page;
    page = u32(data,at+12);
    if (page && u32(data,0)!==0x140400) return;
  }
  return pages.size ? keys : undefined;
}

/** 16.x 与 17.2 ETCH 可通过 0x26 回指所属 TABLE。只有记录归属、尾键和表键均能核实才接受。
 * 反查全部 ETCH，不能仅遍历数组中的成员，否则缺失的槽会让残组伪装成完整组。
 */
function reverseMembers(data: Buffer, shift: 0 | 4, shapes: ReadonlyMap<number,number>,
                           links: ReadonlyMap<number,number>, tables: ReadonlyMap<number,number>) {
  const byTable = new Map<number,Set<number>>();
  const declared = new Set<number>();
  for (const [owner, at] of shapes) {
    if (at < 0 || at + 52 + shift > data.length) continue;
    let key = u32(data, at+48+shift);
    if (!key) continue;
    declared.add(owner);
    const seen = new Set<number>();
    let table = 0;
    while (key !== owner) {
      const link = links.get(key) ?? -1;
      if (link < 0 || link+20 > data.length || seen.has(key)) break;
      // 16.x 的 +12 是引用目标，+8 的链尾才是所属 ETCH。17.2 插入了单独的 owner。
      if (shift && u32(data,link+12) !== owner) break;
      seen.add(key);
      const target = u32(data,link+12+shift);
      if (tables.has(target)) {
        if (table || tables.get(target)! < 0) break;
        table = target;
      }
      key = u32(data,link+8);
    }
    if (key !== owner || !table) continue;
    const members = byTable.get(table) ?? new Set<number>();
    members.add(owner);
    byTable.set(table, members);
  }
  return { byTable, declared };
}

/** BOUNDARY 的 +28（17.2 为 +36） 是永久 VOID 链，+8 回到所属外形。禁止把 ETCH 派生孔混入。 */
function permanentHoles(data: Buffer, units: AllegroBoard["units"], base: number,
                        voids: ReadonlyMap<number,number>, edges: ReadonlyMap<number,number>,
                        count: number, shift: 0 | 4) {
  const owner = u32(data,base+4), seen = new Set<number>();
  const holes: AllegroPt[][] = [];
  let key = u32(data,base+28+2*shift);
  if (!key && !count) return holes;
  while (key !== owner) {
    const at = voids.get(key) ?? -1;
    if (at < 0 || seen.has(key) || data[at+3] !== data[base+3] ||
        u32(data,at+12) !== owner || (u32(data,at) & 0xffffff) !== 0x150034) return;
    // 校验各孔自身的段父键、精确端点和尾键，任一不完整则拒绝整组。
    if (at+24+shift > data.length) return;
    const ring = readBoundaryRing(data, units, edges, key, u32(data,at+20+shift), "void", shift);
    if (!ring) return;
    holes.push(ring);
    seen.add(key);
    key = u32(data,at+8);
  }
  if (seen.size === count) return holes;
}

/** Keep each resolved ETCH island independent. Only an intact BOUNDARY group can supply its BASE. */
export function linkBases16(data: Buffer, start: number, board: CopperBoard) {
  if (data.length >= 4 && isNative16Family(u32(data, 0))) linkBoundaries(data, start, board, 0);
}

/** 只接受已核实的 17.2 布局。17.4 的数组起点不同。 */
export function linkBases172(data: Buffer, start: number, board: CopperBoard) {
  if (data.length >= 4 && ((u32(data, 0) & 0xffffff00) === 0x140400 || isLayout25(u32(data,0)))) linkBoundaries(data, start, board, 4);
}

/** 共享身份、闭链与完整性校验。shift 只选择本版已知的段头及引用字段位置。 */
function linkBoundaries(data: Buffer, start: number, board: CopperBoard,
                        shift: 0 | 4) {
  if (start < 0 || !board.pours.length) return;
  const bases = new Map<number, number>(), tables = new Map<number, number>();
  const arrays = new Map<number, number>(), shapes = new Map<number, number>();
  const links = new Map<number, number>();
  const edges = new Map<number, number>();
  const voids = new Map<number, number>(), holeCounts = new Map<number, number>();
  function index(map: Map<number, number>, at: number) {
    const key = u32(data, at + 4);
    if (key) map.set(key, map.has(key) ? -1 : at);
  }
  const v172 = shift && (u32(data,0)&0xffffff00) === 0x140400;
  const arc = (at: number) => (u32(data,at)&~0x40000000) === 1;
  for (let i = start; i + 24 <= data.length; i += 4) {
    const tag = u32(data, i), kind = tag & 0xffffff;
    // 只有物理铜层中的 SHAPE / VOID 才可能是组成员。段载荷中的越界层号
    // 须在判重前排除，TABLE、PTR_ARRAY 和 0x26 引用没有该层号字段。
    if ((kind === 0x150028 || kind === 0x060028 || kind === 0x060228 ||
        (tag & 0xff00ff) === 0x150034) && (tag >>> 24) >= board.copperCount) continue;
    // 两条 84 字节 ARC 同父、后继互接、端点连续时，前弧末字属于坐标载荷。
    if (v172 && (kind === 0x150028 || kind === 0x060028 || kind === 0x060228)) {
      const prev = i-80, next = i+4;
      if (prev >= start && next+84 <= data.length && arc(prev) && arc(next) &&
          u32(data,next+8) === u32(data,prev+4) && u32(data,prev+4) &&
          u32(data,next+12) === u32(data,prev+12) && u32(data,prev+12) &&
          u32(data,next+36) === u32(data,prev+28) && u32(data,next+40) === u32(data,prev+32)) continue;
    }
    if (kind === 0x150028 && i + 52 + shift <= data.length) index(bases, i);
    else if (kind === 0x060028 || kind === 0x060228) index(shapes, i);
    else if (tag === 0xc002c) index(tables, i);
    else if (tag === 0x26) index(links, i);
    else if (tag === 0x37) index(arrays, i);
    // 额外核对以父键声明的内孔总数，链表断开时不能误判为空 BASE。
    else if ((tag & 0xff00ff) === 0x150034) {
      index(voids, i);
      const owner = u32(data,i+12);
      holeCounts.set(owner,(holeCounts.get(owner) ?? 0)+1);
    }
  }
  if (!bases.size) return;
  for (let i = start; i + 40 + shift <= data.length; i += 4) {
    const h = u32(data, i);
    // Native16 的直线 0x15 也可带位 30。端点按链序读取，只有弧段使用方向位。
    const flaggedLine = shift === 0 && h === 0x40000015;
    if (h !== 1 && h !== 0x40000001 && !flaggedLine && (h < 21 || h > 23)) continue;
    const owner = u32(data, i + 12);
    const hole = voids.get(owner) ?? -1;
    if (!bases.has(owner) && hole < 0) continue;
    // An aligned payload can contain an edge tag and an owner key.
    // Width is meaningful only for an edge reached from the declared ring head.
    index(edges, i);
  }
  const nets = new Map(board.nets.map(n => [n.key, n.name]));
  const actual = new Map<number, AllegroPoly | undefined>();
  for (const p of board.pours) {
    if (p.sourceKey) actual.set(p.sourceKey, actual.has(p.sourceKey) ? undefined : p);
  }
  const refs = reverseMembers(data, shift, shapes, links, tables);
  // 旧布局已有独立的 BASE 读取。回链证据只用于裁孔，不改变永久孔或未决组的行为。
  const reverse = shift ? refs : undefined;
  const verified16 = new Set<number>();
  // 0x26 已独立证明岛属于动态表。若边界链断开，不能让写入器把
  // ACTUAL 派生避让当成永久孔。后续只有完整组能用 BASE 的孔替换空集。
  if (reverse) {
    for (const members of reverse.byTable.values()) {
      for (const key of members) {
        const island = actual.get(key);
        if (island) island.sourceHoles = [];
      }
    }
  }
  const owners = new Map<number, number>();
  const groups = new Map<number, Set<number>>();
  for (const [id, at] of bases) {
    if (at < 0) continue;
    // BOUNDARY 可直接指向 TABLE，也可经多条 0x26 的 next 到达。
    // 链上任一键重复、类型冲突或成环，都不能发布这组岛的编辑边界。
    let tableId = u32(data, at + 48 + shift);
    const visited = new Set<number>();
    while (tableId && links.has(tableId)) {
      const link = links.get(tableId)!;
      // 17.2 每个 0x26 都必须属于当前边界。+16 指向关联对象，不能用于寻表。
      if (link < 0 || tables.has(tableId) || visited.has(tableId) ||
          (shift && u32(data,link+12) !== id)) {
        tableId = 0;
        break;
      }
      visited.add(tableId);
      tableId = u32(data, link + 8);
    }
    if (!tableId) continue;
    const table = tables.get(tableId) ?? -1;
    // 17.2 TABLE 的链尾和所属对象都回到 BOUNDARY。
    if (table < 0 || u32(data, table + 8) !== id || (shift && u32(data,table+12) !== id)) continue;
    const keys = shift ? members172(data, arrays, table, shapes, nets) : groupKeys(data, arrays, table);
    if (!keys) continue;
    if (reverse) {
      const back = reverse.byTable.get(tableId);
      const forward = [...keys].filter(k => shapes.has(k));
      // 未声明反向关系的旧表仍按正向引用处理。有回链时必须整组一致。
      if (back ? back.size !== forward.length || forward.some(k => !back.has(k))
               : forward.some(k => reverse.declared.has(k))) {
        // 保留各岛的实际段与避让孔，防止写入器把派生开窗复制为永久孔。
        for (const key of [...forward, ...(back ?? [])]) {
          const island = actual.get(key);
          if (island) island.sourceHoles = [];
        }
        continue;
      }
    }
    if (!shift && tableId === u32(data,at+48)) {
      const back=refs.byTable.get(tableId);
      const forward=[...keys].filter(k=>shapes.has(k));
      if (back && back.size===forward.length && forward.every(k=>back.has(k))) verified16.add(id);
    }
    groups.set(id, keys);
    for (const key of keys) {
      if (actual.has(key)) owners.set(key, owners.has(key) ? -1 : id);
    }
  }
  let update: ReturnType<typeof parallelOffset172> | undefined;
  for (const [id, keys] of groups) {
    const at = bases.get(id)!, layer = data[at + 3]!;
    const netKeys = [...keys].filter(k => nets.has(k));
    if (netKeys.length !== 1 || keys.size < 2) continue;
    const net = netKeys[0]!, members: AllegroPoly[] = [];
    for (const key of keys) {
      if (key === net && !actual.has(key)) continue;
      const p = actual.get(key), shape = shapes.get(key) ?? -1;
      if (!p || shape < 0 || owners.get(key) !== id || data[shape + 3] !== layer ||
          p.layerIndex !== layer || p.netName !== nets.get(net)) break;
      members.push(p);
    }
    if (members.length !== keys.size - 1) continue;
    const outer = readBoundaryRing(data, board.units, edges, id, u32(data, at + 32 + 2*shift), "outline", shift);
    if (!outer) continue;
    const holes = permanentHoles(data, board.units, at, voids, edges, holeCounts.get(id) ?? 0, shift);
    if (!holes) continue;
    // 同源岛复用不可变编辑边界，各岛原有的 ACTUAL 孔仍相互独立。
    for (const p of members) {
      if (shift || verified16.has(id)) p.sourceBaseKey = id;
      p.sourceOuter = outer;
      p.sourceHoles = holes;
      // 只处理 17.2 明确的 0x0d01 动态边界状态，未知状态沿用原始实铜。
      if (shift && u32(data, at + 20) === 0x0d01 && board.segs?.length) {
        update ??= parallelOffset172(data, board.segs, board.units, board.vias);
        update(p);
      }
    }
  }
}
