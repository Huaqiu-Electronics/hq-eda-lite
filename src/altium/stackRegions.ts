import { parseAltiumRegions } from "./areaScan.js";
import { AltiumCfb } from "./cfb.js";
import { records, sameRing, sourceDocument } from "./projectShelf.js";
import { parseProps, type PropMap } from "./util.js";
import type { AltiumBoard, AltiumRegion } from "./types.js";

// V9 层号低位是 Internal Plane 的一基编号。只接受物理层链中的负片和明确的排除声明。
export function excludedPlanes(board: AltiumBoard, props: PropMap): Map<string, number[]> {
  const plan = new Map<string, number[]>();
  if (!board.stack.copper.some(c => c.isPlane) || !props.has("V9_SUBSTACK1_ID")) return plan;
  const ids = [...props].filter(([key, id]) => /^V9_SUBSTACK\d+_ID$/.test(key) && id);
  for (const [key, value] of props) {
    if (!/^V9_STACK_LAYER\d+_LAYERID$/.test(key) || !/^\d+$/.test(value)) continue;
    const layer = 38 + Number(value) - 0x01010000;
    if (layer < 39 || layer > 54) continue;
    const cu = board.stack.copper.find(c => c.isPlane && c.altiumIndex === layer);
    // 无底网且无分区的整片开窗由常规空负片处理，局部区不能缩小它。
    if (!cu || (cu.netName?.trim().toUpperCase() === "(NO NET)" &&
        !board.polys.some(p => p.altiumLayer === layer))) continue;
    for (const [, id] of ids) {
      if (props.get(key.slice(0, -7) + id.toUpperCase() + "CONTEXT") !== "1") continue;
      if (!plan.has(id)) plan.set(id, []);
      if (!plan.get(id)!.includes(layer)) plan.get(id)!.push(layer);
    }
  }
  return plan;
}

// ASCII 副本缺少 BoardRegion 的顶点。要求同一工程、同一板、完全相同的分割线和叠构。
function projectRegions(board: AltiumBoard, props: PropMap): Buffer | undefined {
  const path = sourceDocument(board.sourcePath, props);
  if (!path || !props.get("UNIQUEID") || !props.get("SPLITLINECOUNT")) return;
  const source = new AltiumCfb();
  source.open(path);
  const root = records(source.stream("Board6/Data"))[0];
  if (!root || !sameRing(root, props)) return;
  for (const key of ["UNIQUEID", "ORIGINX", "ORIGINY"]) {
    if (!root.has(key) || root.get(key) !== props.get(key)?.trim()) return;
  }
  for (const k of new Set([...root.keys(), ...props.keys()])) {
    if (/^(V9_|SPLITLINE)/.test(k) && root.get(k) !== props.get(k)?.trim()) return;
  }
  return source.stream("BoardRegions/Data");
}

// 外环及每个孔都是计数后接双精度 AU 坐标。拒绝截断流，禁止用已读前缀开窗。
function regionRows(data: Buffer, copy?: PropMap[]): string[] | undefined {
  const ids: string[] = [];
  let pos = 0;
  while (pos < data.length) {
    if (pos + 27 > data.length || data[pos] !== 11) return;
    const end = pos + 5 + data.readUInt32LE(pos + 1);
    const start = pos + 27;
    const last = start + data.readUInt32LE(pos + 23);
    if (end > data.length || last > end || last <= start) return;
    const row = parseProps(data.toString("latin1", start, last).split("\0")[0]!);
    const id = row.get("LAYERSTACKID");
    if (!id || row.get("OBJECTKIND") !== "BoardRegion" || row.get("KIND") !== "0") return;
    if (copy) {
      const other = copy[ids.length];
      if (!other || other.has("VX0") || other.has("MVX0")) return;
      // 3D 锁定不改变板区几何。分区顺序、层叠和弯折定义必须一一对应。
      for (const k of new Set([...row.keys(), ...other.keys()])) {
        if (k === "RECORD" || k === "INDEXFORSAVE" || k === "LOCKED3D") continue;
        if (row.get(k) !== other.get(k)?.trim()) return;
      }
    }
    const holes = data.readUInt16LE(pos + 19);
    pos = last;
    for (let h = 0; h <= holes; h++) {
      if (pos + 4 > end) return;
      const n = data.readUInt32LE(pos);
      if (n < 3 || n > (end - pos - 4) / 16) return;
      pos += 4 + 16 * n;
    }
    if (pos !== end) return;
    ids.push(id);
  }
  return copy && copy.length !== ids.length ? undefined : ids;
}

/** 仅在指定子叠层缺失的内电层上建立独立开窗，不把分区写成铣槽或铺铜基面。 */
export function importStackRegions(board: AltiumBoard, props: PropMap, input: AltiumCfb | PropMap[]): void {
  const plan = excludedPlanes(board, props);
  if (!plan.size) return;
  const copy = Array.isArray(input) ? input : undefined;
  if (copy && !copy.some(row => plan.has(row.get("LAYERSTACKID")?.trim() ?? ""))) return;
  let data: Buffer | undefined;
  try {
    data = Array.isArray(input) ? projectRegions(board, props) : input.stream("BoardRegions/Data");
  } catch { data = undefined; }
  const ids = data && regionRows(data, copy);
  const regions: AltiumRegion[] = [];
  if (ids && data) parseAltiumRegions(data, [], false, false, regions, null);
  if (!ids?.length || ids.length !== regions.length ||
      regions.some(r => !r.boardCutout || r.pts.length < 3 ||
        [r.pts, ...r.holes].some(ring => ring.some(p => !Number.isFinite(p.xMm) || !Number.isFinite(p.yMm))))) {
    board.notes.push("无法核验层叠分区边界，未生成局部负片开窗。");
    return;
  }
  let count = 0;
  for (const [index, region] of regions.entries()) {
    for (const layer of plan.get(ids[index]!) ?? []) {
      board.regions.push({ name: region.name, altiumLayer: layer, kind: 0, netName: "", polyIndex: -1,
        keepout: false, boardCutout: false, pts: region.pts, holes: region.holes });
      count++;
    }
  }
  if (count) board.notes.push((copy ? "工程源板核验分区" : "层叠分区") + "生成负片开窗 " + count + " 处。");
}
