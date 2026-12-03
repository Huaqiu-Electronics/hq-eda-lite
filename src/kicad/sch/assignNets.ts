import {
  hypot,
  onSegment,
  pointKey,
  strictlyInside,
  type Pt,
} from "./geom";
import type { HqDesign, HqPage, HqWire } from "./types";

type Ident = { id: number; tlast: string; nm: string };

export type NamePin = {
  hot: Pt;
  role: "global" | "port" | "offpage" | "alias";
  name: string;
};

function fresh(src: HqWire, id: Ident, a: Pt, b: Pt, aliases: HqWire["aliases"]): HqWire {
  return {
    id: id.id,
    tlast: id.tlast,
    nm: id.nm,
    a,
    b,
    bus: src.bus,
    aliases,
  };
}

/** Split a segment at interior junctions and pin hots so a T-join becomes an endpoint. */
export function splitWires(wires: HqWire[], cuts: Pt[], ident: () => Ident): HqWire[] {
  const out: HqWire[] = [];
  for (const wire of wires) {
    const inner: Pt[] = [];
    const seen = new Set<string>();
    for (const cut of cuts) {
      if (!strictlyInside(cut, wire.a, wire.b)) continue;
      const k = pointKey(cut);
      if (seen.has(k)) continue;
      seen.add(k);
      inner.push(cut);
    }
    if (!inner.length) {
      out.push(wire);
      continue;
    }
    const abx = wire.b.x - wire.a.x;
    const aby = wire.b.y - wire.a.y;
    inner.sort((p, q) => {
      const dp = (p.x - wire.a.x) * abx + (p.y - wire.a.y) * aby;
      const dq = (q.x - wire.a.x) * abx + (q.y - wire.a.y) * aby;
      return dp - dq;
    });
    const pts = [wire.a, ...inner, wire.b];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const aliases = wire.aliases.filter((al) => onSegment(al.at, a, b));
      wire.aliases = wire.aliases.filter((al) => !aliases.includes(al));
      out.push(fresh(wire, ident(), a, b, aliases));
    }
  }
  return out;
}

/** Two or more pins on the same point, with no wire there, get a zero-length wire. */
export function addPinToPinWires(
  wires: HqWire[],
  pins: Pt[],
  bus: boolean,
  ident: () => Ident
): void {
  const counts = new Map<string, Pt>();
  const n = new Map<string, number>();
  for (const pin of pins) {
    const k = pointKey(pin);
    n.set(k, (n.get(k) || 0) + 1);
    counts.set(k, pin);
  }
  const ends = new Set<string>();
  for (const w of wires) {
    if (w.bus !== bus) continue;
    ends.add(pointKey(w.a));
    ends.add(pointKey(w.b));
  }
  for (const [k, pt] of counts) {
    if ((n.get(k) || 0) < 2 || ends.has(k)) continue;
    const id = ident();
    wires.push({
      id: id.id,
      tlast: id.tlast,
      nm: id.nm,
      a: pt,
      b: pt,
      bus,
      aliases: [],
    });
  }
}

function unionGroups(wires: HqWire[]): HqWire[][] {
  const parent = wires.map((_, i) => i);
  const find = (i: number): number => {
    let x = i;
    while (parent[x] !== x) x = parent[x];
    let y = i;
    while (parent[y] !== x) {
      const n = parent[y];
      parent[y] = x;
      y = n;
    }
    return x;
  };
  const union = (a: number, b: number) => {
    const pa = find(a);
    const pb = find(b);
    if (pa !== pb) parent[pa] = pb;
  };
  const at = new Map<string, number>();
  wires.forEach((w, i) => {
    for (const p of [w.a, w.b]) {
      const k = pointKey(p);
      const prev = at.get(k);
      if (prev == null) at.set(k, i);
      else union(prev, i);
    }
  });
  const groups = new Map<number, HqWire[]>();
  wires.forEach((w, i) => {
    const r = find(i);
    const g = groups.get(r);
    if (g) g.push(w);
    else groups.set(r, [w]);
  });
  return [...groups.values()];
}

function sortedFirst(names: string[]): string {
  const uniq = [...new Set(names.filter((n) => n && n !== "~"))].sort();
  return uniq[0] || "";
}

/**
 * ReadPageNet / GetNetName for one connected group.
 * Port, then off-page, then power/global, then alias.
 * Otherwise N + the smallest tlast's last 7 digits when the surviving wire name looks like Nxxxxxxx.
 */
export function netNameFor(wires: HqWire[], pins: NamePin[]): { name: string; named: boolean } {
  const ends = new Set<string>();
  for (const w of wires) {
    ends.add(pointKey(w.a));
    ends.add(pointKey(w.b));
  }
  const ports: string[] = [];
  const off: string[] = [];
  const globals: string[] = [];
  const aliases: string[] = [];
  for (const w of wires) {
    for (const al of w.aliases) aliases.push(al.name);
  }
  for (const pin of pins) {
    if (!ends.has(pointKey(pin.hot))) continue;
    if (pin.role === "port") ports.push(pin.name);
    else if (pin.role === "offpage") off.push(pin.name);
    else if (pin.role === "global") globals.push(pin.name);
    else aliases.push(pin.name);
  }
  const chosen =
    sortedFirst(ports) || sortedFirst(off) || sortedFirst(globals) || sortedFirst(aliases);
  if (chosen) return { name: chosen, named: true };

  const ordered = [...wires].sort((a, b) => a.id - b.id);
  const last = ordered[ordered.length - 1];
  const tlast = ordered.map((w) => w.tlast).filter(Boolean).sort()[0] || last.tlast;
  const nm = last.nm;
  if (nm.length === 8 && nm.startsWith("N") && tlast.length >= 7) {
    return { name: "N" + tlast.slice(-7), named: false };
  }
  return { name: nm, named: false };
}

/** Write the resolved name onto every wire in each endpoint-connected group. */
export function assignNetNames(wires: HqWire[], pins: NamePin[]): number {
  let named = 0;
  for (const group of unionGroups(wires)) {
    const result = netNameFor(group, pins);
    if (result.named) named += 1;
    for (const w of group) w.nm = result.name;
  }
  return named;
}

function resolvedPortName(page: HqPage, portName: string, bus: boolean): string {
  const port = page.syms.find((s) => s.kind === "port" && s.name === portName);
  if (!port) return "";
  const wires = bus ? page.buses : page.wires;
  const k = pointKey(port.hot);
  const hit = wires.find((w) => pointKey(w.a) === k || pointKey(w.b) === k);
  return hit ? hit.nm : port.name;
}

function renameTouching(wires: HqWire[], hot: Pt, name: string) {
  if (!name) return;
  const k = pointKey(hot);
  const from = new Set<string>();
  for (const w of wires) {
    if (pointKey(w.a) === k || pointKey(w.b) === k) from.add(w.nm);
  }
  if (!from.size) return;
  for (const w of wires) {
    if (from.has(w.nm)) w.nm = name;
  }
}

/**
 * A sheet pin is the parent end of a hierarchical port.
 * After each page has its own GetNetName, copy the child port's resolved name
 * onto the parent wires that land on that pin.
 */
export function propagateSheetNets(design: HqDesign): void {
  const pages = new Map<string, HqPage>();
  for (const sch of design.schematics) pages.set(sch.name, sch.page);
  const done = new Set<string>();
  const visiting = new Set<string>();
  const walk = (name: string) => {
    if (done.has(name) || visiting.has(name)) return;
    const page = pages.get(name);
    if (!page) return;
    visiting.add(name);
    for (const drawn of page.drawn) walk(drawn.cview);
    for (const drawn of page.drawn) {
      const child = pages.get(drawn.cview);
      if (!child) continue;
      for (const pin of drawn.pins) {
        const nameOnChild = resolvedPortName(child, pin.name, pin.bus);
        if (!nameOnChild) continue;
        renameTouching(pin.bus ? page.buses : page.wires, pin.hot, nameOnChild);
      }
    }
    visiting.delete(name);
    done.add(name);
  };
  for (const name of pages.keys()) walk(name);
}

export function nearestPin(at: Pt, pins: Pt[], limit = 2): Pt | null {
  let best: Pt | null = null;
  let bestD = limit;
  for (const pin of pins) {
    const d = hypot(at, pin);
    if (d <= bestD) {
      best = pin;
      bestD = d;
    }
  }
  return best;
}

export function countNamedNets(design: HqDesign): number {
  let n = 0;
  for (const sch of design.schematics) {
    const names = new Set<string>();
    for (const w of sch.page.wires.concat(sch.page.buses)) {
      if (!/^N\d{7}$/.test(w.nm)) names.add((w.bus ? "b:" : "w:") + w.nm);
    }
    n += names.size;
  }
  return n;
}
