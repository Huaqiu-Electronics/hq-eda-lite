import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BoardEdit, boardError, safeRealpath, writeBoardFile } from "../board/boardEdit";
import { SqliteBoard } from "../board/sqliteBoard";
import { parseSections } from "../board/sections";
import { HqpcbxTable } from "../../orm/hqpcbxTable";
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
  readDatabase<T>(file: string, read: (db: DatabaseSync) => T, onlyTables?: readonly string[]): T {
    const key = safeRealpath(file);
    const draft = this.drafts.get(key);
    if (draft) return draft.database.readDatabase(read);
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const connection = new DatabaseSync(":memory:", { readBigInts: true });
    try {
      const text = fs.readFileSync(key, "utf8");
      if (!onlyTables) return new SqliteBoard(connection, text).readDatabase(read);
      // 临时只读查询仅装载声明的表，仍使用同一套转义、默认值和 64 位主键规则。
      const sections = parseSections(text);
      for (const name of onlyTables) {
        const section = sections.tables.get(name);
        if (section) new HqpcbxTable(connection, name, section.header, section.rows).write([], [], section.rows);
      }
      return read(connection);
    } finally {
      connection.close();
    }
  }

  /** 将规则服务的写入纳入工程草稿事务与撤销历史。 */
  editDatabase<T>(file: string, edit: (db: DatabaseSync) => T): T {
    return this.updateDraft(file, (database) => database.editDatabase(edit));
  }

  /** 同次长计算复用一个工程连接；调用方持有工程锁，prepare 只读且不得外泄连接。
   * compute 仅接收冻结值；命令保存点覆盖三阶段，失败不增加历史，不保留首次临时草稿。
   */
  async computeEdit<Input, Output, Result>(file: string, prepare: (db: DatabaseSync) => Input,
    compute: (input: Input) => Promise<Output>, publish: (db: DatabaseSync, input: Input, output: Output) => Result,
    mark?: (stage: string) => void): Promise<Result> {
    const key = safeRealpath(file), draft = this.drafts.get(key), version = draft?.version;
    let connection: DatabaseSync | undefined;
    let retained = false;
    try {
      const source = draft ? undefined : fs.readFileSync(key);
      const text = source?.toString("utf8");
      mark?.("readSource");
      let database = draft?.database;
      if (!database) {
        const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
        connection = new DatabaseSync(":memory:", { readBigInts: true });
        database = new SqliteBoard(connection, text!);
        mark?.("loadDatabase");
      }
      const beforeText = draft ? database.exportText() : text!;
      mark?.("snapshot");
      const result = await database.computeDatabase(async db => {
        mark?.("savepoint");
        const input = prepare(db);
        const output = await compute(input);
        // 异步计算期间不暴露首次连接；已有草稿换代后不得发布旧快照。
        if (this.drafts.get(key) !== draft || draft?.version !== version) {
          throw boardError(409, "计算期间工程草稿已变更，请重新执行");
        }
        if (source && sourceHash(fs.readFileSync(key)) !== sourceHash(source)) {
          throw boardError(409, "计算期间工程文件已变更，请重新执行");
        }
        mark?.("verifySource");
        return publish(db, input, output);
      });
      mark?.("releaseAndRefreshIndex");
      // 保存点成功释放后，才登记撤销历史、版本和首次连接所有权。
      if (draft) {
        draft.undoStack.push(beforeText);
        if (draft.undoStack.length > MAX_HISTORY) draft.undoStack.shift();
        draft.redoStack.length = 0;
        draft.version = ++this.version;
        mark?.("history");
        return result;
      }
      this.drafts.set(key, { sourceHash: sourceHash(source!), database, version: ++this.version,
        undoStack: [text!], redoStack: [] });
      retained = true;
      mark?.("history");
      return result;
    } finally {
      if (!retained) connection?.close();
    }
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
    const connection = new DatabaseSync(":memory:", { readBigInts: true });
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
    const connection = new DatabaseSync(":memory:", { readBigInts: true });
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
