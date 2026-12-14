import fs from "node:fs";
import path from "node:path";
import { pointKey, type Pt } from "../../kicad/sch/geom.js";
import type { HqDesign, HqOccurrence, HqPage } from "../../kicad/sch/types.js";
import { UnionFind } from "../../sch/unionFind.js";
import type { AltiumSchProject } from "./parse.js";

export type HarnessMember = { primary: Pt; terminal: Pt; type: string; name: string };

function annotations(projectFile?: string) {
  const refs = new Map<string, string>();
  const channels = new Map<string, string>();
  const insert = (key: string, ref: string) => {
    refs.set(key, refs.has(key) && refs.get(key) !== ref ? "" : ref);
  };
  if (!projectFile) return {refs, channels};
  const dir = path.dirname(projectFile);
  const target = path.parse(projectFile).name.toLowerCase() + ".annotation";
  const file = fs.readdirSync(dir, { withFileTypes: true }).find(e => e.isFile() && e.name.toLowerCase() === target);
  if (!file) return {refs, channels};
  const fields = new Map<string, string>();
  let active = false;
  for (const line of fs.readFileSync(path.join(dir, file.name), "utf8").split(/\r?\n/)) {
    if (line.trim().startsWith("[")) active = line.trim().toLowerCase() === "[designatormanager]";
    const i = line.indexOf("=");
    if (active && i > 0) fields.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  for (const [field, uid] of fields) {
    const index = /^uniqueid(\d+)$/.exec(field)?.[1];
    if (!index || !uid) continue;
    const physical = fields.get("physicaldesignator" + index);
    const logical = fields.get("logicaldesignator" + index);
    if (!physical || !logical) continue;
    const key = [uid, logical, fields.get("logicalpartid" + index) || "1"].join("|").toUpperCase();
    insert(key, physical);
    const channel = fields.get("channelname" + index);
    if (channel) channels.set(key, channel);
    const doc = fields.get("documentname" + index);
    if (doc) insert(doc.toUpperCase() + key.slice(key.lastIndexOf("\\")), physical);
  }
  return {refs, channels};
}

/** Build separate scalar and bundle graphs per occurrence. Only actual sheet links
 * and global symbols cross sheets. A harness type on its own is not a connection. */
export function compileOccurrences(project: AltiumSchProject, design: HqDesign,
  members: Map<HqPage, HarnessMember[]>) {
  const {refs, channels} = annotations(project.projectFile);
  const sheets = new Map(design.schematics.map((sch, i) => [sch.name, { page: sch.page, doc: project.docs[i] }]));
  // Repeated blocks in the same parent may have the same logical name.
  // The reader constructs the navigation path from the drawn block reference.
  // Use a physical channel only when all matching entries agree on it.
  const bySheet = new Map<string, Set<string>>();
  for (const [key, channel] of channels) {
    const sheetId = key.split("|")[0].split("\\").at(-2);
    if (!sheetId || /[\\/]/.test(channel)) continue;
    const options = bySheet.get(sheetId) ?? new Set<string>();
    options.add(channel);
    bySheet.set(sheetId, options);
  }
  for (const { doc, page } of sheets.values()) {
    const proposed = page.drawn.map((block, i) => {
      if (page.drawn.filter(b => b.cview === block.cview).length < 2) return block.ref;
      const options = bySheet.get(doc.sheetSymbols[i].uniqueId?.toUpperCase() || "");
      return options?.size === 1 ? [...options][0] : block.ref;
    });
    if (new Set(proposed).size === proposed.length)
      page.drawn.forEach((block, i) => { block.ref = proposed[i]; });
  }
  const graph = new UnionFind();
  const names: { key: string; name: string; rank: number; page?: HqPage; channel?: string }[] = [];
  const instances: { page: HqPage; occ: HqOccurrence; key: (p: Pt, bus?: boolean) => string }[] = [];
  const terminals: { bus: string; pin: string; type: string; name: string }[] = [];
  const visit = (name: string, route: string, uid: string) => {
    const sheet = sheets.get(name);
    if (!sheet) return;
    if (instances.length >= 10000) throw new Error("Altium sheet instance limit exceeded");
    const { page, doc } = sheet;
    const prefix = instances.length + ":";
    const key = (p: Pt, bus = false) => prefix + (bus ? "bus:" : "pin:") + pointKey(p);
    const occ: HqOccurrence = { path: route, references: new Map(), wireNames: new Map() };
    (page.occurrences ??= []).push(occ);
    instances.push({page, occ, key});
    const channelNames = new Set<string>();
    doc.components.forEach((part, i) => {
      if (!part.uniqueId) return;
      const suffix = ["\\" + part.uniqueId, part.ref, part.currentPartId].join("|").toUpperCase();
      const ref = refs.get(uid.toUpperCase() + suffix);
      if (!ref) return;
      const channel = channels.get(uid.toUpperCase() + suffix);
      if (channel) channelNames.add(channel);
      const symbol = page.parts[i];
      occ.references.set(symbol.guid, ref + symbol.ref.slice(part.ref.length));
    });
    const channel = channelNames.size === 1 ? [...channelNames][0] : undefined;
    for (const wire of page.wires.concat(page.buses)) {
      const a = key(wire.a, wire.bus);
      graph.union(a, key(wire.b, wire.bus));
      for (const alias of wire.aliases) {
        const label = alias.name.trim();
        if (!label) continue;
        graph.union(a, prefix + (wire.bus ? "bundle:" : "label:") + label.toUpperCase());
        if (!wire.bus) names.push({ key: a, name: label, rank: 1, page, channel });
      }
    }
    // A power symbol tied to a hierarchical port is local to this instance.
    // The parent may drive that rail from a different source on every channel.
    const ports = new Set(page.syms.filter(s => s.kind === "port").map(s => s.name.toUpperCase()));
    for (const sym of page.syms) {
      if (!sym.name) continue;
      const label = sym.name.toUpperCase();
      const local = sym.kind === "global" && ports.has(label);
      if (sym.kind !== "port") graph.union(key(sym.hot), (local ? prefix : "") + "global:" + label);
      names.push({ key: key(sym.hot), name: sym.name, rank: local || sym.kind === "port" ? 3 : 0 });
    }
    for (const member of members.get(page) ?? []) {
      terminals.push({ bus: key(member.primary, true), pin: key(member.terminal),
        type: member.type.toUpperCase(), name: member.name });
    }
    page.drawn.forEach((block, i) => {
      const child = visit(block.cview, (route === "/" ? "" : route) + "/" + block.ref,
        uid + "\\" + (doc.sheetSymbols[i].uniqueId || ""));
      if (!child) return;
      for (const pin of block.pins) {
        for (const port of child.page.syms) {
          if (port.kind !== "port" || !pin.name || port.name.toUpperCase() !== pin.name.toUpperCase()) continue;
          graph.union(key(pin.hot, pin.bus), child.key(port.hot, pin.bus));
        }
      }
    });
    return { page, key };
  };
  visit(design.root, "/", "");
  const children = new Set(design.schematics.flatMap(s => s.page.drawn.map(d => d.cview)));
  for (const [name, {page}] of sheets) if (!page.occurrences && !children.has(name)) visit(name, "/", "");

  // Some AD projects regenerate a parent sheet UID. Only use the component UID
  // fallback when the document name and instance are both unambiguous.
  const fileNames = project.docs.map(doc => path.basename(doc.absPath).toUpperCase());
  for (const { page, doc } of sheets.values()) {
    if (page.occurrences?.length !== 1) continue;
    const file = path.basename(doc.absPath).toUpperCase();
    if (fileNames.indexOf(file) !== fileNames.lastIndexOf(file)) continue;
    const occ = page.occurrences[0];
    doc.components.forEach((part, i) => {
      const symbol = page.parts[i];
      if (!part.uniqueId || occ.references.has(symbol.guid)) return;
      const key = [file + "\\" + part.uniqueId, part.ref, part.currentPartId].join("|").toUpperCase();
      const ref = refs.get(key);
      if (ref) occ.references.set(symbol.guid, ref + symbol.ref.slice(part.ref.length));
    });
  }

  // Resolve after parent links. Identically named members of different bundles stay isolated.
  for (const t of terminals) {
    const member = JSON.stringify([graph.find(t.bus), t.type, t.name.toUpperCase()]);
    graph.union(t.pin, member);
    names.push({ key: t.pin, name: t.name, rank: 2 });
  }
  const chosen = new Map<string, string>();
  const assigned = new Set<string>();
  const assign = (root: string, label: string) => {
    if (chosen.has(root)) return;
    let unique = label;
    for (let i = 2; assigned.has(unique.toUpperCase()); i++) unique = label + "_" + i;
    assigned.add(unique.toUpperCase());
    chosen.set(root, unique);
  };
  // Scope a repeated local label by channel unless the same signal already has
  // that label outside the repeated sheet. Shared supply rails keep their name.
  const external = new Set<string>();
  for (const item of names) {
    if (item.page?.occurrences?.length === 1)
      external.add(graph.find(item.key) + ":" + item.name.toUpperCase());
  }
  for (const item of names) {
    if (!item.channel || (item.page?.occurrences?.length ?? 0) < 2) continue;
    if (!external.has(graph.find(item.key) + ":" + item.name.toUpperCase())) {
      item.name += "_" + item.channel;
      item.rank = 0.5;
    }
  }
  for (const item of names.sort((a, b) => a.rank - b.rank)) assign(graph.find(item.key), item.name);
  // AD names an unlabelled connection using its first physical pin.
  const pins: {key: string; name: string}[] = [];
  for (const {page, occ, key} of instances) {
    for (const part of page.parts) {
      const ref = (occ.references.get(part.guid) || part.ref).replace(/-\d+$/, "");
      for (const pin of part.pins) {
        const root = graph.find(key(pin.hot));
        if (pin.number && !chosen.has(root)) pins.push({ key: root, name: "Net" + ref + "_" + pin.number });
      }
    }
  }
  for (const pin of pins.sort((a, b) => a.name.localeCompare(b.name))) assign(pin.key, pin.name);
  for (const {page, occ, key} of instances) {
    for (const w of page.wires) {
      const root = graph.find(key(w.a));
      assign(root, w.nm);
      occ.wireNames.set(w.id, chosen.get(root)!);
    }
  }
}
