/**
 * HQ S-expression 轻量解析（version-4 明文）。
 * 注释：`;` 仅在 token 起始处起至行末。
 */

export type SAtom = string;
export type SList = { tag: string; kids: SExpr[] };
export type SExpr = SAtom | SList;

export function isList(x: SExpr): x is SList {
  return typeof x === "object" && x !== null && "tag" in x;
}

export function parseSexpr(src: string): SExpr {
  const text = src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
  const tokens = tokenize(text);
  let i = 0;

  function read(): SExpr {
    if (i >= tokens.length) throw new Error("unexpected EOF in sexpr");
    const t = tokens[i++];
    if (t === "(") {
      if (i >= tokens.length) throw new Error("empty list");
      const tagTok = tokens[i++];
      if (tagTok === "(" || tagTok === ")") {
        throw new Error("list tag must be atom");
      }
      const kids: SExpr[] = [];
      while (i < tokens.length && tokens[i] !== ")") {
        kids.push(read());
      }
      if (i >= tokens.length || tokens[i] !== ")") {
        throw new Error("unclosed list (" + tagTok + ")");
      }
      i++;
      return { tag: tagTok, kids };
    }
    if (t === ")") throw new Error("unexpected )");
    return t;
  }

  const root = read();
  if (i !== tokens.length) {
    throw new Error("trailing tokens after root sexpr");
  }
  return root;
}

function tokenize(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  const n = src.length;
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
    if (c === "(" || c === ")") {
      out.push(c);
      i++;
      continue;
    }
    if (c === '"') {
      i++;
      let s = "";
      while (i < n) {
        const ch = src[i++];
        if (ch === "\\") {
          if (i >= n) throw new Error("bad escape in string");
          s += src[i++];
          continue;
        }
        if (ch === '"') break;
        s += ch;
      }
      out.push(s);
      continue;
    }
    let j = i;
    while (j < n) {
      const ch = src[j];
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
      // `;` only starts comment at token boundary (already handled).
      j++;
    }
    out.push(src.slice(i, j));
    i = j;
  }
  return out;
}

/** 按 tag 找直接子列表。 */
export function child(list: SList, tag: string): SList | null {
  for (const k of list.kids) {
    if (isList(k) && k.tag === tag) return k;
  }
  return null;
}

/** 按 tag 收集直接子列表。 */
export function children(list: SList, tag: string): SList[] {
  const out: SList[] = [];
  for (const k of list.kids) {
    if (isList(k) && k.tag === tag) out.push(k);
  }
  return out;
}

/** 取 `(key VALUE)` 的 VALUE atom，或裸 atom。 */
export function atomChild(list: SList, tag: string): string | null {
  const c = child(list, tag);
  if (!c || c.kids.length === 0) return null;
  const v = c.kids[0];
  return typeof v === "string" ? v : null;
}

export function numChild(list: SList, tag: string, def = 0): number {
  const a = atomChild(list, tag);
  if (a == null || a === "") return def;
  const n = Number(a);
  return Number.isFinite(n) ? n : def;
}

/** `(KEY X Y AL?)` → {x,y} */
export function pointChild(
  list: SList,
  tag: string
): { x: number; y: number } | null {
  const c = child(list, tag);
  if (!c || c.kids.length < 2) return null;
  const x = Number(c.kids[0]);
  const y = Number(c.kids[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/** `(KEY R G B A?)` → #rrggbb */
export function colorChild(list: SList, tag: string): string | null {
  const c = child(list, tag);
  if (!c || c.kids.length < 3) return null;
  const toByte = (v: unknown) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    if (n <= 1) return Math.max(0, Math.min(255, Math.round(n * 255)));
    return Math.max(0, Math.min(255, Math.round(n)));
  };
  const r = toByte(c.kids[0]);
  const g = toByte(c.kids[1]);
  const b = toByte(c.kids[2]);
  return (
    "#" +
    r.toString(16).padStart(2, "0") +
    g.toString(16).padStart(2, "0") +
    b.toString(16).padStart(2, "0")
  );
}

export function listName(list: SList): string {
  const k0 = list.kids[0];
  return typeof k0 === "string" ? k0 : "";
}
