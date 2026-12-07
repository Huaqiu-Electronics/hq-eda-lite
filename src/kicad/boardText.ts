/**
 * 板级文本变量展开，对齐 BOARD::ResolveTextVar + TITLE_BLOCK::TextVarResolver。
 * 标题栏关键字先取字段，字段里的 `${NAME}` 再用板级 property 展开一层
 * （041：company=`${COMPANY}` → property `the78mole`）。字段展开结果仍是
 * `${同一关键字}` 时改走 property，避免自引用把循环耗尽后留在原文。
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
    if (token === "REVISION" || token === "REV") return sheet.revision;
    if (token === "COMPANY") return sheet.company;
    const cm = /^COMMENT([1-9])$/.exec(token);
    if (cm) return sheet.comments[Number(cm[1]) - 1] ?? "";
    if (!sourcePath) return undefined;
    if (token === "FILENAME" || token === "FILE") return fileName;
    if (token === "PROJECTNAME" || token === "PROJECT") return project;
    if (token === "FILEPATH") return sourcePath;
    return undefined;
  };
  const hasVar = (token: string) =>
    Object.prototype.hasOwnProperty.call(vars, token);
  const applyProps = (text: string) =>
    text.replace(/\$\{([^{}]+)\}/g, (full, token: string) =>
      hasVar(token) ? vars[token] : full,
    );
  let output = raw;
  for (let depth = 0; depth < 10 && output.includes("${"); depth++) {
    const next = output.replace(/\$\{([^{}]+)\}/g, (full, token: string) => {
      const hit = fieldOf(token);
      if (hit !== undefined) {
        const expanded = applyProps(hit);
        if (expanded !== full) return expanded;
      }
      return hasVar(token) ? vars[token] : full;
    });
    if (next === output) break;
    output = next;
  }
  return output;
}

/** 导入结束时展开板级文字。写出阶段只消费已经替换过的正文。 */
export function expandImportedBoardText(board: KicadBoard): void {
  for (const text of board.texts) {
    if (text.ownerRef || !text.text.includes("$")) continue;
    text.text = resolveBoardText(text.text, board.sheet, board.sourcePath);
  }
}
