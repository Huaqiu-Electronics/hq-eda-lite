import { originalPadCenter } from "./util.js";
import fs from "node:fs";
import { isOleCompoundFile } from "./cfb.js";
import { BoardEdit } from "../board/boardEdit.js";
import { boardToCloud, projectToBoardItems } from "../scene/fromProject.js";
import type { CloudScene } from "../scene/patch.js";
import { loadAltiumBoard } from "./scan.js";
import type { AltiumBoard } from "./types.js";

// Older exports discarded hidden physical labels. Never infer a mapping from a
// reference prefix, nearest pad or filename alone. Reject the entire match on drift.
export function matchLegacyReferences(scene: CloudScene, board: AltiumBoard): string[] | undefined {
  const parts = scene.components;
  if (!parts.length || parts.length !== board.comps.length || scene.pads.length !== board.pads.length) return;
  const names = board.comps.map(c => c.refdes);
  if (new Set(names).size !== parts.length || !names.every(Boolean)) return;
  const same = (a: number, b: number) => Math.abs(a - b) <= 0.000001;
  for (const [i, part] of parts.entries()) {
    const c = board.comps[i]!;
    if (!part.placed || part.refdes !== (c.sourceRefdes ?? c.refdes) ||
        part.package !== (c.pattern || c.libRef) || part.mirrored !== c.onBottom ||
        !same(part.angle, c.angleDeg) || !same(part.x, c.xMm) || !same(part.y, c.yMm)) return;
  }
  // Pad traversal order differs between PcbDoc and HQPCBX.
  const pins = new Map<string, typeof scene.pads>();
  const key = (id: string, pin: string, net: string) => JSON.stringify([id, pin, net || ""]);
  for (const pad of scene.pads) {
    const k = key(pad.root_id, pad.pin_num, pad.net);
    if (!pins.has(k)) pins.set(k, []);
    pins.get(k)!.push(pad);
  }
  for (const pad of board.pads) {
    const owner = parts[pad.compIndex];
    if (!owner) return;
    const matches = pins.get(key(owner.id, pad.name, pad.netName));
    if (!matches) return;
    const original = originalPadCenter(pad);
    const i = matches.findIndex(p =>
      (same(p.x, pad.xMm) && same(p.y, pad.yMm)) ||
      (original && same(p.x, original.xMm) && same(p.y, original.yMm)));
    if (i < 0) return;
    matches.splice(i, 1);
  }
  return names;
}

/** Only for a disposable, read-only DSH preview. Do not rewrite the user's board. */
export function legacyPreviewText(text: string, pcbPath: string): string | undefined {
  const edit = new BoardEdit(text);
  const rows = edit.rows("component_instance");
  if (!edit.rows("project_meta").some(r => r.key.startsWith("altium_")) ||
      new Set(rows.map(r => r.refdes)).size === rows.length) return;
  const names = matchLegacyReferences(boardToCloud(projectToBoardItems(edit)), loadAltiumBoard(pcbPath));
  if (!names) return;
  rows.forEach((r, i) => {
    if (r.instance_name === r.refdes) r.instance_name = names[i]!;
    r.refdes = names[i]!;
  });
  return edit.serialize();
}

// Keep parsing and projecting a potentially large legacy board off the DSH host thread.
if (require.main === module) {
  const [file, source, target] = process.argv.slice(2);
  if (isOleCompoundFile(source)) {
    const preview = legacyPreviewText(fs.readFileSync(file, "utf8"), source);
    if (preview) fs.writeFileSync(target, preview, {flag:"wx", mode:0o600});
  }
}
