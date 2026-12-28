/**
 * HQPCB 网表连通性对比工具。
 * - 按“网络等价类分片”实现 O(N) 内存、O(N) 时间复杂度（避免大电源网每引脚复制整网导致 O(N²) 内存）；
 * - 严格保留 `$VCC`、`N12345` 等显式网名，仅忽略本仓实际自动编号格式（`N` + 7 位数字、可选 `NC_<n>_` 前缀及空串）；
 * - 检测断开、短接、显式网名变更、多网冲突、重复网名、引脚增删、器件增删及封装引脚定义变更；
 * - 输出明细受 `maxDetails` / `maxSamplePins` 限长，同时保留精确 `counts`。
 */
import type { HqpcbNetlist } from "./exportHqpcbNetlist";

export type CompareConnectivityOptions = {
  /** 每类明细最多返回的条目数，默认 50；传 0 时仅返回精确 `counts` 与 `ok`。 */
  maxDetails?: number;
  /** 每个断开分片/短接来源/缺失列表最多展示的引脚样本数，默认 10。 */
  maxSamplePins?: number;
};

export type NetFragment = {
  net: string;
  explicit: boolean;
  pinCount: number;
  samplePins: string[];
};

export type DisconnectedNet = {
  beforeNet: string;
  beforeExplicit: boolean;
  beforePinCount: number;
  missingPinCount: number;
  sampleMissingPins: string[];
  fragments: NetFragment[];
  truncatedFragments?: boolean;
};

export type ShortedNet = {
  afterNet: string;
  afterExplicit: boolean;
  afterPinCount: number;
  addedPinCount: number;
  sampleAddedPins: string[];
  sources: NetFragment[];
  truncatedSources?: boolean;
};

export type RenamedPin = {
  pin: string;
  beforeExplicitNets: string[];
  afterExplicitNets: string[];
};

export type MultiNetConflict = {
  side: "before" | "after";
  pin: string;
  nets: string[];
  netCount: number;
};

export type DuplicateNetName = {
  side: "before" | "after";
  name: string;
  count: number;
};

export type ConnectivityCounts = {
  disconnectedNets: number;
  shortedNets: number;
  renamedPins: number;
  multiNetConflicts: number;
  duplicateNetNames: number;
  missingPins: number;
  addedPins: number;
  missingComponents: number;
  addedComponents: number;
  packagePinChanges: number;
};

export type ConnectivityComparison = {
  ok: boolean;
  checkedPinCount: number;
  checkedNetCount: { before: number; after: number };
  counts: ConnectivityCounts;
  disconnected: DisconnectedNet[];
  shorted: ShortedNet[];
  renamed: RenamedPin[];
  multiNetConflicts: MultiNetConflict[];
  duplicateNetNames: DuplicateNetName[];
  missingPins: string[];
  addedPins: string[];
  missingComponents: string[];
  addedComponents: string[];
  packagePinChanges: string[];
  truncated: boolean;
  maxDetails: number;
  summary: string[];
};

type IndexedNet = {
  id: number;
  name: string;
  explicit: boolean;
  pins: string[];
};

type NetIndex = {
  nets: IndexedNet[];
  /** 仅存网络 ID 列表（正常引脚长度 1，多网冲突 >1），避免 O(N²) 邻居复制。 */
  pinToNetIds: Map<string, number[]>;
  duplicateNames: { name: string; count: number }[];
  totalDuplicateNameEntries: number;
};

const DEFAULT_MAX_DETAILS = 50;
const DEFAULT_MAX_SAMPLE_PINS = 10;

/**
 * 仅识别本仓库实际生成的自动网名格式，避免误吞 `$VCC`、`N12345` 等显式命名：
 * - 空串 / 纯空白
 * - `hqschEdit.ts`: `"N" + tlast.slice(-7)` -> `N` + 7 位数字（如 `N0000002`）
 * - `exportHqpcbNetlist.ts`: `autoPrefix + "N" + String(1000000 + autoSeq++).slice(-7)` -> `N` + 7 位数字（可选 `NC_<n>_` 前缀）
 */
export function isAutoNetName(name: string): boolean {
  const s = String(name || "").trim();
  if (!s) return true;
  return /^(?:NC_\d+_)?N\d{7}$/i.test(s);
}

function normNetName(name: string): string {
  return String(name || "").trim().toUpperCase();
}

function pinKey(comp: string, pinnum: string): string {
  return `${String(comp || "").trim()}.${String(pinnum || "").trim()}`;
}

function compareStrings(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true });
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeLimit(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.floor(raw));
}

function buildNetIndex(netlist: HqpcbNetlist, maxDetails: number): NetIndex {
  const nets: IndexedNet[] = [];
  const pinToNetIds = new Map<string, number[]>();
  const nameCounts = new Map<string, number>();

  for (const net of netlist.nets || []) {
    const rawName = normNetName(net.name);
    const explicit = !isAutoNetName(rawName);
    const seenInNet = new Set<string>();
    const pins: string[] = [];

    for (const node of net.nodes || []) {
      const comp = String(node.comp || "").trim();
      const pinnum = String(node.pinnum || "").trim();
      if (!comp || !pinnum) continue;
      const key = pinKey(comp, pinnum);
      if (seenInNet.has(key)) continue;
      seenInNet.add(key);
      pins.push(key);
    }

    if (pins.length === 0) continue;

    if (rawName) {
      nameCounts.set(rawName, (nameCounts.get(rawName) || 0) + 1);
    }

    const id = nets.length;
    nets.push({ id, name: rawName, explicit, pins });

    for (const key of pins) {
      const existing = pinToNetIds.get(key);
      if (existing) {
        existing.push(id);
      } else {
        pinToNetIds.set(key, [id]);
      }
    }
  }

  const duplicateNames: { name: string; count: number }[] = [];
  let totalDuplicateNameEntries = 0;
  for (const [name, count] of nameCounts) {
    if (count > 1) {
      totalDuplicateNameEntries++;
      if (duplicateNames.length < maxDetails) {
        duplicateNames.push({ name, count });
      }
    }
  }

  return { nets, pinToNetIds, duplicateNames, totalDuplicateNameEntries };
}

function explicitNetsForPin(
  netIds: number[],
  nets: IndexedNet[]
): string[] {
  if (netIds.length === 1) {
    const n = nets[netIds[0]];
    return n.explicit && n.name ? [n.name] : [];
  }
  const uniq = new Set<string>();
  for (const id of netIds) {
    const n = nets[id];
    if (n.explicit && n.name) uniq.add(n.name);
  }
  return uniq.size <= 1 ? [...uniq] : [...uniq].sort(compareStrings);
}

function buildComponentPkgPinMap(netlist: HqpcbNetlist): Map<string, string> {
  const pkgSigByName = new Map<string, string>();
  for (const pkg of netlist.packages || []) {
    const name = String(pkg.name || "").trim();
    if (!name) continue;
    const pinNums = new Set<string>();
    for (const pin of pkg.pins || []) {
      const num = String(pin.number || "").trim();
      if (num) pinNums.add(num);
    }
    pkgSigByName.set(name, `${name}:${[...pinNums].sort(compareStrings).join(",")}`);
  }
  const out = new Map<string, string>();
  for (const comp of netlist.components || []) {
    const name = String(comp.name || "").trim();
    if (!name) continue;
    const pkgName = String(comp.package || "").trim();
    // 复用同一个不可变签名字符串引用，避免多器件共享封装时重复拷贝。
    out.set(name, pkgSigByName.get(pkgName) ?? "");
  }
  return out;
}

/**
 * 对比移动前后两份 HQPCB 网表的电气连通性。
 * - 空间复杂度 O(N)（N 为网表引脚节点总数），可安全处理万级引脚电源/地网；
 * - 忽略本仓自动网名编号变化（`N` + 7 位数字、可选 `NC_<n>_` 前缀及空串），保留 `$VCC`、`N12345` 等显式命名；
 * - 多网冲突、重复网名、引脚集合增删、器件增删及封装引脚定义变更均判定为 `ok: false`；
 * - 所有明细数组按 `maxDetails` / `maxSamplePins` 限长，精确总数见 `counts`。
 */
export function compareConnectivity(
  before: HqpcbNetlist,
  after: HqpcbNetlist,
  opts?: CompareConnectivityOptions
): ConnectivityComparison {
  const maxDetails = normalizeLimit(opts?.maxDetails, DEFAULT_MAX_DETAILS);
  const maxSamplePins = normalizeLimit(opts?.maxSamplePins, DEFAULT_MAX_SAMPLE_PINS);

  const beforeIdx = buildNetIndex(before, maxDetails);
  const afterIdx = buildNetIndex(after, maxDetails);

  let truncated = false;

  const duplicateNetNames: DuplicateNetName[] = [];
  for (const d of beforeIdx.duplicateNames) {
    if (duplicateNetNames.length < maxDetails) {
      duplicateNetNames.push({ side: "before", name: d.name, count: d.count });
    } else {
      truncated = true;
    }
  }
  for (const d of afterIdx.duplicateNames) {
    if (duplicateNetNames.length < maxDetails) {
      duplicateNetNames.push({ side: "after", name: d.name, count: d.count });
    } else {
      truncated = true;
    }
  }
  const duplicateNetNamesCount =
    beforeIdx.totalDuplicateNameEntries + afterIdx.totalDuplicateNameEntries;
  if (duplicateNetNamesCount > duplicateNetNames.length) truncated = true;

  // 多网冲突检测（同一引脚落入 >1 个网络条目）。
  const multiNetConflicts: MultiNetConflict[] = [];
  let multiNetConflictsCount = 0;
  const recordConflicts = (side: "before" | "after", idx: NetIndex) => {
    for (const [pin, netIds] of idx.pinToNetIds) {
      if (netIds.length <= 1) continue;
      multiNetConflictsCount++;
      if (multiNetConflicts.length < maxDetails) {
        const netNames: string[] = [];
        for (let i = 0; i < netIds.length && netNames.length < maxSamplePins; i++) {
          netNames.push(idx.nets[netIds[i]].name || "(unnamed)");
        }
        if (netIds.length > netNames.length) truncated = true;
        multiNetConflicts.push({
          side,
          pin,
          nets: netNames,
          netCount: netIds.length,
        });
      } else {
        truncated = true;
      }
    }
  };
  recordConflicts("before", beforeIdx);
  recordConflicts("after", afterIdx);

  // 引脚集合增删 + 显式网名变更检测（O(N) 扫描）。
  const missingPins: string[] = [];
  let missingPinsCount = 0;
  const addedPins: string[] = [];
  let addedPinsCount = 0;
  const renamed: RenamedPin[] = [];
  let renamedPinsCount = 0;

  for (const [pin, bNetIds] of beforeIdx.pinToNetIds) {
    const aNetIds = afterIdx.pinToNetIds.get(pin);
    if (!aNetIds) {
      missingPinsCount++;
      if (missingPins.length < maxDetails) {
        missingPins.push(pin);
      } else {
        truncated = true;
      }
      const bExplicit = explicitNetsForPin(bNetIds, beforeIdx.nets);
      if (bExplicit.length > 0) {
        renamedPinsCount++;
        if (renamed.length < maxDetails) {
          renamed.push({
            pin,
            beforeExplicitNets: bExplicit,
            afterExplicitNets: [],
          });
        } else {
          truncated = true;
        }
      }
      continue;
    }

    const bExplicit = explicitNetsForPin(bNetIds, beforeIdx.nets);
    const aExplicit = explicitNetsForPin(aNetIds, afterIdx.nets);
    if (!arraysEqual(bExplicit, aExplicit)) {
      renamedPinsCount++;
      if (renamed.length < maxDetails) {
        renamed.push({
          pin,
          beforeExplicitNets: bExplicit,
          afterExplicitNets: aExplicit,
        });
      } else {
        truncated = true;
      }
    }
  }

  for (const [pin, aNetIds] of afterIdx.pinToNetIds) {
    if (beforeIdx.pinToNetIds.has(pin)) continue;
    addedPinsCount++;
    if (addedPins.length < maxDetails) {
      addedPins.push(pin);
    } else {
      truncated = true;
    }
    const aExplicit = explicitNetsForPin(aNetIds, afterIdx.nets);
    if (aExplicit.length > 0) {
      renamedPinsCount++;
      if (renamed.length < maxDetails) {
        renamed.push({
          pin,
          beforeExplicitNets: [],
          afterExplicitNets: aExplicit,
        });
      } else {
        truncated = true;
      }
    }
  }

  // 网络等价类拆分（断开）检测：每条 before 网只按 afterNetId 聚合计数与样本。
  const disconnected: DisconnectedNet[] = [];
  let disconnectedNetsCount = 0;

  for (const bNet of beforeIdx.nets) {
    const groups = new Map<number, { count: number; samples: string[] }>();
    let missingInNet = 0;
    const sampleMissing: string[] = [];

    for (const pin of bNet.pins) {
      const aNetIds = afterIdx.pinToNetIds.get(pin);
      if (!aNetIds) {
        missingInNet++;
        if (sampleMissing.length < maxSamplePins) sampleMissing.push(pin);
        continue;
      }
      if (aNetIds.length !== 1) continue; // 已记入 multiNetConflicts
      const aId = aNetIds[0];
      let bucket = groups.get(aId);
      if (!bucket) {
        bucket = { count: 0, samples: [] };
        groups.set(aId, bucket);
      }
      bucket.count++;
      if (bucket.samples.length < maxSamplePins) bucket.samples.push(pin);
    }

    const isSplit =
      groups.size > 1 ||
      (groups.size > 0 && missingInNet > 0) ||
      (bNet.pins.length >= 2 && missingInNet > 0);
    if (!isSplit) continue;

    disconnectedNetsCount++;
    if (disconnected.length >= maxDetails) {
      truncated = true;
      continue;
    }

    const fragments: NetFragment[] = [];
    let truncatedFragments = false;
    for (const [aId, bucket] of groups) {
      if (fragments.length >= maxDetails) {
        truncatedFragments = true;
        truncated = true;
        break;
      }
      const aNet = afterIdx.nets[aId];
      if (bucket.count > bucket.samples.length) truncated = true;
      fragments.push({
        net: aNet.name,
        explicit: aNet.explicit,
        pinCount: bucket.count,
        samplePins: bucket.samples,
      });
    }
    if (missingInNet > sampleMissing.length) truncated = true;

    disconnected.push({
      beforeNet: bNet.name,
      beforeExplicit: bNet.explicit,
      beforePinCount: bNet.pins.length,
      missingPinCount: missingInNet,
      sampleMissingPins: sampleMissing,
      fragments,
      ...(truncatedFragments ? { truncatedFragments: true } : {}),
    });
  }

  // 网络等价类合并（短接）检测：每条 after 网只按 beforeNetId 聚合计数与样本。
  const shorted: ShortedNet[] = [];
  let shortedNetsCount = 0;

  for (const aNet of afterIdx.nets) {
    const groups = new Map<number, { count: number; samples: string[] }>();
    let addedInNet = 0;
    const sampleAdded: string[] = [];

    for (const pin of aNet.pins) {
      const bNetIds = beforeIdx.pinToNetIds.get(pin);
      if (!bNetIds) {
        addedInNet++;
        if (sampleAdded.length < maxSamplePins) sampleAdded.push(pin);
        continue;
      }
      if (bNetIds.length !== 1) continue; // 已记入 multiNetConflicts
      const bId = bNetIds[0];
      let bucket = groups.get(bId);
      if (!bucket) {
        bucket = { count: 0, samples: [] };
        groups.set(bId, bucket);
      }
      bucket.count++;
      if (bucket.samples.length < maxSamplePins) bucket.samples.push(pin);
    }

    const isMerged = groups.size > 1 || (groups.size > 0 && addedInNet > 0);
    if (!isMerged) continue;

    shortedNetsCount++;
    if (shorted.length >= maxDetails) {
      truncated = true;
      continue;
    }

    const sources: NetFragment[] = [];
    let truncatedSources = false;
    for (const [bId, bucket] of groups) {
      if (sources.length >= maxDetails) {
        truncatedSources = true;
        truncated = true;
        break;
      }
      const bNet = beforeIdx.nets[bId];
      if (bucket.count > bucket.samples.length) truncated = true;
      sources.push({
        net: bNet.name,
        explicit: bNet.explicit,
        pinCount: bucket.count,
        samplePins: bucket.samples,
      });
    }
    if (addedInNet > sampleAdded.length) truncated = true;

    shorted.push({
      afterNet: aNet.name,
      afterExplicit: aNet.explicit,
      afterPinCount: aNet.pins.length,
      addedPinCount: addedInNet,
      sampleAddedPins: sampleAdded,
      sources,
      ...(truncatedSources ? { truncatedSources: true } : {}),
    });
  }

  // 器件集合与封装引脚集合对比。
  const beforeComps = buildComponentPkgPinMap(before);
  const afterComps = buildComponentPkgPinMap(after);
  const missingComponents: string[] = [];
  let missingComponentsCount = 0;
  const addedComponents: string[] = [];
  let addedComponentsCount = 0;
  const packagePinChanges: string[] = [];
  let packagePinChangesCount = 0;

  for (const [name, bSig] of beforeComps) {
    const aSig = afterComps.get(name);
    if (aSig === undefined) {
      missingComponentsCount++;
      if (missingComponents.length < maxDetails) missingComponents.push(name);
      else truncated = true;
    } else if (bSig !== aSig) {
      packagePinChangesCount++;
      if (packagePinChanges.length < maxDetails) {
        packagePinChanges.push(`${name}: [${bSig || "(none)"}] -> [${aSig || "(none)"}]`);
      } else {
        truncated = true;
      }
    }
  }
  for (const name of afterComps.keys()) {
    if (!beforeComps.has(name)) {
      addedComponentsCount++;
      if (addedComponents.length < maxDetails) addedComponents.push(name);
      else truncated = true;
    }
  }

  const counts: ConnectivityCounts = {
    disconnectedNets: disconnectedNetsCount,
    shortedNets: shortedNetsCount,
    renamedPins: renamedPinsCount,
    multiNetConflicts: multiNetConflictsCount,
    duplicateNetNames: duplicateNetNamesCount,
    missingPins: missingPinsCount,
    addedPins: addedPinsCount,
    missingComponents: missingComponentsCount,
    addedComponents: addedComponentsCount,
    packagePinChanges: packagePinChangesCount,
  };

  const summary: string[] = [];
  const pushSummary = (line: string) => {
    if (summary.length < maxDetails) summary.push(line);
    else truncated = true;
  };

  for (const d of disconnected) {
    const fragText = d.fragments
      .map((f) => `${f.net || "(unnamed)"}(${f.pinCount})`)
      .join(", ");
    pushSummary(
      `disconnected net ${d.beforeNet || "(unnamed)"} (${d.beforePinCount} pins) -> [${fragText}]${
        d.missingPinCount ? ` missing=${d.missingPinCount}` : ""
      }`
    );
  }
  for (const s of shorted) {
    const srcText = s.sources
      .map((f) => `${f.net || "(unnamed)"}(${f.pinCount})`)
      .join(", ");
    pushSummary(
      `shorted net ${s.afterNet || "(unnamed)"} (${s.afterPinCount} pins) <- [${srcText}]${
        s.addedPinCount ? ` added=${s.addedPinCount}` : ""
      }`
    );
  }
  for (const r of renamed) {
    pushSummary(
      `renamed ${r.pin}: explicit [${r.beforeExplicitNets.join(", ")}] -> [${r.afterExplicitNets.join(", ")}]`
    );
  }
  for (const c of multiNetConflicts) {
    pushSummary(
      `multi-net conflict (${c.side}) ${c.pin}: ${c.netCount} nets [${c.nets.join(", ")}]`
    );
  }
  for (const d of duplicateNetNames) {
    pushSummary(`duplicate net name (${d.side}) ${d.name}: x${d.count}`);
  }
  if (missingPinsCount > 0) {
    pushSummary(`missing pins (${missingPinsCount}): [${missingPins.slice(0, maxSamplePins).join(", ")}]`);
  }
  if (addedPinsCount > 0) {
    pushSummary(`added pins (${addedPinsCount}): [${addedPins.slice(0, maxSamplePins).join(", ")}]`);
  }
  if (missingComponentsCount > 0) {
    pushSummary(`missing components (${missingComponentsCount}): [${missingComponents.slice(0, maxSamplePins).join(", ")}]`);
  }
  if (addedComponentsCount > 0) {
    pushSummary(`added components (${addedComponentsCount}): [${addedComponents.slice(0, maxSamplePins).join(", ")}]`);
  }
  if (packagePinChangesCount > 0) {
    pushSummary(`package pin changes (${packagePinChangesCount}): [${packagePinChanges.slice(0, maxSamplePins).join("; ")}]`);
  }

  const ok =
    disconnectedNetsCount === 0 &&
    shortedNetsCount === 0 &&
    renamedPinsCount === 0 &&
    multiNetConflictsCount === 0 &&
    duplicateNetNamesCount === 0 &&
    missingPinsCount === 0 &&
    addedPinsCount === 0 &&
    missingComponentsCount === 0 &&
    addedComponentsCount === 0 &&
    packagePinChangesCount === 0;

  return {
    ok,
    checkedPinCount: beforeIdx.pinToNetIds.size + addedPinsCount,
    checkedNetCount: { before: beforeIdx.nets.length, after: afterIdx.nets.length },
    counts,
    disconnected,
    shorted,
    renamed,
    multiNetConflicts,
    duplicateNetNames,
    missingPins,
    addedPins,
    missingComponents,
    addedComponents,
    packagePinChanges,
    truncated,
    maxDetails,
    summary,
  };
}
