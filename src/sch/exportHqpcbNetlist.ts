import { readSchText } from "../session/schDocument";
import { UnionFind } from "./unionFind";
/**
 * HQSch → HQPCB 网表（.vnt XML）。
 * 对齐 yuanlitu VxNetlist::ExportMars（华秋 EDA「工具 → 生成网表 → HQPCB」）。
 */
import fs from "fs";
import path from "path";
import {
  atomChild,
  child,
  children,
  isList,
  listName,
  numChild,
  parseSexpr,
  pointChild,
  type SList,
} from "./sexpr";
import { boardError } from "../board/boardEdit";

export type HqpcbNetNode = { comp: string; pinnum: string };
export type HqpcbNet = { name: string; nodes: HqpcbNetNode[] };
export type HqpcbPin = { name: string; number: string };
export type HqpcbPackage = {
  name: string;
  footprint: string;
  mpn: string;
  value: string;
  manufacturer: string;
  pins: HqpcbPin[];
};
export type HqpcbComponent = {
  name: string;
  package: string;
  instance: string;
};
export type HqpcbNetlist = {
  producer: string;
  version: string;
  authors: string;
  createDate: string;
  createTime: string;
  createSource: string;
  packages: HqpcbPackage[];
  components: HqpcbComponent[];
  nets: HqpcbNet[];
};

type Pt = { x: number; y: number };

type PartPin = {
  ref: string;
  pinnum: string;
  pinName: string;
  hot: Pt;
};

type PartInst = {
  ref: string;
  /** 文件中的原始位号（可能带 -1/-2 section） */
  rawRef: string;
  section: number;
  pkg: string;
  mpn: string;
  value: string;
  footprint: string;
  manufacturer: string;
  instanceName: string;
  pins: PartPin[];
};

type WireSeg = { a: Pt; b: Pt; nm: string };
type NameHit = { at: Pt; name: string };

const EPS = 0.51;

function ptKey(p: Pt): string {
  return Math.round(p.x) + "," + Math.round(p.y);
}

function samePt(a: Pt, b: Pt): boolean {
  return Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS;
}

function onSegment(p: Pt, a: Pt, b: Pt): boolean {
  if (samePt(p, a) || samePt(p, b)) return true;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) < EPS && Math.abs(dy) < EPS) return false;
  if (Math.abs(dx) < EPS) {
    // vertical
    if (Math.abs(p.x - a.x) >= EPS) return false;
    const lo = Math.min(a.y, b.y) - EPS;
    const hi = Math.max(a.y, b.y) + EPS;
    return p.y >= lo && p.y <= hi;
  }
  if (Math.abs(dy) < EPS) {
    if (Math.abs(p.y - a.y) >= EPS) return false;
    const lo = Math.min(a.x, b.x) - EPS;
    const hi = Math.max(a.x, b.x) + EPS;
    return p.x >= lo && p.x <= hi;
  }
  return false;
}

function xmlEscapeAttr(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function readAttrs(node: SList): Map<string, string> {
  const out = new Map<string, string>();
  const attrs = child(node, "attrs");
  if (!attrs) return out;
  for (const a of attrs.kids) {
    if (!isList(a) || a.tag !== "attr") continue;
    const key = typeof a.kids[0] === "string" ? String(a.kids[0]).trim() : "";
    const val = typeof a.kids[1] === "string" ? String(a.kids[1]).trim() : "";
    if (!key) continue;
    out.set(key, val);
    out.set(key.toLowerCase(), val);
  }
  return out;
}

function attrGet(attrs: Map<string, string>, ...keys: string[]): string {
  for (const k of keys) {
    const v = attrs.get(k) ?? attrs.get(k.toLowerCase());
    if (v != null && v !== "") return v;
  }
  return "";
}

/**
 * 封装键。历史 .vnt（Sample/Music）为 `mpn_footprint`；
 * yuanlitu ExportMars 现为 `mpn_sourcePkg_footprint_value`。
 * 默认兼容已有 HQPCB 网表：优先 mpn_footprint。
 */
function packageKey(
  mpn: string,
  sourcePkg: string,
  footprint: string,
  _value: string
): string {
  const a = (mpn || "").trim();
  const b = (footprint || "").trim();
  if (a && b) return a + "_" + b;
  if (b) return b;
  if (a) return a;
  return (sourcePkg || "UNKNOWN").trim();
}

function isAutoNetName(nm: string): boolean {
  if (!nm) return true;
  if (nm.startsWith("$")) return true;
  if (/^N\d{5,}$/i.test(nm)) return true;
  return false;
}

function preferNetName(a: string, b: string): string {
  const aa = (a || "").trim();
  const bb = (b || "").trim();
  if (!aa) return bb;
  if (!bb) return aa;
  const aAuto = isAutoNetName(aa);
  const bAuto = isAutoNetName(bb);
  if (aAuto && !bAuto) return bb;
  if (!aAuto && bAuto) return aa;
  return aa.length <= bb.length ? aa : bb;
}

function parsePhyPinNums(phy: SList | null): Map<number, string> {
  const map = new Map<number, string>();
  if (!phy) return map;
  for (const pn of children(phy, "pinnum")) {
    const num = pn.kids[0] != null ? String(pn.kids[0]).trim() : "";
    const pos = Number(pn.kids[1]);
    if (!num || !Number.isFinite(pos) || pos <= 0) continue;
    map.set(pos | 0, num);
  }
  return map;
}

type PkgPins = Map<number, { name: string; number: string }>;

/** 对齐 GetPartRefByDelSuffix：去掉末尾 `-N` / 字母 section 后缀。 */
function partRefBase(ref: string): string {
  const s = String(ref || "").trim();
  const m = s.match(/^(.*)-([0-9]+|[A-Za-z])$/);
  return m ? m[1] : s;
}

function buildPackagePinIndex(root: SList): Map<string, PkgPins> {
  const out = new Map<string, PkgPins>();
  const cache = child(root, "cache");
  if (!cache) return out;
  for (const pkg of children(cache, "package")) {
    const pkgName = listName(pkg);
    const pins: PkgPins = new Map();
    const cells = children(pkg, "cell");
    const targets = cells.length ? cells : [pkg];
    for (const cell of targets) {
      const phy = parsePhyPinNums(child(cell, "phy"));
      const nview = child(cell, "nview") || child(pkg, "nview");
      if (nview) {
        for (const pin of children(nview, "pin")) {
          const pos = numChild(pin, "pos", 0);
          const name = atomChild(pin, "nm") || "";
          const number =
            (pos > 0 && phy.get(pos)) ||
            (() => {
              const attrs = readAttrs(pin);
              return attrGet(attrs, "PinNumber") || (pos > 0 ? String(pos) : "");
            })();
          if (pos > 0) {
            pins.set(pos, {
              name: name === "~" || name.startsWith("$") ? name === "~" ? "~" : "" : name,
              number,
            });
          }
        }
      }
      for (const [pos, number] of phy) {
        if (!pins.has(pos)) pins.set(pos, { name: "", number });
      }
    }
    if (pkgName) out.set(pkgName, pins);
  }
  return out;
}

function collectParts(
  page: SList,
  pkgPins: Map<string, PkgPins>,
  refs?: Map<number, string>,
  route = ""
): PartInst[] {
  const out: PartInst[] = [];
  for (const part of children(page, "part")) {
    const rawRef = (refs?.get(numChild(part, "guid", -1)) || atomChild(part, "ref") || listName(part) || "").trim();
    if (!rawRef || rawRef.startsWith("$")) continue;
    const ref = partRefBase(rawRef);
    const pkg = atomChild(part, "pkg") || "";
    const attrs = readAttrs(part);
    const mpn = attrGet(attrs, "MPN", "mpn");
    const value =
      attrGet(attrs, "Value", "value") || atomChild(part, "value") || "";
    const footprint = attrGet(attrs, "pcbFootprint", "PCB Footprint", "Footprint");
    const manufacturer = attrGet(attrs, "Manufacturer", "manufacturer");
    const instanceName = (route && route !== "/" ? route + "/" : "") + (atomChild(part, "nm") || "");
    const section =
      numChild(part, "dev", 0) ||
      (() => {
        const m = rawRef.match(/-([0-9]+)$/);
        return m ? Number(m[1]) : 1;
      })();
    const at = pointChild(part, "at");
    if (!at) continue;

    const pins: PartPin[] = [];
    const libPins = pkgPins.get(pkg);
    for (const pi of children(part, "portinst")) {
      const pos = numChild(pi, "pos", 0);
      const hotLocal = pointChild(pi, "hot");
      if (!hotLocal || pos <= 0) continue;
      const lib = libPins?.get(pos);
      const pinnum = lib?.number || (pos > 0 ? String(pos) : "");
      const pinName = atomChild(pi, "nm") || lib?.name || "";
      pins.push({
        ref,
        pinnum,
        pinName: pinName === "$PIN0" ? "" : pinName,
        hot: { x: at.x + hotLocal.x, y: at.y + hotLocal.y },
      });
    }
    out.push({
      ref,
      rawRef,
      section,
      pkg,
      mpn,
      value,
      footprint,
      manufacturer,
      instanceName,
      pins,
    });
  }
  return out;
}

function collectWires(page: SList, overrides?: Map<number, string>): WireSeg[] {
  const out: WireSeg[] = [];
  const emit = (net: SList) => {
    for (const w of children(net, "wire")) {
      const a = pointChild(w, "start");
      const b = pointChild(w, "end");
      if (!a || !b) continue;
      const compiled = overrides?.get(numChild(w, "id", -1));
      const nm = compiled || atomChild(w, "nm") || listName(net) || "";
      out.push({ a, b, nm });
      if (compiled) continue;
      for (const al of children(w, "alias")) {
        const an = atomChild(al, "nm") || "";
        if (an && !an.startsWith("$") && an !== "~") {
          out.push({ a, b, nm: an });
        }
      }
    }
    for (const nested of children(net, "net")) emit(nested);
  };
  for (const net of children(page, "net")) emit(net);
  if (!overrides?.size) for (const bus of children(page, "bus")) emit(bus);
  return out;
}

function collectNameHits(page: SList, pkgPins: Map<string, PkgPins>): NameHit[] {
  const hits: NameHit[] = [];
  // power / global
  for (const g of children(page, "global")) {
    const at = pointChild(g, "at");
    if (!at) continue;
    const attrs = readAttrs(g);
    const name =
      attrGet(attrs, "Name", "Value") ||
      atomChild(g, "nm") ||
      atomChild(g, "sym") ||
      "";
    if (!name || name.startsWith("$")) continue;
    const sym = atomChild(g, "sym") || "";
    // connection at symbol origin (+ cache pin offset if any)
    let hot = at;
    // cache globals usually have pin at 0,0 — already at
    void pkgPins;
    void sym;
    hits.push({ at: hot, name });
  }
  // offpage / port — name merges across sheets
  for (const tag of ["offpage", "port"] as const) {
    for (const o of children(page, tag)) {
      const at = pointChild(o, "at");
      if (!at) continue;
      const attrs = readAttrs(o);
      const name =
        attrGet(attrs, "Name", "Value") ||
        atomChild(o, "nm") ||
        atomChild(o, "sym") ||
        "";
      if (!name || name.startsWith("$")) continue;
      hits.push({ at, name });
    }
  }
  return hits;
}

function buildPageConnectivity(
  parts: PartInst[],
  wires: WireSeg[],
  names: NameHit[],
  autoPrefix = ""
): { nets: Map<string, { name: string; nodes: HqpcbNetNode[] }> } {
  const uf = new UnionFind();
  const nameByRoot = new Map<string, string>();

  const setName = (key: string, nm: string) => {
    if (!nm) return;
    const r = uf.find(key);
    nameByRoot.set(r, preferNetName(nameByRoot.get(r) || "", nm));
  };

  for (const w of wires) {
    const ka = ptKey(w.a);
    const kb = ptKey(w.b);
    uf.union(ka, kb);
    setName(ka, w.nm);
    setName(kb, w.nm);
  }

  for (const hit of names) {
    const k = ptKey(hit.at);
    uf.ensure(k);
    setName(k, hit.name);
    // attach to any wire endpoint / segment
    for (const w of wires) {
      if (onSegment(hit.at, w.a, w.b)) {
        uf.union(k, ptKey(w.a));
        setName(k, preferNetName(hit.name, w.nm));
      }
    }
  }

  for (const part of parts) {
    for (const pin of part.pins) {
      const k = ptKey(pin.hot);
      uf.ensure(k);
      for (const w of wires) {
        if (onSegment(pin.hot, w.a, w.b)) {
          uf.union(k, ptKey(w.a));
          setName(k, w.nm);
        }
      }
      for (const hit of names) {
        if (samePt(pin.hot, hit.at)) {
          uf.union(k, ptKey(hit.at));
          setName(k, hit.name);
        }
      }
      // pin-pin coincidence
      for (const other of parts) {
        for (const op of other.pins) {
          if (op === pin) continue;
          if (samePt(pin.hot, op.hot)) uf.union(k, ptKey(op.hot));
        }
      }
    }
  }

  // Re-sync names after unions stabilize
  const flushNames = () => {
    const next = new Map<string, string>();
    for (const [k, nm] of nameByRoot) {
      const r = uf.find(k);
      next.set(r, preferNetName(next.get(r) || "", nm));
    }
    nameByRoot.clear();
    for (const [k, v] of next) nameByRoot.set(k, v);
  };
  flushNames();

  const nets = new Map<string, { name: string; nodes: HqpcbNetNode[] }>();
  let autoSeq = 1;
  const nodeSeen = new Map<string, Set<string>>(); // root -> "REF:PIN"

  for (const part of parts) {
    for (const pin of part.pins) {
      if (!pin.pinnum || pin.pinnum === "0") continue;
      const r = uf.find(ptKey(pin.hot));
      let nm = (nameByRoot.get(r) || "").trim();
      if (!nm) {
        nm = autoPrefix + "N" + String(1000000 + autoSeq++).slice(-7);
        nameByRoot.set(r, nm);
      }
      let bucket = nets.get(r);
      if (!bucket) {
        bucket = { name: nm, nodes: [] };
        nets.set(r, bucket);
        nodeSeen.set(r, new Set());
      } else if (preferNetName(bucket.name, nm) !== bucket.name) {
        bucket.name = preferNetName(bucket.name, nm);
      }
      const sig = part.ref + ":" + pin.pinnum;
      const seen = nodeSeen.get(r)!;
      if (seen.has(sig)) continue;
      seen.add(sig);
      bucket.nodes.push({ comp: part.ref, pinnum: pin.pinnum });
    }
  }

  return { nets };
}

function mergeNetMaps(
  into: Map<string, { name: string; nodes: HqpcbNetNode[] }>,
  from: Map<string, { name: string; nodes: HqpcbNetNode[] }>
) {
  // Merge by uppercase net name
  const byName = new Map<string, { name: string; nodes: HqpcbNetNode[]; seen: Set<string> }>();
  const ingest = (net: { name: string; nodes: HqpcbNetNode[] }) => {
    const key = net.name.toUpperCase();
    let bucket = byName.get(key);
    if (!bucket) {
      bucket = { name: net.name.toUpperCase(), nodes: [], seen: new Set() };
      byName.set(key, bucket);
    } else {
      bucket.name = preferNetName(bucket.name, net.name).toUpperCase();
    }
    for (const n of net.nodes) {
      const sig = n.comp + ":" + n.pinnum;
      if (bucket.seen.has(sig)) continue;
      bucket.seen.add(sig);
      bucket.nodes.push({ comp: n.comp, pinnum: n.pinnum });
    }
  };
  for (const net of into.values()) ingest(net);
  for (const net of from.values()) ingest(net);
  into.clear();
  let i = 0;
  for (const net of byName.values()) {
    into.set("m" + i++, { name: net.name, nodes: net.nodes });
  }
}

function pad2(n: number): string {
  return n < 10 ? " " + n : String(n);
}

function formatTimestamp(d = new Date()): { date: string; time: string } {
  // 对齐 ExportMars：`%4d/%2d/%2d` / `%2d:%2d:%2d`（日/时前导空格）
  const date =
    d.getFullYear() +
    "/" +
    pad2(d.getMonth() + 1) +
    "/" +
    pad2(d.getDate());
  const time =
    pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  return { date, time };
}

/**
 * 从 .HQSch 构建 HQPCB 网表对象。
 */
export function buildHqpcbNetlist(
  absPath: string,
  opts?: { createSource?: string; now?: Date }
): HqpcbNetlist {
  const abs = path.resolve(absPath);
  if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);
  const raw = readSchText(abs);
  if (raw.charCodeAt(0) === 0x78 || raw.includes("\0")) {
    throw boardError(400, "HQSch binary/zlib not supported (need version-4 sexpr)");
  }
  let root;
  try {
    root = parseSexpr(raw);
  } catch (e) {
    throw boardError(
      400,
      "invalid HQSch sexpr: " + (e instanceof Error ? e.message : String(e))
    );
  }
  if (!isList(root) || root.tag !== "hqsch") {
    throw boardError(400, "root must be (hqsch …)");
  }

  const pkgPins = buildPackagePinIndex(root);
  const allParts: PartInst[] = [];
  const mergedNets = new Map<string, { name: string; nodes: HqpcbNetNode[] }>();

  let occurrenceNumber = 0;
  for (const sch of children(root, "schematic")) {
    for (const page of children(sch, "page")) {
      const occurrences = children(page, "occ");
      for (const occ of occurrences.length ? occurrences : [undefined]) {
        const refs = new Map<number, string>();
        const overrides = new Map<number, string>();
        if (occ) {
          for (const inst of children(occ, "instocc")) {
            const ref = attrGet(readAttrs(inst), "Part Reference", "Reference");
            if (ref) refs.set(numChild(inst, "refid", -1), ref);
          }
          for (const net of children(occ, "netocc")) {
            const name = atomChild(net, "nm");
            if (name) overrides.set(numChild(net, "refid", -1), name);
          }
        }
        const parts = collectParts(page, pkgPins, refs, occ && listName(occ));
        allParts.push(...parts);
        const wires = collectWires(page, overrides);
        const names = overrides.size ? [] : collectNameHits(page, pkgPins);
        const { nets } = buildPageConnectivity(parts, wires, names, overrides.size ? "NC_" + ++occurrenceNumber + "_" : "");
        mergeNetMaps(mergedNets, nets);
      }
    }
  }

  // packages（按 ExportMars 去重）
  const pkgMap = new Map<string, HqpcbPackage>();
  for (const part of allParts) {
    const key = packageKey(part.mpn, part.pkg, part.footprint, part.value);
    if (pkgMap.has(key)) continue;
    const libPins = pkgPins.get(part.pkg);
    const pins: HqpcbPin[] = [];
    if (libPins && libPins.size) {
      // 按物理脚号排序；同号电源脚可重复（对齐 ExportMars 多样本）
      const rows = [...libPins.entries()].sort((a, b) =>
        String(a[1].number).localeCompare(String(b[1].number), undefined, {
          numeric: true,
        })
      );
      for (const [, p] of rows) {
        if (!p.number || p.number === "0") continue;
        pins.push({ name: p.name || " ", number: p.number });
      }
    } else {
      // fallback：实例 portinst（同脚号去重）
      const seen = new Set<string>();
      for (const pin of part.pins) {
        if (!pin.pinnum || pin.pinnum === "0" || seen.has(pin.pinnum)) continue;
        seen.add(pin.pinnum);
        pins.push({ name: pin.pinName || " ", number: pin.pinnum });
      }
      pins.sort((a, b) =>
        a.number.localeCompare(b.number, undefined, { numeric: true })
      );
    }
    pkgMap.set(key, {
      name: key,
      footprint: part.footprint,
      mpn: part.mpn,
      value: part.value,
      manufacturer: part.manufacturer,
      pins,
    });
  }

  const packages = [...pkgMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name)
  );

  // components：同一 ref 只保留一次（多 section 合并；instance 取最小 section）
  const compMap = new Map<string, HqpcbComponent & { section: number }>();
  for (const part of allParts) {
    const key = packageKey(part.mpn, part.pkg, part.footprint, part.value);
    const instance = "/_" + (part.instanceName || part.ref);
    const prev = compMap.get(part.ref);
    if (!prev || part.section < prev.section) {
      compMap.set(part.ref, {
        name: part.ref,
        package: key,
        instance,
        section: part.section,
      });
    }
  }
  const components = [...compMap.values()]
    .map(({ section: _s, ...rest }) => rest)
    .sort((a, b) => a.name.localeCompare(b.name));

  const includeIsolatedPins = numChild(root, "singlepinnets", 1) !== 0;
  const nets: HqpcbNet[] = [...mergedNets.values()]
    .map((n) => ({
      name: n.name.toUpperCase(),
      nodes: [...n.nodes].sort((a, b) => {
        const cr = a.comp.localeCompare(b.comp);
        if (cr) return cr;
        return a.pinnum.localeCompare(b.pinnum, undefined, { numeric: true });
      }),
    }))
    // A named wire (for example a test point) remains a net even with one package pin.
    .filter(n => n.nodes.length > 0 && (includeIsolatedPins || n.nodes.length > 1 || !/^NC_\d+_N\d+$/.test(n.name)))
    .sort((a, b) => a.name.localeCompare(b.name));

  const { date, time } = formatTimestamp(opts?.now);
  const base = path.basename(abs);
  return {
    producer: "华秋 EDA",
    version: "V1.0",
    authors: "",
    createDate: date,
    createTime: time,
    createSource: opts?.createSource || base,
    packages,
    components,
    nets,
  };
}

/** 序列化为 .vnt XML（UTF-8）。 */
export function formatHqpcbNetlistXml(doc: HqpcbNetlist): string {
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push("<netlist>");
  lines.push(
    "\t<PCB-Netlist Producer=\"" +
      xmlEscapeAttr(doc.producer) +
      '" Version="' +
      xmlEscapeAttr(doc.version) +
      '" Authors="' +
      xmlEscapeAttr(doc.authors) +
      '" CreateDate="' +
      xmlEscapeAttr(doc.createDate) +
      '" CreateTime="' +
      xmlEscapeAttr(doc.createTime) +
      '" CreateSource="' +
      xmlEscapeAttr(doc.createSource) +
      '" />'
  );
  for (const pkg of doc.packages) {
    const attrs = [
      'name="' + xmlEscapeAttr(pkg.name) + '"',
      'footprint="' + xmlEscapeAttr(pkg.footprint) + '"',
    ];
    if (pkg.mpn) attrs.push('mpn="' + xmlEscapeAttr(pkg.mpn) + '"');
    if (pkg.value) attrs.push('value="' + xmlEscapeAttr(pkg.value) + '"');
    if (pkg.manufacturer) {
      attrs.push('manufacturer="' + xmlEscapeAttr(pkg.manufacturer) + '"');
    }
    lines.push("\t<package " + attrs.join(" ") + ">");
    lines.push("\t\t<pinmap>");
    for (const pin of pkg.pins) {
      lines.push(
        '\t\t\t<pin name="' +
          xmlEscapeAttr(pin.name) +
          '" number="' +
          xmlEscapeAttr(pin.number) +
          '" />'
      );
    }
    lines.push("\t\t</pinmap>");
    lines.push("\t</package>");
  }
  for (const c of doc.components) {
    lines.push(
      '\t<component name="' +
        xmlEscapeAttr(c.name) +
        '" package="' +
        xmlEscapeAttr(c.package) +
        '" instance="' +
        xmlEscapeAttr(c.instance) +
        '" />'
    );
  }
  for (const net of doc.nets) {
    lines.push('\t<net name="' + xmlEscapeAttr(net.name) + '">');
    for (const n of net.nodes) {
      lines.push(
        '\t\t<node comp="' +
          xmlEscapeAttr(n.comp) +
          '" pinnum="' +
          xmlEscapeAttr(n.pinnum) +
          '" />'
      );
    }
    lines.push("\t</net>");
  }
  lines.push("</netlist>");
  lines.push("");
  return lines.join("\n");
}

export function exportHqpcbNetlist(
  absPath: string,
  opts?: { createSource?: string; now?: Date }
): { xml: string; netlist: HqpcbNetlist } {
  const netlist = buildHqpcbNetlist(absPath, opts);
  return { xml: formatHqpcbNetlistXml(netlist), netlist };
}
