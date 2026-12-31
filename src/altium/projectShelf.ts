import fs from "node:fs";
import path from "node:path";
import { AltiumCfb } from "./cfb.js";
import { readPropRecords, type PropMap } from "./util.js";

// 只检查顶点及弧定义的原字段。空白来自 Delphi 浮点格式，数值、单位及下标均须保持一致。
const vertex = /^(?:VX|VY|CX|CY|KIND|SA|EA|R)\d+$/;
export function sameRing(a: PropMap, b: PropMap): boolean {
  if (!a.has("VX0") || !a.has("VX1") || !a.has("VX2")) return false;
  for (const [k, value] of a) if (vertex.test(k) && value.trim() !== b.get(k)?.trim()) return false;
  for (const k of b.keys()) if (vertex.test(k) && !a.has(k)) return false;
  return true;
}

/** 工程明确声明的源对象才有权确认搁置。不得把失效标记、恢复层或恢复网络单独当作搁置。 */
export function sameShelvedPour(src: PropMap, copy: PropMap, index: number): boolean {
  if (src.get("SHELVED") !== "TRUE" || copy.get("SHELVED")?.trim() !== "FALSE" ||
      copy.get("ID") !== String(index) || copy.get("INDEXFORSAVE") !== String(index) ||
      copy.get("COPPERINVALIDATE")?.trim() !== "TRUE" || !src.get("POURINDEX") ||
      !src.get("LAYER") || src.get("RESTORELAYER") !== src.get("LAYER")) return false;
  for (const k of ["POURINDEX", "LAYER", "NET", "RESTORELAYER", "RESTORENET", "POLYGONTYPE"]) {
    if (src.get(k) !== copy.get(k)?.trim()) return false;
  }
  return sameRing(src, copy);
}

/** 仅识别同目录 ConvertPcbToAscii 工程副本。独立文档和多板工程保留其自身声明。 */
export function sourceDocument(file: string, board: PropMap): string | undefined {
  const { dir, name, base } = path.parse(file);
  if (!/_ASCII$/i.test(name) || fs.existsSync(path.join(dir, name + ".PrjPcb")) ||
      board.get("FILENAME")?.split(/[\\/]/).pop() !== base) return;
  const stem = name.slice(0, -6);
  const project = path.join(dir, stem + ".PrjPcb");
  const doc = stem + ".PcbDoc";
  const original = path.join(dir, doc);
  if (!stem || !fs.existsSync(project) || !fs.existsSync(original) ||
      !fs.lstatSync(original).isFile() || !fs.lstatSync(project).isFile()) return;
  // 绝不追随文档内的任意路径。要求工程仅绑定这一个本地 PCB。
  const sections = fs.readFileSync(project, "utf8").split(/\n(?=\[)/);
  const docs = sections.filter(s => /^\[Document\d+\]\s*$/im.test(s))
    .flatMap(s => [...s.matchAll(/^DocumentPath=([^\r\n]+)$/gim)].map(m => m[1]!.trim()));
  if (docs.length === 1 && docs[0] === doc) return original;
}

// 读取完整的长度前缀流。截断时不能用记录前缀改变副本的有效对象。
export function records(data: Buffer): PropMap[] {
  let pos = 0;
  while (pos < data.length) {
    if (data.length - pos < 4) return [];
    const n = data.readUInt32LE(pos);
    if (!n || n > data.length - pos - 4) return [];
    pos += 4 + n;
  }
  return readPropRecords(data);
}

/** 每次扫描只读取一次源板声明。源图元不进入输出模型，独立 ASCII 始终可导入。 */
export class ProjectShelf {
  private source?: PropMap[];
  readonly omitted = new Set<number>();

  private read(file: string, board: PropMap): PropMap[] {
    const source = sourceDocument(file, board);
    if (!source) return [];
    const cfb = new AltiumCfb();
    cfb.open(source);
    const root = records(cfb.stream("Board6/Data"))[0];
    if (!root || !root.has("ORIGINX") || !root.has("ORIGINY") ||
        root.get("ORIGINX") !== board.get("ORIGINX") || root.get("ORIGINY") !== board.get("ORIGINY")) return [];
    // 老版 Board6 未存 UNIQUEID，要求整个板框的原生字段精确一致。
    const uid = root.get("UNIQUEID");
    if (uid ? uid !== board.get("UNIQUEID") : !sameRing(root, board)) return [];
    return records(cfb.stream("Polygons6/Data"));
  }

  // 仅对显式的恢复事务核验原板。正常铜区不打开其它文档。
  check(file: string, board: PropMap, row: PropMap, index: number, notes: string[]): boolean {
    if (row.get("SHELVED")?.trim() !== "FALSE" || row.get("COPPERINVALIDATE")?.trim() !== "TRUE" ||
        !row.get("LAYER") || row.get("RESTORELAYER") !== row.get("LAYER")) return false;
    if (!this.source) {
      try { this.source = this.read(file, board); }
      catch { this.source = []; notes.push("无法读取工程源板的搁置声明，保留 ASCII 状态。"); }
    }
    const src = this.source[index];
    if (!src || !sameShelvedPour(src, row, index)) return false;
    this.omitted.add(index);
    notes.push("工程源板确认搁置 Polygon[" + index + "]，忽略副本的失效缓存。");
    return true;
  }
}
