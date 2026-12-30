import { before } from "node:test";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
before(() => ClipperRuntime.load());
import assert from "node:assert/strict";
import { test } from "node:test";
import { openHqpcbxFile } from "../orm/openHqpcbxProject";
import { CopperFillSvc, type CopperPrepared } from "../src/service/copper/fillService";
import { computeCopperLayers, independentGroups, splitPrefix } from "../src/service/copper/layerParallel";
import { computeCopperLayer, consumerBands } from "../src/service/copper/layerCompute";
import { CurveMath } from "../src/geometry/curveMath";
import { packOffset } from "../src/board/copper/packedOffset";
import { workerSources } from "../src/service/copper/workerSources";

test("layer messages share only matching conductors and retain all per-zone occurrences", () => {
  const edge = { a: { x: 123, y: -100 }, b: { x: 234, y: 100 } };
  const path = { edges: [edge], halfWidth: 10, closed: false, startCap: "round", endCap: "butt" } as const;
  const body = [{ outer: new CurveMath().circle({ x: 0, y: 0 }, 1000), holes: [] }];
  const zone = (id: string) => ({ id, plan: {
    tracks: [structuredClone({ edge, path, radius: 30, electricalRadius: 25 })],
    obstacles: [{ curves: body, clearance: 20, baseClearance: 15 }],
    contacts: [{ id: "pad", net: 3, layer: 1, kind: "smd", body, clearance: 10,
      connection: { pattern: "full" }, source: { name: "A" } }],
  } } as unknown as CopperPrepared);
  const input = Array.from({ length: 6 }, (_, i) => zone(String(i)));
  input[1].plan.contacts!.push({ ...input[1].plan.contacts![0] });
  input[2].plan.tracks[0].path!.endCap = "round";
  input[3].plan.tracks[0].electricalRadius++;
  input[4].plan.tracks[0].path!.edges[0].b.y++;
  input[5].plan.tracks[0].path!.closed = true;
  input[2].plan.obstacles[0].baseClearance++;
  input[3].plan.contacts![0].clearance++;
  const original = structuredClone(input);
  const [a, b, ...others] = structuredClone(workerSources(input)).map(s => s.plan);
  assert.equal(a.tracks[0], b.tracks[0]);
  assert.equal(a.obstacles[0], b.obstacles[0]);
  assert.equal(a.contacts[0], b.contacts[0]);
  assert.notEqual(b.contacts[0], b.contacts[1]);
  assert.notEqual(a.obstacles[0], others[0].obstacles[0]);
  assert.notEqual(a.contacts[0], others[1].contacts[0]);
  for (const plan of others) assert.notEqual(a.tracks[0], plan.tracks[0]);
  assert.deepEqual(input, original);
});

test("frozen Full tracks keep joint width, path, segment identity and per-zone occurrences", () => {
  const edge = { a: { x: -3000, y: -400 }, b: { x: 4000, y: -400 } };
  const body = [{ outer: new CurveMath().circle(edge.a, 1000), holes: [] }];
  const zone = (id: string) => ({ id, plan: { tracks: [], obstacles: [], contacts: [{
    id: "17", net: 2, layer: 0, kind: "track", body, clearance: 200, baseClearance: 150,
    segmentIds: ["17"], connection: { pattern: "full" },
    source: { segment_type: 1n, width_dbu: 1200n, label: "diagnostic" },
    trackPath: { edges: [structuredClone(edge)], halfWidth: 600, startCap: "round", endCap: "butt", closed: false },
  }] } } as unknown as CopperPrepared);
  const input = Array.from({length: 6}, (_, i) => zone(String(i)));
  const contacts = input.map(s => s.plan.contacts![0]);
  contacts[2].source.width_dbu = 1201n;
  contacts[3].segmentIds = ["18"];
  contacts[4].trackPath!.endCap = "round";
  input[5].plan.contacts!.push({ ...contacts[5] });
  const rows = structuredClone(workerSources(input)).map(s => s.plan.contacts);
  assert.equal(rows[0][0], rows[1][0]);
  assert.equal(rows[0][0].source.width_dbu, 1200n);
  assert.equal(rows[0][0].source.segment_type, 1n);
  for (const i of [2, 3, 4]) assert.notEqual(rows[i][0], rows[0][0]);
  assert.notEqual(rows[5][0], rows[5][1]);
  assert.equal(contacts[0].source.label, "diagnostic");
});

test("separated bands can run before a shared lower zone without losing higher ACTUAL copper", async () => {
  const db = openHqpcbxFile("samples/copper_solid_compare.hqpcbx").database!;
  try {
    const id = String(db.prepare("SELECT CAST(id AS TEXT) id FROM copper_pour").get()?.id);
    const sample = new CopperFillSvc().prepare(db, id), math = new CurveMath();
    const layer: CopperPrepared[] = [];
    for (let i = 0; i <= 32; i++) {
      const x = i === 32 ? 0 : i * 1000000 + 200000, y = i === 32 ? 0 : (i % 2) * 3000000 + 200000;
      const w = i === 32 ? 33000000 : 600000, h = i === 32 ? 4000000 : 600000;
      const base = [{ outer: math.lines([{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]), holes: [] }];
      const higher = layer.map(s => ({ id: s.id, base: s.plan.base, clearance: 20000, priorityGeometry: "base" as const }));
      layer.push({ ...sample, id: String(i + 1), plan: { base, board: [], obstacles: [], tracks: [], minWidth: 80000 }, higher });
    }
    const split = splitPrefix(layer)!;
    assert.deepEqual(split.prefix.map(group => group.length), [16, 16]);
    assert.equal(split.tail[0], layer[32]);
    // 同高度但横向分离的前序仍在同一组，外部 ACTUAL 或不同 BASE 身份不解除依赖。
    assert.equal(split.prefix[0][1].higher[0].id, "1");
    assert.equal(splitPrefix(layer.map(s => ({ ...s, higher: s.higher.map(h => ({ ...h, base: [...h.base] })) }))), undefined);
    const expected = await computeCopperLayer(layer, new Map());
    const bands = consumerBands(layer);
    const exchange = { remaining: 8 * 1024 * 1024, data: new Map<string, Map<number, Float64Array>>() };
    const upstream = new Map<string, Float64Array>();
    for (const group of split.prefix) {
      const rows = await computeCopperLayer(group, new Map(), undefined, bands, undefined, undefined, exchange);
      for (const row of rows) upstream.set(row.id, packOffset(row.output.curves, Infinity)!);
    }
    const tail = async (clearance: number) => {
      const low = layer[32];
      const [result] = await computeCopperLayer([{ ...low, higher: low.higher.map(h => ({ ...h, clearance })) }],
        new Map(), undefined, bands, upstream, exchange.data);
      return result.output;
    };
    const reused = await tail(20000);
    assert.ok(reused.report.higher_offset_cache!.transferred! > 0);
    assert.deepEqual(reused.curves, expected[32].output.curves);
    assert.equal((await tail(20001)).report.higher_offset_cache!.transferred, 0);
    const parallel = await computeCopperLayers(layer, new Map());
    for (const { id, output } of expected) assert.deepEqual(parallel.get(id)?.curves, output.curves);
    assert.equal(parallel.get("33")?.curves[0].holes.length, 32);
  } finally { db.close(); }
});

test("only cross-branch joins and their descendants wait for the other branches", () => {
  const db = openHqpcbxFile("samples/copper_solid_compare.hqpcbx").database!;
  try {
    const id = String(db.prepare("SELECT CAST(id AS TEXT) id FROM copper_pour").get()?.id);
    const sample = new CopperFillSvc().prepare(db, id);
    const source = (i: number, deps: number[]) => ({ ...sample, id: String(i),
      plan: { ...sample.plan, thermals: [] },
      higher: deps.map(j => ({ id: String(j), base: sample.plan.base, clearance: 1, priorityGeometry: "base" as const })) });
    const layer = Array.from({ length: 48 }, (_, i) => source(i, i < 3 ? [] : [i - 3]));
    layer.push(source(48, [45, 46, 47]), source(49, [45]), source(50, [48]), source(51, [49]));
    assert.equal(splitPrefix(layer, 1), undefined);
    const split = splitPrefix(layer, 3)!;
    assert.equal(split.prefix.length, 3);
    assert.deepEqual(split.tail.map(s => s.id), ["48", "50"]);
    const branch = split.prefix.find(group => group.some(s => s.id === "45"))!;
    assert.deepEqual(branch.slice(-3).map(s => s.id), ["45", "49", "51"]);
  } finally { db.close(); }
});

test("same-layer work keeps shared and transitive dependencies together, including empty ACTUAL results", async () => {
  const db = openHqpcbxFile("samples/copper_solid_compare.hqpcbx").database!;
  try {
    const id = String(db.prepare("SELECT CAST(id AS TEXT) id FROM copper_pour").get()?.id);
    const svc = new CopperFillSvc(), source = svc.prepare(db, id);
    const make = (id: string, ...deps: string[]) => ({ ...source, id,
      higher: deps.map(high => ({ id: high, base: source.plan.base, clearance: 0, priorityGeometry: "actual" as const })) });
    const a = make("1"), b = make("2"), c = make("3", "1"), d = make("4", "1"), e = make("5", "3", "4");
    a.rules = { ...a.rules, mode: 0 };
    const all = [a, b, c, d, e];
    assert.equal(independentGroups([a, { ...b, sameNet: ["1"] }], 2).length, 1);
    assert.deepEqual(independentGroups(all, 3), [[a, c, d, e], [b]]);
    assert.deepEqual(independentGroups(all, 1), [all]);
    const result = await computeCopperLayers(all, new Map());
    assert.deepEqual([...result.keys()], all.map(s => s.id));
    const done = new Map();
    for (const s of all) {
      const serial = svc.fill(s, done);
      assert.deepEqual(result.get(s.id)?.curves, serial.curves);
      done.set(s.id, serial.curves);
    }
    await assert.rejects(computeCopperLayers([b, c], new Map()), /missing_higher_actual/);
  } finally { db.close(); }
});

test("independent layers match serial results and worker failures reject the batch", async () => {
  const db = openHqpcbxFile("samples/copper_solid_compare.hqpcbx").database!;
  try {
    const id = String(db.prepare("SELECT CAST(id AS TEXT) id FROM copper_pour").get()?.id);
    const service = new CopperFillSvc(), first = service.prepare(db, id);
    const second = structuredClone(first); second.id = String(BigInt(first.id) + 1n); second.layer++;
    const serial = [service.fill(first), service.fill(second)];
    const parallel = await computeCopperLayers([first, second], new Map());
    assert.deepEqual(parallel.get(first.id)?.curves, serial[0].curves);
    assert.deepEqual(parallel.get(second.id)?.curves, serial[1].curves);
    const dependent = structuredClone(first);
    dependent.id = String(BigInt(first.id) + 2n);
    dependent.higher = [{ id: first.id, base: first.plan.base, clearance: 0, priorityGeometry: "base" }];
    const serialDependent = service.fill(dependent, new Map([[first.id, serial[0].curves]]));
    const ordered = await computeCopperLayers([first, dependent, second], new Map());
    assert.deepEqual(ordered.get(dependent.id)?.curves, serialDependent.curves);
    second.plan.minWidth = -1;
    await assert.rejects(computeCopperLayers([first, second], new Map()), /copper.native_min_width/);
  } finally { db.close(); }
});
