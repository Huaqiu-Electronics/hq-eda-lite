import type { DatabaseSync } from "node:sqlite";
import { CopperOptions, type CopperRules } from "./options";
import { CopperSource } from "./source";

type ZoneRow = { id: string; net_id: string; properties_json?: unknown; is_teardrop?: number; is_locked: number };

/** 单次 prepare 的只读来源快照；BASE 与 KiCad 来源许可只在本批缓存，发布前销毁且不跨批复用。 */
export class CopperBatchReads {
  private readonly layers = new Map<number, ZoneRow[]>();
  private readonly rules = new Map<string, CopperRules>();
  private readonly bases = new Map<string, ReturnType<CopperSource["read"]>>();
  private readonly references = new Map<string, ReturnType<CopperSource["read"]>>();
  constructor(private readonly db: DatabaseSync) {}

  /** 首次遇到某层才读取元数据；不提前解析无关铜区的规则和几何。 */
  layer(layer: number): ZoneRow[] {
    let rows = this.layers.get(layer);
    if (!rows) {
      rows = this.db.prepare(`SELECT CAST(id AS TEXT) AS id,CAST(net_id AS TEXT) AS net_id,
        properties_json,is_teardrop,is_locked FROM copper_pour WHERE layer_id=? ORDER BY id`).all(layer) as ZoneRow[];
      this.layers.set(layer, rows);
    }
    return rows;
  }

  /** 不带本次最小铜宽覆盖的来源设置，仅供优先级及固定铜区判断。 */
  options(row: Omit<ZoneRow, "is_locked">): CopperRules {
    let rules = this.rules.get(row.id);
    if (!rules) {
      rules = new CopperOptions().fromRow(row, false);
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

  /** KiCad 来源 ACTUAL 只作为重叠优先级许可范围，按输入环规范化，不冒充正式发布结果。 */
  reference(id: string): ReturnType<CopperSource["read"]> {
    let source = this.references.get(id);
    if (!source) {
      source = new CopperSource().read(this.db, id, "ACTUAL", true);
      this.references.set(id, source);
    }
    return source;
  }
}
