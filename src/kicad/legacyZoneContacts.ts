/** 旧板未记录条件铜环时，在制造导入阶段按 KiCad ZONE_FILLER 的两次检查确定连接层。 */
import { mapLocalIuMm, mmToIu } from "./kicadGerberPlot";
import { expandZoneLayers, mapKicadLayer } from "./layers";
import type { KicadBoard, KicadPad, KicadPt, KicadVia } from "./types";
import { zonePolygons } from "./write/zonePolygons";

type Point = { x: number; y: number };
type Ring = { pts: Point[]; left: number; right: number; bottom: number; top: number };
type Zone = {
  net: number; priority: number; forbidden: boolean;
  outer: Ring; holes: Ring[]; fills: Ring[];
};

/** 与正式几何相同的纳米网格。闭包围盒只用于排除不可能接触的查询。 */
function ring(input: KicadPt[]): Ring {
  let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
  const pts = input.map(p => {
    const x = mmToIu(p.xMm), y = mmToIu(p.yMm);
    left = Math.min(left, x);
    right = Math.max(right, x);
    bottom = Math.min(bottom, y);
    top = Math.max(top, y);
    return { x, y };
  });
  return { pts, left, right, bottom, top };
}

/** 有限线段到孔中心的距离。整型平方比较保留相切，零长边退化成端点。 */
function touches(a: Point, b: Point, p: Point, radius: number): boolean {
  const x = BigInt(p.x - a.x), y = BigInt(p.y - a.y);
  const dx = BigInt(b.x - a.x), dy = BigInt(b.y - a.y);
  const dot = x * dx + y * dy, len = dx * dx + dy * dy;
  const rr = BigInt(radius) ** 2n;
  if (dot <= 0n) return x * x + y * y <= rr;
  if (dot >= len) return (x - dx) ** 2n + (y - dy) ** 2n <= rr;
  return (x * dy - y * dx) ** 2n <= rr * len;
}

/** 外环触边即命中，孔环仅排除严格位于孔内的圆盘。链接孔的往返桥边在奇偶判断中抵消。 */
function hit(q: Ring, p: Point, r: number, hole = false): boolean {
  if (q.pts.length < 3 || p.x + r < q.left || p.x - r > q.right ||
      p.y + r < q.bottom || p.y - r > q.top) return false;
  let inside = false, b = q.pts[q.pts.length - 1];
  for (const end of q.pts) {
    const a = b;
    b = end;
    if (Math.min(a.y, b.y) > p.y + r || Math.max(a.y, b.y) < p.y - r ||
        Math.max(a.x, b.x) < p.x - r) continue;
    if (Math.min(a.x, b.x) <= p.x + r && touches(a, b, p, r)) return !hole;
    // 半开纵区间保证射线经过顶点时仅计算一次。
    if ((a.y > p.y) === (b.y > p.y)) continue;
    const cross = BigInt(b.x - a.x) * BigInt(p.y - a.y) - BigInt(b.y - a.y) * BigInt(p.x - a.x);
    if ((cross > 0n) === (b.y > a.y)) inside = !inside;
  }
  return inside;
}

/** KiCad 6 IsConnectedOnLayer 排除完全藏在过孔盘内的岛。圆盘是凸集，逐顶点检查即可。 */
function extendsOutside(q: Ring, p: Point, flashRadius: number): boolean {
  if (!flashRadius) return true;
  const rr = BigInt(flashRadius) ** 2n;
  return q.pts.some(v => BigInt(v.x - p.x) ** 2n + BigInt(v.y - p.y) ** 2n >= rr);
}

/** 同层同网的任一 ACTUAL 岛可证明接触。BASE 优先级和禁铺检查独立于是否有填充。 */
function connects(zones: Zone[], p: Point, radius: number, net: number, flashRadius: number): boolean {
  let best = -1, matched = false, filled = false;
  for (const z of zones) {
    if (!filled && !z.forbidden && z.net === net) filled = z.fills.some(f => hit(f, p, radius) && extendsOutside(f, p, flashRadius));
    // KiCad 对过孔轮廓检查使用钻孔半径加一个 IU。焊盘与禁铺区只检查中心。
    const r = flashRadius && !z.forbidden ? radius + 1 : 0;
    if (!hit(z.outer, p, r) || z.holes.some(h => hit(h, p, r, true))) continue;
    if (z.forbidden) return false;
    if (z.priority > best || (z.priority === best && z.net === net)) {
      best = z.priority;
      matched = z.net === net;
    }
  }
  return matched && filled;
}

/** 扫描已完成旧版描边外扩。每个填充岛只归属一个物理层，轮廓允许有多个孔。 */
function indexZones(board: KicadBoard): Map<number, Zone[]> {
  const layers = new Map<number, Zone[]>();
  const layer = (name: string) => mapKicadLayer(name, board.copperCount, board.copperLayerNames);
  for (const z of board.zones) {
    if (z.isKeepout && !z.keepoutRules.split(";").includes("copperpour=not_allowed")) continue;
    const [outer, ...holes] = zonePolygons(z).map(ring);
    if (!outer || outer.pts.length < 3) continue;
    for (const name of expandZoneLayers(z.layers, board.copperCount)) {
      const id = layer(name);
      if (id === undefined || id < 0 || id >= board.copperCount) continue;
      const fills = z.fills.filter(f => layer(f.layer) === id).map(f => ring(f.pts));
      const list = layers.get(id) ?? [];
      list.push({ net: z.netId, priority: Number(z.rules.priority ?? 0), forbidden: z.isKeepout,
        outer, holes, fills });
      layers.set(id, list);
    }
  }
  return layers;
}

/** 仅修改导入副本。SEXPR_BOARD_FILE_VERSION 20221018 起显式连接表可直接表达空集。 */
export function restoreLegacyZoneContacts(board: KicadBoard): void {
  if (board.version <= 0 || board.version >= 20221018) return;
  const conditional = (item: KicadVia | KicadPad) =>
    item.removeUnusedLayers && !item.hasZoneLayerConnections && !item.zoneLayerConnections.length;
  if (!board.vias.some(conditional) && !board.footprints.some(f => f.pads.some(conditional))) return;
  const layers = indexZones(board);
  const resolve = (item: KicadVia | KicadPad, x: number, y: number, drill: number, viaSize: number) => {
    if (!conditional(item) || item.netId <= 0 || drill <= 0) return;
    const radius = Math.trunc(mmToIu(drill) / 2);
    const flashRadius = Math.trunc(mmToIu(viaSize) / 2);
    const p = { x: mmToIu(x), y: mmToIu(y) };
    // 写入器按孔跨度和焊盘层集合裁剪，端层和走线连接继续使用已有逻辑。
    for (const [id, zones] of layers) {
      const name = board.copperLayerNames[id];
      if (name && connects(zones, p, radius, item.netId, flashRadius)) item.zoneLayerConnections.push(name);
    }
  };
  for (const via of board.vias) resolve(via, via.xMm, via.yMm, via.drillMm, via.sizeMm);
  for (const fp of board.footprints) for (const pad of fp.pads) {
    if (!conditional(pad) || pad.attr !== "thru_hole") continue;
    // 与盘栈写入共用局部 IU 变换。钻孔偏置移动盘体，孔位保持在锚点。
    const pos = mapLocalIuMm(pad.xMm, -pad.yMm, fp.xMm, -fp.yMm, -fp.angleDeg);
    const drill = pad.drillOval ? Math.min(pad.drillXMm, pad.drillYMm) : pad.drillMm;
    resolve(pad, pos.x, -pos.y, drill, 0);
  }
}
