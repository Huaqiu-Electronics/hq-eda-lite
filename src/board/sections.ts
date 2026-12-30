import { splitPipe } from "../../orm/codec/plainText";

export type Section = { header: string; rows: string[]; end: string };
export type BoardSections = {
  tables: Map<string, Section>;
  lines: (string | Section)[];
  newline: string;
};

export function typedId(tableType: number, local: number) {
  return String((BigInt(tableType) << 48n) | BigInt(local));
}

export function toDbu(mm: number) {
  return Math.round(mm * 1e6);
}

// Keep comments, frame order, line endings and the final newline on round-trip.
export function parseSections(text: string): BoardSections {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const doc: BoardSections = { tables: new Map(), lines: [], newline };
  let current: Section | undefined;
  let name = "";
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("begin:")) {
      name = splitPipe(line.slice(6))[0];
      if (current || !name || doc.tables.has(name))
        throw new Error("invalid or duplicate table: " + name);
      current = { header: line, rows: [], end: "end:" + name };
      doc.tables.set(name, current);
      doc.lines.push(current);
    } else if (line.startsWith("end:")) {
      if (line !== current?.end)
        throw new Error("unexpected table end: " + line);
      current = undefined;
    } else if (current) {
      current.rows.push(line);
    } else {
      doc.lines.push(line);
    }
  }
  if (current) throw new Error("incomplete table: " + name);
  return doc;
}

// 以完整行拼接，注释、表顺序和末尾是否带换行均沿用原文件。
function* sectionLines(doc: BoardSections) {
  for (const line of doc.lines) {
    if (typeof line === "string") yield line;
    else {
      yield line.header;
      yield* line.rows;
      yield line.end;
    }
  }
}

/** 按块提供与原序列化相同的 UTF-16 文本，单块不会拆开一条记录。 */
export function* sectionChunks(doc: BoardSections, capacity = 1024 * 1024) {
  let batch: string[] = [];
  let size = 0;
  for (const line of sectionLines(doc)) {
    batch.push(line);
    size += line.length + doc.newline.length;
    if (size >= capacity) {
      // 文档只有行之间的分隔符，最后一个块不得补换行。
      yield batch.join(doc.newline);
      batch = [];
      size = 0;
    }
  }
  if (batch.length) yield batch.join(doc.newline);
}

export function serializeSections(doc: BoardSections) {
  return Array.from(sectionChunks(doc)).join(doc.newline);
}
