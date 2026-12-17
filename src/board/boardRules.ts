import { BoardEdit, Row, boardError, dbu, numberArg } from "./boardEdit";
import { ConstraintsService, GlobalKeyType as Keys } from "../service/ConstraintsService";
import { DesignRuleService } from "../service/DesignRuleService";
import { ObjectRuleService } from "../service/ObjectRuleService";

export const DEFAULT_CLEARANCE_MM = 0.2;

export const RuleObjectType = {
  eNone: 0,
  eTrack: 1,
  eCopper: 2,
  eThroughVia: 3,
  eBBVia: 4,
  eMicroVia: 5,
  eSmdPin: 6,
  eThroughPin: 7,
  eTestPin: 8,
  eTestVia: 9,
} as const;

export function viaRuleObjectType(via: Row): number {
  if (Number(via.is_blind_buried)) return RuleObjectType.eBBVia;
  if (Number(via.is_test_point)) return RuleObjectType.eTestVia;
  if (Number(via.is_micro)) return RuleObjectType.eMicroVia;
  return RuleObjectType.eThroughVia;
}

export function pinRuleObjectType(pin: Row): number {
  if (Number(pin.is_test_point)) return RuleObjectType.eTestPin;
  const from = String(pin.layer_from_id ?? "").trim();
  const to = String(pin.layer_to_id ?? "").trim();
  return from === to ? RuleObjectType.eSmdPin : RuleObjectType.eThroughPin;
}

function normPair(a: number, b: number): [number, number] {
  return a <= b ? [a, b] : [b, a];
}

/** 继承标记只出现在引用列。名为 Default 的实际规则仍可由工程默认项引用。 */
function reference(value: string) {
  const name = String(value ?? "").trim();
  return name === "-" || name.toLowerCase() === "default" ? "" : name;
}

export interface ClearanceResolution {
  gapDbu: number;
  ruleName: string;
}

/** 编辑事务已有 BoardEdit 快照。按 name 建索引，避免另开 SQLite 或读取上次保存的工程。 */
function snapshotRules(board: BoardEdit) {
  const globals = new Map<string, string>();
  for (const row of board.rows("global")) {
    const value = String(row.value ?? "").trim();
    if (row.key) globals.set(row.key, value);
    if (row.id) globals.set(row.id, value);
  }
  const setting = (id: number) => globals.get(String(id)) || "";
  // 三类约束的正式名称列都叫 name，网络反向字段保存这个名称。
  const byName = (table: string) => new Map(board.rows(table).map(row => [row.name, row]));
  const groups = byName("constraint_net_group");
  const classes = byName("constraint_net_class");
  const pairs = byName("constraint_diff_pair");
  const classKey = (a: string, b: string) => JSON.stringify([a, b].sort());
  const matrix = new Map(board.rows("constraint_net_class_class").map(row =>
    [classKey(row.netclass1, row.netclass2), row]));
  // 对象服务使用数字身份，局部序号避免把 64 位工程主键转换成不精确的 Number。
  const nets = board.rows("constraint_net");
  const indices = new Map(nets.map((row, i) => [row.id, i + 1]));
  const net = (index: number) => nets[index - 1];
  const index = (id: string) => id && id !== "0" ? indices.get(id) ?? 0 : 0;
  const inherited = (row?: Row) => ({ ...row, widthrule: reference(row?.widthrule) });
  class SnapshotConstraints extends ConstraintsService {
    getNetRecordPoOfNet(id: number) { return inherited(net(id)); }
    getNetDiffPairName(id: number) { return net(id)?.diffpair || ""; }
    getNetGroupRecordPoOfName(name: string) { return inherited(groups.get(name)); }
    getNetClassRecordPoOfName(name: string) { return inherited(classes.get(name)); }
    getDiffPairRecordPoOfName(name: string) { return pairs.get(name) ?? {}; }
    getNetClassClassRecordPoOfName(a: string, b: string) { return matrix.get(classKey(a, b)) ?? {}; }
  }

  const widths = board.rows("designrule_track_width");
  const diffWidths = board.rows("designrule_diff_track_width");
  // 普通和差分宽度可重名，分别按规则名与 layer_id 索引。
  const widthKey = (name: string, layer: number) => JSON.stringify([name, layer]);
  const widthMap = (rows: Row[]) => new Map(rows.map(row =>
    [widthKey(row.widthrulename, Number(row.layer)), row]));
  const ordinary = widthMap(widths), differential = widthMap(diffWidths);
  const spaces = new Map<string, number>();
  // 导入工程的对象顺序可能相反，正反向记录同时存在时取较大值。
  const spaceKey = (name: string, layer: number, a: number, b: number) =>
    JSON.stringify([name, layer, ...normPair(a, b)]);
  let fallback = setting(Keys.eDesignruleDifferentNetSpaing);
  let maxGapDbu = dbu(DEFAULT_CLEARANCE_MM);
  for (const row of board.rows("designrule_space")) {
    const name = row.rulename?.trim(), value = Number(row.space);
    if (!name || !Number.isFinite(value) || value < 0) continue;
    if (!fallback && Number(row.object1) <= 9 && Number(row.object2) <= 9) fallback = name;
    const key = spaceKey(name, Number(row.layer), Number(row.object1), Number(row.object2));
    spaces.set(key, Math.max(value, spaces.get(key) ?? 0));
    maxGapDbu = Math.max(maxGapDbu, dbu(value));
  }
  // 对内 Gap 可能大于整张间距矩阵，空间索引的查询窗口必须包含它。
  for (const row of diffWidths) {
    const gap = Number(row.mingap) > 0 ? Number(row.mingap) : Number(row.defaultgap);
    if (Number.isFinite(gap) && gap > 0) maxGapDbu = Math.max(maxGapDbu, dbu(gap));
  }
  class SnapshotDesignRules extends DesignRuleService {
    getDefaultTrackWidthRule() { return setting(Keys.eDesignruleDefaultTrackWidth) || widths[0]?.widthrulename || ""; }
    getDefaultDiffTrackWidthRule() {
      return setting(Keys.eDesignruleDefaultDiffTrackWidth) || diffWidths.find(r => r.widthrulename)?.widthrulename || "";
    }
    getSpacingDefault() { return fallback; }
    getSameSpacing() { return setting(Keys.eDesignruleSameNetSpaing); }
    getSpacingDiff2Diff() { return setting(Keys.eDesignruleDiif2Diff); }
    getSpacingDiff2Single() { return setting(Keys.eDesignruleDiff2Single); }
    getSpacingDiff2PowerGnd() { return setting(Keys.eDesignruleDiff2PowerGnd); }
    getSpaceOfRuleLayerObjectTypes(name: string, layer: number, a: number, b: number) {
      return spaces.get(spaceKey(name, layer, a, b)) ?? -1;
    }
    getDiffTrackWidthOfRuleLayer(name: string, layer: number, out: object) {
      const row = differential.get(widthKey(name, layer));
      if (row) Object.assign(out, row);
      return !!row;
    }
  }
  // 只适配数据来源，继承次序、差分对内 Gap 和类间矩阵交由共用服务选择。
  const service = new ObjectRuleService({
    constraintsService: new SnapshotConstraints(), designRuleService: new SnapshotDesignRules(),
  });
  return { service, index, maxGapDbu, width(netId: string, layer: number) {
    const { ruleName, isDiff } = service.getWidthRuleOfNet(index(netId));
    const row = (isDiff ? differential : ordinary).get(widthKey(ruleName, layer));
    if (ruleName && !row) throw boardError(409, `missing track width rule ${ruleName} on layer ${layer}`);
    return row;
  } };
}

/** 线宽与间距使用同一份编辑快照。显式间距只可增加已配置的安全距离。 */
export function createBoardClearanceResolver(board: BoardEdit, explicitGapDbu?: number) {
  const rules = snapshotRules(board);
  function pairGap(a: number, first: string, layer: string, b: number, second: string): ClearanceResolution {
    const lid = Number(layer);
    const result = rules.service.getRuleSpaceOfConductors(a, rules.index(first), lid, b, rules.index(second), lid);
    const value = result.space >= 0 ? dbu(result.space) : dbu(DEFAULT_CLEARANCE_MM);
    if (explicitGapDbu !== undefined && (result.space < 0 || explicitGapDbu > value))
      return { gapDbu: explicitGapDbu, ruleName: "explicit" };
    return { gapDbu: value, ruleName: result.space < 0 ? "default" : result.ruleName };
  }

  function trackWidth(net: string, layer: number, requested?: unknown) {
    const row = rules.width(net, layer);
    // 没有任何配置的旧板继续使用旧接口的默认值。显式宽度必须落在当前层允许范围内。
    const mm = requested === undefined ? (row ? Number(row.defaultwidth) : 0.25) : numberArg(requested, "width");
    const width = dbu(mm);
    if (width <= 0) throw boardError(400, "track width must be positive");
    if (row) {
      const min = Number(row.minwidth), max = Number(row.maxwidth);
      if (!Number.isFinite(min) || !Number.isFinite(max) || width < dbu(min) || (max > 0 && width > dbu(max)))
        throw boardError(400, `track width violates ${row.widthrulename} on layer ${layer} (min ${min}, max ${max} mm)`);
    }
    return width;
  }
  return { pairGap, trackWidth, maxGapDbu: Math.max(rules.maxGapDbu, explicitGapDbu ?? 0) };
}
