/**
 * .hqpcbx 纯文本帧编解码（管道转义 / begin 列头 / BLOB）。
 * 格式契约稳定；表结构见 ../generated。
 */
/**
 * 按 hqpcbx 规则拆 `|` 字段（支持 `\\` `\n` `\|` `\b`；可选 V5 DAO 的 `|/`）。
 * @param {string} line
 * @param {boolean} [decodePipeSlash=false] true：`|/` → 字面 `|`
 * @returns {string[]}
 */
function splitPipeMode(line: string, decodePipeSlash: boolean): string[] {
  // BLOB 的 Base64 可能长达数十 MiB。只处理分隔符和转义，普通片段整段切出，
  // 避免逐字符拼接在首次会话编辑、撤销或重做时产生大量临时字符串。
  const out: string[] = [];
  const tokens = /[\\|]/g;
  let start = 0;
  let field = "";
  let token: RegExpExecArray | null;
  while ((token = tokens.exec(line))) {
    const i = token.index;
    const next = line[i + 1];
    if (token[0] === "\\") {
      // 保留 \b 标记及未知转义，交给列类型解码。
      if (next !== "\\" && next !== "n" && next !== "|") continue;
      field += line.slice(start, i) + (next === "n" ? "\n" : next);
      start = i + 2;
      tokens.lastIndex = start;
    } else if (decodePipeSlash && next === "/") {
      field += line.slice(start, i) + "|";
      start = i + 2;
      tokens.lastIndex = start;
    } else {
      out.push(field + line.slice(start, i));
      field = "";
      start = i + 1;
    }
  }
  out.push(field + line.slice(start));
  return out;
}

/**
 * 列亲和性打分（对齐 V5 `HqpcbxBulkTableWrite::scoreFieldSplit`）。
 * @param fields 已切字段
 * @param types begin 头列类型（INTEGER/REAL/TEXT/BLOB）；缺省只校验长度
 * @param want 表列数；允许字段更少（尾列默认），禁止更多
 * @returns 字段数；非法为 -1
 */
function scoreFieldSplit(
  fields: string[],
  want: number,
  types?: readonly string[],
): number {
  if (!fields.length || fields.length > want) return -1;
  if (!types || types.length === 0) return fields.length;
  for (let i = 0; i < fields.length; i++) {
    const text = fields[i];
    if (text === "") continue;
    const aff = String(types[i] || "TEXT").toUpperCase();
    if (aff === "INTEGER") {
      if (!/^[+-]?\d+$/.test(text)) return -1;
    } else if (aff === "REAL") {
      if (!Number.isFinite(Number(text))) return -1;
    }
  }
  return fields.length;
}

/** `splitPipe` 第二参：列数，或带 `type` 的列描述（优先，对齐 V5 亲和择优）。 */
type SplitPipeExpected =
  | number
  | readonly { type?: string }[]
  | readonly string[];

/**
 * 按 hqpcbx 规则拆 `|` 字段（支持 `\\` `\n` `\|` `\b`，以及 V5 DAO 的 `|/`）。
 * @param {string} line
 * @param {SplitPipeExpected} [expected] 列数或列类型；有 `|/` 时双解析择优
 * @returns {string[]}
 * @details V5 写出嵌入 `|` 为 `|/`（丝印 `ON | OFF` → `ON |/ OFF`）；lite 写出 `\|`。
 *          层次网络名常以 `/` 开头（`3|/12Vext|power`），与嵌入管道撞车——
 *          传入列类型后按 INTEGER/REAL 亲和打分（同 V5 HqpcbxBulkTableWrite）；
 *          仅传列数时保留「两边等长 → plain」以兼容 `/` 前缀网名单测。
 */
function splitPipe(line: string, expected?: SplitPipeExpected): string[] {
  if (!line.includes("|/")) {
    return line.includes("\\") ? splitPipeMode(line, false) : line.split("|");
  }
  const plain = splitPipeMode(line, false);
  const decoded = splitPipeMode(line, true);
  let want = 0;
  /** @type {string[]|undefined} */
  let types: string[] | undefined;
  if (typeof expected === "number" && expected > 0) {
    want = expected;
  } else if (Array.isArray(expected) && expected.length > 0) {
    want = expected.length;
    types = expected.map((c) =>
      typeof c === "string" ? c : String(c?.type || "TEXT"),
    );
  }
  if (want > 0) {
    if (types) {
      // V5：仅一套合法时取合法者。两套都合法时不能一律 decoded：
      // `K_51|/?|pkg` 的 decoded 把 `|/` 当成转义，字段变少但仍可能类型合法
      //（空 INTEGER 放行）→ placed_flag 错位。列数精确匹配优先；仍歧义时
      // 若 decoded 粘连了 plain 的第 2 字段则走 plain。
      const scoreEsc = scoreFieldSplit(decoded, want, types);
      const scoreSep = scoreFieldSplit(plain, want, types);
      if (scoreEsc < 0 && scoreSep >= 0) return plain;
      if (scoreSep < 0 && scoreEsc >= 0) return decoded;
      if (scoreEsc >= 0 && scoreSep >= 0) {
        if (plain.length === want && decoded.length !== want) return plain;
        if (decoded.length === want && plain.length !== want) return decoded;
        if (String(decoded[1] ?? "") !== String(plain[1] ?? "")) return plain;
        return decoded;
      }
    } else {
      // 无类型：等长精确匹配（历史行为；`/` 前缀网名单测依赖）。
      const plainOk = plain.length === want;
      const decodedOk = decoded.length === want;
      if (decodedOk && !plainOk) return decoded;
      if (plainOk && !decodedOk) return plain;
      if (plainOk && decodedOk) return plain;
    }
    // 均不精确 / 亲和双败：V5 `|/` 与「分隔符 + 以 / 开头的 Value」歧义。
    // - plain 字段更多且 refdes 未被粘连 → 真嵌入 `|` 转义（0378 K_65 `\\|`→`\\\\|/`；
    //   错位后 placed_flag 空 → Number('')===0 跳过焊盘闪）。
    // - Value 为 `/` 或 `/…`（`SW56|/|pkg`、`K_51|/?|pkg`）时 decoded 会把分隔符当转义，
    //   refdes 变成 `SW56|` / `K_51|?` → plain[1]!==decoded[1]，改走列数距离保 plain。
    if (
      plain.length > decoded.length &&
      String(decoded[1] ?? "") === String(plain[1] ?? "")
    ) {
      return decoded;
    }
    const plainDist = Math.abs(plain.length - want);
    const decodedDist = Math.abs(decoded.length - want);
    if (plainDist !== decodedDist) {
      return plainDist < decodedDist ? plain : decoded;
    }
    return plain;
  }
  // 无列数时：plain 字段更多通常是把 `|/` 拆成了「分隔+|/+值」→ 偏向 decoded
  if (plain.length > decoded.length) return decoded;
  return plain;
}

/**
 * 解析 `col:TYPE:default`。
 * @param {string} spec
 * @returns {{name:string,type:string,def:string}|null}
 */
function parseColumnSpec(spec) {
  const first = spec.indexOf(":");
  if (first <= 0) return null;
  const name = spec.slice(0, first);
  const rest = spec.slice(first + 1);
  const second = rest.indexOf(":");
  const type = second >= 0 ? rest.slice(0, second) : rest;
  let def = second >= 0 ? rest.slice(second + 1) : "";
  if (def === "''" || def === '""') def = "";
  return { name, type: type || "", def };
}

/**
 * @param {{name:string,def:string}[]} columns
 * @param {string[]} fields
 * @returns {Record<string,string>}
 */
function bindPositional(columns, fields) {
  /** @type {Record<string,string>} */
  const row = {};
  for (let i = 0; i < columns.length; i++) {
    const raw = i < fields.length ? fields[i] : "";
    row[columns[i].name] = raw === "" ? columns[i].def : raw;
  }
  return row;
}

/**
 * hqpcbx 单元格 BLOB：可选 `\b` 前缀 + Base64 + 尾空格。
 * @param {string} cell
 * @returns {Buffer}
 */
function decodeBlobCell(cell) {
  let s = String(cell || "");
  if (s.startsWith("\\b")) s = s.slice(2);
  s = s.trim();
  if (!s) throw new Error("empty blob cell");
  return Buffer.from(s, "base64");
}

/**
 * @param {Record<string,string>} row
 * @param {string} key
 * @param {number} [fb]
 */
function cellNum(row: Record<string, string>, key: string, fb?: number): number {
  const v = row[key];
  if (v == null || v === "") return fb || 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : fb || 0;
}

/**
 * @param {Record<string,string>} row
 * @param {string} key
 * @param {number} [fb]
 */
function cellInt(row: Record<string, string>, key: string, fb?: number): number {
  return Math.trunc(cellNum(row, key, fb));
}

export { splitPipe, parseColumnSpec, bindPositional, decodeBlobCell, cellNum, cellInt };

export function encodeCell(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\|/g, "\\|");
}
