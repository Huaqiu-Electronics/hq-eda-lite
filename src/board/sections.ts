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

export function serializeSections(doc: BoardSections) {
  const output: string[] = [];
  for (const line of doc.lines) {
    if (typeof line === "string") output.push(line);
    else {
      output.push(line.header);
      for (const row of line.rows) output.push(row);
      output.push(line.end);
    }
  }
  return output.join(doc.newline);
}
