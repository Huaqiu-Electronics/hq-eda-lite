/** Classes6 / DifferentialPairs6 (mirrors AltiumClassScan.cpp). */

import type { AltiumDiffPair, AltiumNetClass } from "./types.js";
import { isTrue, parseProps, rd32 } from "./util.js";

export function parseAltiumClasses(data: Buffer, classes: AltiumNetClass[], notes: string[] | null): void {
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