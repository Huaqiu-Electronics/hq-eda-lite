import type { Pt } from "./geom";
import type { HqDesign, HqGeom, HqPackage, HqPage, HqSymbolDef, HqWire } from "./types";

function fmt(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const r = Math.round(n);
  if (Math.abs(n - r) < 1e-6) return String(r);
  return String(Math.round(n * 1000) / 1000);
}

function q(s: string): string {
  if (s === "") return '""';
  if (/^[A-Za-z0-9_+\-./]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function pt(tag: string, p: Pt): string {
  return "(" + tag + " " + fmt(p.x) + " " + fmt(p.y) + " 1)";
}

function color(): string {
  return "(c 0 0 0 1)";
}

function bboxOf(pins: { hot: Pt; start: Pt }[], geoms: HqGeom[]): { a: Pt; b: Pt } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (p: Pt) => {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  };
  for (const pin of pins) {
    add(pin.hot);
    add(pin.start);
  }
  for (const g of geoms) {
    if (g.kind === "line" || g.kind === "rect" || g.kind === "ellipse") {
      add(g.a);
      add(g.b);
    } else if (g.kind === "poly") {
      for (const p of g.pts) add(p);
    } else {
      add(g.at);
    }
  }
  if (!Number.isFinite(minX)) return { a: { x: -10, y: -10 }, b: { x: 10, y: 10 } };
  return { a: { x: minX, y: minY }, b: { x: maxX, y: maxY } };
}

function writeGeoms(lines: string[], geoms: HqGeom[], pad: string) {
  for (const g of geoms) {
    if (g.kind === "line") {
      lines.push(pad + "(line " + pt("start", g.a) + " " + pt("end", g.b) + " " + color() + ")");
    } else if (g.kind === "rect" || g.kind === "ellipse") {
      const tag = g.kind === "rect" ? "rect" : "ellipse";
      const fs = g.kind === "rect" && g.filled ? "0" : "1";
      lines.push(
        pad + "(" + tag + " " + pt("min", g.a) + " " + pt("max", g.b) + " (fs " + fs + ") " + color() + ")"
      );
    } else if (g.kind === "poly") {
      const pts = g.pts.map((p) => "(xy " + fmt(p.x) + " " + fmt(p.y) + " 1)").join(" ");
      lines.push(pad + "(polyline (pts " + pts + ") (closed " + (g.filled ? "1" : "0") + ") " + color() + ")");
    } else {
      lines.push(
        pad +
          "(text " +
          pt("at", g.at) +
          " (s " +
          q(g.text) +
          ") (tj 0) " +
          color() +
          ")"
      );
    }
  }
}

function writeSymbolBody(
  lines: string[],
  tag: string,
  name: string,
  lib: string,
  pins: { name: string; hot: Pt; start: Pt; type: number; number?: string; pos?: number; numAt?: Pt; shape?: number }[],
  geoms: HqGeom[],
  pad: string,
  extra?: (lines: string[], pad: string) => void,
  vis?: { hideNames?: boolean; hideNumbers?: boolean }
) {
  const box = bboxOf(pins, geoms);
  lines.push(pad + "(" + tag + " " + q(name));
  lines.push(pad + "  (lib " + q(lib) + ")");
  lines.push(pad + "  (bbox " + pt("p1", box.a) + " " + pt("p2", box.b) + ")");
  pins.forEach((pin, i) => {
    const pos = pin.pos || i + 1;
    lines.push(pad + "  (pin");
    lines.push(pad + "    " + pt("hot", pin.hot));
    lines.push(pad + "    " + pt("start", pin.start));
    lines.push(pad + "    (nm " + q(pin.name || " ") + ") (pos " + pos + ")");
    lines.push(pad + "    (type " + pin.type + ") (shape " + (pin.shape ?? 9) + ") (vis 1)");
    if (pin.number) {
      const at = pin.numAt || { x: (pin.hot.x + pin.start.x) / 2, y: (pin.hot.y + pin.start.y) / 2 };
      const dt = vis?.hideNumbers ? 0 : 1;
      lines.push(
        pad +
          "    (attrs (attr PinNumber " +
          q(pin.number) +
          " (dt " +
          dt +
          ") " +
          pt("at", at) +
          " (tj 2) (fid 2)))"
      );
    }
    lines.push(pad + "  )");
  });
  writeGeoms(lines, geoms, pad + "  ");
  if (extra) extra(lines, pad + "  ");
  if (tag === "nview") {
    lines.push(
      pad +
        "  (pinnumvis " +
        (vis?.hideNumbers ? 0 : 1) +
        ") (pinnamerot 1) (pinnamevis " +
        (vis?.hideNames ? 0 : 1) +
        ")"
    );
  }
  lines.push(pad + ")");
}

function writePackage(lines: string[], pkg: HqPackage) {
  lines.push("    (package " + q(pkg.name));
  lines.push("      (lib " + q(pkg.lib || pkg.name) + ")");
  lines.push("      (alpha 0) (homo 1)");
  lines.push("      (fp " + q(pkg.fp) + ") (pcblib \"\")");
  lines.push("      (refdes " + q(pkg.refdes || "U") + ")");
  lines.push("      (cell " + q(pkg.name));
  writeSymbolBody(lines, "nview", "", pkg.lib || pkg.name, pkg.pins, pkg.geoms, "        ", undefined, {
    hideNames: pkg.hidePinNames,
    hideNumbers: pkg.hidePinNumbers,
  });
  lines.push("        (phy");
  for (const pin of pkg.pins) {
    lines.push("          (pinnum " + q(pin.number || String(pin.pos)) + " " + pin.pos + ")");
  }
  lines.push("        )");
  lines.push("      )");
  lines.push("    )");
}

/** 将 HqPackage 序列化为 `(cache …)` 内的 package 块文本。 */
export function hqPackageToCacheBlock(pkg: HqPackage): string {
  const lines: string[] = [];
  writePackage(lines, pkg);
  return lines.join("\n");
}

function writeSymbolDef(lines: string[], sym: HqSymbolDef) {
  writeSymbolBody(lines, sym.kind, sym.name, sym.lib, sym.pins, sym.geoms, "    ");
}

function groupWires(wires: HqWire[]): HqWire[][] {
  const map = new Map<string, HqWire[]>();
  for (const w of wires) {
    const g = map.get(w.nm);
    if (g) g.push(w);
    else map.set(w.nm, [w]);
  }
  return [...map.values()];
}

function writeAlias(lines: string[], name: string, at: Pt, id: number, pad: string) {
  lines.push(pad + "(alias");
  lines.push(pad + "  (id " + id + ") (nm " + q(name) + ") (rot 0) (al 2)");
  lines.push(pad + "  " + pt("at", at));
  lines.push(pad + ")");
}

function writeWires(lines: string[], tag: "net" | "bus", wires: HqWire[], pad: string) {
  for (const group of groupWires(wires)) {
    const name = group[0].nm;
    lines.push(pad + "(" + tag + " " + q(name));
    for (const w of group) {
      lines.push(pad + "  (wire");
      lines.push(pad + "    (id " + w.id + ") (nm " + q(w.nm) + ") (tlast " + q(w.tlast) + ")");
      lines.push(pad + "    " + pt("start", w.a) + " " + pt("end", w.b));
      lines.push(pad + "    (ls 0) (lw 1) (al 1) " + color());
      w.aliases.forEach((al, i) => writeAlias(lines, al.name, al.at, w.id + i + 1, pad + "    "));
      lines.push(pad + "  )");
    }
    lines.push(pad + ")");
  }
}

function writePage(lines: string[], page: HqPage, pad: string) {
  lines.push(pad + "(page " + q(page.name));
  lines.push(pad + "  (tbvis 0) (bdvis 1) (gridvis 1)");
  lines.push(
    pad +
      "  (sizeinfo (metric " +
      page.metric +
      ") (p2p " +
      page.p2p +
      ") (h " +
      page.h +
      ") (w " +
      page.w +
      "))"
  );
  lines.push(pad + "  (pagesize " + q(page.paper) + ")");
  lines.push(pad + "  " + color());
  writeWires(lines, "net", page.wires, pad + "  ");
  writeWires(lines, "bus", page.buses, pad + "  ");
  for (const sym of page.syms) {
    lines.push(pad + "  (" + sym.kind);
    lines.push(pad + "    (id " + sym.id + ") (guid " + sym.guid + ") (lib " + q(sym.lib) + ")");
    lines.push(pad + "    " + pt("at", sym.at) + " (mirror " + sym.mir + ") (rot " + sym.rot + ")");
    const shown = sym.kind === "port" ? sym.sym : sym.name;
    lines.push(pad + "    (nm " + q(shown) + ") (sym " + q(sym.sym) + ")");
    lines.push(pad + "    (pintype " + sym.pinType + ") (al 0)");
    lines.push(pad + "    (attrs");
    lines.push(
      pad +
        "      (attr Name " +
        q(sym.text) +
        " (dt " +
        (sym.hideName ? 0 : 1) +
        ") " +
        pt("at", sym.nameAt) +
        (sym.nameTj === null ? "" : " (tj " + sym.nameTj + ")") +
        " (fid " +
        sym.nameFid +
        ")" +
        (sym.lib === "power" ? " " + color() : "") +
        ")"
    );
    lines.push(pad + "    )");
    lines.push(pad + "  )");
  }
  for (const part of page.parts) {
    lines.push(pad + "  (part " + q(part.ref));
    lines.push(pad + "    " + color());
    lines.push(
      pad + "    (id " + part.id + ") (guid " + part.guid + ") (tlast " + q(part.tlast) + ")"
    );
    lines.push(pad + "    (dev \"\") (lib " + q(part.lib) + ") (pkg " + q(part.pkg) + ")");
    lines.push(pad + "    " + pt("at", part.at) + " (mirror " + part.mir + ") (rot " + part.rot + ")");
    lines.push(pad + "    (nm " + q(part.instName) + ") (nmchg 0)");
    lines.push(pad + "    (graphic " + q(part.pkg) + ")");
    lines.push(pad + "    (value " + q(part.value) + ") (ref " + q(part.ref) + ")");
    lines.push(pad + "    (prim 2) (al 1)");
    const refAt = part.refOff || { x: 0, y: 12 };
    const valAt = part.valOff || { x: 0, y: -16 };
    lines.push(pad + "    (attrs");
    lines.push(
      pad +
        "      (attr \"Part Reference\" " +
        q(part.ref) +
        " (dt " +
        (part.hideRef ? 0 : 1) +
        ") " +
        pt("at", refAt) +
        " (tj 2) (fid 2) " +
        color() +
        ")"
    );
    lines.push(
      pad +
        "      (attr Value " +
        q(part.value) +
        " (dt " +
        (part.hideValue ? 0 : 1) +
        ") " +
        pt("at", valAt) +
        " (tj 2) (fid 2) " +
        color() +
        ")"
    );
    if (part.fp) {
      lines.push(pad + "      (attr Footprint " + q(part.fp) + ")");
    }
    lines.push(pad + "    )");
    for (const pin of part.pins) {
      lines.push(pad + "    (portinst");
      lines.push(pad + "      (placed 1) (id " + (part.id + pin.pos) + ") (guid " + (part.guid + pin.pos) + ")");
      lines.push(pad + "      (pos " + pin.pos + ") (nm " + q(pin.name || " ") + ")");
      lines.push(pad + "      " + pt("hot", pin.bakedHot) + " " + pt("start", pin.bakedStart));
      lines.push(
        pad + "      (type " + pin.type + ") (vis 1) (nc " + (pin.nc ? 1 : 0) + ") (shape 9) (al 1)"
      );
      pin.aliases.forEach((name, i) => {
        writeAlias(lines, name, pin.hot, part.id + 100 + i, pad + "      ");
      });
      lines.push(pad + "    )");
    }
    lines.push(pad + "  )");
  }
  for (const drawn of page.drawn) {
    lines.push(pad + "  (drawn");
    lines.push(pad + "    " + color());
    lines.push(pad + "    (id " + drawn.id + ") (guid " + drawn.guid + ")");
    lines.push(pad + "    (nm " + q(drawn.ref) + ") (ref " + q(drawn.ref) + ") (value " + q(drawn.value) + ")");
    lines.push(pad + "    " + pt("min", drawn.min) + " " + pt("max", drawn.max));
    lines.push(pad + "    (mirror 0) (rot 0) (al 1) (prim 2)");
    lines.push(pad + "    (cview " + q(drawn.cview) + ") (cvtype 1)");
    lines.push(pad + "    (attrs");
    lines.push(
      pad +
        "      (attr Reference " +
        q(drawn.ref) +
        " (dt 1) " +
        pt("at", drawn.refAt) +
        " (tj 2) (fid 4))"
    );
    lines.push(
      pad +
        "      (attr Value " +
        q(drawn.value) +
        " (dt 1) " +
        pt("at", drawn.valAt) +
        " (fid 4))"
    );
    lines.push(pad + "    )");
    for (const pin of drawn.pins) {
      const tag = pin.bus ? "portinstbus" : "portinst";
      lines.push(pad + "    (" + tag);
      lines.push(pad + "      (placed 1) (id " + (drawn.id + pin.pos) + ") (guid " + (drawn.guid + pin.pos) + ")");
      lines.push(pad + "      (pos " + pin.pos + ") (nm " + q(pin.name) + ")");
      lines.push(pad + "      " + pt("hot", pin.hot) + " " + pt("start", pin.hot));
      lines.push(
        pad + "      (type " + pin.type + ") (vis 1) (nc " + (pin.nc ? 1 : 0) + ") (shape 0) (al 1)"
      );
      pin.aliases.forEach((name, i) => {
        writeAlias(lines, name, pin.hot, drawn.id + 100 + i, pad + "      ");
      });
      lines.push(pad + "    )");
    }
    lines.push(pad + "  )");
  }
  for (const g of page.graphics) {
    if (g.kind === "line") {
      lines.push(pad + "  (lineinst " + pt("start", g.a) + " " + pt("end", g.b) + " " + color() + ")");
    } else if (g.kind === "rect") {
      lines.push(
        pad +
          "  (rectinst " +
          pt("min", g.a) +
          " " +
          pt("max", g.b) +
          " (fs " +
          (g.filled ? 0 : 1) +
          ") " +
          color() +
          ")"
      );
    } else if (g.kind === "poly") {
      const pts = g.pts.map((p) => "(xy " + fmt(p.x) + " " + fmt(p.y) + " 1)").join(" ");
      lines.push(pad + "  (polylineinst (pts " + pts + ") " + color() + ")");
    } else {
      lines.push(
        pad +
          "  (textinst (s " +
          q(g.text) +
          ") " +
          pt("at", g.at) +
          " (rot " +
          fmt(g.rot) +
          ") (tj 0) " +
          color() +
          ")"
      );
    }
  }
  lines.push(pad + ")");
}

export function designToHqsch(design: HqDesign, dsnPath: string): string {
  const lines: string[] = [];
  lines.push("(hqsch (version 4) (encoding utf-8)");
  lines.push("  (dtype \"\") (pwd \"\") (obj SCHEMATIC) (root " + q(design.root) + ")");
  lines.push("  (dsnpath " + q(dsnPath.replace(/\\/g, "/")) + ") (errmsg \"\")");
  lines.push("  (pagenum " + design.schematics.length + ") (loopsch \"\") (looppage \"\") (loopocc \"\") (loopguid 0)");
  lines.push("  (ftable");
  lines.push("    (f 0 (cs 0) (esc 0) (h 10) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))");
  lines.push("    (f 1 (cs 0) (esc 0) (h 12) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))");
  lines.push("    (f 2 (cs 0) (esc 0) (h 5) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))");
  lines.push("    (f 3 (cs 0) (esc 0) (h 6) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))");
  lines.push("    (f 4 (cs 0) (esc 0) (h 7) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))");
  lines.push("    (f 5 (cs 0) (esc 0) (h 8) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))");
  lines.push("    (f 6 (cs 0) (esc 2700) (h 5) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))");
  lines.push("    (f 8 (cs 0) (esc 900) (h 5) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))");
  lines.push("  )");
  lines.push("  (cache");
  for (const pkg of design.packages) writePackage(lines, pkg);
  for (const sym of design.symbols) writeSymbolDef(lines, sym);
  lines.push("  )");
  let maxId = design.maxId;
  for (const sch of design.schematics) {
    lines.push("  (schematic " + q(sch.name));
    lines.push("    (maxid " + maxId + ")");
    writePage(lines, sch.page, "    ");
    lines.push("  )");
  }
  lines.push(")");
  lines.push("");
  return lines.join("\n");
}
