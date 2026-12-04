import type { AltiumBoard, AltiumRule } from "../types.js";
import type { WriteCtx } from "./context.js";

function wid(mm: number) {
  return "Wid" + String(Number(mm.toPrecision(10)));
}
function rf(mm: number) {
  return "RF-" + String(Number(mm.toPrecision(10)));
}

export function writeRules(ctx: WriteCtx, src: AltiumBoard): void {
  const widths = new Set<number>();
  let defaultClearance = 0.2;
  let ruleId = ctx.edit.rows("designrule_track_width").length + 1;

  for (const rule of src.rules) {
    if (!rule.enabled) continue;
    const kind = rule.kind.toUpperCase();
    if (kind === "WIDTH" && rule.widthMm > 0) {
      widths.add(rule.widthMm);
    }
    if (kind === "CLEARANCE" && rule.gapMm > 0 && rule.scopeAll) {
      defaultClearance = rule.gapMm;
    }
    if (kind === "MINIMUMCLEARANCE" && rule.gapMm > 0) {
      defaultClearance = rule.gapMm;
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

  const spaceName = rf(defaultClearance);
  if (!ctx.edit.table("designrule_space").rows.length) {
    let id = 1;
    const add = (o1: number, o2: number, layer = "") => {
      ctx.edit.table("designrule_space").add({
        id: String(id++),
        object1: String(o1),
        object2: String(o2),
        space: String(defaultClearance),
        layer,
        rulename: spaceName,
      });
    };
    for (let i = 1; i <= 9; i++) {
      for (let j = i; j <= 9; j++) add(i, j);
    }
  }

  for (const row of ctx.edit.rows("constraint_net")) {
    if (!row.samenetspace) row.samenetspace = spaceName;
    if (!row.diffnetspace) row.diffnetspace = spaceName;
  }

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