/**
 * Altium `SCOPE1EXPRESSION` 查询语法子集求值 + scoped 平面规则选择。
 *
 * 正式字段：PlaneClearance / PlaneConnect 规则的 `SCOPE1EXPRESSION`、`PRIORITY`、
 * `CLEARANCE`、`PLANECONNECTSTYLE`（含 PAD./VIA. 分流）与 Relief 几何。
 * 求值按 Altium 语义：PRIORITY 越小越优先，首条命中即生效；无命中回退板级字段。
 * 不支持的函数/标识符 → 抛错 → 该规则不匹配（不猜、不启发）。
 */

export interface PlaneObjCtx {
  kind: "pad" | "via";
  netName: string;
  /** 该网所属 NetClass 名（来自 constraint_net.netclass / constraint_net_class）。 */
  netClassNames?: string[];
  holeMm: number;
  /** 目标层焊盘 X 尺寸（近似顶层/内层/底层同值，PadXSize_* 用）。 */
  padMm: number;
  /** Top 层盘径（真实值；缺省回退 padMm）。 */
  padTopMm?: number;
  /** Mid-Layer1 盘径（真实值；缺省回退 padMm）。 */
  padMid1Mm?: number;
  /** Bottom 层盘径（真实值；缺省回退 padMm）。 */
  padBotMm?: number;
  plated: boolean;
  refdes: string;
  packageName: string;
}

export interface PlaneRuleRow {
  /** clr = PlaneClearance；con = PlaneConnect。 */
  k: "clr" | "con";
  n: string;
  p: number;
  s: string;
  /** PlaneClearance CLEARANCE（mm）；PlaneConnect RELIEFAIRGAP 回退值。 */
  g: number;
  st: string;
  sp: string;
  sv: string;
  pga: number;
  pcw: number;
  pen: number;
  /** PAD.RELIEFEXPANSION（mm）。 */
  pex: number;
  vga: number;
  vcw: number;
  ven: number;
  /** VIA.RELIEFEXPANSION（mm）。 */
  vex: number;
}

export interface PlaneConnectSel {
  style: string;
  stylePad: string;
  styleVia: string;
  airgapMm: number;
  conductorMm: number;
  entries: number;
  /** RELIEFEXPANSION（mm；pad/via 分流）。 */
  expansionMm: number;
}

// —— 词法 ——

type Tok =
  | { t: "id"; v: string }
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "op"; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    if (c === " " || c === "\t" || c === "\r" || c === "\n") {
      i++;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      let v = "";
      while (j < n) {
        if (src[j] === "'") {
          // '' 转义为字面单引号
          if (src[j + 1] === "'") {
            v += "'";
            j += 2;
            continue;
          }
          break;
        }
        v += src[j]!;
        j++;
      }
      if (j >= n) throw new Error("unterminated string");
      out.push({ t: "str", v });
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let j = i;
      while (j < n && /[0-9.]/.test(src[j]!)) j++;
      const v = Number.parseFloat(src.slice(i, j));
      if (!Number.isFinite(v)) throw new Error("bad number");
      out.push({ t: "num", v });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_.]/.test(src[j]!)) j++;
      out.push({ t: "id", v: src.slice(i, j) });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "<>" || two === "<=" || two === ">=") {
      out.push({ t: "op", v: two });
      i += 2;
      continue;
    }
    if ("=<>(),+-*/".includes(c)) {
      out.push({ t: "op", v: c });
      i++;
      continue;
    }
    throw new Error(`unexpected char '${c}'`);
  }
  return out;
}

// —— 求值 ——

type Val = boolean | number | string;

const MM_PER_MIL = 0.0254;

class ScopeEval {
  private pos = 0;
  constructor(
    private readonly toks: Tok[],
    private readonly ctx: PlaneObjCtx,
  ) {}

  /** 是否到末尾（顶层用）。 */
  atEnd(): boolean {
    return this.pos >= this.toks.length;
  }

  private peek(): Tok | undefined {
    return this.toks[this.pos];
  }

  private isKw(tok: Tok | undefined, kw: string): boolean {
    return !!tok && tok.t === "id" && tok.v.toLowerCase() === kw;
  }

  evalExpr(): Val {
    return this.evalOr();
  }

  private evalOr(): Val {
    let left = this.evalAnd();
    while (this.isKw(this.peek(), "or") || this.isKw(this.peek(), "xor")) {
      const kw = (this.peek() as { v: string }).v.toLowerCase();
      this.pos++;
      const right = this.evalAnd();
      if (kw === "or") left = bool(left) || bool(right);
      else left = bool(left) !== bool(right);
    }
    return left;
  }

  private evalAnd(): Val {
    let left = this.evalNot();
    while (this.isKw(this.peek(), "and")) {
      this.pos++;
      const right = this.evalNot();
      left = bool(left) && bool(right);
    }
    return left;
  }

  private evalNot(): Val {
    if (this.isKw(this.peek(), "not")) {
      this.pos++;
      return !bool(this.evalNot());
    }
    return this.evalCmp();
  }

  private evalCmp(): Val {
    const left = this.evalPrimary();
    const tok = this.peek();
    if (tok && tok.t === "op" && ["=", "<>", ">", ">=", "<", "<="].includes(tok.v)) {
      this.pos++;
      const right = this.evalPrimary();
      return compare(tok.v, left, right);
    }
    return left;
  }

  private evalPrimary(): Val {
    const tok = this.peek();
    if (!tok) throw new Error("unexpected end");
    if (tok.t === "op" && tok.v === "(") {
      this.pos++;
      const v = this.evalExpr();
      const close = this.peek();
      if (!close || close.t !== "op" || close.v !== ")") throw new Error("missing )");
      this.pos++;
      return v;
    }
    if (tok.t === "str") {
      this.pos++;
      return tok.v;
    }
    if (tok.t === "num") {
      this.pos++;
      return tok.v;
    }
    if (tok.t === "id") {
      this.pos++;
      const name = tok.v.toLowerCase();
      const next = this.peek();
      if (next && next.t === "op" && next.v === "(") {
        const args = this.readArgs();
        return this.callFn(name, args);
      }
      return this.identValue(name);
    }
    throw new Error(`unexpected token ${JSON.stringify(tok)}`);
  }

  private readArgs(): Val[] {
    // 当前位置是 '('
    this.pos++;
    const args: Val[] = [];
    if (this.isOp(")")) {
      this.pos++;
      return args;
    }
    for (;;) {
      args.push(this.evalExpr());
      if (this.isOp(",")) {
        this.pos++;
        continue;
      }
      if (this.isOp(")")) {
        this.pos++;
        return args;
      }
      throw new Error("bad argument list");
    }
  }

  private isOp(v: string): boolean {
    const tok = this.peek();
    return !!tok && tok.t === "op" && tok.v === v;
  }

  private callFn(name: string, args: Val[]): Val {
    switch (name) {
      case "asmils":
        // 毫米 → mil
        return num1(args) / MM_PER_MIL;
      case "asmm":
        return num1(args);
      case "incomponent":
        return this.ctx.refdes.trim().toLowerCase() === str1(args).trim().toLowerCase();
      case "hasfootprint":
        return this.ctx.packageName.trim().toLowerCase() === str1(args).trim().toLowerCase();
      case "innet":
        return this.ctx.netName.trim().toLowerCase() === str1(args).trim().toLowerCase();
      case "innetclass": {
        const want = str1(args).trim().toLowerCase();
        const classes = this.ctx.netClassNames ?? [];
        return classes.some((c) => c.trim().toLowerCase() === want);
      }
      case "inpadclass": {
        // Altium 系统类「All Pads」含全部焊盘；其它 PadClass 需成员表（未导入则不匹配）。
        const want = str1(args).trim().toLowerCase();
        if (want === "all pads") return this.ctx.kind === "pad";
        throw new Error(`unsupported PadClass ${want}`);
      }
      default:
        // 类成员类函数（InComponentClass/InNamedPolygon/OnOutside 等）暂无成员数据
        // → 不匹配，回退后续规则。
        throw new Error(`unsupported function ${name}`);
    }
  }

  private identValue(name: string): Val {
    switch (name) {
      case "true":
        return true;
      case "false":
        return false;
      case "isvia":
        return this.ctx.kind === "via";
      case "ispad":
        return this.ctx.kind === "pad";
      case "objectkind":
        return this.ctx.kind === "via" ? "Via" : "Pad";
      case "padisplated":
        return this.ctx.plated;
      case "holesize":
      case "holediameter":
        return this.ctx.holeMm;
      case "padxsize_toplayer":
      case "padysize_toplayer":
        // PadXSize_* 为焊盘属性；AD 对 Via 不求值该查询（AD013 Via16mil 规则
        // 金标从未命中）→ Via 上下文一律不匹配。
        if (this.ctx.kind !== "pad") throw new Error("PadXSize on via unsupported");
        return this.ctx.padTopMm ?? this.ctx.padMm;
      case "padxsize_bottomlayer":
      case "padysize_bottomlayer":
        if (this.ctx.kind !== "pad") throw new Error("PadXSize on via unsupported");
        return this.ctx.padBotMm ?? this.ctx.padMm;
      default:
        if (/^pad[xy]size_midlayer\d+$/.test(name)) {
          if (this.ctx.kind !== "pad") throw new Error("PadXSize on via unsupported");
          if (/^pad[xy]size_midlayer1$/.test(name)) return this.ctx.padMid1Mm ?? this.ctx.padMm;
          return this.ctx.padMm;
        }
        throw new Error(`unsupported identifier ${name}`);
    }
  }
}

function bool(v: Val): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  const s = String(v).trim().toLowerCase();
  return s === "true" || s === "1" || s === "yes";
}

function num1(args: Val[]): number {
  if (args.length !== 1) throw new Error("expected 1 numeric arg");
  const a = args[0]!;
  if (typeof a === "number") return a;
  if (typeof a === "boolean") return a ? 1 : 0;
  throw new Error("expected numeric arg");
}

function str1(args: Val[]): string {
  if (args.length !== 1 || typeof args[0] !== "string") throw new Error("expected 1 string arg");
  return args[0] as string;
}

function compare(op: string, l: Val, r: Val): boolean {
  // 'True'/'False' 字符串与布尔互通（PadIsPlated = 'False'）。
  if (typeof l === "string" && typeof r === "boolean") return bool(l) === r;
  if (typeof l === "boolean" && typeof r === "string") return l === bool(r);
  if (typeof l === "string" && typeof r === "string") {
    switch (op) {
      case "=":
        return l.toLowerCase() === r.toLowerCase();
      case "<>":
        return l.toLowerCase() !== r.toLowerCase();
      default:
        throw new Error("string order compare unsupported");
    }
  }
  const ln = typeof l === "number" ? l : bool(l) ? 1 : 0;
  const rn = typeof r === "number" ? r : bool(r) ? 1 : 0;
  switch (op) {
    case "=":
      return Math.abs(ln - rn) < 1e-9;
    case "<>":
      return Math.abs(ln - rn) >= 1e-9;
    case ">":
      return ln > rn;
    case ">=":
      return ln >= rn;
    case "<":
      return ln < rn;
    case "<=":
      return ln <= rn;
    default:
      throw new Error(`bad op ${op}`);
  }
}

/** 求值 SCOPE1EXPRESSION；空/All 恒真；不支持语法抛错（调用方按不匹配处理）。 */
export function evalAltiumScope(expr: string, ctx: PlaneObjCtx): boolean {
  const s = String(expr || "").trim();
  if (!s) return true;
  if (s.toLowerCase() === "all") return true;
  const ev = new ScopeEval(tokenize(s), ctx);
  const v = ev.evalExpr();
  if (!ev.atEnd()) throw new Error("trailing tokens");
  return bool(v);
}

// —— 规则选择 ——

export function parseAltiumPlaneRules(json: string): PlaneRuleRow[] {
  let list: PlaneRuleRow[] = [];
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed)) list = parsed as PlaneRuleRow[];
  } catch {
    list = [];
  }
  return list.sort((a, b) => (a.p ?? 1e9) - (b.p ?? 1e9));
}

export function planeRuleMatches(rule: PlaneRuleRow, ctx: PlaneObjCtx): boolean {
  try {
    return evalAltiumScope(rule.s, ctx);
  } catch {
    return false;
  }
}

/** 首条命中的 PlaneClearance 规则的 CLEARANCE（mm）；无命中 → null。 */
export function selectPlaneClearance(
  rules: PlaneRuleRow[],
  ctx: PlaneObjCtx,
): number | null {
  for (const rule of rules) {
    if (rule.k !== "clr") continue;
    if (!planeRuleMatches(rule, ctx)) continue;
    const g = Number(rule.g);
    if (Number.isFinite(g) && g > 1e-9) return g;
    return null;
  }
  return null;
}

/** 首条命中的 PlaneConnect 规则（style + Relief 几何，PAD./VIA. 分流）；无命中 → null。 */
export function selectPlaneConnect(
  rules: PlaneRuleRow[],
  ctx: PlaneObjCtx,
): PlaneConnectSel | null {
  for (const rule of rules) {
    if (rule.k !== "con") continue;
    if (!planeRuleMatches(rule, ctx)) continue;
    const base = (rule.st || "").trim();
    const stylePad = (rule.sp || base).trim();
    const styleVia = (rule.sv || base).trim();
    const style = (ctx.kind === "pad" ? stylePad : styleVia).trim();
    const g = Number(rule.g) || 0;
    const airgap =
      ctx.kind === "pad" ? Number(rule.pga) || g : Number(rule.vga) || g;
    const conductor =
      ctx.kind === "pad" ? Number(rule.pcw) || 0 : Number(rule.vcw) || 0;
    const entries = ctx.kind === "pad" ? Number(rule.pen) || 0 : Number(rule.ven) || 0;
    const expansion =
      ctx.kind === "pad" ? Number(rule.pex) || 0 : Number(rule.vex) || 0;
    return {
      style,
      stylePad,
      styleVia,
      airgapMm: airgap,
      conductorMm: conductor,
      entries,
      expansionMm: expansion,
    };
  }
  return null;
}
