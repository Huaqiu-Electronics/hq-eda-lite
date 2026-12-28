import type { AltiumBoard } from "../types.js";
import type { WriteCtx } from "./context.js";

export function writePairs(ctx: WriteCtx, src: AltiumBoard): void {
  let pairId = 1;
  for (const pair of src.diffPairs) {
    const idPos = ctx.nets.idByName.get(pair.netPos.trim()) || 0;
    const idNeg = ctx.nets.idByName.get(pair.netNeg.trim()) || 0;
    if (!idPos || !idNeg) continue;
    ctx.edit.table("constraint_diff_pair").add({
      id: String(pairId++),
      name: pair.name,
      member: `${idPos} ${idNeg}`,
      difftrackwidthrule: "",
      defaultvia: "",
    });
    for (const nid of [idPos, idNeg]) {
      const row = ctx.edit.rows("constraint_net").find((r) => r.id === String(nid));
      if (row) row.diffpair = pair.name;
    }
    ctx.stats.pairWritten = (ctx.stats.pairWritten || 0) + 1;
  }
  ctx.stats.notes.push(`diff pairs: ${src.diffPairs.length}`);
}

export function writeNetClasses(ctx: WriteCtx, src: AltiumBoard): void {
  let classId = 1;
  for (const cls of src.netClasses) {
    const memberIds = cls.memberNames
      .map((n) => ctx.nets.idByName.get(n.trim()))
      .filter((id): id is number => !!id)
      .sort((a, b) => a - b);
    if (!memberIds.length) continue;
    ctx.edit.table("constraint_net_class").add({
      id: String(classId),
      name: cls.name,
      member: memberIds.join(" "),
      widthrule: "",
      defaultvia: "",
    });
    for (const nid of memberIds) {
      const row = ctx.edit.rows("constraint_net").find((r) => r.id === String(nid));
      if (row) row.netclass = cls.name;
    }
    classId++;
    ctx.stats.classWritten++;
    ctx.stats.netClassBound += memberIds.length;
  }
}