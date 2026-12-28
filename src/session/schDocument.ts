import { AsyncLocalStorage } from "node:async_hooks";
import fs from "fs";
import path from "path";
import { children, isList, listName, parseSexpr } from "../sch/sexpr";

// Match the baseKey used by all occurrences of a page in the viewer.
// Compare the actual result of an edit, including implicit page selection.
function pageContents(text: string) {
  const root = parseSexpr(text);
  if (!isList(root) || root.tag !== "hqsch") throw new Error("invalid HQSch document");
  const pages = new Map<string, string>();
  for (const sch of children(root, "schematic")) {
    for (const page of children(sch, "page")) {
      pages.set(listName(sch) + "/" + (listName(page) || "PAGE1"), JSON.stringify(page));
    }
  }
  return pages;
}

export class SchDocument {
  private pages?: Map<string, string>;
  private contents: string;
  readonly dirtyPages = new Set<string>();
  dirty = false;
  // A unique token prevents cache hits across close/reopen even with the same mtime.
  revision = Symbol();

  constructor(file: string, snapshot?: string) {
    this.contents = snapshot ?? fs.readFileSync(file, "utf8");
  }

  get text() { return this.contents; }

  applyEdit(next: string) {
    if (next === this.contents) return;
    const before = this.pages ?? pageContents(this.contents);
    const after = pageContents(next);
    for (const key of this.dirtyPages) {
      if (!after.has(key)) this.dirtyPages.delete(key);
    }
    for (const [key, value] of after) {
      if (before.get(key) !== value) this.dirtyPages.add(key);
    }
    this.contents = next;
    this.pages = after;
    this.dirty = true;
    this.revision = Symbol();
  }

  markSaved() {
    this.dirtyPages.clear();
    this.dirty = false;
    this.revision = Symbol();
  }
}

// Scope path-based editor calls to the current server, including async file locks.
// Standalone file tools and external libraries keep their existing disk behavior.
type Lookup = (file: string) => SchDocument | undefined;
const scope = new AsyncLocalStorage<Lookup>();

export function withSchDocuments<T>(lookup: Lookup, run: () => T): T {
  return scope.run(lookup, run);
}

export function currentSchDocument(file: string) {
  return scope.getStore()?.(file);
}

export function readSchText(file: string): string {
  return currentSchDocument(file)?.text ?? fs.readFileSync(file, "utf8");
}

export function writeSchText(file: string, text: string) {
  if (scope.getStore() && path.extname(file).toLowerCase() === ".hqsch") {
    const doc = currentSchDocument(file);
    if (!doc) throw new Error("schematic session no longer active");
    doc.applyEdit(text);
    return;
  }
  fs.writeFileSync(file, text, "utf8");
}
