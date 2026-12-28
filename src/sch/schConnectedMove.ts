/**
 * HQSch 保持连接的元件拖拽移动（P0 drag）。
 * - 优先读取文件内实例电气坐标 `(part (at ...) (portinst (hot ...)))`，不依赖显示坐标；
 * - 复用 `moveSchPart` 执行实例 `(at)` 更新；
 * - 先创建内存或文件副本，修改与校验通过后再提交，任何失败原文件字节不变；
 * - 仅修改受影响的导线端点，必要时在同一 `(net ...)` 内插入正交折点，保留其余导线、网名与原件；
 * - 遇到分支、T 接、总线、别名、非正交、冲突或歧义时拒绝执行。
 */
import { currentSchDocument, SchDocument, withSchDocuments } from "../session/schDocument";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { boardError } from "../board/boardEdit";
import { buildHqpcbNetlist } from "./exportHqpcbNetlist";
import { fileToScene, sceneToFile } from "./hqschEdit";
import {
  moveSchPart,
  type MoveSchPartInput,
  type MoveSchPartResult,
  type SchPt,
} from "./hqschPartEdit";
import {
  compareConnectivity,
  type ConnectivityComparison,
} from "./schConnectivity";

export type AdjustedWireInfo = {
  id: number;
  net: string;
  previousStart: SchPt;
  previousEnd: SchPt;
  start: SchPt;
  end: SchPt;
  fileStart: SchPt;
  fileEnd: SchPt;
  mode: "endpoint" | "translate" | "unchanged";
  /** 若插入正交折线，记录折点文件坐标（Y 向上）。 */
  bend?: SchPt;
};

export type InsertedWireInfo = {
  id: number;
  sourceWireId: number;
  net: string;
  start: SchPt;
  end: SchPt;
  fileStart: SchPt;
  fileEnd: SchPt;
};

export type MoveSchPartConnectedResult = MoveSchPartResult & {
  dx: number;
  dy: number;
  fileDx: number;
  fileDy: number;
  adjustedWires: AdjustedWireInfo[];
  insertedWires: InsertedWireInfo[];
  verification: ConnectivityComparison;
};

const EPS = 0.51;
const ORTHO_EPS = 1e-3;
const EXACT_EPS = 1e-6;
const DEFAULT_GRID_MIL = 10;
const MAX_SEARCH_NODES = 512;

type SpanAtom = {
  kind: "atom";
  value: string;
  raw: string;
  open: number;
  close: number; // exclusive
};

type SpanList = {
  kind: "list";
  tag: string;
  kids: SpanNode[];
  open: number; // index of '('
  close: number; // index of ')', inclusive
};

type SpanNode = SpanAtom | SpanList;

type Seg = { a: SchPt; b: SchPt };

type PartPinRecord = {
  partId: number;
  ref: string;
  pos: number;
  hotLocal: SchPt;
  hotFile: SchPt;
};

type PartRecord = {
  node: SpanList;
  hasId: boolean;
  id: number;
  ref: string;
  atCount: number;
  at: SchPt | null;
  pins: PartPinRecord[];
  missingHotCount: number;
};

type WireRecord = {
  node: SpanList;
  containerTag: "net" | "bus";
  parentNetName: string;
  hasId: boolean;
  id: number;
  hasNm: boolean;
  nm: string;
  nmRaw: string;
  startNode: SpanList;
  endNode: SpanList;
  start: SchPt;
  end: SchPt;
  startExtra: string;
  endExtra: string;
  styleClauses: string[];
  hasAlias: boolean;
  hasUnsupportedChild: boolean;
};

type NameHitRecord = {
  tag: "global" | "offpage" | "port";
  name: string;
  at: SchPt;
};

type JunctionRecord = {
  tag: string;
  at: SchPt;
};

type TextEdit = {
  start: number;
  end: number; // exclusive
  replacement: string;
};

type SegRelation =
  | "none"
  | "cross"
  | "touch_endpoint"
  | "t_junction"
  | "collinear_overlap";

type PinGroup = {
  oldPos: SchPt;
  newPos: SchPt;
  pins: PartPinRecord[];
};

type RouteCandidate = {
  kind: "endpoint" | "translate" | "unchanged";
  wireStart: SchPt;
  wireEnd: SchPt;
  /** 若需新增正交段，记录新段端点（起于 corner 止于 newPos）。 */
  insertedSeg: Seg | null;
  bend: SchPt | null;
  /** 该方案产生的全部有效线段。 */
  segments: { seg: Seg; touchesAnchor: boolean; role: "kept" | "inserted" }[];
  preferredOrder: number;
  staticCrossings: number;
};

type NetOccRecord = {
  occNode: SpanList;
  node: SpanList;
  refId: number;
  refIdAtom: SpanAtom;
  nm: string;
};

type NetOccIndex = {
  byWireId: Map<number, NetOccRecord[]>;
  badByWireId: Map<number, string>;
  hasUnparsedStrayNetOcc: boolean;
  strayReason: string;
};

type WirePlan = {
  wire: WireRecord;
  pinGroup: PinGroup;
  otherMovingPinGroup: PinGroup | null;
  movingEndIsStart: boolean;
  endA: SchPt;
  endB: SchPt;
  anchorWires: WireRecord[];
  anchorPins: PartPinRecord[];
  anchorNames: NameHitRecord[];
  anchorJunctions: JunctionRecord[];
  candidates: RouteCandidate[];
};

// ---------------------------------------------------------------------------
// S-expression parser with exact source character spans
// ---------------------------------------------------------------------------

function parseSexprWithSpans(src: string): SpanNode {
  const n = src.length;
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;

  function skipWsAndComments() {
    while (i < n) {
      const c = src[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n") {
        i++;
        continue;
      }
      if (c === ";") {
        while (i < n && src[i] !== "\n") i++;
        continue;
      }
      break;
    }
  }

  function readNode(): SpanNode {
    skipWsAndComments();
    if (i >= n) throw new Error("unexpected EOF in sexpr");
    const c = src[i];
    if (c === "(") {
      const open = i;
      i++;
      skipWsAndComments();
      if (i >= n) throw new Error("empty list");
      if (src[i] === "(" || src[i] === ")") {
        throw new Error("list tag must be atom");
      }
      const tagAtom = readAtom();
      const kids: SpanNode[] = [];
      for (;;) {
        skipWsAndComments();
        if (i >= n) throw new Error("unclosed list (" + tagAtom.value + ")");
        if (src[i] === ")") {
          const close = i;
          i++;
          return { kind: "list", tag: tagAtom.value, kids, open, close };
        }
        kids.push(readNode());
      }
    }
    if (c === ")") throw new Error("unexpected )");
    return readAtom();
  }

  function readAtom(): SpanAtom {
    const open = i;
    if (src[i] === '"') {
      i++;
      let value = "";
      let closed = false;
      while (i < n) {
        const ch = src[i++];
        if (ch === "\\") {
          if (i >= n) throw new Error("bad escape in string");
          value += src[i++];
          continue;
        }
        if (ch === '"') {
          closed = true;
          break;
        }
        value += ch;
      }
      if (!closed) throw new Error("unterminated string in sexpr");
      return { kind: "atom", value, raw: src.slice(open, i), open, close: i };
    }
    while (i < n) {
      const ch = src[i];
      if (
        ch === " " ||
        ch === "\t" ||
        ch === "\r" ||
        ch === "\n" ||
        ch === "(" ||
        ch === ")" ||
        ch === '"'
      ) {
        break;
      }
      i++;
    }
    const raw = src.slice(open, i);
    return { kind: "atom", value: raw, raw, open, close: i };
  }

  const root = readNode();
  skipWsAndComments();
  if (i !== n) throw new Error("trailing tokens after root sexpr");
  return root;
}

function sChild(list: SpanList, tag: string): SpanList | null {
  for (const k of list.kids) {
    if (k.kind === "list" && k.tag === tag) return k;
  }
  return null;
}

function sChildren(list: SpanList, tag: string): SpanList[] {
  const out: SpanList[] = [];
  for (const k of list.kids) {
    if (k.kind === "list" && k.tag === tag) out.push(k);
  }
  return out;
}

function sListName(list: SpanList): string {
  const k0 = list.kids[0];
  return k0 && k0.kind === "atom" ? k0.value : "";
}

function sAtomChild(list: SpanList, tag: string): SpanAtom | null {
  const c = sChild(list, tag);
  if (!c || c.kids.length === 0) return null;
  const v = c.kids[0];
  return v.kind === "atom" ? v : null;
}

function sNumChild(list: SpanList, tag: string, def = 0): number {
  const a = sAtomChild(list, tag);
  if (!a || a.value === "") return def;
  const n = Number(a.value);
  return Number.isFinite(n) ? n : def;
}

function sPointInfo(
  list: SpanList,
  tag: string,
  src: string
): { node: SpanList; pt: SchPt; extra: string } | null {
  const c = sChild(list, tag);
  if (!c || c.kids.length < 2) return null;
  const k0 = c.kids[0];
  const k1 = c.kids[1];
  if (k0.kind !== "atom" || k1.kind !== "atom") return null;
  const x = Number(k0.value);
  const y = Number(k1.value);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const extra =
    c.kids.length >= 3 ? src.slice(c.kids[2].open, c.close).trim() : "1";
  return { node: c, pt: { x, y }, extra: extra || "1" };
}

function sReadAttrs(node: SpanList): Map<string, string> {
  const out = new Map<string, string>();
  const attrs = sChild(node, "attrs");
  if (!attrs) return out;
  for (const a of attrs.kids) {
    if (a.kind !== "list" || a.tag !== "attr") continue;
    const k0 = a.kids[0];
    const k1 = a.kids[1];
    const key = k0 && k0.kind === "atom" ? k0.value.trim() : "";
    const val = k1 && k1.kind === "atom" ? k1.value.trim() : "";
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

function walkMaxId(node: SpanNode, acc: { maxId: number }) {
  if (node.kind !== "list") return;
  if (
    (node.tag === "id" ||
      node.tag === "guid" ||
      node.tag === "tlast" ||
      node.tag === "maxid" ||
      node.tag === "refid") &&
    node.kids.length > 0 &&
    node.kids[0].kind === "atom"
  ) {
    const n = Number(node.kids[0].value);
    if (Number.isFinite(n) && n > acc.maxId) acc.maxId = n;
  }
  for (const k of node.kids) walkMaxId(k, acc);
}

// ---------------------------------------------------------------------------
// Input helpers (aligned with hqschPartEdit.ts)
// ---------------------------------------------------------------------------

function provided(v: unknown): boolean {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

function asFiniteNumber(v: unknown, label: string): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  throw boardError(400, label + " must be a finite number");
}

function asBool(v: unknown, def: boolean): boolean {
  if (v === undefined || v === null) return def;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(s)) return true;
    if (["0", "false", "no", "off"].includes(s)) return false;
  }
  return def;
}

function snapCoord(n: number, grid: number, enable: boolean): number {
  if (!enable || !(grid > 0)) return n;
  return Math.round(n / grid) * grid;
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const r = Math.round(n);
  if (Math.abs(n - r) < 1e-6) return String(r);
  return String(Math.round(n * 1000) / 1000);
}

function qAtom(s: string): string {
  if (s === "") return '""';
  if (/^[A-Za-z0-9_+\-./]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function computeMoveTarget(
  currentFile: SchPt,
  input: MoveSchPartInput
): { file: SchPt; scene: SchPt } {
  const hasX = provided(input.x);
  const hasY = provided(input.y);
  let scene: SchPt;
  if (hasX || hasY) {
    if (!hasX || !hasY) throw boardError(400, "provide both x and y");
    scene = { x: asFiniteNumber(input.x, "x"), y: asFiniteNumber(input.y, "y") };
  } else if (provided(input.dx) || provided(input.dy)) {
    const cur = fileToScene(currentFile);
    scene = {
      x: cur.x + (provided(input.dx) ? asFiniteNumber(input.dx, "dx") : 0),
      y: cur.y + (provided(input.dy) ? asFiniteNumber(input.dy, "dy") : 0),
    };
  } else {
    throw boardError(400, "provide x and y, or dx and dy");
  }
  const snap = asBool(
    input.snap_to_grid !== undefined ? input.snap_to_grid : input.snapToGrid,
    false
  );
  const grid = provided(input.grid)
    ? asFiniteNumber(input.grid, "grid")
    : DEFAULT_GRID_MIL;
  if (snap && grid <= 0) throw boardError(400, "grid must be > 0");
  scene = {
    x: snapCoord(scene.x, grid, snap),
    y: snapCoord(scene.y, grid, snap),
  };
  return { file: sceneToFile(scene), scene };
}

// ---------------------------------------------------------------------------
// Orthogonal geometry helpers (file coordinates, Y up)
// ---------------------------------------------------------------------------

function samePt(a: SchPt, b: SchPt, eps = EPS): boolean {
  return Math.abs(a.x - b.x) < eps && Math.abs(a.y - b.y) < eps;
}

function isZeroLen(a: SchPt, b: SchPt): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) < EPS;
}

function isHoriz(a: SchPt, b: SchPt): boolean {
  return Math.abs(a.y - b.y) <= ORTHO_EPS;
}

function isVert(a: SchPt, b: SchPt): boolean {
  return Math.abs(a.x - b.x) <= ORTHO_EPS;
}

function isOrtho(a: SchPt, b: SchPt): boolean {
  return isHoriz(a, b) || isVert(a, b);
}

function onSegment(p: SchPt, a: SchPt, b: SchPt): boolean {
  if (samePt(p, a) || samePt(p, b)) return true;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) < EPS && Math.abs(dy) < EPS) return false;
  if (Math.abs(dx) < EPS) {
    if (Math.abs(p.x - a.x) >= EPS) return false;
    return p.y >= Math.min(a.y, b.y) - EPS && p.y <= Math.max(a.y, b.y) + EPS;
  }
  if (Math.abs(dy) < EPS) {
    if (Math.abs(p.y - a.y) >= EPS) return false;
    return p.x >= Math.min(a.x, b.x) - EPS && p.x <= Math.max(a.x, b.x) + EPS;
  }
  return false;
}

function onSegmentInterior(p: SchPt, a: SchPt, b: SchPt): boolean {
  return onSegment(p, a, b) && !samePt(p, a) && !samePt(p, b);
}

function classifySegPair(s1: Seg, s2: Seg): SegRelation {
  const s1H = isHoriz(s1.a, s1.b);
  const s2H = isHoriz(s2.a, s2.b);
  const s1V = isVert(s1.a, s1.b);
  const s2V = isVert(s2.a, s2.b);

  if (s1H && s2H) {
    if (Math.abs(s1.a.y - s2.a.y) >= EPS) return "none";
    const lo = Math.max(Math.min(s1.a.x, s1.b.x), Math.min(s2.a.x, s2.b.x));
    const hi = Math.min(Math.max(s1.a.x, s1.b.x), Math.max(s2.a.x, s2.b.x));
    if (hi < lo - EPS) return "none";
    if (hi - lo >= EPS) return "collinear_overlap";
    return "touch_endpoint";
  }

  if (s1V && s2V) {
    if (Math.abs(s1.a.x - s2.a.x) >= EPS) return "none";
    const lo = Math.max(Math.min(s1.a.y, s1.b.y), Math.min(s2.a.y, s2.b.y));
    const hi = Math.min(Math.max(s1.a.y, s1.b.y), Math.max(s2.a.y, s2.b.y));
    if (hi < lo - EPS) return "none";
    if (hi - lo >= EPS) return "collinear_overlap";
    return "touch_endpoint";
  }

  if ((s1H && s2V) || (s1V && s2H)) {
    const h = s1H ? s1 : s2;
    const v = s1H ? s2 : s1;
    const hMinX = Math.min(h.a.x, h.b.x);
    const hMaxX = Math.max(h.a.x, h.b.x);
    const vMinY = Math.min(v.a.y, v.b.y);
    const vMaxY = Math.max(v.a.y, v.b.y);
    const vx = (v.a.x + v.b.x) * 0.5;
    const hy = (h.a.y + h.b.y) * 0.5;
    if (vx < hMinX - EPS || vx > hMaxX + EPS) return "none";
    if (hy < vMinY - EPS || hy > vMaxY + EPS) return "none";
    const hit: SchPt = { x: vx, y: hy };
    const atH = samePt(hit, h.a) || samePt(hit, h.b);
    const atV = samePt(hit, v.a) || samePt(hit, v.b);
    if (atH && atV) return "touch_endpoint";
    if (atH || atV) return "t_junction";
    return "cross";
  }

  // Fallback conservative check when an untouched wire is non-orthogonal.
  if (
    samePt(s1.a, s2.a) ||
    samePt(s1.a, s2.b) ||
    samePt(s1.b, s2.a) ||
    samePt(s1.b, s2.b)
  ) {
    return "touch_endpoint";
  }
  const bb1MinX = Math.min(s1.a.x, s1.b.x) - EPS;
  const bb1MaxX = Math.max(s1.a.x, s1.b.x) + EPS;
  const bb1MinY = Math.min(s1.a.y, s1.b.y) - EPS;
  const bb1MaxY = Math.max(s1.a.y, s1.b.y) + EPS;
  const bb2MinX = Math.min(s2.a.x, s2.b.x) - EPS;
  const bb2MaxX = Math.max(s2.a.x, s2.b.x) + EPS;
  const bb2MinY = Math.min(s2.a.y, s2.b.y) - EPS;
  const bb2MaxY = Math.max(s2.a.y, s2.b.y) + EPS;
  if (
    bb1MaxX < bb2MinX ||
    bb2MaxX < bb1MinX ||
    bb1MaxY < bb2MinY ||
    bb2MaxY < bb1MinY
  ) {
    return "none";
  }
  return "t_junction";
}

function pointOnSeg(p: SchPt, seg: Seg): boolean {
  if (isOrtho(seg.a, seg.b)) return onSegment(p, seg.a, seg.b);
  const dx = seg.b.x - seg.a.x;
  const dy = seg.b.y - seg.a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return samePt(p, seg.a);
  const t = Math.max(0, Math.min(1, ((p.x - seg.a.x) * dx + (p.y - seg.a.y) * dy) / len2));
  const proj = { x: seg.a.x + t * dx, y: seg.a.y + t * dy };
  return Math.hypot(p.x - proj.x, p.y - proj.y) < EPS;
}

// ---------------------------------------------------------------------------
// Page extraction
// ---------------------------------------------------------------------------

function resolveUniqueSchematicAndPage(
  root: SpanList,
  pageWant: string,
  schWant: string
): { page: SpanList; pageName: string; schName: string } {
  if (root.tag !== "hqsch") throw boardError(400, "root must be (hqsch …)");
  const schematics = sChildren(root, "schematic");
  if (!schematics.length) throw boardError(400, "no schematic in HQSch");

  const candidates = schWant
    ? schematics.filter((s) => sListName(s) === schWant)
    : schematics;
  if (schWant && candidates.length === 0) {
    throw boardError(404, "schematic not found: " + schWant);
  }
  if (schWant && candidates.length > 1) {
    throw boardError(409, "ambiguous schematic name: " + schWant);
  }

  if (!pageWant) {
    const allPages: { page: SpanList; pageName: string; schName: string }[] = [];
    for (const sch of candidates) {
      const schName = sListName(sch) || "";
      for (const p of sChildren(sch, "page")) {
        allPages.push({
          page: p,
          pageName: sListName(p) || "PAGE1",
          schName,
        });
      }
    }
    if (allPages.length === 0) {
      throw boardError(404, "no page in HQSch");
    }
    if (allPages.length > 1) {
      throw boardError(
        409,
        `ambiguous: multiple pages (${allPages.length}) present; specify page`
      );
    }
    const chosen = allPages[0];
    if (
      candidates.filter((s) => (sListName(s) || "") === chosen.schName).length > 1
    ) {
      throw boardError(409, "ambiguous schematic name: " + chosen.schName);
    }
    return chosen;
  }

  return resolveUniquePage(root, pageWant, schWant);
}

function resolveUniquePage(
  root: SpanList,
  pageWant: string,
  schWant: string
): { page: SpanList; pageName: string; schName: string } {
  if (root.tag !== "hqsch") throw boardError(400, "root must be (hqsch …)");
  const schematics = sChildren(root, "schematic");
  if (!schematics.length) throw boardError(400, "no schematic in HQSch");

  const candidates = schWant
    ? schematics.filter((s) => sListName(s) === schWant)
    : schematics;
  if (schWant && candidates.length === 0) {
    throw boardError(404, "schematic not found: " + schWant);
  }
  if (schWant && candidates.length > 1) {
    throw boardError(409, "ambiguous schematic name: " + schWant);
  }

  const matches: { page: SpanList; pageName: string; schName: string }[] = [];
  for (const sch of candidates) {
    for (const p of sChildren(sch, "page")) {
      if (sListName(p) === pageWant) {
        matches.push({ page: p, pageName: pageWant, schName: sListName(sch) || "" });
      }
    }
  }
  if (matches.length === 0) {
    throw boardError(
      404,
      "page not found: " + pageWant + (schWant ? " in " + schWant : "")
    );
  }
  if (matches.length > 1) {
    throw boardError(
      409,
      "ambiguous page name '" + pageWant + "' across " + matches.length + " schematics; specify schematic"
    );
  }
  return matches[0];
}

function collectPartsFromPage(page: SpanList, src: string): PartRecord[] {
  const out: PartRecord[] = [];
  for (const node of sChildren(page, "part")) {
    const idAtom = sAtomChild(node, "id");
    const idNum = idAtom && idAtom.value !== "" ? Number(idAtom.value) : Number.NaN;
    const hasId = Number.isFinite(idNum);
    const id = hasId ? idNum : 0;
    const refAtom = sAtomChild(node, "ref");
    const ref = (refAtom ? refAtom.value : sListName(node)).trim();
    const atNodes = sChildren(node, "at");
    const atInfo = sPointInfo(node, "at", src);
    const at = atInfo ? atInfo.pt : null;
    const pins: PartPinRecord[] = [];
    let missingHotCount = 0;
    for (const pi of sChildren(node, "portinst")) {
      const pos = sNumChild(pi, "pos", 0);
      const hotInfo = sPointInfo(pi, "hot", src);
      if (!hotInfo) {
        missingHotCount++;
        continue;
      }
      if (!at) continue;
      pins.push({
        partId: id,
        ref,
        pos,
        hotLocal: hotInfo.pt,
        hotFile: { x: at.x + hotInfo.pt.x, y: at.y + hotInfo.pt.y },
      });
    }
    out.push({ node, hasId, id, ref, atCount: atNodes.length, at, pins, missingHotCount });
  }
  return out;
}

function collectWiresFromPage(page: SpanList, src: string): WireRecord[] {
  const out: WireRecord[] = [];
  const visit = (
    container: SpanList,
    containerTag: "net" | "bus",
    inheritedNetName: string
  ) => {
    const myName = sListName(container) || inheritedNetName;
    for (const w of sChildren(container, "wire")) {
      const startInfo = sPointInfo(w, "start", src);
      const endInfo = sPointInfo(w, "end", src);
      if (!startInfo || !endInfo) continue;
      const nmAtom = sAtomChild(w, "nm");
      const idAtom = sAtomChild(w, "id");
      const idNum =
        idAtom && idAtom.value !== "" ? Number(idAtom.value) : Number.NaN;
      const hasId = Number.isInteger(idNum) && idNum >= 0;
      const id = hasId ? idNum : sNumChild(w, "id", 0);
      const styleClauses: string[] = [];
      let hasAlias = false;
      let hasUnsupportedChild = false;
      for (const k of w.kids) {
        if (k.kind !== "list") continue;
        if (k.tag === "alias" || k.tag === "netlabel" || k.tag === "label") {
          hasAlias = true;
        } else if (k.tag === "wire" || k.tag === "junc" || k.tag === "junction") {
          hasUnsupportedChild = true;
        } else if (k.tag === "ls" || k.tag === "lw" || k.tag === "al" || k.tag === "c") {
          styleClauses.push(src.slice(k.open, k.close + 1));
        }
      }
      out.push({
        node: w,
        containerTag,
        parentNetName: myName,
        hasId,
        id,
        hasNm: nmAtom !== null,
        nm: nmAtom ? nmAtom.value : "",
        nmRaw: nmAtom ? nmAtom.raw : "",
        startNode: startInfo.node,
        endNode: endInfo.node,
        start: startInfo.pt,
        end: endInfo.pt,
        startExtra: startInfo.extra,
        endExtra: endInfo.extra,
        styleClauses,
        hasAlias,
        hasUnsupportedChild,
      });
    }
    for (const nested of sChildren(container, "net")) {
      visit(nested, containerTag, myName);
    }
  };
  for (const net of sChildren(page, "net")) visit(net, "net", "");
  for (const bus of sChildren(page, "bus")) visit(bus, "bus", "");
  return out;
}

function collectNameHitsFromPage(page: SpanList, src: string): NameHitRecord[] {
  const hits: NameHitRecord[] = [];
  for (const tag of ["global", "offpage", "port"] as const) {
    for (const node of sChildren(page, tag)) {
      const atInfo = sPointInfo(node, "at", src);
      if (!atInfo) continue;
      const attrs = sReadAttrs(node);
      const name =
        attrGet(attrs, "Name", "Value") ||
        sAtomChild(node, "nm")?.value ||
        sAtomChild(node, "sym")?.value ||
        "";
      hits.push({ tag, name, at: atInfo.pt });
    }
  }
  return hits;
}

function collectJunctionsFromPage(page: SpanList, src: string): JunctionRecord[] {
  const out: JunctionRecord[] = [];
  for (const tag of ["junction", "junc"] as const) {
    for (const node of sChildren(page, tag)) {
      const atInfo = sPointInfo(node, "at", src);
      if (atInfo) {
        out.push({ tag, at: atInfo.pt });
        continue;
      }
      if (node.kids.length >= 2 && node.kids[0].kind === "atom" && node.kids[1].kind === "atom") {
        const x = Number(node.kids[0].value);
        const y = Number(node.kids[1].value);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          out.push({ tag, at: { x, y } });
        }
      }
    }
  }
  return out;
}

function collectNetOccIndex(page: SpanList): NetOccIndex {
  const byWireId = new Map<number, NetOccRecord[]>();
  const badByWireId = new Map<number, string>();
  let hasUnparsedStrayNetOcc = false;
  let strayReason = "";
  const validDirectNetOccNodes = new Set<SpanList>();

  const recordBad = (refId: number | null, reason: string) => {
    if (refId !== null) {
      if (!badByWireId.has(refId)) badByWireId.set(refId, reason);
    } else if (!hasUnparsedStrayNetOcc) {
      hasUnparsedStrayNetOcc = true;
      strayReason = reason;
    }
  };

  for (const occ of sChildren(page, "occ")) {
    const seenRefIdsInOcc = new Set<number>();
    for (const netocc of sChildren(occ, "netocc")) {
      validDirectNetOccNodes.add(netocc);
      const refidNodes: SpanList[] = [];
      const nmNodes: SpanList[] = [];
      let unknownReason = "";

      for (const kid of netocc.kids) {
        if (kid.kind !== "list") {
          unknownReason = "unexpected atom inside netocc";
          continue;
        }
        if (kid.tag === "refid") refidNodes.push(kid);
        else if (kid.tag === "nm") nmNodes.push(kid);
        else unknownReason = `unrecognized netocc child tag (${kid.tag})`;
      }

      let parsedRefId: number | null = null;
      let refIdAtom: SpanAtom | null = null;
      if (
        refidNodes.length === 1 &&
        refidNodes[0].kids.length === 1 &&
        refidNodes[0].kids[0].kind === "atom"
      ) {
        const atom = refidNodes[0].kids[0];
        const n = Number(atom.value);
        if (Number.isInteger(n) && n >= 0) {
          parsedRefId = n;
          refIdAtom = atom;
        }
      }

      if (unknownReason) {
        recordBad(parsedRefId, unknownReason);
        continue;
      }
      if (refidNodes.length !== 1 || parsedRefId === null || !refIdAtom) {
        recordBad(parsedRefId, "netocc must contain exactly one integer (refid N)");
        continue;
      }
      if (
        nmNodes.length !== 1 ||
        nmNodes[0].kids.length !== 1 ||
        nmNodes[0].kids[0].kind !== "atom"
      ) {
        recordBad(parsedRefId, "netocc must contain exactly one (nm ATOM)");
        continue;
      }
      if (seenRefIdsInOcc.has(parsedRefId)) {
        recordBad(parsedRefId, `duplicate netocc for refid=${parsedRefId} in same occ`);
        continue;
      }
      seenRefIdsInOcc.add(parsedRefId);

      const rec: NetOccRecord = {
        occNode: occ,
        node: netocc,
        refId: parsedRefId,
        refIdAtom,
        nm: nmNodes[0].kids[0].value,
      };
      const list = byWireId.get(parsedRefId) || [];
      list.push(rec);
      byWireId.set(parsedRefId, list);
    }
  }

  // 检查是否存在位于直接 page/occ 之外的异常 netocc。
  const scanStray = (node: SpanNode) => {
    if (node.kind !== "list") return;
    if (node.tag === "netocc" && !validDirectNetOccNodes.has(node)) {
      const refAtom = sAtomChild(node, "refid");
      const n = refAtom && refAtom.value !== "" ? Number(refAtom.value) : Number.NaN;
      recordBad(
        Number.isInteger(n) && n >= 0 ? n : null,
        "netocc outside direct page/occ"
      );
      return;
    }
    for (const kid of node.kids) scanStray(kid);
  };
  scanStray(page);

  return { byWireId, badByWireId, hasUnparsedStrayNetOcc, strayReason };
}

function selectSinglePart(
  parts: PartRecord[],
  input: MoveSchPartInput
): PartRecord {
  const id = provided(input.id) ? asFiniteNumber(input.id, "id") : null;
  const ref = provided(input.ref) ? String(input.ref).trim() : "";
  if (id == null && !ref) throw boardError(400, "provide id or ref");

  const idHits = id != null ? parts.filter((p) => p.hasId && p.id === id) : [];
  const refHits = ref ? parts.filter((p) => p.ref === ref) : [];

  let chosen: PartRecord;
  if (id != null && ref) {
    if (idHits.length === 0 && refHits.length === 0) {
      throw boardError(404, "part not found: id=" + id + " ref=" + ref);
    }
    if (idHits.length === 0 || refHits.length === 0) {
      throw boardError(409, "conflicting part selector: id=" + id + " and ref=" + ref);
    }
    if (idHits.length > 1 || refHits.length > 1 || idHits[0].node !== refHits[0].node) {
      throw boardError(409, "ambiguous part selector: id=" + id + " and ref=" + ref);
    }
    chosen = idHits[0];
  } else {
    const targets = id != null ? idHits : refHits;
    if (targets.length === 0) {
      throw boardError(404, id != null ? "part not found: id=" + id : "part not found: ref=" + ref);
    }
    if (targets.length > 1) {
      throw boardError(
        409,
        "ambiguous part selector: matched " +
          targets.length +
          " parts (" +
          (id != null ? "id=" + id : "ref=" + ref) +
          ")"
      );
    }
    chosen = targets[0];
  }

  if (!chosen.hasId) {
    throw boardError(409, `ambiguous target part '${chosen.ref}': missing (id)`);
  }
  const sameIdCount = parts.filter((p) => p.hasId && p.id === chosen.id).length;
  if (sameIdCount > 1) {
    throw boardError(
      409,
      `ambiguous target part id=${chosen.id}: shared by ${sameIdCount} parts`
    );
  }
  if (chosen.atCount !== 1) {
    throw boardError(
      409,
      `ambiguous target part id=${chosen.id}: expected 1 (at), got ${chosen.atCount}`
    );
  }
  return chosen;
}

// ---------------------------------------------------------------------------
// Wire planning & conflict-free bend selection
// ---------------------------------------------------------------------------

function groupMovingPins(
  pins: PartPinRecord[],
  fileDx: number,
  fileDy: number
): PinGroup[] {
  const groups: PinGroup[] = [];
  for (const pin of pins) {
    const existing = groups.find((g) => samePt(g.oldPos, pin.hotFile));
    if (existing) {
      existing.pins.push(pin);
    } else {
      groups.push({
        oldPos: { x: pin.hotFile.x, y: pin.hotFile.y },
        newPos: { x: pin.hotFile.x + fileDx, y: pin.hotFile.y + fileDy },
        pins: [pin],
      });
    }
  }
  return groups;
}

function pinGroupLabel(g: PinGroup): string {
  return g.pins.map((p) => `${p.ref}.${p.pos}`).join("/");
}

function evaluateCandidateAgainstStatics(
  cand: RouteCandidate,
  plan: WirePlan,
  untouchedWires: WireRecord[],
  otherPartPins: PartPinRecord[],
  movingGroups: PinGroup[],
  nameHits: NameHitRecord[],
  junctions: JunctionRecord[]
): boolean {
  let crossings = 0;

  for (const entry of cand.segments) {
    const seg = entry.seg;
    if (isZeroLen(seg.a, seg.b) || !isOrtho(seg.a, seg.b)) return false;

    for (const u of untouchedWires) {
      const uSeg: Seg = { a: u.start, b: u.end };
      const rel = classifySegPair(seg, uSeg);
      if (rel === "none") continue;
      if (rel === "cross") {
        crossings++;
        continue;
      }
      if (
        plan.anchorWires.includes(u) &&
        entry.touchesAnchor &&
        rel === "touch_endpoint"
      ) {
        // 仅允许在原始静止远端 endB 处相连，不允许折叠重合或触及对面端点。
        const otherEnd = samePt(u.start, plan.endB) ? u.end : u.start;
        if (samePt(seg.a, otherEnd) || samePt(seg.b, otherEnd)) return false;
        continue;
      }
      return false;
    }

    for (const op of otherPartPins) {
      if (!pointOnSeg(op.hotFile, seg)) continue;
      const isAllowedAnchorPin =
        entry.touchesAnchor &&
        plan.anchorPins.includes(op) &&
        samePt(op.hotFile, plan.endB);
      if (!isAllowedAnchorPin) return false;
    }

    for (const g of movingGroups) {
      if (!pointOnSeg(g.newPos, seg)) continue;
      const isOwnStart =
        g === plan.pinGroup && (samePt(seg.a, g.newPos) || samePt(seg.b, g.newPos));
      const isOwnLoopEnd =
        plan.otherMovingPinGroup !== null &&
        g === plan.otherMovingPinGroup &&
        (samePt(seg.a, g.newPos) || samePt(seg.b, g.newPos));
      if (!isOwnStart && !isOwnLoopEnd) return false;
    }

    for (const hit of nameHits) {
      if (!pointOnSeg(hit.at, seg)) continue;
      const isAllowedAnchorName =
        entry.touchesAnchor &&
        plan.anchorNames.includes(hit) &&
        samePt(hit.at, plan.endB);
      if (!isAllowedAnchorName) return false;
    }

    for (const j of junctions) {
      if (!pointOnSeg(j.at, seg)) continue;
      const isAllowedAnchorJunc =
        entry.touchesAnchor &&
        plan.anchorJunctions.includes(j) &&
        samePt(j.at, plan.endB);
      if (!isAllowedAnchorJunc) return false;
    }
  }

  cand.staticCrossings = crossings;
  return true;
}

function plansConflict(
  c1: RouteCandidate,
  c2: RouteCandidate
): { hardConflict: boolean; crossings: number } {
  let crossings = 0;
  for (const s1 of c1.segments) {
    for (const s2 of c2.segments) {
      const rel = classifySegPair(s1.seg, s2.seg);
      if (rel === "none") continue;
      if (rel === "cross") {
        crossings++;
        continue;
      }
      return { hardConflict: true, crossings };
    }
  }
  return { hardConflict: false, crossings };
}

function chooseCandidates(plans: WirePlan[]): RouteCandidate[] | null {
  if (plans.length === 0) return [];

  for (const p of plans) {
    if (p.candidates.length === 0) return null;
  }

  // 先检查无冲突的快速路径，再在有约束冲突时做有界回溯选最优解。
  const chosen: RouteCandidate[] = new Array(plans.length);
  const state: {
    best: RouteCandidate[] | null;
    bestCost: number;
    visited: number;
  } = {
    best: null,
    bestCost: Number.POSITIVE_INFINITY,
    visited: 0,
  };

  const search = (idx: number, costSoFar: number) => {
    if (state.bestCost === 0 || ++state.visited > MAX_SEARCH_NODES) return;
    if (costSoFar >= state.bestCost) return;
    if (idx === plans.length) {
      state.bestCost = costSoFar;
      state.best = chosen.slice();
      return;
    }
    const cands = plans[idx].candidates;
    for (const cand of cands) {
      let conflict = false;
      let pairCrossings = 0;
      for (let j = 0; j < idx; j++) {
        const res = plansConflict(cand, chosen[j]);
        if (res.hardConflict) {
          conflict = true;
          break;
        }
        pairCrossings += res.crossings;
      }
      if (conflict) continue;
      const stepCost =
        (cand.staticCrossings + pairCrossings) * 100 + cand.preferredOrder;
      chosen[idx] = cand;
      search(idx + 1, costSoFar + stepCost);
    }
  };

  search(0, 0);
  if (state.best) return state.best;

  // 若回溯预算耗尽且存在很多引脚，退化为确定性贪心验证。
  if (state.visited > MAX_SEARCH_NODES) {
    const greedy: RouteCandidate[] = [];
    for (let i = 0; i < plans.length; i++) {
      let picked: RouteCandidate | null = null;
      let pickedCost = Number.POSITIVE_INFINITY;
      for (const cand of plans[i].candidates) {
        let conflict = false;
        let pairCrossings = 0;
        for (let j = 0; j < i; j++) {
          const res = plansConflict(cand, greedy[j]);
          if (res.hardConflict) {
            conflict = true;
            break;
          }
          pairCrossings += res.crossings;
        }
        if (conflict) continue;
        const cost = (cand.staticCrossings + pairCrossings) * 100 + cand.preferredOrder;
        if (cost < pickedCost) {
          picked = cand;
          pickedCost = cost;
        }
      }
      if (!picked) return null;
      greedy.push(picked);
    }
    return greedy;
  }

  return null;
}

function buildWirePlans(
  movingGroups: PinGroup[],
  otherPartPins: PartPinRecord[],
  wires: WireRecord[],
  nameHits: NameHitRecord[],
  junctions: JunctionRecord[],
  netOccIndex: NetOccIndex
): { plans: WirePlan[]; touchedWires: Set<WireRecord>; floatingGroups: PinGroup[] } {
  const plans: WirePlan[] = [];
  const touchedWires = new Set<WireRecord>();
  const floatingGroups: PinGroup[] = [];

  for (const g of movingGroups) {
    const hitOtherPin = otherPartPins.find((op) => samePt(op.hotFile, g.oldPos));
    if (hitOtherPin) {
      throw boardError(
        409,
        `complex connection: pin ${pinGroupLabel(g)} touches pin ${hitOtherPin.ref}.${hitOtherPin.pos} directly`
      );
    }

    const hitName = nameHits.find((h) => samePt(h.at, g.oldPos));
    if (hitName) {
      throw boardError(
        409,
        `complex connection: pin ${pinGroupLabel(g)} touches ${hitName.tag} "${hitName.name}" directly`
      );
    }

    const hitJunc = junctions.find((j) => samePt(j.at, g.oldPos));
    if (hitJunc) {
      throw boardError(
        409,
        `complex connection: pin ${pinGroupLabel(g)} touches ${hitJunc.tag} directly`
      );
    }

    const interiorWire = wires.find((w) => onSegmentInterior(g.oldPos, w.start, w.end));
    if (interiorWire) {
      throw boardError(
        409,
        `complex branch: pin ${pinGroupLabel(g)} taps interior of wire id=${interiorWire.id}`
      );
    }

    const incident = wires.filter(
      (w) => samePt(w.start, g.oldPos) || samePt(w.end, g.oldPos)
    );
    if (incident.length === 0) {
      floatingGroups.push(g);
      continue;
    }
    if (incident.length > 1) {
      throw boardError(
        409,
        `complex branch: pin ${pinGroupLabel(g)} has ${incident.length} incident wires`
      );
    }

    const w = incident[0];
    if (touchedWires.has(w)) {
      // 已作为同一移动器件的自环导线另一端处理过。
      continue;
    }

    if (w.containerTag === "bus") {
      throw boardError(409, `unsupported bus wire id=${w.id} at pin ${pinGroupLabel(g)}`);
    }
    if (w.hasAlias) {
      throw boardError(409, `unsupported wire alias on wire id=${w.id}`);
    }
    if (w.hasUnsupportedChild) {
      throw boardError(409, `unsupported nested element on wire id=${w.id}`);
    }
    if (isZeroLen(w.start, w.end)) {
      throw boardError(409, `degenerate zero-length wire id=${w.id}`);
    }
    if (!isOrtho(w.start, w.end)) {
      throw boardError(409, `non-orthogonal wire id=${w.id} cannot be adjusted safely`);
    }
    if (samePt(w.start, g.oldPos) && samePt(w.end, g.oldPos)) {
      throw boardError(409, `degenerate wire id=${w.id} has both ends on pin ${pinGroupLabel(g)}`);
    }

    const movingEndIsStart = samePt(w.start, g.oldPos);
    const endA = movingEndIsStart ? w.start : w.end;
    const endB = movingEndIsStart ? w.end : w.start;

    // 导线内部不得存在 T 接、引脚、网络符号或节点。
    for (const u of wires) {
      if (u === w) continue;
      if (onSegmentInterior(u.start, w.start, w.end) || onSegmentInterior(u.end, w.start, w.end)) {
        throw boardError(
          409,
          `complex branch: wire id=${u.id} T-connects into interior of wire id=${w.id}`
        );
      }
      const rel = classifySegPair({ a: w.start, b: w.end }, { a: u.start, b: u.end });
      if (rel === "collinear_overlap") {
        throw boardError(
          409,
          `complex connection: wire id=${u.id} overlaps wire id=${w.id}`
        );
      }
    }
    for (const op of otherPartPins) {
      if (onSegmentInterior(op.hotFile, w.start, w.end)) {
        throw boardError(
          409,
          `complex branch: pin ${op.ref}.${op.pos} touches interior of wire id=${w.id}`
        );
      }
    }
    for (const mg of movingGroups) {
      if (onSegmentInterior(mg.oldPos, w.start, w.end)) {
        throw boardError(
          409,
          `complex branch: pin ${pinGroupLabel(mg)} touches interior of wire id=${w.id}`
        );
      }
    }
    for (const hit of nameHits) {
      if (onSegmentInterior(hit.at, w.start, w.end)) {
        throw boardError(
          409,
          `complex branch: ${hit.tag} "${hit.name}" touches interior of wire id=${w.id}`
        );
      }
    }
    for (const j of junctions) {
      if (onSegmentInterior(j.at, w.start, w.end)) {
        throw boardError(
          409,
          `complex branch: ${j.tag} touches interior of wire id=${w.id}`
        );
      }
    }

    const otherMovingPinGroup =
      movingGroups.find((mg) => mg !== g && samePt(mg.oldPos, endB)) || null;
    const otherWiresAtB = wires.filter(
      (u) => u !== w && (samePt(u.start, endB) || samePt(u.end, endB))
    );
    const otherPartPinsAtB = otherPartPins.filter((op) => samePt(op.hotFile, endB));
    const nameHitsAtB = nameHits.filter((h) => samePt(h.at, endB));
    const junctionsAtB = junctions.filter((j) => samePt(j.at, endB));

    touchedWires.add(w);

    if (otherMovingPinGroup) {
      if (
        otherWiresAtB.length > 0 ||
        otherPartPinsAtB.length > 0 ||
        nameHitsAtB.length > 0 ||
        junctionsAtB.length > 0
      ) {
        throw boardError(
          409,
          `complex branch: self-loop wire id=${w.id} shares endpoint with external object`
        );
      }
      const nextStart = movingEndIsStart
        ? g.newPos
        : otherMovingPinGroup.newPos;
      const nextEnd = movingEndIsStart
        ? otherMovingPinGroup.newPos
        : g.newPos;
      plans.push({
        wire: w,
        pinGroup: g,
        otherMovingPinGroup,
        movingEndIsStart,
        endA,
        endB,
        anchorWires: [],
        anchorPins: [],
        anchorNames: [],
        anchorJunctions: [],
        candidates: [
          {
            kind: "translate",
            wireStart: nextStart,
            wireEnd: nextEnd,
            insertedSeg: null,
            bend: null,
            segments: [{ seg: { a: nextStart, b: nextEnd }, touchesAnchor: false, role: "kept" }],
            preferredOrder: 0,
            staticCrossings: 0,
          },
        ],
      });
      continue;
    }

    // 远端 endB 保持静止不动：允许与多根导线、节点符号、引脚或标签相接，
    // 后续候选评估仍严格禁止折叠重合、碰撞、T 接及改动/删除远端拓扑。
    if (samePt(g.newPos, endB)) {
      throw boardError(
        409,
        `move collapses wire id=${w.id} to zero length`
      );
    }

    const candidates: RouteCandidate[] = [];
    if (isOrtho(g.newPos, endB)) {
      const nextStart = movingEndIsStart ? g.newPos : endB;
      const nextEnd = movingEndIsStart ? endB : g.newPos;
      candidates.push({
        kind: "endpoint",
        wireStart: nextStart,
        wireEnd: nextEnd,
        insertedSeg: null,
        bend: null,
        segments: [
          { seg: { a: nextStart, b: nextEnd }, touchesAnchor: true, role: "kept" },
        ],
        preferredOrder: 0,
        staticCrossings: 0,
      });
    } else {
      // 若需新增折线段，先验证该导线关联的 netocc 可安全原样克隆。
      if (netOccIndex.hasUnparsedStrayNetOcc) {
        throw boardError(
          409,
          `unrecognized netocc structure prevents splitting wire id=${w.id}: ${netOccIndex.strayReason}`
        );
      }
      const badNetOccReason = netOccIndex.badByWireId.get(w.id);
      if (badNetOccReason) {
        throw boardError(
          409,
          `unrecognized netocc structure for wire id=${w.id}: ${badNetOccReason}`
        );
      }
      const occEntries = netOccIndex.byWireId.get(w.id);
      if (occEntries && occEntries.length > 0) {
        if (!w.hasId) {
          throw boardError(
            409,
            `wire lacks valid integer id for netocc cloning`
          );
        }
        const sameIdWires = wires.filter((u) => u.hasId && u.id === w.id).length;
        if (sameIdWires > 1) {
          throw boardError(
            409,
            `ambiguous wire id=${w.id} (${sameIdWires} wires) referenced by netocc`
          );
        }
      }
      const origHoriz = isHoriz(endA, endB);
      // 优先保持原线段离开固定端 endB 的方向，其次尝试另一正交折角。
      const corners: SchPt[] = origHoriz
        ? [
            { x: g.newPos.x, y: endB.y },
            { x: endB.x, y: g.newPos.y },
          ]
        : [
            { x: endB.x, y: g.newPos.y },
            { x: g.newPos.x, y: endB.y },
          ];
      corners.forEach((corner, order) => {
        if (isZeroLen(corner, endB) || isZeroLen(corner, g.newPos)) return;
        const nextStart = movingEndIsStart ? corner : endB;
        const nextEnd = movingEndIsStart ? endB : corner;
        const unchanged =
          samePt(nextStart, w.start, EXACT_EPS) && samePt(nextEnd, w.end, EXACT_EPS);
        candidates.push({
          kind: unchanged ? "unchanged" : "endpoint",
          wireStart: nextStart,
          wireEnd: nextEnd,
          insertedSeg: { a: corner, b: g.newPos },
          bend: corner,
          segments: [
            { seg: { a: nextStart, b: nextEnd }, touchesAnchor: true, role: "kept" },
            { seg: { a: corner, b: g.newPos }, touchesAnchor: false, role: "inserted" },
          ],
          preferredOrder: order,
          staticCrossings: 0,
        });
      });
      if (candidates.length === 0) {
        throw boardError(
          409,
          `cannot construct valid orthogonal bend for wire id=${w.id}`
        );
      }
    }

    plans.push({
      wire: w,
      pinGroup: g,
      otherMovingPinGroup: null,
      movingEndIsStart,
      endA,
      endB,
      anchorWires: otherWiresAtB,
      anchorPins: otherPartPinsAtB,
      anchorNames: nameHitsAtB,
      anchorJunctions: junctionsAtB,
      candidates,
    });
  }

  return { plans, touchedWires, floatingGroups };
}

// ---------------------------------------------------------------------------
// Text-span wire patching
// ---------------------------------------------------------------------------

function detectLineIndent(src: string, pos: number): string {
  let i = pos;
  while (i > 0 && src[i - 1] !== "\n") i--;
  let j = i;
  while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
  return src.slice(i, j);
}

function formatInsertedWire(
  indent: string,
  eol: string,
  source: WireRecord,
  id: number,
  tlast: number,
  a: SchPt,
  b: SchPt
): string {
  const pad = indent;
  const pad2 = indent + "  ";
  const nmPart = source.hasNm
    ? " (nm " + (source.nmRaw || qAtom(source.nm)) + ")"
    : "";
  const styleText =
    source.styleClauses.length > 0
      ? source.styleClauses.join(" ")
      : "(ls 0) (lw 0) (al 1)";
  return (
    eol +
    pad +
    "(wire" +
    eol +
    pad2 +
    "(id " +
    id +
    ")" +
    nmPart +
    " (tlast " +
    tlast +
    ") (orig 0)" +
    eol +
    pad2 +
    "(start " +
    fmtNum(a.x) +
    " " +
    fmtNum(a.y) +
    " " +
    source.startExtra +
    ")" +
    eol +
    pad2 +
    "(end " +
    fmtNum(b.x) +
    " " +
    fmtNum(b.y) +
    " " +
    source.endExtra +
    ")" +
    eol +
    pad2 +
    styleText +
    eol +
    pad +
    ")"
  );
}

function applyTextEdits(src: string, edits: TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => {
    if (b.start !== a.start) return b.start - a.start;
    return b.end - a.end;
  });
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].end > sorted[i - 1].start) {
      throw boardError(500, "overlapping HQSch text edits detected");
    }
  }
  let out = src;
  for (const e of sorted) {
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  }
  return out;
}

type FileSnapshot = {
  buf: Buffer;
  src: string;
  stat: fs.Stats;
};

function readAndValidateFile(absPath: string): FileSnapshot {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(absPath);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw boardError(404, "board not found: " + absPath);
    }
    throw e;
  }
  if (lstat.isSymbolicLink()) {
    throw boardError(409, "refusing to operate on symlink: " + absPath);
  }
  if (!lstat.isFile()) {
    throw boardError(400, "target path is not a regular file: " + absPath);
  }

  const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | noFollowFlag);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw boardError(409, "refusing to follow symlink: " + absPath);
    }
    if (code === "ENOENT") {
      throw boardError(404, "board not found: " + absPath);
    }
    throw e;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw boardError(400, "target path is not a regular file: " + absPath);
    }
    const buf = fs.readFileSync(fd);
    if (buf.length === 0) throw boardError(400, "empty HQSch file");
    if (buf[0] === 0x78 || buf.includes(0)) {
      throw boardError(400, "HQSch binary/zlib not supported (need version-4 sexpr)");
    }
    return { buf, src: buf.toString("utf8"), stat };
  } finally {
    fs.closeSync(fd);
  }
}

function assertFileUnchangedBeforeCommit(absPath: string, original: FileSnapshot) {
  let current: FileSnapshot;
  try {
    current = readAndValidateFile(absPath);
  } catch (e) {
    const status = (e as { status?: number })?.status;
    if (status === 404) {
      throw boardError(
        409,
        "schematic file was removed externally before commit: " + absPath
      );
    }
    throw e;
  }

  const sameMeta =
    current.stat.dev === original.stat.dev &&
    current.stat.ino === original.stat.ino &&
    current.stat.size === original.stat.size &&
    current.stat.mtimeMs === original.stat.mtimeMs &&
    current.stat.ctimeMs === original.stat.ctimeMs;
  if (!sameMeta || !current.buf.equals(original.buf)) {
    throw boardError(
      409,
      "schematic file was modified externally before commit: " + absPath
    );
  }
}

function assertTempIsRegularFile(tmpPath: string) {
  const lstat = fs.lstatSync(tmpPath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw boardError(409, "temp copy replaced by symlink or non-regular file: " + tmpPath);
  }
}

function resolveRequestedSchematic(input: MoveSchPartInput): string {
  const hasSchematic = provided(input.schematic);
  const hasSch = provided(input.sch);
  const s1 = hasSchematic ? String(input.schematic).trim() : "";
  const s2 = hasSch ? String(input.sch).trim() : "";
  if (hasSchematic && hasSch && s1 !== s2) {
    throw boardError(
      409,
      `conflicting schematic selectors: schematic="${s1}" and sch="${s2}"`
    );
  }
  return s1 || s2;
}

function parseRootOrThrow(src: string): SpanList {
  let root: SpanNode;
  try {
    root = parseSexprWithSpans(src);
  } catch (e) {
    throw boardError(
      400,
      "invalid HQSch sexpr: " + (e instanceof Error ? e.message : String(e))
    );
  }
  if (root.kind !== "list" || root.tag !== "hqsch") {
    throw boardError(400, "root must be (hqsch …)");
  }
  return root;
}

function wireMatchKey(w: WireRecord): string {
  return `${w.containerTag}|${w.parentNetName}|${w.id}|${fmtNum(w.start.x)}|${fmtNum(w.start.y)}|${fmtNum(w.end.x)}|${fmtNum(w.end.y)}|${w.nm}`;
}

function patchWiresOnFile(
  filePath: string,
  schName: string,
  pageName: string,
  targetPartId: number,
  expectedPartFileAt: SchPt,
  plans: WirePlan[],
  selected: RouteCandidate[]
): { adjustedWires: AdjustedWireInfo[]; insertedWires: InsertedWireInfo[] } {
  const draft = currentSchDocument(filePath);
  const src = draft?.text ?? readAndValidateFile(filePath).src;
  const root = parseRootOrThrow(src);
  const resolved = resolveUniquePage(root, pageName, schName);

  // 重新定位移动后的器件和待改导线，确保 offset 对应当前临时文件内容。
  const maxAcc = { maxId: 10_000_000 };
  walkMaxId(root, maxAcc);
  let cursor = Math.floor(maxAcc.maxId);

  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const edits: TextEdit[] = [];
  const adjustedWires: AdjustedWireInfo[] = [];
  const insertedWires: InsertedWireInfo[] = [];

  // 验证 moveSchPart 后的实例位置确实符合预期。
  const movedPart = collectPartsFromPage(resolved.page, src).find(
    (p) => p.id === targetPartId
  );
  if (!movedPart || !movedPart.at) {
    throw boardError(500, `moved part id=${targetPartId} not found in temp copy`);
  }
  if (!samePt(movedPart.at, expectedPartFileAt, EXACT_EPS)) {
    throw boardError(
      500,
      `moveSchPart landed at unexpected position (${movedPart.at.x},${movedPart.at.y})`
    );
  }

  // 仅在目标页内按容器+网名+id+起止坐标匹配（moveSchPart 不改导线文本）。
  const pageWireSpansByKey = new Map<string, WireRecord[]>();
  for (const w of collectWiresFromPage(resolved.page, src)) {
    const key = wireMatchKey(w);
    const list = pageWireSpansByKey.get(key) || [];
    list.push(w);
    pageWireSpansByKey.set(key, list);
  }
  const liveNetOccIndex = collectNetOccIndex(resolved.page);

  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i];
    const cand = selected[i];
    const orig = plan.wire;
    const matches = pageWireSpansByKey.get(wireMatchKey(orig)) || [];
    if (matches.length !== 1) {
      throw boardError(
        500,
        `expected 1 wire match for id=${orig.id} in temp copy, got ${matches.length}`
      );
    }
    const liveWire = matches[0];

    const startChanged = !samePt(cand.wireStart, liveWire.start, EXACT_EPS);
    const endChanged = !samePt(cand.wireEnd, liveWire.end, EXACT_EPS);
    if (startChanged) {
      edits.push({
        start: liveWire.startNode.open,
        end: liveWire.startNode.close + 1,
        replacement: `(start ${fmtNum(cand.wireStart.x)} ${fmtNum(cand.wireStart.y)} ${liveWire.startExtra})`,
      });
    }
    if (endChanged) {
      edits.push({
        start: liveWire.endNode.open,
        end: liveWire.endNode.close + 1,
        replacement: `(end ${fmtNum(cand.wireEnd.x)} ${fmtNum(cand.wireEnd.y)} ${liveWire.endExtra})`,
      });
    }

    const effNet = liveWire.nm || liveWire.parentNetName || "";
    adjustedWires.push({
      id: liveWire.id,
      net: effNet,
      previousStart: fileToScene(liveWire.start),
      previousEnd: fileToScene(liveWire.end),
      start: fileToScene(cand.wireStart),
      end: fileToScene(cand.wireEnd),
      fileStart: { x: cand.wireStart.x, y: cand.wireStart.y },
      fileEnd: { x: cand.wireEnd.x, y: cand.wireEnd.y },
      mode: cand.kind,
      ...(cand.bend ? { bend: { x: cand.bend.x, y: cand.bend.y } } : {}),
    });

    if (cand.insertedSeg) {
      const newId = ++cursor;
      const newTlast = ++cursor;
      const indent = detectLineIndent(src, liveWire.node.open) || "        ";
      const block = formatInsertedWire(
        indent,
        eol,
        liveWire,
        newId,
        newTlast,
        cand.insertedSeg.a,
        cand.insertedSeg.b
      );
      edits.push({
        start: liveWire.node.close + 1,
        end: liveWire.node.close + 1,
        replacement: block,
      });

      // 若旧 wire id 在 page/occ 中有 netocc，为新 id 原样克隆各 occ 的 netocc 并仅替换 refid。
      const liveOccEntries = liveWire.hasId
        ? liveNetOccIndex.byWireId.get(liveWire.id) || []
        : [];
      for (const rec of liveOccEntries) {
        const relStart = rec.refIdAtom.open - rec.node.open;
        const relEnd = rec.refIdAtom.close - rec.node.open;
        const rawNetOcc = src.slice(rec.node.open, rec.node.close + 1);
        const clonedNetOcc =
          rawNetOcc.slice(0, relStart) + String(newId) + rawNetOcc.slice(relEnd);
        let lineStart = rec.node.open;
        while (lineStart > 0 && src[lineStart - 1] !== "\n") lineStart--;
        const beforeOnLine = src.slice(lineStart, rec.node.open);
        const isStandaloneLine = /^[ \t]*$/.test(beforeOnLine);
        const sep = isStandaloneLine ? eol + beforeOnLine : " ";
        edits.push({
          start: rec.node.close + 1,
          end: rec.node.close + 1,
          replacement: sep + clonedNetOcc,
        });
      }

      insertedWires.push({
        id: newId,
        sourceWireId: liveWire.id,
        net: effNet,
        start: fileToScene(cand.insertedSeg.a),
        end: fileToScene(cand.insertedSeg.b),
        fileStart: { x: cand.insertedSeg.a.x, y: cand.insertedSeg.a.y },
        fileEnd: { x: cand.insertedSeg.b.x, y: cand.insertedSeg.b.y },
      });
    }
  }

  if (edits.length > 0) {
    const next = applyTextEdits(src, edits);
    // 落盘前再解析一次，确保结构合法。
    parseRootOrThrow(next);
    if (draft) draft.applyEdit(next);
    else fs.writeFileSync(filePath, next, "utf8");
  }

  return { adjustedWires, insertedWires };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * 保持连接关系地移动原理图器件。
 * - 支持 `id` / `ref` + 可选 `page` / `schematic`；
 * - 支持 `x`/`y`（绝对纸面坐标 mil，Y 向下）或 `dx`/`dy`（相对位移）；
 * - 先创建内存或文件副本，调用 `moveSchPart` 并调整关联导线与必要正交折点，
 *   通过 `buildHqpcbNetlist` + `compareConnectivity` 校验无断开、短接、重命名后原子替换。
 */
export function moveSchPartConnected(
  filePath: string,
  input: MoveSchPartInput
): MoveSchPartConnectedResult {
  const absRaw = String(filePath || "").trim();
  if (!absRaw) throw boardError(400, "missing HQSch path");
  const abs = path.resolve(absRaw);

  const doc = currentSchDocument(abs);
  const origSnap = doc ? undefined : readAndValidateFile(abs);
  const src = doc?.text ?? origSnap!.src;
  const root = parseRootOrThrow(src);

  const schWant = resolveRequestedSchematic(input);
  const pageWant = input.page !== undefined ? String(input.page) : "";
  const selector = {
    id: provided(input.id) ? asFiniteNumber(input.id, "id") : null,
    ref: provided(input.ref) ? String(input.ref).trim() : "",
  };
  if (selector.id == null && !selector.ref) {
    throw boardError(400, "provide id or ref");
  }
  const resolved = resolveUniqueSchematicAndPage(root, pageWant.trim(), schWant);

  // 同页存在多个层次实例时，一次移动会同时修改多个通道，默认安全拒绝。
  const occCount = sChildren(resolved.page, "occ").length;
  if (occCount > 1) {
    throw boardError(
      409,
      `page '${resolved.pageName}' has ${occCount} hierarchical occurrences (occ); refusing to move across multiple channels`
    );
  }

  const parts = collectPartsFromPage(resolved.page, src);
  const targetPart = selectSinglePart(parts, input);
  if (!targetPart.at) {
    throw boardError(400, `part id=${targetPart.id} has no (at)`);
  }
  if (targetPart.missingHotCount > 0) {
    throw boardError(
      409,
      `part id=${targetPart.id} has ${targetPart.missingHotCount} portinst without (hot)`
    );
  }

  const prevFileAt = targetPart.at;
  const prevSceneAt = fileToScene(prevFileAt);
  const target = computeMoveTarget(prevFileAt, input);
  const fileDx = target.file.x - prevFileAt.x;
  const fileDy = target.file.y - prevFileAt.y;
  const sceneDx = target.scene.x - prevSceneAt.x;
  const sceneDy = target.scene.y - prevSceneAt.y;

  const wires = collectWiresFromPage(resolved.page, src);
  const nameHits = collectNameHitsFromPage(resolved.page, src);
  const junctions = collectJunctionsFromPage(resolved.page, src);
  const netOccIndex = collectNetOccIndex(resolved.page);
  const otherPartPins = parts
    .filter((p) => p !== targetPart)
    .flatMap((p) => p.pins);
  const movingGroups = groupMovingPins(targetPart.pins, fileDx, fileDy);

  let plans: WirePlan[] = [];
  let selectedCandidates: RouteCandidate[] = [];
  const isNoOp = Math.abs(fileDx) < EXACT_EPS && Math.abs(fileDy) < EXACT_EPS;

  if (!isNoOp) {
    const built = buildWirePlans(
      movingGroups,
      otherPartPins,
      wires,
      nameHits,
      junctions,
      netOccIndex
    );
    plans = built.plans;
    const untouchedWires = wires.filter((w) => !built.touchedWires.has(w));

    for (const p of plans) {
      p.candidates = p.candidates.filter((cand) =>
        evaluateCandidateAgainstStatics(
          cand,
          p,
          untouchedWires,
          otherPartPins,
          movingGroups,
          nameHits,
          junctions
        )
      );
      if (p.candidates.length === 0) {
        throw boardError(
          409,
          `cannot adjust wire id=${p.wire.id} without collision or branch violation`
        );
      }
    }

    const picked = chooseCandidates(plans);
    if (!picked) {
      throw boardError(
        409,
        "cannot find collision-free orthogonal wire routes for all moved pins"
      );
    }
    selectedCandidates = picked;

    // 悬空引脚移动后也不得落入无关导线、引脚、网络符号或节点。
    for (const fg of built.floatingGroups) {
      for (const u of untouchedWires) {
        if (onSegment(fg.newPos, u.start, u.end)) {
          throw boardError(
            409,
            `move lands floating pin ${pinGroupLabel(fg)} onto wire id=${u.id}`
          );
        }
      }
      for (const op of otherPartPins) {
        if (samePt(fg.newPos, op.hotFile)) {
          throw boardError(
            409,
            `move lands floating pin ${pinGroupLabel(fg)} onto pin ${op.ref}.${op.pos}`
          );
        }
      }
      for (const hit of nameHits) {
        if (samePt(fg.newPos, hit.at)) {
          throw boardError(
            409,
            `move lands floating pin ${pinGroupLabel(fg)} onto ${hit.tag} "${hit.name}"`
          );
        }
      }
      for (const j of junctions) {
        if (samePt(fg.newPos, j.at)) {
          throw boardError(
            409,
            `move lands floating pin ${pinGroupLabel(fg)} onto ${j.tag}`
          );
        }
      }
    }
  }

  // Run movement and verification on an isolated snapshot. Publish only after both succeed.
  function verifyMove(workPath: string) {
    const beforeNetlist = buildHqpcbNetlist(workPath);

    // 仅传递唯一校验后的 id + 目标页与坐标参数，避免 moveSchPart 误动同名器件。
    const moveResult = moveSchPart(workPath, {
      schematic: resolved.schName,
      page: resolved.pageName,
      id: targetPart.id,
      x: input.x,
      y: input.y,
      dx: input.dx,
      dy: input.dy,
      snap_to_grid: input.snap_to_grid,
      snapToGrid: input.snapToGrid,
      grid: input.grid,
    });

    if (
      moveResult.parts.length !== 1 ||
      moveResult.parts[0].id !== targetPart.id
    ) {
      throw boardError(500, "moveSchPart returned unexpected target set");
    }

    const { adjustedWires, insertedWires } = isNoOp
      ? { adjustedWires: [] as AdjustedWireInfo[], insertedWires: [] as InsertedWireInfo[] }
      : patchWiresOnFile(
          workPath,
          resolved.schName,
          resolved.pageName,
          targetPart.id,
          target.file,
          plans,
          selectedCandidates
        );

    const afterNetlist = buildHqpcbNetlist(workPath);
    const verification = compareConnectivity(beforeNetlist, afterNetlist);
    if (!verification.ok) {
      throw boardError(
        409,
        "connectivity verification failed: " + verification.summary.join("; ")
      );
    }

    return {
      ...moveResult,
      dx: sceneDx,
      dy: sceneDy,
      fileDx,
      fileDy,
      adjustedWires,
      insertedWires,
      verification,
    };
  }

  if (doc) {
    const draft = new SchDocument(abs, src);
    const result = withSchDocuments(file => file === abs ? draft : undefined, () => verifyMove(abs));
    if (!isNoOp) doc.applyEdit(draft.text);
    return result;
  }

  if (!origSnap) throw boardError(409, "missing source snapshot");
  const tmpPath = path.join(
    path.dirname(abs),
    '.' + path.basename(abs) + '.drag-' + randomUUID() + '.tmp'
  );
  try {
    fs.writeFileSync(tmpPath, origSnap.buf, { flag: "wx", mode: origSnap.stat.mode });
    const result = verifyMove(tmpPath);
    if (!isNoOp) {
      assertTempIsRegularFile(tmpPath);
      assertFileUnchangedBeforeCommit(abs, origSnap);
      fs.renameSync(tmpPath, abs);
    }
    return result;
  } finally {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* already renamed or absent */
    }
  }
}
