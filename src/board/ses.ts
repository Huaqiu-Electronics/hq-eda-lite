import { atomAt, child, children, head, parseKicadSexpr, type KicadNode } from "../kicad/sexp";
import { boardError, type BoardEdit, type Row } from "./boardEdit";
import { insertTrack, trackRows } from "./hqpcbxEdit";
import { conductorLayers } from "./layerSpan";
import { createRoundViaStack } from "./roundVia";
import { resolveQualifiedViaPadstacks } from "./viaPadstacks";
import { insertVia } from "./vias";

type Point = { x: number; y: number };
type Wire = { net: string; layer: string; width: number; points: Point[] };
type Via = Point & { net: string; name: string };

function numeric(node: KicadNode, at: number) {
  const value = atomAt(node, at);
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(+value))
    throw boardError(400, "SES " + head(node) + " 数值无效");
  return Number(value);
}

/** SES 坐标是分辨率计数，区别于 DSN 的物理尺寸。直接量化到 nm，避免重复舍入。 */
function resolution(node?: KicadNode) {
  if (!node) return 100; // V5 缺省每 µm 10 个计数
  const unit = atomAt(node, 1).toLowerCase();
  const nm = new Map([["um", 1000], ["mm", 1e6], ["mil", 25400], ["inch", 25400000]]).get(unit);
  const count = numeric(node, 2);
  if (!nm || count <= 0) throw boardError(400, "SES resolution 无效");
  return nm / count;
}

function length(node: KicadNode, at: number, scale: number) {
  const raw = numeric(node, at) * scale;
  const value = Math.sign(raw) * Math.round(Math.abs(raw));
  if (!Number.isSafeInteger(value)) throw boardError(400, "SES 尺寸超出范围");
  return value;
}

function point(node: KicadNode, at: number, scale: number) {
  return { x: length(node, at, scale), y: length(node, at + 1, scale) };
}

function readPath(node: KicadNode, net: string, scale: number): Wire {
  const layer = atomAt(node, 1).trim();
  const width = length(node, 2, scale);
  if (!layer || width <= 0) throw boardError(400, "SES path 缺少层或线宽无效");
  const points: Point[] = [];
  for (let i = 3; i < node.kids.length; i += 2) {
    const p = point(node, i, scale), last = points.at(-1);
    if (!last || last.x !== p.x || last.y !== p.y) points.push(p);
  }
  if (!points.length) throw boardError(400, "SES path 缺少坐标");
  return { net, layer, width, points };
}

/** 只接受 routes 中 network_out 的布线，忽略 placement 和 library_out 中的同名几何。 */
export function parseSes(text: string) {
  let root: KicadNode;
  try {
    // Specctra 的 string_quote 声明里是单个引号字符，并非字符串的起始符。
    root = parseKicadSexpr(text.trim().replace(/\(\s*string_quote\s+\\?"\s*\)/gi, "(string_quote)"), true);
  } catch (error) {
    throw boardError(400, "SES 语法错误 " + String(error));
  }
  if (!["session", "routes", "network_out"].includes(head(root))) throw boardError(400, "无效的 SES 文件");
  const routes = child(root, "routes") ?? root;
  const scale = resolution(child(routes, "resolution") ?? child(root, "resolution"));
  const output = head(routes) === "network_out" ? routes : child(routes, "network_out");
  if (!output) throw boardError(400, "SES 缺少 network_out");
  const wires: Wire[] = [], vias: Via[] = [];
  for (const node of children(output, "net")) {
    const net = atomAt(node, 1).trim();
    if (!net) throw boardError(400, "SES 缺少网络名");
    for (const item of node.kids.slice(2)) {
      if (head(item) === "via") {
        const name = atomAt(item, 1).trim() || "Via";
        if (/[\r\n\0]/.test(name)) throw boardError(400, "SES 过孔名称无效");
        vias.push({ net, name, ...point(item, 2, scale) });
      } else if (head(item) === "wire") {
        const paths = children(item, "path");
        if (!paths.length) throw boardError(400, "SES wire 缺少 path");
        for (const path of paths) wires.push(readPath(path, net, scale));
      } else if (head(item) === "path") {
        wires.push(readPath(item, net, scale));
      }
    }
  }
  // FreeRouting 在过孔处可能保留单点 path。它不产生线段，也不参与换层推断。
  const paths = wires.filter(w => w.points.length >= 2);
  if (!paths.length && !vias.length) throw boardError(400, "SES 不含可导入的走线或过孔");
  return { wires: paths, vias };
}

function layerMap(board: BoardEdit, copper: string[]) {
  const layers = new Map<string, number>();
  for (const row of board.rows("layer")) {
    if (!Number(row.is_conductor)) continue;
    for (const name of [row.layer_id, row.cad_layer_name, row.logical_layer_name]) {
      if (name) layers.set(name.toLowerCase(), Number(row.layer_id));
    }
  }
  // F.Cu/B.Cu 对应物理首尾层，不能把多层板的第二层当成底层。
  for (const key of ["f.cu", "front", "top"]) layers.set(key, +copper[0]);
  for (const key of ["b.cu", "back", "bottom"]) layers.set(key, +copper.at(-1)!);
  return layers;
}

function viaStacks(board: BoardEdit, vias: Via[], copper: string[]) {
  const stacks = new Set(board.rows("padstack_def").flatMap(r => [r.padstack_name, r.definition_key]));
  if (vias.length && copper.length < 2) throw boardError(400, "SES 通孔需要至少两个导体层");
  // 与 V5 一致，优先复用同名孔。缺少定义时新建 0.8/0.4 mm 的圆形通孔。
  const layers = copper.map(Number);
  for (const { name } of vias) {
    if (stacks.has(name)) continue;
    createRoundViaStack(board, name, 0.8, 0.4, layers[0], layers.at(-1)!, layers);
    stacks.add(name);
  }
  return new Map(resolveQualifiedViaPadstacks(board).map(s => [s.name, s]));
}

/** 调用方持有工程锁并提供一个草稿事务。路径、孔定义和过孔一起提交或回滚。 */
export function importSes(board: BoardEdit, { wires, vias }: ReturnType<typeof parseSes>) {
  if (board.rows("global").some(r => r.key === "DesignReadOnly" && r.value.trim() === "1"))
    throw boardError(403, "board is DesignReadOnly");
  const copper = conductorLayers(board);
  if (!copper.length) throw boardError(400, "工程缺少导体层");
  const layers = layerMap(board, copper);
  // 优先精确匹配；仅在大写形式唯一时兼容 V5 不区分大小写的查找。
  const nets = new Map<string, Row>();
  const folded = new Map<string, Row | null>();
  for (const row of board.rows("constraint_net")) {
    const name = row.netname?.trim();
    if (!name) continue;
    nets.set(name, row);
    const upper = name.toUpperCase();
    folded.set(upper, folded.has(upper) ? null : row);
  }
  const unbound = new Set<string>();
  function resolveNet(name: string): Row {
    const net = nets.get(name) ?? folded.get(name.toUpperCase());
    if (net === null) throw boardError(409, "SES 网络名不唯一 " + name);
    if (net) return net;
    // 按 V5 保留无匹配网络的几何，同时在响应中列出未绑定的网络。
    unbound.add(name);
    return { id: "0", netname: name };
  }

  // 按网络和端点建立索引，显式过孔优先；只在同网折线端点换层时补孔。
  const key = (name: string, p: Point) => JSON.stringify([resolveNet(name).netname, p.x, p.y]);
  const holes = new Map(vias.map(v => [key(v.net, v), v]));
  const explicit = holes.size;
  const ends = new Map<string, number>();
  let segmentCount = 0;
  for (const wire of wires) {
    const layer = layers.get(wire.layer.toLowerCase());
    if (layer === undefined) throw boardError(400, "未知 SES 导体层 " + wire.layer);
    const net = resolveNet(wire.net);
    const rows = trackRows(wire.points, layer, wire.width, net.id);
    insertTrack(board, net.netname, rows);
    segmentCount += rows.segCount;
    for (const p of [wire.points[0], wire.points.at(-1)!]) {
      const k = key(wire.net, p);
      if (ends.has(k) && ends.get(k) !== layer && !holes.has(k))
        holes.set(k, { net: wire.net, name: "Via", ...p });
      ends.set(k, layer);
    }
  }
  if (holes.size) {
    const stacks = viaStacks(board, [...holes.values()], copper);
    for (const via of holes.values()) {
      const chosen = stacks.get(via.name);
      if (!chosen) throw boardError(409, "无法使用同名过孔焊盘栈 " + via.name);
      insertVia(board, resolveNet(via.net), chosen, via.x, via.y);
    }
  }
  return { wireCount: wires.length, segmentCount, viaCount: holes.size,
    inferredViaCount: holes.size - explicit, unboundNets: [...unbound] };
}
