import { writeClearances } from "./clearances.js";
import type { AltiumBoard, AltiumRule } from "../types.js";
import type { WriteCtx } from "./context.js";

function wid(mm: number) {
  return "Wid" + String(Number(mm.toPrecision(10)));
}

export function writeRules(ctx: WriteCtx, src: AltiumBoard): void {
  const widths = new Set<number>();
  let ruleId = ctx.edit.rows("designrule_track_width").length + 1;

  for (const rule of src.rules) {
    if (!rule.enabled) continue;
    const kind = rule.kind.toUpperCase();
    if (kind === "WIDTH" && rule.widthMm > 0) {
      widths.add(rule.widthMm);
    }
  }

  for (const w of [...widths].sort((a, b) => a - b)) {
    ctx.edit.table("designrule_track_width").add({
      id: String(ruleId++),
      layer: "",
      widthrulename: wid(w),
      defaultwidth: String(w),
      minwidth: String(w),
      maxwidth: String(w),
      neckwidth: String(w),
    });
  }

  const defaultClearance = writeClearances(ctx, src);
  ctx.stats.notes.push(
    `rules: width=${widths.size} clearance=${defaultClearance}`,
  );
}

export function pickSolderMaskRule(rules: AltiumRule[]): AltiumRule | undefined {
  return rules.find(
    (r) =>
      r.enabled &&
      r.kind.toUpperCase() === "SOLDERMASKEXPANSION" &&
      r.name.toLowerCase() === "soldermaskexpansion",
  );
}
