/** KiCad S-expression parser (list / atom / quoted; skip line-leading # comments). */

export type KicadNode = {
  isList: boolean;
  atom: string;
  kids: KicadNode[];
  /** 保留词法差异，例如裸 locked 是关键字，"locked" 是正文。 */
  quoted?: boolean;
};

/** DSNLEXER 的空白集合不包含非断行空格等 Unicode 字符。 */
function isSeparatorSpace(c: string): boolean {
  return c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\0";
}

function skipWs(text: string, i: { v: number }): void {
  const n = text.length;
  let lineStart = i.v === 0;
  while (i.v < n) {
    const c = text[i.v];
    // 井号仅在本行第一个非空白位置开始注释，行内的 #PWR 是合法原子。
    if (lineStart && c === "#") {
      while (i.v < n && text[i.v] !== "\n") i.v++;
      continue;
    }
    if (!isSeparatorSpace(c)) break;
    if (c === "\n") lineStart = true;
    i.v++;
  }
}

function parseAtom(text: string, i: { v: number }): string {
  skipWs(text, i);
  const n = text.length;
  if (i.v >= n) throw new Error("unexpected EOF (atom)");
  if (text[i.v] === '"') {
    i.v++;
    let out = "";
    while (i.v < n) {
      const c = text[i.v];
      if (c === "\\" && i.v + 1 < n) {
        const esc = text[i.v + 1];
        if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else out += esc;
        i.v += 2;
        continue;
      }
      if (c === '"') {
        i.v++;
        return out;
      }
      out += c;
      i.v++;
    }
    throw new Error("unclosed quoted string");
  }
  const start = i.v;
  while (i.v < n) {
    const c = text[i.v];
    // 位号、网络名和用户文字中都可以出现未加引号的分号。
    if (isSeparatorSpace(c) || c === "(" || c === ")") break;
    i.v++;
  }
  if (i.v === start) throw new Error("empty atom");
  return text.slice(start, i.v);
}

function parseNode(text: string, i: { v: number }): KicadNode {
  skipWs(text, i);
  const n = text.length;
  if (i.v >= n) throw new Error("unexpected EOF");
  if (text[i.v] === "(") {
    i.v++;
    const kids: KicadNode[] = [];
    while (true) {
      skipWs(text, i);
      if (i.v >= n) throw new Error("unclosed list");
      if (text[i.v] === ")") {
        i.v++;
        return { isList: true, atom: "", kids };
      }
      kids.push(parseNode(text, i));
    }
  }
  // parseAtom 会推进游标并去掉首尾引号。须在调用之前、跳过空白之后记录词法类型。
  const quoted = text[i.v] === '"';
  return { isList: false, atom: parseAtom(text, i), kids: [], quoted };
}

export function head(node: KicadNode): string {
  if (!node.isList || !node.kids.length || node.kids[0].isList) return "";
  return node.kids[0].atom;
}

export function child(node: KicadNode, name: string): KicadNode | undefined {
  if (!node.isList) return undefined;
  for (const kid of node.kids) {
    if (kid.isList && head(kid) === name) return kid;
  }
  return undefined;
}

export function children(node: KicadNode, name: string): KicadNode[] {
  if (!node.isList) return [];
  return node.kids.filter((k) => k.isList && head(k) === name);
}

// atomAt 只提供文本值。需要区分同名关键字时应先检查对应子节点的 quoted。
export function atomAt(node: KicadNode, index: number): string {
  if (!node.isList || index < 0 || index >= node.kids.length) return "";
  const kid = node.kids[index];
  return kid.isList ? "" : kid.atom;
}

export function prop1(node: KicadNode, name: string): string {
  const c = child(node, name);
  return c ? atomAt(c, 1) : "";
}

// SES 要求完整的单根文件；保留 KiCad 读取首个表达式的兼容行为。
export function parseKicadSexpr(text: string, strict = false): KicadNode {
  const i = { v: 0 };
  const root = parseNode(text, i);
  if (!root.isList) throw new Error("root is not a list");
  skipWs(text, i);
  if (strict && i.v !== text.length) throw new Error("unexpected content after root");
  return root;
}

/** Alias used by scan.ts */
export const loadKicadSexprText = parseKicadSexpr;

export function isKicadPcbText(text: string): boolean {
  return /\(\s*kicad_pcb\b/.test(text);
}

export function isKicadPcbFile(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith(".kicad_pcb")) return true;
  try {
    const fs = require("node:fs") as typeof import("node:fs");
    const headBuf = fs.readFileSync(path, { encoding: "utf8", flag: "r" }).slice(0, 256);
    return isKicadPcbText(headBuf);
  } catch {
    return false;
  }
}
