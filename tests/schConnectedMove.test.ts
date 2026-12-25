import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  buildHqpcbNetlist,
  type HqpcbNetlist,
} from "../src/sch/exportHqpcbNetlist";
import { createEmptyHqsch } from "../src/sch/createHqsch";
import { placeSchWire } from "../src/sch/hqschEdit";
import { placeSchPart } from "../src/sch/hqschPartEdit";
import { moveSchPartConnected } from "../src/sch/schConnectedMove";
import { compareConnectivity, isAutoNetName } from "../src/sch/schConnectivity";
import { listSchPins } from "../src/sch/schQuery";
import { parseSexpr, children, isList, atomChild, pointChild, numChild, listName } from "../src/sch/sexpr";

// 每次运行使用 mkdtempSync 创建唯一临时目录，避免误删固定目录。
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "sch-drag-"));

let caseSeq = 0;
function makeCaseDir(label: string): string {
  const dir = path.join(TMP_ROOT, `${++caseSeq}-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

type TestPart = {
  ref: string;
  id: number;
  x: number; // 文件坐标（Y 向上）
  y: number;
  rot?: number;
  mirror?: number;
  pins?: { pos: number; hx: number; hy: number; nm?: string }[];
  pkg?: string;
  value?: string;
};

type TestWire = {
  id: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  nm?: string; // 省略则不写 (nm ...)
  containerNet?: string; // 默认 ""
  containerTag?: "net" | "bus";
  alias?: string;
};

function buildResCache(): string {
  return `  (cache
    (package R_TEST (lib R_TEST) (alpha 0) (homo 0) (fp "") (pcblib "") (refdes R)
      (cell R_TEST
        (nview R_TEST (lib "")
          (pin (hot -20 0 1) (nm ~) (pos 1) (start -10 0 1) (type 4) (shape 9)
            (attrs (attr PinNumber 1 (at -15 2 1) (tj 2) (dt 1) (fid 0)))
          )
          (pin (hot 20 0 1) (nm ~) (pos 2) (start 10 0 1) (type 4) (shape 9)
            (attrs (attr PinNumber 2 (at 15 2 1) (tj 2) (dt 1) (fid 0)))
          )
        )
        (phy (pinnum 1 1) (pinnum 2 2))
      )
    )
  )`;
}

function formatPart(p: TestPart): string {
  const pkg = p.pkg ?? "R_TEST";
  const value = p.value ?? "10k";
  const rot = p.rot ?? 0;
  const mirror = p.mirror ?? 0;
  const pins = p.pins ?? [
    { pos: 1, hx: -20, hy: 0 },
    { pos: 2, hx: 20, hy: 0 },
  ];
  const pinBlocks = pins
    .map(
      (pin) => `        (portinst
          (placed 1) (id ${p.id}) (guid 0) (pos ${pin.pos})
          (hot ${pin.hx} ${pin.hy} 1)
          (nm ${pin.nm ?? "~"})
          (start ${pin.hx * 0.5} ${pin.hy * 0.5} 1)
          (type 4) (shape 9)
        )`
    )
    .join("\n");
  return `      (part ${p.ref}
        (id ${p.id}) (guid ${p.id + 1000}) (tlast ${p.id + 2000})
        (dev 1) (lib R_TEST) (pkg ${pkg})
        (at ${p.x} ${p.y} 1)
        (mirror ${mirror}) (rot ${rot}) (nm INS${p.id}) (nmchg 0)
        (graphic ${pkg}.normal) (value ${value}) (ref ${p.ref})
        (attrs
          (attr "Part Reference" ${p.ref} (at 0 20 1) (tj 2) (dt 1) (fid 0))
          (attr Value ${value} (at 0 -20 1) (tj 2) (dt 1) (fid 0))
        )
        (clib "") (cview "") (cvtype 1) (prim 2) (al 0) (from "")
${pinBlocks}
      )`;
}

function formatWire(w: TestWire): string {
  const tag = w.containerTag ?? "net";
  const cName = w.containerNet ?? "";
  const nmPart =
    w.nm !== undefined ? ` (nm ${w.nm === "" ? '""' : w.nm})` : "";
  const aliasPart = w.alias ? `\n          (alias (nm ${w.alias}))` : "";
  return `      (${tag} ${cName === "" ? '""' : cName}
        (wire
          (id ${w.id})${nmPart} (tlast ${w.id + 5000}) (orig 0)
          (start ${w.x1} ${w.y1} 1)
          (end ${w.x2} ${w.y2} 1)
          (ls 0) (lw 0) (al 1)${aliasPart}
        )
      )`;
}

function writeHqsch(
  dir: string,
  name: string,
  opts: {
    parts: TestPart[];
    wires: TestWire[];
    extras?: string[];
    pageName?: string;
    schName?: string;
    extraPages?: string[];
    singlePinNets?: number;
  }
): string {
  const schName = opts.schName ?? "SCHEMATIC1";
  const pageName = opts.pageName ?? "PAGE1";
  const body = [
    ...opts.parts.map(formatPart),
    ...opts.wires.map(formatWire),
    ...(opts.extras ?? []),
  ].join("\n");
  const single =
    opts.singlePinNets !== undefined ? `\n  (singlepinnets ${opts.singlePinNets})` : "";
  const text = `(hqsch (version 4) (encoding utf-8)
  (dtype "") (pwd "") (obj SCHEMATIC) (root ${schName})${single}
  (ftable
    (f 0 (cs 0) (esc 0) (h 8) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))
  )
${buildResCache()}
  (schematic ${schName}
    (maxid 0)
    (page ${pageName}
      (tbvis 0) (bdvis 1) (gridvis 1)
${body}
    )
${(opts.extraPages ?? []).join("\n")}
  )
)
`;
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, text, "utf8");
  return filePath;
}

function listAllWires(filePath: string, pageName = "PAGE1") {
  const root = parseSexpr(fs.readFileSync(filePath, "utf8"));
  assert.ok(isList(root));
  const sch = children(root, "schematic")[0];
  const page = children(sch, "page").find((p) => listName(p) === pageName);
  assert.ok(page);
  const out: {
    id: number;
    nm: string;
    parentNet: string;
    start: { x: number; y: number };
    end: { x: number; y: number };
  }[] = [];
  const visit = (container: typeof page, inherited: string) => {
    const mine = listName(container) || inherited;
    for (const w of children(container, "wire")) {
      const s = pointChild(w, "start");
      const e = pointChild(w, "end");
      assert.ok(s && e);
      out.push({
        id: numChild(w, "id", 0),
        nm: atomChild(w, "nm") ?? "",
        parentNet: mine,
        start: s,
        end: e,
      });
    }
    for (const nested of children(container, "net")) visit(nested, mine);
  };
  for (const net of children(page, "net")) visit(net, "");
  return out;
}

function assertNoLeftoverTmp(dir: string) {
  const entries = fs.readdirSync(dir);
  const tmps = entries.filter((e) => e.includes(".tmp"));
  assert.deepEqual(tmps, [], `expected no leftover tmp files, found: ${tmps.join(", ")}`);
}

function makeNetlist(
  nets: { name: string; nodes: [string, string][] }[],
  comps: string[]
): HqpcbNetlist {
  return {
    producer: "test",
    version: "V1.0",
    authors: "",
    createDate: "",
    createTime: "",
    createSource: "test.HQSch",
    packages: [],
    components: comps.map((name) => ({ name, package: "R_TEST", instance: "/_" + name })),
    nets: nets.map((n) => ({
      name: n.name,
      nodes: n.nodes.map(([comp, pinnum]) => ({ comp, pinnum })),
    })),
  };
}

describe("compareConnectivity", () => {
  it("ignores only repo auto-generated net renumbering and treats $VCC / N12345 as explicit", () => {
    assert.equal(isAutoNetName(""), true);
    assert.equal(isAutoNetName("N0000002"), true);
    assert.equal(isAutoNetName("N1000001"), true);
    assert.equal(isAutoNetName("NC_1_N1000001"), true);
    assert.equal(isAutoNetName("$VCC"), false);
    assert.equal(isAutoNetName("$GND"), false);
    assert.equal(isAutoNetName("N12345"), false);
    assert.equal(isAutoNetName("N123456"), false);
    assert.equal(isAutoNetName("N000001"), false);

    const before = makeNetlist(
      [
        { name: "N0000002", nodes: [["R1", "2"], ["R2", "1"]] },
        { name: "N1000001", nodes: [["R1", "1"]] },
        { name: "N1000002", nodes: [["R2", "2"], ["R3", "1"]] },
        { name: "NC_1_N1000003", nodes: [["R3", "2"]] },
        { name: "$VCC", nodes: [["R4", "1"]] },
        { name: "N12345", nodes: [["R4", "2"]] },
      ],
      ["R1", "R2", "R3", "R4"]
    );
    const after = makeNetlist(
      [
        { name: "N1000088", nodes: [["R1", "2"], ["R2", "1"]] },
        { name: "N1000077", nodes: [["R1", "1"]] },
        { name: "N0000005", nodes: [["R2", "2"], ["R3", "1"]] },
        { name: "NC_2_N1000999", nodes: [["R3", "2"]] },
        { name: "$VCC", nodes: [["R4", "1"]] },
        { name: "N12345", nodes: [["R4", "2"]] },
      ],
      ["R1", "R2", "R3", "R4"]
    );
    const res = compareConnectivity(before, after);
    assert.equal(res.ok, true);
    assert.equal(res.truncated, false);
    assert.deepEqual(res.disconnected, []);
    assert.deepEqual(res.shorted, []);
    assert.deepEqual(res.renamed, []);
    assert.deepEqual(res.multiNetConflicts, []);
    assert.deepEqual(res.missingPins, []);
    assert.deepEqual(res.addedPins, []);

    // 显式 $VCC 或 N12345 被改名或被自动网名替换都必须失败。
    const renamedDollar = makeNetlist(
      [
        { name: "$GND", nodes: [["R4", "1"]] },
        { name: "N12345", nodes: [["R4", "2"]] },
      ],
      ["R4"]
    );
    const baseExplicit = makeNetlist(
      [
        { name: "$VCC", nodes: [["R4", "1"]] },
        { name: "N12345", nodes: [["R4", "2"]] },
      ],
      ["R4"]
    );
    const resDollar = compareConnectivity(baseExplicit, renamedDollar);
    assert.equal(resDollar.ok, false);
    assert.equal(resDollar.counts.renamedPins, 1);

    const renamedToAuto = makeNetlist(
      [
        { name: "N1000001", nodes: [["R4", "1"]] },
        { name: "N1000002", nodes: [["R4", "2"]] },
      ],
      ["R4"]
    );
    const resAutoReplace = compareConnectivity(baseExplicit, renamedToAuto);
    assert.equal(resAutoReplace.ok, false);
    assert.equal(resAutoReplace.counts.renamedPins, 2);
  });

  it("detects disconnect, short, explicit rename, and missing component", () => {
    const before = makeNetlist(
      [
        { name: "SIG_A", nodes: [["R1", "2"], ["R2", "1"]] },
        { name: "SIG_B", nodes: [["R3", "1"], ["R4", "1"]] },
      ],
      ["R1", "R2", "R3", "R4", "R5"]
    );

    const disconnectedAfter = makeNetlist(
      [
        { name: "SIG_A", nodes: [["R1", "2"]] },
        { name: "N1000009", nodes: [["R2", "1"]] },
        { name: "SIG_B", nodes: [["R3", "1"], ["R4", "1"]] },
      ],
      ["R1", "R2", "R3", "R4", "R5"]
    );
    const discRes = compareConnectivity(before, disconnectedAfter);
    assert.equal(discRes.ok, false);
    assert.equal(discRes.counts.disconnectedNets, 1);
    assert.equal(discRes.disconnected[0].fragments.length, 2);
    assert.equal(discRes.counts.renamedPins, 1); // R2.1 lost explicit SIG_A

    const shortedAfter = makeNetlist(
      [{ name: "SIG_A", nodes: [["R1", "2"], ["R2", "1"], ["R3", "1"], ["R4", "1"]] }],
      ["R1", "R2", "R3", "R4", "R5"]
    );
    const shortRes = compareConnectivity(before, shortedAfter);
    assert.equal(shortRes.ok, false);
    assert.equal(shortRes.counts.shortedNets, 1);
    assert.equal(shortRes.shorted[0].sources.length, 2);
    assert.equal(shortRes.counts.renamedPins, 2); // R3.1, R4.1 SIG_B -> SIG_A

    const renamedAfter = makeNetlist(
      [
        { name: "SIG_A_NEW", nodes: [["R1", "2"], ["R2", "1"]] },
        { name: "SIG_B", nodes: [["R3", "1"], ["R4", "1"]] },
      ],
      ["R1", "R2", "R3", "R4"]
    );
    const renRes = compareConnectivity(before, renamedAfter);
    assert.equal(renRes.ok, false);
    assert.equal(renRes.counts.renamedPins, 2);
    assert.deepEqual(renRes.missingComponents, ["R5"]);
  });

  it("detects multi-net conflicts and duplicate net names even for auto nets", () => {
    const before = makeNetlist(
      [
        { name: "N1000001", nodes: [["R1", "1"], ["R2", "1"]] },
        { name: "N1000002", nodes: [["R3", "1"]] },
      ],
      ["R1", "R2", "R3"]
    );
    // 同网引脚集合重复出现在两个自动网中，绝不能误报 ok。
    const dupPinAuto = makeNetlist(
      [
        { name: "N1000001", nodes: [["R1", "1"], ["R2", "1"]] },
        { name: "N1000003", nodes: [["R1", "1"], ["R2", "1"]] },
        { name: "N1000002", nodes: [["R3", "1"]] },
      ],
      ["R1", "R2", "R3"]
    );
    const res1 = compareConnectivity(before, dupPinAuto);
    assert.equal(res1.ok, false);
    assert.equal(res1.counts.multiNetConflicts, 2);

    // 孤立引脚同时出现在两个自动网中。
    const dupIso = makeNetlist(
      [
        { name: "N1000001", nodes: [["R1", "1"], ["R2", "1"]] },
        { name: "N1000002", nodes: [["R3", "1"]] },
        { name: "N1000009", nodes: [["R3", "1"]] },
      ],
      ["R1", "R2", "R3"]
    );
    const res2 = compareConnectivity(before, dupIso);
    assert.equal(res2.ok, false);
    assert.equal(res2.counts.multiNetConflicts, 1);

    // 同名网络条目重复出现。
    const dupName = makeNetlist(
      [
        { name: "SIG_A", nodes: [["R1", "1"]] },
        { name: "SIG_A", nodes: [["R2", "1"]] },
      ],
      ["R1", "R2"]
    );
    const res3 = compareConnectivity(dupName, dupName);
    assert.equal(res3.ok, false);
    assert.equal(res3.counts.duplicateNetNames, 2);
  });

  it("detects pin-set additions, deletions, and package pin changes", () => {
    const before = makeNetlist(
      [
        { name: "N1000001", nodes: [["R1", "2"], ["R2", "1"]] },
        { name: "N1000002", nodes: [["R3", "1"]] },
      ],
      ["R1", "R2", "R3"]
    );
    // 孤立自动网引脚被删掉。
    const droppedIso = makeNetlist(
      [{ name: "N1000001", nodes: [["R1", "2"], ["R2", "1"]] }],
      ["R1", "R2", "R3"]
    );
    const rDrop = compareConnectivity(before, droppedIso);
    assert.equal(rDrop.ok, false);
    assert.deepEqual(rDrop.missingPins, ["R3.1"]);

    // 新增一个孤立自动网引脚。
    const addedIso = makeNetlist(
      [
        { name: "N1000001", nodes: [["R1", "2"], ["R2", "1"]] },
        { name: "N1000002", nodes: [["R3", "1"]] },
        { name: "N1000003", nodes: [["R3", "2"]] },
      ],
      ["R1", "R2", "R3"]
    );
    const rAdd = compareConnectivity(before, addedIso);
    assert.equal(rAdd.ok, false);
    assert.deepEqual(rAdd.addedPins, ["R3.2"]);

    // 此前未入网的引脚被并入现有自动网（shorted + addedPins）。
    const mergedNewPin = makeNetlist(
      [
        { name: "N1000001", nodes: [["R1", "2"], ["R2", "1"], ["R3", "2"]] },
        { name: "N1000002", nodes: [["R3", "1"]] },
      ],
      ["R1", "R2", "R3"]
    );
    const rMergeNew = compareConnectivity(before, mergedNewPin);
    assert.equal(rMergeNew.ok, false);
    assert.equal(rMergeNew.counts.addedPins, 1);
    assert.equal(rMergeNew.counts.shortedNets, 1);

    // 封装引脚定义增删（即使该引脚未出现在 nets 中）。
    const pkgBefore: HqpcbNetlist = {
      ...makeNetlist([], ["R1"]),
      packages: [
        {
          name: "R_TEST",
          footprint: "0603",
          mpn: "",
          value: "10k",
          manufacturer: "",
          pins: [
            { name: "1", number: "1" },
            { name: "2", number: "2" },
          ],
        },
      ],
    };
    const pkgAfter: HqpcbNetlist = {
      ...pkgBefore,
      packages: [
        {
          ...pkgBefore.packages[0],
          pins: [{ name: "1", number: "1" }],
        },
      ],
    };
    const rPkg = compareConnectivity(pkgBefore, pkgAfter);
    assert.equal(rPkg.ok, false);
    assert.equal(rPkg.counts.packagePinChanges, 1);
  });

  it("handles 10k-pin power nets in O(n) memory and caps detail output", () => {
    const N = 10_000;
    const gndNodes: [string, string][] = [];
    const vccNodes: [string, string][] = [];
    const comps: string[] = [];
    for (let i = 0; i < N; i++) {
      const ref = "C" + i;
      comps.push(ref);
      gndNodes.push([ref, "2"]);
      vccNodes.push([ref, "1"]);
    }
    const before = makeNetlist(
      [
        { name: "GND", nodes: gndNodes },
        { name: "VCC", nodes: vccNodes },
        { name: "N1000001", nodes: [["U1", "1"], ["U2", "1"]] },
      ],
      [...comps, "U1", "U2"]
    );
    const afterOk = makeNetlist(
      [
        { name: "GND", nodes: gndNodes },
        { name: "VCC", nodes: vccNodes },
        { name: "N1000099", nodes: [["U1", "1"], ["U2", "1"]] },
      ],
      [...comps, "U1", "U2"]
    );
    const resOk = compareConnectivity(before, afterOk);
    assert.equal(resOk.ok, true);
    assert.equal(resOk.checkedPinCount, N * 2 + 2);

    // 10k 电源网与地网短接：输出明细必须被限长，同时精确计数不丢。
    const afterShort = makeNetlist(
      [
        { name: "GND", nodes: [...gndNodes, ...vccNodes] },
        { name: "N1000099", nodes: [["U1", "1"], ["U2", "1"]] },
      ],
      [...comps, "U1", "U2"]
    );
    const resShort = compareConnectivity(before, afterShort, {
      maxDetails: 5,
      maxSamplePins: 3,
    });
    assert.equal(resShort.ok, false);
    assert.equal(resShort.truncated, true);
    assert.equal(resShort.counts.shortedNets, 1);
    assert.equal(resShort.shorted[0].sources.length, 2);
    assert.equal(resShort.shorted[0].sources[0].samplePins.length, 3);
    assert.equal(resShort.counts.renamedPins, N);
    assert.equal(resShort.renamed.length, 5);
    assert.ok(resShort.summary.length <= 5);

    // 10k 地网碎成 200 个分片：fragments 自身也必须被 maxDetails 限长。
    const fragNets: { name: string; nodes: [string, string][] }[] = [];
    for (let g = 0; g < 200; g++) {
      fragNets.push({
        name: "N" + String(1001000 + g),
        nodes: gndNodes.slice(g * 50, (g + 1) * 50),
      });
    }
    const afterSplit = makeNetlist(
      [
        ...fragNets,
        { name: "VCC", nodes: vccNodes },
        { name: "N1000001", nodes: [["U1", "1"], ["U2", "1"]] },
      ],
      [...comps, "U1", "U2"]
    );
    const resSplit = compareConnectivity(before, afterSplit, {
      maxDetails: 5,
      maxSamplePins: 3,
    });
    assert.equal(resSplit.ok, false);
    assert.equal(resSplit.truncated, true);
    assert.equal(resSplit.counts.disconnectedNets, 1);
    assert.equal(resSplit.disconnected[0].fragments.length, 5);
    assert.equal(resSplit.disconnected[0].truncatedFragments, true);

    // maxDetails=0 时明细为空数组，计数与 ok 仍精确。
    const resZero = compareConnectivity(before, afterShort, { maxDetails: 0 });
    assert.equal(resZero.ok, false);
    assert.equal(resZero.truncated, true);
    assert.equal(resZero.counts.shortedNets, 1);
    assert.equal(resZero.counts.renamedPins, N);
    assert.deepEqual(resZero.shorted, []);
    assert.deepEqual(resZero.renamed, []);
    assert.deepEqual(resZero.summary, []);
  });

  it("detects disconnect even when singlepinnets drops isolated pins", () => {
    const before = makeNetlist(
      [{ name: "N1000001", nodes: [["R1", "2"], ["R2", "1"]] }],
      ["R1", "R2"]
    );
    const after = makeNetlist([], ["R1", "R2"]);
    const res = compareConnectivity(before, after);
    assert.equal(res.ok, false);
    assert.equal(res.counts.disconnectedNets, 1);
    assert.equal(res.counts.missingPins, 2);
  });
});

describe("moveSchPartConnected", () => {
  it("stretches horizontal wire between two resistors along axis (dx/dy)", () => {
    const dir = makeCaseDir("two-res-axial");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 }, // pin1(80,0), pin2(120,0)
        { ref: "R2", id: 102, x: 220, y: 0 }, // pin1(200,0), pin2(240,0)
      ],
      wires: [
        { id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "SIG_MID" },
        { id: 502, x1: 240, y1: 0, x2: 300, y2: 0, nm: "OUT_NET" },
      ],
    });
    const before = buildHqpcbNetlist(file);
    const res = moveSchPartConnected(file, { ref: "R1", page: "PAGE1", dx: 20, dy: 0 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.parts[0].ref, "R1");
    assert.equal(res.parts[0].x, 120);
    assert.equal(res.parts[0].y, 0);
    assert.equal(res.insertedWires.length, 0);
    assert.equal(res.adjustedWires.length, 1);
    assert.equal(res.adjustedWires[0].mode, "endpoint");

    const wires = listAllWires(file);
    const w501 = wires.find((w) => w.id === 501)!;
    const w502 = wires.find((w) => w.id === 502)!;
    assert.deepEqual(w501.start, { x: 140, y: 0 });
    assert.deepEqual(w501.end, { x: 200, y: 0 });
    assert.equal(w501.nm, "SIG_MID");
    // 无关导线保持原样。
    assert.deepEqual(w502.start, { x: 240, y: 0 });
    assert.deepEqual(w502.end, { x: 300, y: 0 });
    assert.equal(w502.nm, "OUT_NET");

    const after = buildHqpcbNetlist(file);
    assert.equal(compareConnectivity(before, after).ok, true);
    assertNoLeftoverTmp(dir);
  });

  it("inserts orthogonal bend on perpendicular and diagonal move (preserving explicit net name)", () => {
    const dir = makeCaseDir("two-res-bend");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 }, // pin2(120,0)
        { ref: "R2", id: 102, x: 220, y: 0 }, // pin1(200,0)
      ],
      wires: [
        { id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "FB_NET" },
      ],
    });

    // 场景坐标 Y 向下：dy=50 对应文件坐标 dy=-50。
    const res1 = moveSchPartConnected(file, { id: 101, page: "PAGE1", dx: 0, dy: 50 });
    assert.equal(res1.verification.ok, true);
    assert.equal(res1.fileDy, -50);
    assert.equal(res1.adjustedWires.length, 1);
    assert.equal(res1.adjustedWires[0].mode, "unchanged");
    assert.equal(res1.insertedWires.length, 1);
    assert.equal(res1.insertedWires[0].net, "FB_NET");

    const wires1 = listAllWires(file);
    assert.equal(wires1.length, 2);
    for (const w of wires1) {
      assert.equal(w.nm, "FB_NET");
      const ortho = w.start.x === w.end.x || w.start.y === w.end.y;
      assert.equal(ortho, true, `wire ${w.id} must be orthogonal`);
    }

    // 绝对坐标 x/y：将 R2 从 (220, 0) 移到 scene (250, -40) -> file (250, 40)。
    const before2 = buildHqpcbNetlist(file);
    const res2 = moveSchPartConnected(file, { ref: "R2", page: "PAGE1", x: 250, y: -40 });
    assert.equal(res2.verification.ok, true);
    assert.equal(res2.parts[0].x, 250);
    assert.equal(res2.parts[0].y, -40);
    assert.equal(res2.fileDx, 30);
    assert.equal(res2.fileDy, 40);
    assert.equal(res2.insertedWires.length, 1);

    const after2 = buildHqpcbNetlist(file);
    assert.equal(compareConnectivity(before2, after2).ok, true);
    const wires2 = listAllWires(file);
    assert.equal(wires2.length, 3);
    for (const w of wires2) {
      assert.equal(w.nm, "FB_NET");
      assert.equal(w.start.x === w.end.x || w.start.y === w.end.y, true);
    }
    assertNoLeftoverTmp(dir);
  });

  it("preserves parent (net NAME ...) when wire has no (nm ...)", () => {
    const dir = makeCaseDir("parent-net-name");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 220, y: 0 },
      ],
      wires: [
        { id: 501, x1: 120, y1: 0, x2: 200, y2: 0, containerNet: "CLK_BUS0" },
      ],
    });
    const res = moveSchPartConnected(file, { ref: "R1", dx: 20, dy: 40 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.insertedWires.length, 1);
    const wires = listAllWires(file);
    assert.equal(wires.length, 2);
    for (const w of wires) {
      assert.equal(w.parentNet, "CLK_BUS0");
      assert.equal(w.nm, "");
    }
    assertNoLeftoverTmp(dir);
  });

  it("uses file portinst hot + at electrical coordinates even when rotated/mirrored", () => {
    const dir = makeCaseDir("rot-portinst-hot");
    // rot=1, mirror=1 情况下显示映射会把引脚翻到别处，但文件内真实电气坐标仍是 at + hot。
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        {
          ref: "R1",
          id: 101,
          x: 100,
          y: 0,
          rot: 1,
          mirror: 1,
          pins: [
            { pos: 1, hx: -20, hy: 0 },
            { pos: 2, hx: 20, hy: 0 },
          ],
        },
        { ref: "R2", id: 102, x: 220, y: 0 },
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "N0000002" }],
    });
    const res = moveSchPartConnected(file, { ref: "R1", dx: 0, dy: 30 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.insertedWires.length, 1);
    const wires = listAllWires(file);
    assert.equal(wires.length, 2);
    const inserted = wires.find((w) => w.id !== 501)!;
    assert.deepEqual(inserted.start, { x: 120, y: 0 });
    assert.deepEqual(inserted.end, { x: 120, y: -30 });
    assertNoLeftoverTmp(dir);
  });

  it("rolls back cleanly when moving a floating pin onto an unrelated pin/wire (bytes unchanged)", () => {
    const dir = makeCaseDir("rollback-collision");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 }, // pin1(80,0) floating, pin2(120,0) wired
        { ref: "R2", id: 102, x: 220, y: 0 }, // pin1(200,0) wired, pin2(240,0) floating
        { ref: "R3", id: 103, x: 60, y: 100 }, // pin1(40,100), pin2(80,100)
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "SIG_1" }],
    });
    const beforeBytes = fs.readFileSync(file);

    // 将 R1 移到文件坐标 (100, 100)（scene y=-100），使 R1.1(80,100) 直接撞上 R3.2(80,100)。
    assert.throws(
      () => moveSchPartConnected(file, { ref: "R1", dx: 0, dy: -100 }),
      /pin|collision|short/i
    );
    assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(file)), 0);
    assertNoLeftoverTmp(dir);
  });

  it("falls back to alternate L-bend when preferred bend collides with another pin", () => {
    const dir = makeCaseDir("fallback-bend");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 }, // pin2(120,0)
        { ref: "R2", id: 102, x: 220, y: 0 }, // pin1(200,0)
        // 阻挡首选折点 (140, 0) -> (140, -50) 上的 (140, -25) 引脚。
        { ref: "R3", id: 103, x: 160, y: -25 }, // pin1(140,-25)
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "SIG_ALT" }],
    });
    const res = moveSchPartConnected(file, { ref: "R1", dx: 20, dy: 50 }); // new R1.2=(140,-50)
    assert.equal(res.verification.ok, true);
    // 备选折点应选 (200, -50)，避开 (140, -25)。
    assert.deepEqual(res.adjustedWires[0].bend, { x: 200, y: -50 });
    assertNoLeftoverTmp(dir);
  });

  it("preserves original file bytes on invalid args, missing part, and ambiguous selector", () => {
    const dir = makeCaseDir("errors-ambiguous");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R1", id: 102, x: 300, y: 0 },
        { ref: "R2", id: 103, x: 200, y: 0 },
      ],
      wires: [],
      extraPages: [
        `    (page PAGE2
      (tbvis 0) (bdvis 1) (gridvis 1)
    )`,
      ],
    });
    const beforeBytes = fs.readFileSync(file);

    assert.throws(
      () => moveSchPartConnected(file, { ref: "R2", x: 100 }),
      /multiple pages/i
    );
    assert.throws(
      () => moveSchPartConnected(file, { ref: "R2", page: "PAGE1", x: 100 }),
      /both x and y/i
    );
    assert.throws(
      () => moveSchPartConnected(file, { ref: "R99", page: "PAGE1", dx: 10, dy: 0 }),
      /not found/i
    );
    assert.throws(
      () => moveSchPartConnected(file, { ref: "R1", page: "PAGE1", dx: 10, dy: 0 }),
      /ambiguous/i
    );
    assert.throws(
      () => moveSchPartConnected(file, { id: 101, ref: "R2", page: "PAGE1", dx: 10, dy: 0 }),
      /ambiguous|conflicting/i
    );
    assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(file)), 0);
    assertNoLeftoverTmp(dir);
  });

  it("safely rejects unsafe near-end branches, mid-wire T-taps, bus, alias, diagonal, and direct pin-to-pin", () => {
    const cases: { label: string; parts: TestPart[]; wires: TestWire[]; extras?: string[] }[] = [
      {
        label: "two-wires-at-moving-pin",
        parts: [
          { ref: "R1", id: 101, x: 100, y: 0 },
          { ref: "R2", id: 102, x: 220, y: 0 },
        ],
        wires: [
          { id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "N1" },
          { id: 502, x1: 120, y1: 0, x2: 120, y2: 60, nm: "N1" },
        ],
      },
      {
        label: "pin-taps-wire-interior",
        parts: [
          { ref: "R1", id: 101, x: 100, y: 0 }, // pin2(120,0)
        ],
        wires: [{ id: 501, x1: 120, y1: -50, x2: 120, y2: 50, nm: "N1" }],
      },
      {
        label: "t-junction-mid-wire",
        parts: [
          { ref: "R1", id: 101, x: 100, y: 0 },
          { ref: "R2", id: 102, x: 220, y: 0 },
        ],
        wires: [
          { id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "N1" },
          { id: 502, x1: 160, y1: 0, x2: 160, y2: 50, nm: "N1" },
        ],
      },
      {
        label: "bus-wire",
        parts: [{ ref: "R1", id: 101, x: 100, y: 0 }],
        wires: [
          { id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "D0", containerTag: "bus" },
        ],
      },
      {
        label: "wire-with-alias",
        parts: [{ ref: "R1", id: 101, x: 100, y: 0 }],
        wires: [
          { id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "N1", alias: "ALIAS_X" },
        ],
      },
      {
        label: "diagonal-wire",
        parts: [{ ref: "R1", id: 101, x: 100, y: 0 }],
        wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 50, nm: "N1" }],
      },
      {
        label: "direct-pin-to-pin",
        parts: [
          { ref: "R1", id: 101, x: 100, y: 0 }, // pin2(120,0)
          { ref: "R2", id: 102, x: 140, y: 0 }, // pin1(120,0)
        ],
        wires: [],
      },
    ];

    for (const c of cases) {
      const dir = makeCaseDir(c.label);
      const file = writeHqsch(dir, "circuit.HQSch", c);
      const beforeBytes = fs.readFileSync(file);
      assert.throws(
        () => moveSchPartConnected(file, { ref: "R1", dx: 20, dy: 30 }),
        (err: unknown) => {
          const status = (err as { status?: number })?.status;
          assert.equal(status, 409, `${c.label} should reject with 409`);
          return true;
        },
        `${c.label} should throw`
      );
      assert.equal(
        Buffer.compare(beforeBytes, fs.readFileSync(file)),
        0,
        `${c.label} must keep file bytes unchanged`
      );
      assertNoLeftoverTmp(dir);
    }
  });

  it("handles two-segment L-bend between resistors and keeps untouched segment intact", () => {
    const dir = makeCaseDir("l-bend-chain");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 }, // pin2(120,0)
        { ref: "R2", id: 102, x: 200, y: 100 }, // pin1(180,100)
      ],
      wires: [
        { id: 501, x1: 120, y1: 0, x2: 180, y2: 0, nm: "SIG_L" },
        { id: 502, x1: 180, y1: 0, x2: 180, y2: 100, nm: "SIG_L" },
      ],
    });
    const res = moveSchPartConnected(file, { ref: "R1", dx: 0, dy: 40 });
    assert.equal(res.verification.ok, true);
    const wires = listAllWires(file);
    assert.equal(wires.length, 3);
    const w502 = wires.find((w) => w.id === 502)!;
    assert.deepEqual(w502.start, { x: 180, y: 0 });
    assert.deepEqual(w502.end, { x: 180, y: 100 });
    assertNoLeftoverTmp(dir);
  });

  it("allows moving a resistor connected to a stationary far-end 3-way branch/junction and rejects overlap or collapse", () => {
    const dir = makeCaseDir("stationary-far-branch");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 }, // pin2(120,0)
        { ref: "R2", id: 102, x: 260, y: 0 }, // pin1(240,0)
        { ref: "R3", id: 103, x: 200, y: 80 }, // pin1(180,80)
      ],
      wires: [
        { id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "BUS_T" },
        { id: 502, x1: 200, y1: 0, x2: 240, y2: 0, nm: "BUS_T" },
        { id: 503, x1: 200, y1: 0, x2: 200, y2: 60, nm: "BUS_T" },
      ],
      extras: [`      (junction (at 200 0 1))`],
    });

    // 沿 X 移动 +10 mil：仅拉伸 w501，远端 B(200,0)、w502、w503 与 junction 原封不动。
    const res1 = moveSchPartConnected(file, { ref: "R1", page: "PAGE1", dx: 10, dy: 0 });
    assert.equal(res1.verification.ok, true);
    assert.equal(res1.insertedWires.length, 0);
    const wires1 = listAllWires(file);
    assert.deepEqual(wires1.find((w) => w.id === 501)!.start, { x: 130, y: 0 });
    assert.deepEqual(wires1.find((w) => w.id === 501)!.end, { x: 200, y: 0 });
    assert.deepEqual(wires1.find((w) => w.id === 502)!.start, { x: 200, y: 0 });
    assert.deepEqual(wires1.find((w) => w.id === 502)!.end, { x: 240, y: 0 });
    assert.deepEqual(wires1.find((w) => w.id === 503)!.start, { x: 200, y: 0 });
    assert.deepEqual(wires1.find((w) => w.id === 503)!.end, { x: 200, y: 60 });
    assert.equal(fs.readFileSync(file, "utf8").includes("(junction (at 200 0 1))"), true);

    // 沿对角移动 (+10, +40)：自动插正交折点，保持远端分叉和 junction 不动。
    const res2 = moveSchPartConnected(file, { ref: "R1", page: "PAGE1", dx: 10, dy: 40 });
    assert.equal(res2.verification.ok, true);
    assert.equal(res2.insertedWires.length, 1);
    assert.equal(fs.readFileSync(file, "utf8").includes("(junction (at 200 0 1))"), true);

    // 尝试越过 B(200,0) 与静止分支 w502 共线重叠：必须安全拒绝且字节不变。
    const beforeOverlap = fs.readFileSync(file);
    assert.throws(
      () => moveSchPartConnected(file, { ref: "R1", page: "PAGE1", dx: 80, dy: -40 }),
      (err: unknown) => {
        assert.equal((err as { status?: number })?.status, 409);
        return true;
      }
    );
    assert.equal(Buffer.compare(beforeOverlap, fs.readFileSync(file)), 0);

    // 静止远端 B 同时带引脚 + 多线（pin/label branch）也应允许安全拉伸并保留 B 不动。
    const dir2 = makeCaseDir("stationary-far-pin-branch");
    const file2 = writeHqsch(dir2, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 }, // pin2(120,0)
        { ref: "R2", id: 102, x: 220, y: 0 }, // pin1(200,0)
        { ref: "R3", id: 103, x: 200, y: 80 },
      ],
      wires: [
        { id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "MIX_B" },
        { id: 502, x1: 200, y1: 0, x2: 200, y2: 60, nm: "MIX_B" },
      ],
    });
    const resMix = moveSchPartConnected(file2, { ref: "R1", page: "PAGE1", dx: 10, dy: 0 });
    assert.equal(resMix.verification.ok, true);
    assert.deepEqual(listAllWires(file2).find((w) => w.id === 501)!.start, { x: 130, y: 0 });
    assert.deepEqual(listAllWires(file2).find((w) => w.id === 502)!.start, { x: 200, y: 0 });
    assertNoLeftoverTmp(dir);
    assertNoLeftoverTmp(dir2);
  });

  it("clones netocc verbatim for new bend wire id on single-occ hierarchical page (preserving instocc refs and quoted net names)", () => {
    const dir = makeCaseDir("netocc-clone-bend");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 220, y: 0 },
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "N0000002" }],
      extras: [
        `      (occ /SUB
        (instocc (refid 1101) (attrs (attr "Part Reference" R10)))
        (netocc (refid 501) (nm "CH1 SIG"))
      )`,
      ],
    });
    const before = buildHqpcbNetlist(file);
    assert.equal(before.nets.some((n) => n.name === "CH1 SIG"), true);

    const res = moveSchPartConnected(file, { ref: "R1", page: "PAGE1", dx: 10, dy: 40 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.insertedWires.length, 1);
    const newId = res.insertedWires[0].id;
    const raw = fs.readFileSync(file, "utf8");
    assert.equal(raw.includes('(netocc (refid 501) (nm "CH1 SIG"))'), true);
    assert.equal(raw.includes(`(netocc (refid ${newId}) (nm "CH1 SIG"))`), true);

    const after = buildHqpcbNetlist(file);
    assert.equal(
      after.nets.some(
        (n) =>
          n.name === "CH1 SIG" &&
          n.nodes.length === 2 &&
          n.nodes.some((nd) => nd.comp === "R10" && nd.pinnum === "2") &&
          n.nodes.some((nd) => nd.comp === "R2" && nd.pinnum === "1")
      ),
      true
    );
    assert.equal(compareConnectivity(before, after).ok, true);
    assertNoLeftoverTmp(dir);
  });

  it("clones inline single-line netocc and multiple pin netocc entries in the same move", () => {
    const dir = makeCaseDir("netocc-clone-multi-pin");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 0, y: 0 },
        { ref: "R3", id: 103, x: 200, y: 0 },
      ],
      wires: [
        { id: 501, x1: 20, y1: 0, x2: 80, y2: 0, nm: "N0000002" },
        { id: 502, x1: 120, y1: 0, x2: 180, y2: 0, nm: "N0000003" },
      ],
      extras: [
        `      (occ /CH1 (netocc (refid 501) (nm CH1_IN)) (netocc (refid 502) (nm CH1_OUT)))`,
      ],
    });
    const res = moveSchPartConnected(file, { ref: "R1", page: "PAGE1", dx: 10, dy: 40 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.insertedWires.length, 2);
    const raw = fs.readFileSync(file, "utf8");
    const inWire = res.insertedWires.find((w) => w.sourceWireId === 501)!;
    const outWire = res.insertedWires.find((w) => w.sourceWireId === 502)!;
    assert.equal(raw.includes(`(netocc (refid ${inWire.id}) (nm CH1_IN))`), true);
    assert.equal(raw.includes(`(netocc (refid ${outWire.id}) (nm CH1_OUT))`), true);
    assertNoLeftoverTmp(dir);
  });

  it("rejects unrecognized netocc structures and multi-occ pages safely (bytes unchanged)", () => {
    const cases: { label: string; extras: string[]; regex: RegExp }[] = [
      {
        label: "netocc-unknown-child",
        extras: [`      (occ /SUB (netocc (refid 501) (nm SIG_X) (extra 99)))`],
        regex: /unrecognized netocc/i,
      },
      {
        label: "netocc-missing-nm",
        extras: [`      (occ /SUB (netocc (refid 501)))`],
        regex: /unrecognized netocc/i,
      },
      {
        label: "netocc-duplicate-in-occ",
        extras: [
          `      (occ /SUB (netocc (refid 501) (nm SIG_A)) (netocc (refid 501) (nm SIG_B)))`,
        ],
        regex: /unrecognized netocc/i,
      },
      {
        label: "netocc-outside-occ",
        extras: [`      (netocc (refid 501) (nm SIG_STRAY))`],
        regex: /unrecognized netocc/i,
      },
      {
        label: "multi-occ-page",
        extras: [
          `      (occ /CH1 (netocc (refid 501) (nm CH1_SIG)))`,
          `      (occ /CH2 (netocc (refid 501) (nm CH2_SIG)))`,
        ],
        regex: /multiple channels|hierarchical occurrences/i,
      },
      {
        label: "multi-occ-no-netocc",
        extras: [`      (occ /CH1)`, `      (occ /CH2)`],
        regex: /multiple channels|hierarchical occurrences/i,
      },
    ];
    for (const c of cases) {
      const dir = makeCaseDir(c.label);
      const file = writeHqsch(dir, "circuit.HQSch", {
        parts: [
          { ref: "R1", id: 101, x: 100, y: 0 },
          { ref: "R2", id: 102, x: 220, y: 0 },
        ],
        wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "N0000002" }],
        extras: c.extras,
      });
      const beforeBytes = fs.readFileSync(file);
      assert.throws(
        () => moveSchPartConnected(file, { ref: "R1", page: "PAGE1", dx: 0, dy: 40 }),
        (err: unknown) => {
          assert.equal((err as { status?: number })?.status, 409, c.label);
          assert.match(String(err), c.regex, c.label);
          return true;
        }
      );
      assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(file)), 0, c.label);
      assertNoLeftoverTmp(dir);
    }
  });

  it("translates a self-loop wire connected to two pins of the same part", () => {
    const dir = makeCaseDir("self-loop");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [{ ref: "R1", id: 101, x: 100, y: 0 }],
      wires: [{ id: 501, x1: 80, y1: 0, x2: 120, y2: 0, nm: "SHORT_SELF" }],
    });
    const res = moveSchPartConnected(file, { ref: "R1", dx: 30, dy: -20 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.adjustedWires[0].mode, "translate");
    assert.equal(res.insertedWires.length, 0);
    const w = listAllWires(file)[0];
    assert.deepEqual(w.start, { x: 110, y: 20 });
    assert.deepEqual(w.end, { x: 150, y: 20 });
    assertNoLeftoverTmp(dir);
  });

  it("preserves net connectivity when moving a resistor with global GND wire at far end", () => {
    const dir = makeCaseDir("global-gnd");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [{ ref: "R1", id: 101, x: 100, y: 0 }],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "N0000002" }],
      extras: [`      (global (at 200 0 1) (nm GND) (attrs (attr Name GND)))`],
    });
    const res = moveSchPartConnected(file, { ref: "R1", dx: 20, dy: 50 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.insertedWires.length, 1);
    assert.equal(buildHqpcbNetlist(file).nets.some((n) => n.name === "GND"), true);
    assertNoLeftoverTmp(dir);
  });

  it("rejects zero-length wire collapse and rolls back cleanly", () => {
    const dir = makeCaseDir("collapse");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 }, // pin2(120,0)
        { ref: "R2", id: 102, x: 220, y: 0 }, // pin1(200,0)
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "SIG_1" }],
    });
    const beforeBytes = fs.readFileSync(file);
    assert.throws(
      () => moveSchPartConnected(file, { ref: "R1", dx: 80, dy: 0 }),
      /zero length/i
    );
    assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(file)), 0);
    assertNoLeftoverTmp(dir);
  });

  it("verifies multi-resistor move preserves auto net connectivity and leaves unrelated parts/wires byte-stable", () => {
    const dir = makeCaseDir("unrelated-preserved");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 220, y: 0 },
        { ref: "R3", id: 103, x: 100, y: 200 },
        { ref: "R4", id: 104, x: 220, y: 200 },
      ],
      wires: [
        { id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "N0000002" },
        { id: 502, x1: 120, y1: 200, x2: 200, y2: 200, nm: "KEEP_NET" },
      ],
    });
    const beforeText = fs.readFileSync(file, "utf8");
    const res = moveSchPartConnected(file, { ref: "R1", dx: 10, dy: 20 });
    assert.equal(res.verification.ok, true);
    const afterText = fs.readFileSync(file, "utf8");
    const r3Block = beforeText.slice(beforeText.indexOf("(part R3"), beforeText.indexOf("(net \"\"\n        (wire\n          (id 501)"));
    assert.equal(afterText.includes(r3Block), true);
    const w502Block = beforeText.slice(beforeText.indexOf("(net \"\"\n        (wire\n          (id 502)"));
    assert.equal(afterText.endsWith(w502Block), true);
    assertNoLeftoverTmp(dir);
  });

  it("rolls back when a real error occurs inside the temp-copy write/verify path (e.g. unwritable directory or invalid wire after move)", () => {
    const dir = makeCaseDir("rollback-io-or-verify");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 220, y: 0 },
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "SIG_IO" }],
    });
    const beforeBytes = fs.readFileSync(file);

    // 传入非法 snap grid 触发错误，原文件字节不变且无临时文件残留。
    assert.throws(
      () => moveSchPartConnected(file, { ref: "R1", dx: 10, dy: 0, snap_to_grid: true, grid: 0 }),
      /grid/i
    );
    assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(file)), 0);
    assertNoLeftoverTmp(dir);

    // 模拟原文件存在但目录只读无法创建临时副本，原文件字节不变。
    const origMode = fs.statSync(dir).mode;
    if (process.getuid && process.getuid() !== 0) {
      fs.chmodSync(dir, 0o555);
      try {
        assert.throws(() => moveSchPartConnected(file, { ref: "R1", dx: 10, dy: 0 }));
      } finally {
        fs.chmodSync(dir, origMode);
      }
      assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(file)), 0);
      assertNoLeftoverTmp(dir);
    }
  });

  it("moves a resistor with both pins wired diagonally without cross-pin collisions", () => {
    const dir = makeCaseDir("both-pins-wired");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 }, // pin1(80,0), pin2(120,0)
        { ref: "R2", id: 102, x: 0, y: 0 }, // pin2(20,0)
        { ref: "R3", id: 103, x: 200, y: 0 }, // pin1(180,0)
      ],
      wires: [
        { id: 501, x1: 20, y1: 0, x2: 80, y2: 0, nm: "IN_NET" },
        { id: 502, x1: 120, y1: 0, x2: 180, y2: 0, nm: "OUT_NET" },
      ],
    });
    const res = moveSchPartConnected(file, { ref: "R1", dx: 10, dy: 40 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.adjustedWires.length, 2);
    assert.equal(res.insertedWires.length, 2);
    const wires = listAllWires(file);
    assert.equal(wires.length, 4);
    for (const w of wires) {
      assert.equal(w.start.x === w.end.x || w.start.y === w.end.y, true);
    }
    assertNoLeftoverTmp(dir);
  });

  it("supports no-op move without altering file bytes", () => {
    const dir = makeCaseDir("noop-move");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 220, y: 0 },
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "SIG_NOOP" }],
    });
    const beforeBytes = fs.readFileSync(file);
    const res = moveSchPartConnected(file, { ref: "R1", dx: 0, dy: 0 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.adjustedWires.length, 0);
    assert.equal(res.insertedWires.length, 0);
    assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(file)), 0);
    assertNoLeftoverTmp(dir);
  });

  it("rejects ambiguous page name across multiple schematics and keeps target page isolated", () => {
    const dir = makeCaseDir("multi-sch-page");
    const file = path.join(dir, "multi.HQSch");
    const text = `(hqsch (version 4) (encoding utf-8)
  (dtype "") (pwd "") (obj SCHEMATIC) (root SCH1)
  (ftable
    (f 0 (cs 0) (esc 0) (h 8) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))
  )
${buildResCache()}
  (schematic SCH1
    (maxid 0)
    (page PAGE1
      (tbvis 0) (bdvis 1) (gridvis 1)
${formatPart({ ref: "R1", id: 101, x: 100, y: 0 })}
${formatPart({ ref: "R2", id: 102, x: 220, y: 0 })}
${formatWire({ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "NET_SCH1" })}
    )
  )
  (schematic SCH2
    (maxid 0)
    (page PAGE1
      (tbvis 0) (bdvis 1) (gridvis 1)
${formatPart({ ref: "R3", id: 101, x: 100, y: 0 })}
${formatPart({ ref: "R4", id: 102, x: 220, y: 0 })}
${formatWire({ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "NET_SCH2" })}
    )
  )
)
`;
    fs.writeFileSync(file, text, "utf8");
    const beforeBytes = fs.readFileSync(file);
    assert.throws(
      () => moveSchPartConnected(file, { ref: "R1", page: "PAGE1", dx: 20, dy: 0 }),
      /ambiguous page/i
    );
    assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(file)), 0);

    const res = moveSchPartConnected(file, {
      schematic: "SCH2",
      page: "PAGE1",
      ref: "R3",
      dx: 20,
      dy: 0,
    });
    assert.equal(res.verification.ok, true);
    const afterText = fs.readFileSync(file, "utf8");
    // SCH1 保持原样未被误改。
    const sch1Before = text.slice(text.indexOf("(schematic SCH1"), text.indexOf("(schematic SCH2"));
    const sch1After = afterText.slice(afterText.indexOf("(schematic SCH1"), afterText.indexOf("(schematic SCH2"));
    assert.equal(sch1After, sch1Before);
    assertNoLeftoverTmp(dir);
  });

  it("rejects moving a schematic that already has a multi-net conflict (bytes unchanged)", () => {
    const dir = makeCaseDir("multi-net-conflict-reject");
    const file = path.join(dir, "conflict.HQSch");
    const text = `(hqsch (version 4) (encoding utf-8)
  (dtype "") (pwd "") (obj SCHEMATIC) (root SCH1)
  (ftable
    (f 0 (cs 0) (esc 0) (h 8) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))
  )
${buildResCache()}
  (schematic SCH1
    (maxid 0)
    (page PAGE1
      (tbvis 0) (bdvis 1) (gridvis 1)
${formatPart({ ref: "R1", id: 101, x: 100, y: 0 })}
${formatPart({ ref: "R2", id: 102, x: 220, y: 0 })}
${formatWire({ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "NET_SCH1" })}
    )
  )
  (schematic SCH2
    (maxid 0)
    (page PAGE1
      (tbvis 0) (bdvis 1) (gridvis 1)
${formatPart({ ref: "R1", id: 201, x: 100, y: 0 })}
${formatPart({ ref: "R2", id: 202, x: 220, y: 0 })}
${formatWire({ id: 601, x1: 120, y1: 0, x2: 200, y2: 0, nm: "NET_SCH2" })}
    )
  )
)
`;
    fs.writeFileSync(file, text, "utf8");
    const beforeBytes = fs.readFileSync(file);
    assert.throws(
      () => moveSchPartConnected(file, { schematic: "SCH2", page: "PAGE1", ref: "R1", dx: 20, dy: 0 }),
      /multi-net conflict/i
    );
    assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(file)), 0);
    assertNoLeftoverTmp(dir);
  });

  it("handles nested (net ...) containers and preserves quoted net names with spaces and CRLF", () => {
    const dir = makeCaseDir("nested-net-crlf");
    const file = path.join(dir, "nested.HQSch");
    const lfText = `(hqsch (version 4) (encoding utf-8)
  (dtype "") (pwd "") (obj SCHEMATIC) (root SCHEMATIC1)
  (ftable
    (f 0 (cs 0) (esc 0) (h 8) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))
  )
${buildResCache()}
  (schematic SCHEMATIC1
    (maxid 0)
    (page PAGE1
      (tbvis 0) (bdvis 1) (gridvis 1)
${formatPart({ ref: "R1", id: 101, x: 100, y: 0 })}
${formatPart({ ref: "R2", id: 102, x: 220, y: 0 })}
      (net OUTER
        (net ""
          (wire
            (id 501) (nm "SIG A") (tlast 5501) (orig 0)
            (start 120 0 1)
            (end 200 0 1)
            (ls 0) (lw 0) (al 1)
          )
        )
      )
    )
  )
)
`;
    fs.writeFileSync(file, lfText.replace(/\n/g, "\r\n"), "utf8");
    const res = moveSchPartConnected(file, { ref: "R1", dx: 10, dy: 30 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.insertedWires.length, 1);
    assert.equal(res.insertedWires[0].net, "SIG A");
    const afterRaw = fs.readFileSync(file, "utf8");
    assert.equal(afterRaw.includes("\r\n"), true);
    assert.equal(afterRaw.replace(/\r\n/g, "").includes("\n"), false);
    const wires = listAllWires(file);
    assert.equal(wires.length, 2);
    for (const w of wires) assert.equal(w.nm, "SIG A");
    assertNoLeftoverTmp(dir);
  });

  it("allows axial move on wire with netocc override when no split is needed", () => {
    const dir = makeCaseDir("netocc-axial");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 220, y: 0 },
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "N0000002" }],
      extras: [`      (occ /SUB (netocc (refid 501) (nm OVERRIDDEN_NET)))`],
    });
    const res = moveSchPartConnected(file, { ref: "R1", dx: 20, dy: 0 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.insertedWires.length, 0);
    assert.equal(buildHqpcbNetlist(file).nets.some((n) => n.name === "OVERRIDDEN_NET"), true);
    assertNoLeftoverTmp(dir);
  });

  it("works end-to-end with createEmptyHqsch, placeSchPart, placeSchWire, and sample HQSchLib", () => {
    const dir = makeCaseDir("e2e-sample-lib");
    const libPath = path.resolve(
      __dirname,
      "../samples/libs/RC0603FR-075K1L.HQSchLib"
    );
    const file = path.join(dir, "e2e.HQSch");
    createEmptyHqsch({ hqsch: file, overwrite: true });

    const r1 = placeSchPart(file, {
      libPath,
      part: "RC0603FR-075K1L",
      ref: "R1",
      x: 100,
      y: 100,
    });
    const r2 = placeSchPart(file, {
      libPath,
      part: "RC0603FR-075K1L",
      ref: "R2",
      x: 300,
      y: 100,
    });
    // 从 listSchPins 查询真实的 2 号脚场景坐标后画线，不硬编码旧偏移 y-20。
    const r1Pins = listSchPins(file, { ref: "R1", number: "2" });
    const r2Pins = listSchPins(file, { ref: "R2", number: "2" });
    assert.equal(r1Pins.length, 1);
    assert.equal(r2Pins.length, 1);
    const r1p2 = r1Pins[0];
    const r2p2 = r2Pins[0];
    assert.notEqual(r1p2.y, r1.y - 20);
    assert.notEqual(r2p2.y, r2.y - 20);
    placeSchWire(file, {
      x1: r1p2.x,
      y1: r1p2.y,
      x2: r2p2.x,
      y2: r2p2.y,
      net: "R_LINK",
    });

    const before = buildHqpcbNetlist(file);
    assert.equal(
      before.nets.some(
        (n) =>
          n.name === "R_LINK" &&
          n.nodes.length === 2 &&
          n.nodes.some((nd) => nd.comp === "R1" && nd.pinnum === "2") &&
          n.nodes.some((nd) => nd.comp === "R2" && nd.pinnum === "2")
      ),
      true
    );

    const moved = moveSchPartConnected(file, { ref: "R1", dx: 40, dy: 60 });
    assert.equal(moved.verification.ok, true);
    assert.equal(moved.insertedWires.length, 1);
    const after = buildHqpcbNetlist(file);
    assert.equal(
      after.nets.some(
        (n) =>
          n.name === "R_LINK" &&
          n.nodes.length === 2 &&
          n.nodes.some((nd) => nd.comp === "R1" && nd.pinnum === "2") &&
          n.nodes.some((nd) => nd.comp === "R2" && nd.pinnum === "2")
      ),
      true
    );
    assert.equal(compareConnectivity(before, after).ok, true);
    assertNoLeftoverTmp(dir);
  });

  it("rejects symlink and non-regular file targets without mutating target bytes", () => {
    const dir = makeCaseDir("symlink-reject");
    const realFile = writeHqsch(dir, "real.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 220, y: 0 },
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "SIG_SYM" }],
    });
    const realBytes = fs.readFileSync(realFile);

    const linkPath = path.join(dir, "link.HQSch");
    fs.symlinkSync(realFile, linkPath);
    assert.throws(
      () => moveSchPartConnected(linkPath, { ref: "R1", dx: 20, dy: 0 }),
      (err: unknown) => {
        assert.equal((err as { status?: number })?.status, 409);
        assert.match(String(err), /symlink/i);
        return true;
      }
    );
    assert.equal(Buffer.compare(realBytes, fs.readFileSync(realFile)), 0);

    const danglingLink = path.join(dir, "dangling.HQSch");
    fs.symlinkSync(path.join(dir, "nonexistent.HQSch"), danglingLink);
    assert.throws(
      () => moveSchPartConnected(danglingLink, { ref: "R1", dx: 20, dy: 0 }),
      (err: unknown) => {
        assert.equal((err as { status?: number })?.status, 409);
        assert.match(String(err), /symlink/i);
        return true;
      }
    );

    assert.throws(
      () => moveSchPartConnected(dir, { ref: "R1", dx: 20, dy: 0 }),
      (err: unknown) => {
        assert.equal((err as { status?: number })?.status, 400);
        assert.match(String(err), /regular file/i);
        return true;
      }
    );
    assertNoLeftoverTmp(dir);
  });

  it("rejects commit if file is externally modified or replaced before rename", () => {
    const dir = makeCaseDir("external-modify-reject");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 220, y: 0 },
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "SIG_RACE" }],
    });
    const origText = fs.readFileSync(file, "utf8");
    const externalText = origText + "; external edit\n";

    // 模拟在临时副本写入后、原子 rename 前，外部修改了原文件。
    const origWriteFileSync = fs.writeFileSync;
    let mutated = false;
    fs.writeFileSync = ((target: fs.PathOrFileDescriptor, data: unknown, options?: unknown) => {
      const res = origWriteFileSync(target, data as string | NodeJS.ArrayBufferView, options as fs.WriteFileOptions);
      if (!mutated && typeof target === "string" && target.includes(".drag-")) {
        mutated = true;
        origWriteFileSync(file, externalText, "utf8");
      }
      return res;
    }) as typeof fs.writeFileSync;
    try {
      assert.throws(
        () => moveSchPartConnected(file, { ref: "R1", dx: 20, dy: 30 }),
        (err: unknown) => {
          assert.equal((err as { status?: number })?.status, 409);
          assert.match(String(err), /modified externally/i);
          return true;
        }
      );
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    assert.equal(mutated, true);
    // 外部修改必须完整保留，不得被旧副本覆盖。
    assert.equal(fs.readFileSync(file, "utf8"), externalText);
    assertNoLeftoverTmp(dir);

    // 模拟内容相同但被外部原子替换了 inode。
    const file2 = writeHqsch(dir, "replaced.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 220, y: 0 },
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "SIG_INO" }],
    });
    const file2Bytes = fs.readFileSync(file2);
    let replaced = false;
    fs.writeFileSync = ((target: fs.PathOrFileDescriptor, data: unknown, options?: unknown) => {
      const res = origWriteFileSync(target, data as string | NodeJS.ArrayBufferView, options as fs.WriteFileOptions);
      if (!replaced && typeof target === "string" && target.includes(".drag-")) {
        replaced = true;
        const swap = path.join(dir, "external-swap.HQSch");
        origWriteFileSync(swap, file2Bytes);
        fs.renameSync(swap, file2);
      }
      return res;
    }) as typeof fs.writeFileSync;
    try {
      assert.throws(
        () => moveSchPartConnected(file2, { ref: "R1", dx: 20, dy: 30 }),
        (err: unknown) => {
          assert.equal((err as { status?: number })?.status, 409);
          assert.match(String(err), /modified externally/i);
          return true;
        }
      );
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    assert.equal(replaced, true);
    assert.equal(Buffer.compare(file2Bytes, fs.readFileSync(file2)), 0);
    assertNoLeftoverTmp(dir);
  });

  it("rejects cross-page ambiguous target, shared duplicate id, conflicting schematic/sch, and missing id", () => {
    const dir = makeCaseDir("extra-ambiguity");
    const crossPage = writeHqsch(dir, "cross.HQSch", {
      parts: [{ ref: "R1", id: 101, x: 100, y: 0 }],
      wires: [],
      extraPages: [
        `    (page PAGE2
      (tbvis 0) (bdvis 1) (gridvis 1)
${formatPart({ ref: "R1", id: 201, x: 100, y: 0 })}
    )`,
      ],
    });
    const crossBytes = fs.readFileSync(crossPage);
    assert.throws(
      () => moveSchPartConnected(crossPage, { ref: "R1", dx: 10, dy: 0 }),
      /multiple pages/i
    );
    assert.throws(
      () =>
        moveSchPartConnected(crossPage, {
          schematic: "SCHEMATIC1",
          sch: "OTHER",
          page: "PAGE1",
          ref: "R1",
          dx: 10,
          dy: 0,
        }),
      /conflicting schematic/i
    );
    assert.equal(Buffer.compare(crossBytes, fs.readFileSync(crossPage)), 0);

    const dupId = writeHqsch(dir, "dupid.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 101, x: 220, y: 0 },
      ],
      wires: [],
    });
    const dupIdBytes = fs.readFileSync(dupId);
    assert.throws(
      () => moveSchPartConnected(dupId, { ref: "R1", page: "PAGE1", dx: 10, dy: 0 }),
      /shared by 2 parts/i
    );
    assert.equal(Buffer.compare(dupIdBytes, fs.readFileSync(dupId)), 0);

    const missingId = path.join(dir, "noid.HQSch");
    fs.writeFileSync(
      missingId,
      `(hqsch (version 4) (encoding utf-8)
  (dtype "") (pwd "") (obj SCHEMATIC) (root SCHEMATIC1)
${buildResCache()}
  (schematic SCHEMATIC1
    (maxid 0)
    (page PAGE1
      (part R1 (at 100 0 1) (pkg R_TEST) (ref R1))
    )
  )
)
`,
      "utf8"
    );
    const missingIdBytes = fs.readFileSync(missingId);
    assert.throws(
      () => moveSchPartConnected(missingId, { ref: "R1", page: "PAGE1", dx: 10, dy: 0 }),
      /missing \(id\)/i
    );
    assert.equal(Buffer.compare(missingIdBytes, fs.readFileSync(missingId)), 0);
    assertNoLeftoverTmp(dir);
  });

  it("preserves explicit $VCC and N12345 wire net names across orthogonal bend move", () => {
    const dir = makeCaseDir("explicit-dollar-n12345");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 }, // pin1(80,0), pin2(120,0)
        { ref: "R2", id: 102, x: 0, y: 0 }, // pin2(20,0)
        { ref: "R3", id: 103, x: 200, y: 0 }, // pin1(180,0)
      ],
      wires: [
        { id: 501, x1: 20, y1: 0, x2: 80, y2: 0, nm: "$VCC" },
        { id: 502, x1: 120, y1: 0, x2: 180, y2: 0, nm: "N12345" },
      ],
    });
    const res = moveSchPartConnected(file, { ref: "R1", dx: 10, dy: 40 });
    assert.equal(res.verification.ok, true);
    assert.equal(res.insertedWires.length, 2);
    const wires = listAllWires(file);
    assert.equal(wires.filter((w) => w.nm === "$VCC").length, 2);
    assert.equal(wires.filter((w) => w.nm === "N12345").length, 2);
    assertNoLeftoverTmp(dir);
  });

  it("rolls back and removes temp copy when atomic renameSync fails after move and verify", () => {
    const dir = makeCaseDir("rollback-rename-fail");
    const file = writeHqsch(dir, "circuit.HQSch", {
      parts: [
        { ref: "R1", id: 101, x: 100, y: 0 },
        { ref: "R2", id: 102, x: 220, y: 0 },
      ],
      wires: [{ id: 501, x1: 120, y1: 0, x2: 200, y2: 0, nm: "SIG_COMMIT" }],
    });
    const beforeBytes = fs.readFileSync(file);
    const origRenameSync = fs.renameSync;
    let renameCalled = false;
    fs.renameSync = (() => {
      renameCalled = true;
      throw Object.assign(new Error("simulated EIO during atomic rename"), { code: "EIO" });
    }) as typeof fs.renameSync;
    try {
      assert.throws(
        () => moveSchPartConnected(file, { ref: "R1", dx: 20, dy: 40 }),
        /simulated EIO/i
      );
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renameCalled, true);
    assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(file)), 0);
    assertNoLeftoverTmp(dir);
  });
});
