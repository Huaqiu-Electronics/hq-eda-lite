import type { DatabaseSync } from "node:sqlite";
import { CopperOptions, type CopperRules } from "./options";
import { CopperSource } from "./source";

type ZoneRow = { id: string; net_id: string; raw_geom_json: unknown };

/** 单次 prepare 的只读来源快照；发布前销毁，不缓存 ACTUAL 或跨批次复用。 */
export class CopperBatchReads {
  private readonly layers = new Map<number, ZoneRow[]>();
  private readonly rules = new Map<string, CopperRules>();
  private readonly bases = new Map<string, ReturnType<CopperSource["read"]>>();
  constructor(private readonly db: DatabaseSync) {}

  /** 首次遇到某层才读取元数据；不提前解析无关铜区的规则和几何。 */
  layer(layer: number): ZoneRow[] {
    let rows = this.layers.get(layer);
    if (!rows) {
      rows = this.db.prepare(`SELECT CAST(id AS TEXT) AS id,CAST(net_id AS TEXT) AS net_id,
        raw_geom_json FROM copper_pour WHERE layer_id=? ORDER BY id`).all(layer) as ZoneRow[];
      this.layers.set(layer, rows);
    }
    return rows;
  }

  /** 不带本次最小铜宽覆盖的来源设置，仅供优先级及固定铜区判断。 */
  options(row: ZoneRow): CopperRules {
    let rules = this.rules.get(row.id);
    if (!rules) {
      rules = new CopperOptions().read(row.raw_geom_json, false);
      this.rules.set(row.id, rules);
    }
    return rules;
  }

  /** BASE 在冻结准备阶段不变；完整成功读取后才登记，保留全部岛和校验。 */
  base(id: string): ReturnType<CopperSource["read"]> {
    let source = this.bases.get(id);
    if (!source) {
      source = new CopperSource().read(this.db, id);
      this.bases.set(id, source);
    }
    return source;
  }
}
