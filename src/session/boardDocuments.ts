import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BoardEdit, boardError, safeRealpath, writeBoardFile } from "../board/boardEdit";
import { SqliteBoard } from "../board/sqliteBoard";
import type { DatabaseSync } from "node:sqlite";

const MAX_HISTORY = 50;

export interface HistoryState {
  canUndo: boolean;
  canRedo: boolean;
  undoDepth: number;
  redoDepth: number;
}

interface Draft {
  sourceHash: string;
  database: SqliteBoard;
  version: number;
  undoStack: string[];
  redoStack: string[];
}

function sourceHash(data: string | Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

function toHistoryState(draft?: Draft): HistoryState {
  const undoDepth = draft?.undoStack.length ?? 0;
  const redoDepth = draft?.redoStack.length ?? 0;
  return {
    canUndo: undoDepth > 0,
    canRedo: redoDepth > 0,
    undoDepth,
    redoDepth,
  };
}

// Active sessions on the same project share the last successfully applied edit.
export class BoardDocuments {
  private drafts = new Map<string, Draft>();
  private version = 0;

  get(file: string) {
    return this.drafts.get(safeRealpath(file));
  }

  historyState(file: string): HistoryState {
    return toHistoryState(this.drafts.get(safeRealpath(file)));
  }

  discard(file: string) {
    const key = safeRealpath(file);
    this.drafts.get(key)?.database.close();
    this.drafts.delete(key);
  }

  edit<T>(file: string, change: (board: BoardEdit) => T): T {
    return this.updateDraft(file, (database) => database.edit(change));
  }

  /** 读活动草稿；没有草稿时从原工程临时构造数据库。 */
  readDatabase<T>(file: string, read: (db: DatabaseSync) => T): T {
    const key = safeRealpath(file);
    const draft = this.drafts.get(key);
    if (draft) return draft.database.readDatabase(read);
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const connection = new DatabaseSync(":memory:");
    try {
      return new SqliteBoard(connection, fs.readFileSync(key, "utf8")).readDatabase(read);
    } finally {
      connection.close();
    }
  }

  /** 将规则服务的写入纳入工程草稿事务与撤销历史。 */
  editDatabase<T>(file: string, edit: (db: DatabaseSync) => T): T {
    return this.updateDraft(file, (database) => database.editDatabase(edit));
  }

  private updateDraft<T>(file: string, change: (database: SqliteBoard) => T): T {
    const key = safeRealpath(file);
    const draft = this.drafts.get(key);
    if (draft) {
      const beforeText = draft.database.exportText();
      const result = change(draft.database);
      draft.undoStack.push(beforeText);
      if (draft.undoStack.length > MAX_HISTORY) draft.undoStack.shift();
      draft.redoStack.length = 0;
      draft.version = ++this.version;
      return result;
    }
    const source = fs.readFileSync(key);
    const sourceText = source.toString("utf8");
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const connection = new DatabaseSync(":memory:");
    try {
      const database = new SqliteBoard(connection, sourceText);
      const result = change(database);
      this.drafts.set(key, {
        sourceHash: sourceHash(source),
        database,
        version: ++this.version,
        undoStack: [sourceText],
        redoStack: [],
      });
      return result;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  private swapSnapshot(
    draft: Draft,
    fromStack: string[],
    toStack: string[],
  ): { version: number; history: HistoryState } {
    const snapshotText = fromStack[fromStack.length - 1]!;
    const currentText = draft.database.exportText();
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const connection = new DatabaseSync(":memory:");
    let nextDb: SqliteBoard;
    try {
      nextDb = new SqliteBoard(connection, snapshotText);
    } catch (error) {
      connection.close();
      throw error;
    }
    fromStack.pop();
    toStack.push(currentText);
    if (toStack.length > MAX_HISTORY) toStack.shift();
    draft.database.close();
    draft.database = nextDb;
    draft.version = ++this.version;
    return { version: draft.version, history: toHistoryState(draft) };
  }

  undo(file: string): { version: number; history: HistoryState } {
    const draft = this.drafts.get(safeRealpath(file));
    if (!draft || draft.undoStack.length === 0) {
      throw boardError(409, "nothing to undo");
    }
    return this.swapSnapshot(draft, draft.undoStack, draft.redoStack);
  }

  redo(file: string): { version: number; history: HistoryState } {
    const draft = this.drafts.get(safeRealpath(file));
    if (!draft || draft.redoStack.length === 0) {
      throw boardError(409, "nothing to redo");
    }
    return this.swapSnapshot(draft, draft.redoStack, draft.undoStack);
  }

  save(file: string, destination: string) {
    const source = safeRealpath(file);
    const target = safeRealpath(destination);
    const same = source === target;
    if ([file, destination].some(p => path.extname(p).toLowerCase() !== ".hqpcbx"))
      throw boardError(403, "save requires a .hqpcbx project and destination");
    const draft = this.drafts.get(source);
    if (!same && this.drafts.has(target))
      throw boardError(409, "destination has unsaved edits");
    if (same && draft && (!fs.existsSync(source) || sourceHash(fs.readFileSync(source)) !== draft.sourceHash))
      throw boardError(409, "project changed on disk; save as or discard edits");
    if (!same || draft) writeBoardFile(target, draft?.database.exportText() ?? fs.readFileSync(source, "utf8"));
    if (same) this.discard(source);
    return { path: path.resolve(destination), bytes: fs.statSync(target).size };
  }
}
