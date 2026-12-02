import type { KicadBoard, KicadNetClass } from "../types";
import type { WriteCtx } from "./context";

function mmText(mm: number): string {
  return String(Number(mm.toPrecision(10)));
}
function rf(mm: number) {
  return "RF-" + mmText(mm);
}
function viaName(dia: number, drill: number) {
  if (dia > 0 && drill > 0) return `Via${mmText(dia)}x${mmText(drill)}`;
  if (dia > 0) return `Via${mmText(dia)}`;
  if (drill > 0) return `ViaDrill${mmText(drill)}`;
  return "";
}
function dpRule(w: number, g: number) {
  return `DP${mmText(w || 0)}g${mmText(g || 0)}`;
}

const PAIR_SUFFIXES: [string, string][] = [
  ["_POS", "_NEG"],
  ["_pos", "_neg"],
  ["_DP", "_DN"],
  ["_P", "_N"],
  ["_p", "_n"],
  ["_H", "_L"],
  ["+", "-"],
];

export type DetectedPair = {
  name: string;
  netA: string; // positive
  netB: string; // negative
};

/** Heuristic pair detection from net names (V5 detectKicadPairs). */
export function detectKicadPairs(netNames: string[]): DetectedPair[] {
  const unused = new Set(netNames.filter(Boolean));
  const pairs: DetectedPair[] = [];

  for (const name of [...unused].sort()) {
    if (!unused.has(name)) continue;
    for (const [pos, neg] of PAIR_SUFFIXES) {
      let stem = "";
      let netA = "";
      let netB = "";
      if (name.endsWith(pos)) {
        stem = name.slice(0, name.length - pos.length);
        netA = name;
        netB = stem + neg;
      } else if (name.endsWith(neg)) {
        stem = name.slice(0, name.length - neg.length);
        netA = stem + pos;
        netB = name;
      } else {
        continue;
      }
      if (!stem || !unused.has(netA) || !unused.has(netB)) continue;
      unused.delete(netA);
      unused.delete(netB);
      pairs.push({ name: stem, netA, netB });
      break;
    }
  }
  return pairs.sort((a, b) => a.name.localeCompare(b.name));
}

function classOfNet(
  src: KicadBoard,
  netName: string,
): KicadNetClass | undefined {
  for (const nc of src.netClasses) {
    if (nc.netNames.includes(netName)) return nc;
  }
  return src.netClasses.find((c) => c.name === "Default");
}

function pickPairClass(
  src: KicadBoard,
  pair: DetectedPair,
): KicadNetClass | undefined {
  const a = classOfNet(src, pair.netA);
  const b = classOfNet(src, pair.netB);
  if (a && b && a.name === b.name) return a;
  if (a && (a.hasDpWidth || a.hasDpGap)) return a;
  if (b && (b.hasDpWidth || b.hasDpGap)) return b;
  return a || b;
}

/** Write constraint_diff_pair + net.diffpair + designrule_diff_track_width. */
export function writeDiffPairs(ctx: WriteCtx, src?: KicadBoard) {
  const board = src || ctx.src;
  const pairs = detectKicadPairs([...ctx.nets.idByName.keys()]);
  if (!pairs.length) return;

  const dpRules = new Map<string, { w: number; g: number }>();
  let pairId = 1;
  for (const pair of pairs) {
    const idA = ctx.nets.idByName.get(pair.netA) || 0;
    const idB = ctx.nets.idByName.get(pair.netB) || 0;
    if (!idA || !idB) continue;
    const nc = pickPairClass(board, pair);
    const clearance =
      nc && nc.hasClearance
        ? nc.clearanceMm
        : board.setup.hasClearance
          ? board.setup.clearanceMm
          : 0.2;
    const w = nc && nc.hasDpWidth ? nc.dpWidthMm : 0;
    const g = nc && nc.hasDpGap ? nc.dpGapMm : 0;
    const rule = w > 0 || g > 0 ? dpRule(w, g) : "";
    if (rule) dpRules.set(rule, { w: w || 0, g: g || 0 });
    const via = viaName(
      nc && nc.hasViaDia ? nc.viaDiaMm : board.setup.viaDiaMm,
      nc && nc.hasViaDrill ? nc.viaDrillMm : board.setup.viaDrillMm,
    );
    ctx.edit.table("constraint_diff_pair").add({
      id: String(pairId++),
      name: pair.name,
      member: `${idA} ${idB}`,
      diffnetspace: rf(clearance),
      samenetspace: rf(clearance),
      difftrackwidthrule: rule,
      defaultvia: via,
    });
    for (const nid of [idA, idB]) {
      const row = ctx.edit
        .rows("constraint_net")
        .find((r) => r.id === String(nid));
      if (row) row.diffpair = pair.name;
    }
    ctx.stats.pairWritten = (ctx.stats.pairWritten || 0) + 1;
  }

  let ruleRow = ctx.edit.rows("designrule_diff_track_width").length + 1;
  for (const [name, { w, g }] of dpRules) {
    for (let layer = 0; layer < ctx.copper; layer++) {
      ctx.edit.table("designrule_diff_track_width").add({
        id: String(ruleRow++),
        layer: layer === 0 ? "" : String(layer),
        widthrulename: name,
        defaultwidth: String(w),
        minwidth: String(w),
        defaultgap: String(g),
        mingap: String(g),
        neckgap: String(g),
      });
    }
  }
  ctx.stats.notes.push(`diff pairs: ${pairs.length}`);
}
