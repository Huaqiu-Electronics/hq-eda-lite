/** Classes6 / DifferentialPairs6 (mirrors AltiumClassScan.cpp). */

import type { AltiumBoard, AltiumDiffPair, AltiumNetClass } from "./types.js";
import { isTrue, parseProps, rd32 } from "./util.js";

/** Classes6 和 ASCII Class 通过连续 M 序号给出直接成员。超类的成员不是位号。 */
export function collectComponentClass(props: Map<string, string>, classes: Map<string, Set<string>>) {
  const name = props.get("NAME")?.trim().toUpperCase();
  if (!name || isTrue(props.get("SUPERCLASS") ?? "")) return;
  // 一块板可能多次声明同名类，成员按位号去重。
  const members = classes.get(name) ?? new Set<string>();
  for (let i = 0; i < props.size; i++) {
    const value = props.get("M" + i);
    // 空成员仍占序号，只有键不存在时才结束序列。
    if (value === undefined) break;
    const ref = value.trim().toUpperCase();
    if (ref) members.add(ref);
  }
  classes.set(name, members);
}

/** 两种输入使用同一套 M 序号。超类由源标记声明，不从类名推断。 */
export function collectPadClass(props: Map<string, string>, pads: NonNullable<AltiumBoard["padClasses"]>) {
  const name = props.get("NAME")?.trim().toUpperCase();
  if (!name) return;
  if (isTrue(props.get("SUPERCLASS") ?? "")) pads.supers.add(name);
  else collectComponentClass(props, pads.members);
}

export function parseAltiumClasses(data: Buffer, classes: AltiumNetClass[], notes: string[] | null,
  components?: Map<string, Set<string>>, pads?: AltiumBoard["padClasses"]): void {
  if (!data.length) return;
  let pos = 0;
  let skipped = 0;
  let seen = 0;
  while (pos + 4 <= data.length) {
    const len = rd32(data, pos);
    pos += 4;
    if (len === 0 || pos + len > data.length) break;
    let payload = data.subarray(pos, pos + len);
    pos += len;
    const z = payload.indexOf(0);
    if (z >= 0) payload = payload.subarray(0, z);
    const props = parseProps(payload.toString("latin1"));
    if (props.size === 0) {
      skipped++;
      continue;
    }
    seen++;
    const kind = Number.parseInt(props.get("KIND") ?? "-1", 10);
    // 器件类单独建立索引，不能让位号进入网络类。
    if (kind === 1 && components) collectComponentClass(props, components);
    if (kind === 3 && pads) collectPadClass(props, pads);
    if (kind !== 0 || isTrue(props.get("SUPERCLASS") ?? "")) continue;
    const cls: AltiumNetClass = { name: (props.get("NAME") ?? "").trim(), memberNames: [] };
    if (!cls.name) {
      skipped++;
      continue;
    }
    for (let i = 0; i < 1024; i++) {
      const key = `M${i}`;
      if (!props.has(key)) break;
      const member = (props.get(key) ?? "").trim();
      if (member) cls.memberNames.push(member);
    }
    classes.push(cls);
  }
  if (notes) {
    if (classes.length > 0) notes.push(`Classes6 网络类 ${classes.length} 个。`);
    else if (seen > 0) notes.push(`Classes6 无非超类网络类（共 ${seen} 条记录）。`);
    if (skipped > 0) notes.push(`Classes6 跳过空记录 ${skipped} 条。`);
  }
}

export function parseAltiumPairs(data: Buffer, pairs: AltiumDiffPair[], notes: string[] | null): void {
  if (!data.length) return;
  let pos = 0;
  let skipped = 0;
  while (pos + 4 <= data.length) {
    const len = rd32(data, pos);
    pos += 4;
    if (len === 0 || pos + len > data.length) break;
    let payload = data.subarray(pos, pos + len);
    pos += len;
    const z = payload.indexOf(0);
    if (z >= 0) payload = payload.subarray(0, z);
    const props = parseProps(payload.toString("latin1"));
    if (props.size === 0) {
      skipped++;
      continue;
    }
    // 差分对按正负网名关联，无需查询器件类。
    const pair: AltiumDiffPair = {
      name: (props.get("NAME") ?? "").trim(),
      netPos: (props.get("POSITIVENETNAME") ?? "").trim(),
      netNeg: (props.get("NEGATIVENETNAME") ?? "").trim(),
    };
    if (!pair.name || !pair.netPos || !pair.netNeg || pair.netPos === pair.netNeg) {
      skipped++;
      continue;
    }
    pairs.push(pair);
  }
  if (notes) {
    if (pairs.length > 0) notes.push(`DifferentialPairs6 差分对 ${pairs.length} 个。`);
    if (skipped > 0) notes.push(`DifferentialPairs6 跳过 ${skipped} 条。`);
  }
}