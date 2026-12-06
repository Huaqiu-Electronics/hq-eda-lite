import type { WriteCtx } from "./context.js";

export function writeNets(ctx: WriteCtx): void {
  const table = ctx.edit.table("constraint_net");
  const entries = [...ctx.nets.netIdByName.entries()].sort((a, b) => a[1] - b[1]);
  for (const [name, id] of entries) {
    table.add({
      id: String(id),
      netname: name,
      diffnetspace: "RF-0.2",
      samenetspace: "RF-0.2",
    });
  }
  ctx.stats.notes.push(`nets: ${entries.length}`);
}
