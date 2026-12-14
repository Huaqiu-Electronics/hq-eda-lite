import { BoardEdit, Row, dbu } from "./boardEdit";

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

function cleanRule(v: unknown): string {
  const s = String(v ?? "").trim();
  return s && s.toLowerCase() !== "default" ? s : "";
}

export interface ClearanceResolution {
  gapDbu: number;
  ruleName: string;
}

export function createBoardClearanceResolver(
  board: BoardEdit,
  explicitGapDbu?: number,
) {
  const fallbackDbu = dbu(DEFAULT_CLEARANCE_MM);

  if (explicitGapDbu !== undefined) {
    const fixed: ClearanceResolution = { gapDbu: explicitGapDbu, ruleName: "explicit" };
    return {
      pairGap: () => fixed,
      maxGapDbu: explicitGapDbu,
    };
  }

  const globals = new Map<string, string>();
  for (const r of board.rows("global")) {
    const val = String(r.value ?? "").trim();
    if (r.key) globals.set(String(r.key).trim(), val);
    if (r.id && !globals.has(String(r.id).trim())) globals.set(String(r.id).trim(), val);
  }

  let fallbackRule = cleanRule(globals.get("17"));
  const sameNetRule = cleanRule(globals.get("18"));
  const diff2DiffRule = cleanRule(globals.get("19"));
  const diff2SingleRule = cleanRule(globals.get("20"));
  const diff2PowerGndRule = cleanRule(globals.get("21"));

  const spaceMap = new Map<string, number>();
  for (const r of board.rows("designrule_space")) {
    const rule = cleanRule(r.rulename);
    if (!rule) continue;
    if (!fallbackRule) fallbackRule = rule;
    const o1 = Number(r.object1 || 0);
    const o2 = Number(r.object2 || 0);
    const layer = String(Number(r.layer || 0));
    const space = Number(r.space);
    if (!Number.isFinite(space) || space < 0) continue;
    const [a, b] = normPair(o1, o2);
    const k = `${rule}\0${layer}\0${a}\0${b}`;
    const prev = spaceMap.get(k);
    if (prev === undefined || space > prev) spaceMap.set(k, space);
  }

  const nets = new Map(board.rows("constraint_net").map((r) => [String(r.id), r]));
  const netClasses = new Map(
    board.rows("constraint_net_class").map((r) => [String(r.netclassname || ""), r]),
  );
  const netGroups = new Map(
    board.rows("constraint_net_group").map((r) => [String(r.netgroupname || ""), r]),
  );
  const diffPairs = new Map(
    board.rows("constraint_diff_pair").map((r) => [String(r.diffpairname || ""), r]),
  );
  const classClass = new Map<string, string>();
  for (const r of board.rows("constraint_net_class_class")) {
    const c1 = String(r.netclass1 || "").trim();
    const c2 = String(r.netclass2 || "").trim();
    const val = cleanRule(r.value);
    if (c1 && c2 && val) {
      classClass.set(`${c1}\0${c2}`, val);
      classClass.set(`${c2}\0${c1}`, val);
    }
  }

  function ruleOfSingleNet(netId: string): { ruleName: string; prio: number } {
    const net = nets.get(netId);
    if (!netId || netId === "0" || !net) {
      return { ruleName: fallbackRule, prio: 1 };
    }
    const dp = cleanRule(net.diffpair);
    if (dp) {
      const dpRule = cleanRule(diffPairs.get(dp)?.diffnetspace);
      if (dpRule) return { ruleName: dpRule, prio: 4 };
    }
    const netSpace = cleanRule(net.diffnetspace);
    if (netSpace) return { ruleName: netSpace, prio: 4 };

    const ng = cleanRule(net.netgroup);
    if (ng) {
      const ngSpace = cleanRule(netGroups.get(ng)?.diffnetspace);
      if (ngSpace) return { ruleName: ngSpace, prio: 3 };
    }
    const nc = cleanRule(net.netclass);
    if (nc) {
      const ncSpace = cleanRule(netClasses.get(nc)?.diffnetspace);
      if (ncSpace) return { ruleName: ncSpace, prio: 2 };
    }
    if (dp && diff2SingleRule) return { ruleName: diff2SingleRule, prio: 1 };
    return { ruleName: fallbackRule, prio: 1 };
  }

  function rulesForPair(netA: string, netB: string): string[] {
    if (netA && netA !== "0" && netA === netB) {
      return sameNetRule ? [sameNetRule] : [];
    }
    let a = ruleOfSingleNet(netA);
    let b = ruleOfSingleNet(netB);
    const ncA = cleanRule(nets.get(netA)?.netclass);
    const ncB = cleanRule(nets.get(netB)?.netclass);
    if (ncA && ncB) {
      const ccRule = classClass.get(`${ncA}\0${ncB}`);
      if (ccRule) {
        if (a.prio < 5) a = { ruleName: ccRule, prio: 5 };
        if (b.prio < 5) b = { ruleName: ccRule, prio: 5 };
      }
    }
    if (a.prio === b.prio) {
      if (a.prio === 1) {
        const dpA = cleanRule(nets.get(netA)?.diffpair);
        const dpB = cleanRule(nets.get(netB)?.diffpair);
        if (dpA && dpB && dpA !== dpB && diff2DiffRule) return [diff2DiffRule];
        if (Boolean(dpA) !== Boolean(dpB)) {
          const singleType = String(nets.get(dpA ? netB : netA)?.type || "");
          const special =
            singleType === "GND" || singleType === "Power"
              ? diff2PowerGndRule
              : diff2SingleRule;
          if (special) return [special];
        }
      }
      if (a.ruleName !== b.ruleName) {
        return [a.ruleName, b.ruleName].filter(Boolean);
      }
      return a.ruleName ? [a.ruleName] : [];
    }
    const chosen = a.prio > b.prio ? a.ruleName : b.ruleName;
    return chosen ? [chosen] : [];
  }

  function pairGap(
    type1: number,
    net1: string,
    layer: string,
    type2: number,
    net2: string,
  ): ClearanceResolution {
    const [o1, o2] = normPair(type1, type2);
    const layerKey = String(Number(layer || 0));
    const candidates = rulesForPair(net1, net2);
    let bestSpace = -1;
    let bestRule = "";
    for (const rule of candidates) {
      const s = spaceMap.get(`${rule}\0${layerKey}\0${o1}\0${o2}`);
      if (s !== undefined && s > bestSpace + 1e-9) {
        bestSpace = s;
        bestRule = rule;
      }
    }
    if (bestSpace >= 0) {
      return { gapDbu: dbu(bestSpace), ruleName: bestRule };
    }
    return { gapDbu: fallbackDbu, ruleName: "default" };
  }

  let maxGapDbu = fallbackDbu;
  for (const space of spaceMap.values()) {
    const d = dbu(space);
    if (d > maxGapDbu) maxGapDbu = d;
  }

  return { pairGap, maxGapDbu };
}
