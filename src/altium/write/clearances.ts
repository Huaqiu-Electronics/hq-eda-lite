import type { Row } from "../../board/boardEdit.js";
import { DEFAULT_CLEARANCE_MM, RuleObjectType as Type } from "../../board/boardRules.js";
import { GlobalKeyType as Key } from "../../service/ConstraintsService.js";
import type { AltiumBoard, AltiumRule } from "../types.js";
import type { WriteCtx } from "./context.js";

// 对象对按 Lite 导体类型编号写入。AD 的 Hole、BoardOutline 不属于这张矩阵。
const kinds = ["", "track", "poly", "via", "via", "via", "smdpad", "thpad", "thpad", "via"];
const predicates: Record<string, number[]> = {
  istrack: [Type.eTrack], isarc: [Type.eTrack], inpolygon: [Type.eCopper],
  isregion: [Type.eCopper], isfill: [Type.eCopper], ispolygon: [Type.eCopper],
  isvia: [Type.eThroughVia, Type.eBBVia, Type.eMicroVia, Type.eTestVia],
  isthruvia: [Type.eThroughVia], ispad: [Type.eSmdPin, Type.eThroughPin, Type.eTestPin],
  isthrupin: [Type.eThroughPin], issmdpad: [Type.eSmdPin],
};
type Scope = { layer?: string; types?: Set<number>; field?: string; names?: Set<string> };

// 只接受可以投影为单侧绑定的条件。不能把房间、否定或复杂双端条件降级为 All。
function scope(text: string): Scope | undefined {
  let value = text.trim().toLowerCase();
  const layer = /^onlayer\('([^']+)'\)(?:\s+and\s+(.+))?$/.exec(value);
  const result: Scope = { layer: layer?.[1] };
  if (layer) {
    value = layer[2] ?? "all";
    if (/\sor\s/.test(value) && !value.startsWith("(")) return;
  }
  if (!value || value === "all") return result;
  if (value.startsWith("(") && value.endsWith(")")) value = value.slice(1, -1).trim();
  for (const part of value.split(/\s+or\s+/)) {
    const group = /^(innetclass|innet|indifferentialpair)\('([^']+)'\)$/.exec(part);
    if (group) {
      const field = group[1] === "innetclass" ? "netclass" : group[1] === "innet" ? "netname" : "diffpair";
      if (result.types || (result.field && result.field !== field)) return;
      result.field = field;
      (result.names ??= new Set()).add(group[2]!);
    } else {
      const types = predicates[part];
      if (!Array.isArray(types) || result.field) return;
      for (const type of types) (result.types ??= new Set()).add(type);
    }
  }
  return result;
}

function matches(s: Scope, row: Row, layer: string) {
  return (!s.layer || s.layer === layer) && (!s.field || s.names!.has((row[s.field] ?? "").toLowerCase()));
}

function spacing(rule: AltiumRule, a: number, b: number) {
  const key = [kinds[a], kinds[b]].sort().join("-");
  return rule.objectClearances?.[key] ?? rule.gapMm;
}

export function writeClearances(ctx: WriteCtx, src: AltiumBoard) {
  const rules = src.rules.filter(r => r.enabled && r.kind.toUpperCase() === "CLEARANCE" &&
    Number.isFinite(r.gapMm) && r.gapMm > 0).sort((a, b) => a.priority - b.priority).flatMap(rule => {
    const a = scope(rule.scope1), b = scope(rule.scope2);
    const net = rule.netScope || "differentnets";
    if (!a || !b || (a.field && b.field) || !["differentnets", "samenetonly", "anynet"].includes(net)) {
      ctx.stats.notes.push("未映射的 AD 间距条件: " + rule.name);
      return [];
    }
    return [{ rule, a, b, net }];
  });
  const global = rules.find(({a,b,net}) => net !== "samenetonly" && !a.layer && !b.layer &&
    !a.field && !b.field && !a.types && !b.types);
  const defaultMm = global?.rule.gapMm ?? DEFAULT_CLEARANCE_MM;
  const table = ctx.edit.table("designrule_space");
  const matrices = new Map<string, string>();
  const bindings = new Map<string, string>();
  const fields = [...new Set(rules.flatMap(({a,b}) => [a.field,b.field]).filter((x): x is string => !!x))];
  const layers = Array.from({ length: ctx.copper }, (_, i) =>
    src.stack.copper[i]?.name?.trim().toLowerCase() ?? "");
  const matrix = (row: Row, same: boolean) => {
    const key = JSON.stringify([same, ...fields.map(f => row[f])]);
    const cached = bindings.get(key);
    if (cached) return cached;
    const cells: {layer: number; i: number; j: number; mm: number}[] = [];
    layers.forEach((layer, index) => {
      const active = rules.filter(({a,b,net}) => (net === "anynet" || (net === "samenetonly") === same)
        && matches(a,row,layer) && matches(b,row,layer));
      for (let i = 1; i < kinds.length; i++) for (let j = i; j < kinds.length; j++) {
        const hit = active.find(({a,b}) =>
          ((!a.types || a.types.has(i)) && (!b.types || b.types.has(j))) ||
          ((!a.types || a.types.has(j)) && (!b.types || b.types.has(i))));
        cells.push({layer:index, i, j, mm:hit ? spacing(hit.rule,i,j) : DEFAULT_CLEARANCE_MM});
      }
    });
    const signature = cells.map(c => c.mm).join(",");
    let name = matrices.get(signature);
    if (!name) {
      name = "RF-" + (same ? cells[0]!.mm : defaultMm);
      if ([...matrices.values()].includes(name)) name += "-AD" + (matrices.size + 1);
      matrices.set(signature,name);
      for (const c of cells) table.add({ id:String(table.rows.length+1), object1:String(c.i),
        object2:String(c.j), layer:String(c.layer), space:String(c.mm), rulename:name });
    }
    bindings.set(key,name);
    return name;
  };
  const diff = matrix({},false), same = matrix({},true);
  const defaults = new Map<number,string>([
    [Key.eDesignruleDifferentNetSpaing,diff], [Key.eDesignruleSameNetSpaing,same],
    [Key.eDesignruleDiif2Diff,diff], [Key.eDesignruleDiff2Single,diff], [Key.eDesignruleDiff2PowerGnd,diff],
  ]);
  for (const row of ctx.edit.rows("global")) {
    const name = defaults.get(Number(row.key));
    if (name) row.value = name;
  }
  for (const [tableName, field] of [["constraint_net_class","netclass"], ["constraint_diff_pair","diffpair"],
    ["constraint_net","netname"]] as const) {
    for (const row of ctx.edit.rows(tableName)) {
      const binding = field === "netname" ? row : { [field]: row.name! };
      row.diffnetspace = matrix(binding,false);
      row.samenetspace = matrix(binding,true);
    }
  }
  return defaultMm;
}
