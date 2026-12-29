/**
 * 板级文本变量展开，对齐 BOARD::ResolveTextVar + TITLE_BLOCK::TextVarResolver。
 * 标题栏关键字先取字段（空字符串也算命中，不回退 property；002 无 title
 * 时 ${TITLE} 仍是空行）。字段里的 `${NAME}` 再用板级 property 展开
 * （041：company=`${COMPANY}` → the78mole）。已定义的 property 即使值为空
 * 也展开成空串（002：VERSION=""，rev=`${VERSION}` → 丝印不画字面 `${VERSION}`；
 * 与 KiCad 10 光绘一致）。未定义的 `${NAME}` 仍保留原文。
 * 空记号 `${}` 按 ExpandTextVars 丢弃，不画字面量。
 */
import type { KicadBoard, KicadSheetMeta } from "./types";

export function resolveBoardText(
  raw: string,
  sheet: KicadSheetMeta,
  sourcePath: string,
): string {
  if (!raw.includes("$")) return raw;
  const fileName = sourcePath ? (sourcePath.split(/[/\\]/).pop() ?? "") : "";
  const project = fileName.includes(".")
    ? fileName.replace(/\.[^.]+$/, "")
    : fileName;
  const vars = sheet.textVars ?? {};
  const fieldOf = (token: string): string | undefined => {
    if (token === "TITLE") return sheet.title;
    if (token === "DATE" || token === "ISSUE_DATE") return sheet.date;
    // REV 是用户变量，只有 REVISION 读取标题栏的 rev 字段。
    if (token === "REVISION") return sheet.revision;
    if (token === "COMPANY") return sheet.company;
    const cm = /^COMMENT([1-9])$/.exec(token);
    if (cm) return sheet.comments[Number(cm[1]) - 1] ?? "";
    if (!sourcePath) return undefined;
    if (token === "FILENAME" || token === "FILE") return fileName;
    if (token === "PROJECTNAME" || token === "PROJECT") return project;
    if (token === "FILEPATH") return sourcePath;
    return undefined;
  };
  const propValue = (token: string): string | undefined => {
    if (!Object.prototype.hasOwnProperty.call(vars, token)) return undefined;
    // 空串也算命中：光绘侧应消掉占位符，不能留下字面 `${VERSION}`。
    return vars[token];
  };
  const applyProps = (text: string) =>
    text.replace(/\$\{([^{}]*)\}/g, (full, token: string) => {
      // ExpandTextVars：`${}` 的 token 为空，整段记号删除。
      if (!token) return "";
      const v = propValue(token);
      return v !== undefined ? v : full;
    });
  let output = raw;
  for (let depth = 0; depth < 10 && output.includes("${"); depth++) {
    const next = output.replace(/\$\{([^{}]*)\}/g, (full, token: string) => {
      if (!token) return "";
      const hit = fieldOf(token);
      if (hit !== undefined) {
        const expanded = applyProps(hit);
        if (expanded !== full) return expanded;
      }
      const direct = propValue(token);
      return direct !== undefined ? direct : full;
    });
    if (next === output) break;
    output = next;
  }
  return output;
}

const KICAD_UNESCAPE: Record<string, string> = {
  dblquote: '"',
  quote: "'",
  lt: "<",
  gt: ">",
  backslash: "\\",
  slash: "/",
  bar: "|",
  comma: ",",
  colon: ":",
  space: " ",
  dollar: "$",
  tab: "\t",
  return: "\n",
  brace: "{",
};

/**
 * KiCad `UnescapeString`：`{dblquote}`/`{slash}` 等还原为字符。
 * `${VAR}` / `~{over}` / `^{super}` / `_{sub}` 保留花括号，交给后续展开与 markup。
 */
export function unescapeKicadString(raw: string): string {
  if (!raw.includes("{")) return raw;
  let out = "";
  let prev = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "{") {
      out += ch;
      prev = ch;
      continue;
    }
    let depth = 1;
    let token = "";
    let terminated = false;
    for (i = i + 1; i < raw.length; i++) {
      const c = raw[i]!;
      if (c === "{") depth++;
      else if (c === "}") depth--;
      if (depth <= 0) {
        terminated = true;
        break;
      }
      token += c;
    }
    if (!terminated) {
      out += "{" + unescapeKicadString(token);
    } else if (prev === "$" || prev === "~" || prev === "^" || prev === "_") {
      out += "{" + unescapeKicadString(token) + "}";
    } else if (Object.prototype.hasOwnProperty.call(KICAD_UNESCAPE, token)) {
      out += KICAD_UNESCAPE[token];
    } else {
      out += "{" + unescapeKicadString(token) + "}";
    }
    prev = out.length ? out[out.length - 1]! : "";
  }
  return out;
}

/**
 * KiCad `ConvertToNewOverbarNotation`：旧板 `~TEXT~` / 行尾 `~TEXT` 改成 `~{TEXT}`。
 * `~~` 收成一个 `~`；单独 `~` 是旧空串记号，原样保留。
 * 仅 `(version) < 20210606` 的 `parseEDA_TEXT` 走这条（0087 `D0 ~~ D7`、0735 `~STK_RESET`）。
 */
export function convertToNewOverbarNotation(raw: string): string {
  if (raw === "~") return raw;
  let out = "";
  let inOverbar = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "~") {
      const next = raw[i + 1];
      if (next === "~") {
        if (raw[i + 2] === "{") {
          out += "~~{}";
          continue;
        }
        out += "~";
        i += 1;
        continue;
      }
      if (next === "{") return raw;
      if (inOverbar) {
        out += "}";
        inOverbar = false;
      } else {
        out += "~{";
        inOverbar = true;
      }
      continue;
    }
    if ((ch === " " || ch === "}" || ch === ")") && inOverbar) {
      out += "}";
      inOverbar = false;
    }
    out += ch;
  }
  if (inOverbar) out += "}";
  return out;
}

/** 导入结束时展开板级文字。写出阶段只消费已经替换过的正文。 */
export function expandImportedBoardText(board: KicadBoard): void {
  // KiCad TITLE_BLOCK::GetCurrentDate 采用本地公历日期。整板共用一次取值，
  // 避免跨午夜时不同文字得到不同值，发行日期 DATE 仍来自标题栏。
  const today = new Date();
  board.sheet.textVars.CURRENT_DATE ??= [
    today.getFullYear(), today.getMonth() + 1, today.getDate(),
  ].map(n => String(n).padStart(2, "0")).join("-");
  // 与 KiCad parseEDA_TEXT 同：旧 overbar 在变量展开前改成 ~{}。
  if (board.version > 0 && board.version < 20210606) {
    for (const text of board.texts) {
      text.text = convertToNewOverbarNotation(text.text);
    }
  }
  for (const text of board.texts) {
    if (text.ownerRef || !text.text.includes("$")) continue;
    text.sourceText ??= text.text;
    text.text = resolveBoardText(text.text, board.sheet, board.sourcePath);
  }
}
