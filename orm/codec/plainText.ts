/**
 * .hqpcbx 纯文本帧编解码（管道转义 / begin 列头 / BLOB）。
 * 格式契约稳定；表结构见 ../generated。
 */
/**
 * 按 hqpcbx 规则拆 `|` 字段（支持 `\\` `\n` `\|` `\b`）。
 * @param {string} line
 * @returns {string[]}
 */
function splitPipe(line) {
  const out = [];
  let cur = "";
  for (let i = 0; i < line.length; ) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length) {
      const n = line[i + 1];
      if (n === "\\") {
        cur += "\\";
        i += 2;
        continue;
      }
      if (n === "n") {
        cur += "\n";
        i += 2;
        continue;
      }
      if (n === "|") {
        cur += "|";
        i += 2;
        continue;
      }
      if (n === "b") {
        cur += "\\b";
        i += 2;
        continue;
      }
    }
    if (ch === "|" && i + 1 < line.length && line[i + 1] === "/") {
      cur += "|";
      i += 2;
      continue;
    }
    if (ch === "|") {
      out.push(cur);
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  out.push(cur);
  return out;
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
