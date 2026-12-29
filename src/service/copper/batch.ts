import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import type { CurveSet } from "../../geometry/curveTypes";
import { CopperFillSvc, type CopperPrepared } from "./fillService";
import { CopperSource } from "./source";
import { CopperStore } from "./store";
import { CopperOptions } from "./options";
import { createCopperInputCache } from "./input";
import { CopperBatchReads } from "./batchReads";
import { relatedCopper } from "./impact";

/** 目标解析及批次提交。先完整计算再写入，任何失败保留整批原 ACTUAL。 */
export class CopperBatch {
  list(db: DatabaseSync, { includeSplitPlanes = false } = {}, layerId?: number) {
    const options = new CopperOptions();
    // 有缓存岛的 AD 分割平面也可能标为 altium_island，按 BASE 来源和物理层补判。
    const slots = db.prepare("SELECT value FROM project_meta WHERE key='altium_plane_slots'").get()?.value;
    const planes = new Set(String(slots ?? "").split(";").flatMap(entry => {
      const match = /^(\d+)=(?:[1-9]|1[0-6])$/.exec(entry);
      return match ? [match[1]] : [];
    }));
    return db.prepare(`SELECT CAST(p.id AS TEXT) AS id,p.figure_name AS name,CAST(p.layer_id AS TEXT) AS layer,p.properties_json,p.is_teardrop
      ,EXISTS(SELECT 1 FROM copper_pour_geometry g WHERE g.pour_id=p.id AND g.geom_role='ACTUAL'
        AND g.origin='altium_split_plane') AS split
      ,EXISTS(SELECT 1 FROM copper_pour_geometry g WHERE g.pour_id=p.id AND g.geom_role='BASE'
        AND g.origin='altium') AS imported
      FROM copper_pour p WHERE EXISTS(SELECT 1 FROM copper_pour_geometry g WHERE g.pour_id=p.id AND g.geom_role='BASE')
      ${layerId === undefined ? "" : "AND p.layer_id=?"}
      ORDER BY p.layer_id,p.id`).all(...(layerId === undefined ? [] : [layerId])).flatMap(row => {
      const { id, name, layer, split, imported } = row;
      if (!includeSplitPlanes && (split || (imported && planes.has(String(layer))))) return [];
      const rules = options.fromRow(row, false);
      return rules.fixed ? [] : [{ id: String(id), name, layer, minWidthMm: rules.minWidth / 1000000 }];
    });
  }
  prepare(db: DatabaseSync, ids: string[], minWidthMm?: unknown, corners?: import("./options").CornerOptions) {
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !/^[1-9]\d*$/.test(id)) || new Set(ids).size !== ids.length)
      throw boardError(400, "重铺目标必须为不重复的铜区 ID 字符串列表");
    const reads = new CopperBatchReads(db), service = new CopperFillSvc(reads);
    const inputCache = createCopperInputCache(db, ids);
    const sources = ids.map(id => service.prepare(db, id, minWidthMm, inputCache, corners));
    const related = relatedCopper(db, sources, reads, service, layer => new Set(this.list(db, {}, layer).map(z => z.id)));
    // 面板覆盖只作用于显式目标。新增依赖与显式目标共用快照、计算和整批回滚。
    for (const id of related) sources.push(service.prepare(db, id, undefined, inputCache));
    sources.sort((a, b) => service.before(a, b) ? -1 : 1);
    const targets = new Set(sources.map(s => s.id)), completed = new Map<string, CurveSet>();
    for (const source of sources) for (const high of source.higher) {
      if (targets.has(high.id) || completed.has(high.id)) continue;
      const base = reads.base(high.id), actual = new CopperSource().read(db, high.id, "ACTUAL");
      if (Number(actual.slot.fill_state) !== 2 || Number(actual.slot.source_rev) !== Math.max(1, Number(base.slot.source_rev)))
        throw boardError(409, `copper.higher_actual_stale: ${high.id}`);
      completed.set(high.id, actual.curves);
    }
    for (const source of sources) service.loadPeers(db, source, completed, targets);
    return { sources, completed, related };
  }
  /** 只在全部线程成功后写入完整结果；调用方提供事务和工程锁。 */
  publish(db: DatabaseSync, sources: CopperPrepared[], results: Map<string, ReturnType<CopperFillSvc["fill"]>>) {
    if (results.size !== sources.length || sources.some(source => !results.has(source.id)))
      throw boardError(409, "copper.batch_result_count");
    const store = new CopperStore(db);
    return store.writeBatch(sources.map(source => ({ source, output: results.get(source.id)! })));
  }
  run(db: DatabaseSync, ids: string[], minWidthMm?: unknown) {
    db.exec("SAVEPOINT lite_copper_repour");
    try {
      const service = new CopperFillSvc();
      const { sources, completed } = this.prepare(db, ids, minWidthMm);
      const results = sources.map(source => {
        const output = service.fill(source, completed);
        completed.set(source.id, output.curves);
        return { source, output };
      });
      const store = new CopperStore(db);
      const published = store.writeBatch(results);
      db.exec("RELEASE lite_copper_repour");
      return published;
    } catch (error) {
      db.exec("ROLLBACK TO lite_copper_repour"); db.exec("RELEASE lite_copper_repour");
      if (error instanceof Error && !("status" in error)) throw boardError(409, error.message);
      throw error;
    }
  }
}
