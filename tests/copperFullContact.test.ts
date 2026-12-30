import { before, test } from "node:test";
import assert from "node:assert/strict";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CurveMath } from "../src/geometry/curveMath";
import { parallelGrow } from "../src/service/copper/layerCompute";
import { unpackOffset } from "../src/board/copper/packedOffset";
import { FullContact } from "../src/board/copper/fullContact";
import { CopperNativeRun, higherScanBands } from "../src/board/copper/nativeRun";
import { OrdinaryCopper } from "../src/board/copper/ordinaryCopper";
import { BoxIndex } from "../src/geometry/boxIndex";
import { LocalMaterial } from "../src/geometry/localMaterial";
import { MaterialChanges } from "../src/geometry/materialChanges";
import { checkEngineeringOutput } from "../src/geometry/engineeringOutput";
import type { CopperContact } from "../src/board/copper/planObjects";

before(() => ClipperRuntime.load());
const math = new CurveMath();
const rect = (x: number, y: number, w: number, h: number) => [{
  outer: math.lines([{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]), holes: [],
}];
const base = rect(0, 0, 10000000, 10000000);
function via(id: string, x: number, radius = 200000, clearance = 100000): CopperContact {
  const center = { x, y: 5000000 };
  return { id, net: 1, layer: 0, kind: "via", center,
    body: [{ outer: math.circle(center, radius), holes: [] }], clearance, baseClearance: clearance,
    connection: { pattern: "full", min: 0, max: 0, width: 0, oversize: 0 }, source: {} };
}

test("only a continuous AD bend in a cutout can use the next segment's direct contact", () => {
  const clip = new ClipRegionBool(), cut = rect(1000000, 1000000, 4000000, 8000000);
  const copper = rect(5000000, 1000000, 3000000, 8000000);
  const line = (id: string, x1: number, x2: number): CopperContact => ({
    ...via(id, x1), kind: "track", body: rect(x1 - 50000, 4950000, x2 - x1 + 100000, 100000),
    source: { x1_mm: x1, y1_mm: 5000000, x2_mm: x2, y2_mm: 5000000, width_dbu: 100000, segment_type: 1 },
  });
  const a = line("a", 2000000, 4000000), b = line("b", 4000000, 6000000);
  const run = (...tracks: CopperContact[]) => new FullContact(tracks, base, clip, false, cut);
  const pair = run(a, b);
  // Even a locally blocked segment can rely on its continuous neighbor across an AD cutout.
  assert.deepEqual(pair.rejectCoveredTracks(new Set([a]), () => true), []);
  assert.deepEqual(pair.scan(copper, true), []);
  assert.deepEqual(pair.scan([], true).map(o => o.id), ["a", "b"]);
  assert.deepEqual(new FullContact([a,b], base, clip).scan(copper, true).map(o => o.id), ["a"]);
  for (const peer of [{ ...b, net: 2 }, { ...b, layer: 3 }, line("b", 4000001, 6000000),
      { ...b, source: { ...b.source, width_dbu: 200000 } }]) {
    assert.equal(run(a, peer).scan(copper, true)[0].id, "a");
  }
  assert.equal(run(a, b, line("c", 4000000, 6500000)).scan(copper, true)[0].id, "a");
});

test("frozen keepout offsets respect geometry identity and opening radius", () => {
  const run = new CopperNativeRun();
  const left = rect(1000000, 1000000, 2000000, 2000000), right = rect(6000000, 1000000, 2000000, 2000000);
  for (const copperOut of [left, right, left]) for (const minWidth of [0, 200000, 500000]) {
    const plan = { base, board: [], obstacles: [], tracks: [], minWidth, limits: { copperOut, routeOut: [] } };
    const actual = run.run({ ...plan, frozenLayer: true }).curves;
    assert.deepEqual(actual, new CopperNativeRun().run(plan).curves);
    assert.equal(math.contains(actual, { x: 2000000, y: 2000000 }), copperOut !== left);
  }
});

test("interior via prefilter needs both separation from the restored plane and safe copper in the gap", () => {
  const clip = new ClipRegionBool(), pad = via("one", 1000000), second = via("two", 4000000);
  const full = new FullContact([pad, second], base, clip);
  const near = rect(1250000, 4900000, 100000, 200000);
  const pending = new Set([pad]);
  assert.deepEqual(full.interiorVias(pending, near, near), pending);
  assert.equal(full.interiorVias(pending, near, []), undefined);
  const tangent = rect(1200000, 4900000, 100000, 200000);
  assert.equal(full.interiorVias(pending, tangent, near), undefined);
  const close = [...near, ...rect(4299999, 4900000, 100000, 200000)];
  assert.equal(full.interiorVias(new Set([pad, second]), close, close), undefined);
  assert.deepEqual(full.interiorVias(pending, base, base), new Set());
  assert.equal(full.denied.length, 0);
  assert.equal(full.rounds, 0);
});

test("mixed full contacts defer uncertain tracks and reuse covered tracks before publication", () => {
  const target = via("target", 5000000, 200000, 200000);
  const track: CopperContact = { ...via("track", 8000000), kind: "track",
    body: rect(7900000, 4900000, 400000, 200000),
    source: { x1_mm: 8000000, y1_mm: 5000000, x2_mm: 8200000, y2_mm: 5000000 } };
  const plan = { base, board: [], tracks: [], minWidth: 100000,
    obstacles: [{ curves: rect(4700000, 4700000, 600000, 600000), clearance: 10000 },
      ...Array.from({ length: 2000 }, (_, i) => ({
        curves: rect(200000 + (i % 50) * 50000, 200000 + Math.floor(i / 50) * 50000, 10000, 10000), clearance: 0,
      }))] };
  const reference = new CopperNativeRun().run({ ...plan, contacts: [target, track] });
  const dense = new CopperNativeRun().run({ ...plan, contacts: [target, track,
    ...Array.from({ length: 62 }, (_, i) => via(String(i), 7000000))] });
  assert.equal(reference.report.full_predicate_calls.publications, 2);
  assert.equal(dense.report.full_predicate_calls.publications, 1);
  assert.equal(dense.report.full_contact_rejected, reference.report.full_contact_rejected);
  assert.deepEqual(dense.curves, reference.curves);

  // A fully covered trace used to force a second full publication after the via prefilter.
  const buried: CopperContact = { ...track, id: "buried", center: undefined, body: rect(4900000, 4950000, 200000, 100000),
    source: { x1_mm: 4950000, y1_mm: 5000000, x2_mm: 5050000, y2_mm: 5000000 } };
  const contacts = [target, buried, track];
  const expected = new CopperNativeRun().run({ ...plan, contacts });
  const actual = new CopperNativeRun().run({ ...plan, contacts: [...contacts,
    ...Array.from({ length: 61 }, (_, i) => via(String(i), 7000000))] });
  assert.equal(actual.report.full_predicate_calls.covered_tracks, 1);
  assert.equal(actual.report.full_predicate_calls.publications, 1);
  assert.equal(actual.report.full_contact_rejected, 2);
  assert.equal(actual.report.full_contact_rejected, expected.report.full_contact_rejected);
  assert.ok(actual.report.full_contact_scanned >= 64);
  assert.deepEqual(actual.curves, expected.curves);
});

test("covered track proof uses fresh cuts, keeps holes, and requires the full recovery margin", () => {
  const clip = new ClipRegionBool();
  const trace: CopperContact = { ...via("t", 5000000), kind: "track",
    body: rect(4950000, 4950000, 100000, 100000) };
  const domain = { safe: base, eroded: base, radius: 50000, guard: 6032,
    blockers: [], openedBlockers: [], narrowSource: [], thermalOpenings: [] };
  const field = new OrdinaryCopper(clip, domain);
  assert.equal(field.coveredTrack(trace), false);
  field.append([via("cut", 5000000)]);
  assert.equal(field.coveredTrack(trace), true);
  const frame = clip.run("difference", base, rect(4990000, 4990000, 20000, 20000));
  for (const cuts of [frame, rect(4900000, 4900000, 200000, 200000)]) {
    assert.equal(new OrdinaryCopper(clip, { ...domain, openedBlockers: cuts }).coveredTrack(trace), false);
  }
  for (const extra of [{ narrowSource: base }, { sharpRadius: 50000 }, { radius: 0 }]) {
    assert.equal(new OrdinaryCopper(clip, { ...domain, openedBlockers: base, ...extra }).coveredTrack(trace), false);
  }
});

test("dense internal via prefilter publishes once with the same rejection and copper as a full rebuild", () => {
  const target = via("target", 5000000, 200000, 200000);
  const shared = via("shared", 8000000);
  const plan = { base, board: [], tracks: [], minWidth: 100000,
    obstacles: [{ curves: rect(4700000, 4700000, 600000, 600000), clearance: 10000 },
      ...Array.from({ length: 1500 }, (_, i) => ({
        curves: rect(200000 + (i % 50) * 50000, 200000 + Math.floor(i / 50) * 50000, 10000, 10000), clearance: 0,
      }))] };
  // 相同圆盘按 through 走全量审核，避开仅对 via 启用的内部预筛。
  const expected = new CopperNativeRun().run({ ...plan, contacts: [{ ...target, kind: "through" }, shared] });
  assert.equal(expected.report.full_contact_rejected, 1);
  assert.equal(expected.report.full_predicate_calls.publications, 2);
  const dense = new CopperNativeRun().run({ ...plan,
    contacts: [target, ...Array.from({ length: 511 }, (_, i) => ({ ...shared, id: String(i) }))],
  });
  assert.equal(dense.report.full_predicate_calls.local_via_rejections, 1);
  assert.equal(dense.report.full_predicate_calls.publications, 1);
  assert.equal(dense.report.full_contact_rejected, expected.report.full_contact_rejected);
  assert.equal(dense.report.full_contact_rounds, expected.report.full_contact_rounds);
  assert.deepEqual(dense.curves, expected.curves);
});

test("Full reuses the rectangular clearance but checks each new copper plane", () => {
  const pad = { ...via("rect", 1000000), body: rect(800000, 4800000, 400000, 400000) };
  const full = new FullContact([pad], base, new ClipRegionBool());
  const near = rect(1250000, 4800000, 100000, 400000);
  assert.deepEqual(full.scan(near, "probe"), [pad]);
  assert.deepEqual(full.scan(rect(1500000, 4800000, 100000, 400000), true), []);
  assert.deepEqual(full.scan(near, true), [pad]);
  assert.equal(full.calls.envelope_offset_ms, 1);
  assert.equal(full.calls.envelope_hits, 2);
});

test("switching from track prefilter includes unscanned pads even when the plane is unchanged", () => {
  const clip = new ClipRegionBool(), pad = via("outside", 12000000);
  const full = new FullContact([pad], base, clip);
  assert.deepEqual(full.scan(base, false, true), []);
  assert.deepEqual(full.scan(base), [pad]);
  assert.deepEqual(full.scan(base, true), []);
});

test("parallel high copper expansion matches ordered islands, surviving holes and collapsed holes", async () => {
  const clip = new ClipRegionBool();
  const holes = Array.from({ length: 17 }, (_, i) =>
    math.reverseRing(rect(200000 + 500000 * i, 200000, i % 3 ? 400000 : 80000, 400000)[0].outer));
  const source = [...rect(-3000000, 0, 500000, 500000), { outer: base[0].outer, holes },
    ...rect(850000, 350000, 40000, 40000)];
  for (const [delta, workers] of [[30000, 1], [50000, 3], [250000, 2]]) {
    const result = await parallelGrow(source, 1, delta, workers);
    assert.deepEqual(unpackOffset(result), clip.growRegions(source, delta));
  }
});

test("high copper holes include distant X, touching heights and later consumers without changing the cache", () => {
  const holes = Array.from({ length: 128 }, (_, i) =>
    math.reverseRing(rect(8000000, 1000 + 2000 * i, 500, 500)[0].outer));
  const input = [{ outer: base[0].outer, holes }];
  const early = { minX: 0, maxX: 1000, minY: 500, maxY: 900 };
  const late = { ...early, minY: 15500, maxY: 16000 };
  const shared = higherScanBands(input, new BoxIndex([early, late]), 100);
  assert.deepEqual(shared[0].holes, [holes[0], holes[7]]);
  assert.equal(shared[0].outer, input[0].outer);
  assert.deepEqual(higherScanBands(input, early, 100)[0].holes, [holes[0]]);
  assert.equal(input[0].holes.length, 128);
});

test("scan bands keep entire islands and holes at matching heights without mutating the shared offset", () => {
  const outer = rect(30000000, 0, 1000000, 1000000)[0].outer;
  const holes = [100000, 800000].map(y => math.reverseRing(rect(30100000, y, 10000, 10000)[0].outer));
  const touching = rect(0, 201000, 10000, 10000)[0];
  const source = [{ outer, holes }, touching, ...rect(0, 201001, 10000, 10000)];
  const range = { minX: 0, minY: 100000, maxX: 10000, maxY: 200000 };
  assert.deepEqual(higherScanBands(source, range, 1000), [{ outer, holes: [holes[0]] }, touching]);
  assert.deepEqual(higherScanBands(source, { ...range, minY: 800000, maxY: 900000 }, 0),
    [{ outer, holes: [holes[1]] }]);
  assert.equal(source[0].holes.length, 2);
});

test("a pad gap touching only unsafe copper cannot trigger an early rejection", () => {
  const clip = new ClipRegionBool(), pad = via("disk", 1000000);
  const plane = rect(1250000, 4900000, 200000, 200000);
  const field = new OrdinaryCopper(clip, { safe: base, eroded: base, radius: 100000, guard: 6032,
    blockers: rect(1200000, 4700000, 600000, 600000), openedBlockers: [], thermalOpenings: [], narrowSource: [] });
  const full = new FullContact([pad], base, clip);
  assert.deepEqual(full.scan(plane, false, false, { gapMaterial: o => field.gapMaterial(o, plane) }), []);
  assert.equal(full.rounds, 0);
  // 完整复核不采用预筛回调。
  assert.deepEqual(full.scan(plane, true, false, { gapMaterial: () => [] }), [pad]);
});

test("Full opening keeps a track inside a hole for local review and skips distant islands", () => {
  const clip = new ClipRegionBool();
  const track: CopperContact = { ...via("track", 5000000), kind: "track",
    body: rect(4800000, 4900000, 400000, 200000), source: { x1_mm: 5000000, y1_mm: 5000000 } };
  const cut = rect(4000000, 4000000, 2000000, 2000000);
  const eroded = clip.run("difference", base, cut);
  const full = new FullContact([track], base, clip);
  assert.equal(full.candidates(base, [], true).size, 0);
  assert.ok(full.candidates(base, cut, true).has(track));
  const field = new OrdinaryCopper(clip, { safe: base, eroded: [...eroded, ...rect(20000000, 0, 1000000, 1000000)],
    radius: 100000, guard: 6032, blockers: [], openedBlockers: [], thermalOpenings: [], narrowSource: [] });
  const local = field.trackEnvelope((plane, blockers) => full.candidates(plane, blockers, true));
  assert.deepEqual(local, clip.growRegions(eroded, 100000));
  assert.equal(full.scan(local, true)[0]?.id, track.id);
});

test("external pad prefilter retains a boundary connection and still audits the interior", () => {
  const clip = new ClipRegionBool(), connected = via("crossing", -100000), distant = via("outside", -1000000);
  const inside = via("inside", 5000000);
  const full = new FullContact([connected, distant, inside], base, clip);
  const field = new OrdinaryCopper(clip, { safe: base, eroded: clip.offset(base, -100000),
    radius: 100000, guard: 6032, blockers: [], openedBlockers: [], thermalOpenings: [], narrowSource: [] });
  assert.deepEqual(full.externalPads(), [connected, distant]);
  const envelope = field.externalEnvelope(full.externalPads());
  assert.deepEqual(full.scan(envelope, false, false, { externalOnly: true }), [distant]);
  assert.deepEqual(full.scan(field.publish(), true), []);
  assert.deepEqual(field.publish(), clip.growRegions(clip.offset(base, -100000), 100000));
});

test("Full rechecks a previous interior witness against changed copper and audits independently", () => {
  const clip = new ClipRegionBool(), pad = via("disk", 1000000);
  const full = new FullContact([pad], base, clip);
  const partial = rect(1100000, 4900000, 200000, 200000);
  assert.deepEqual(full.scan(partial), []);
  assert.equal(full.calls.overlap_hits, 1);
  assert.deepEqual(full.scan(partial, true), []);
  assert.equal(full.calls.body_intersection_ms, 1);
  assert.deepEqual(full.scan(rect(1200000, 4900000, 200000, 200000)), [pad]);
});

test("shallow pad overlap is only a provisional witness and tangency still needs a full intersection", () => {
  const clip = new ClipRegionBool(), pad = via("disk", 1000000);
  const full = new FullContact([pad], base, clip);
  const edge = rect(1198000, 4900000, 200000, 200000);
  assert.ok(clip.run("intersection", pad.body, edge).length);
  assert.deepEqual(full.scan(edge), []);
  assert.equal(full.calls.overlap_hits, 1);
  assert.equal(full.calls.body_intersection_ms, undefined);
  assert.deepEqual(full.scan(edge, true), []);
  assert.equal(full.calls.body_intersection_ms, 1);
  assert.deepEqual(full.scan(rect(1200000, 4900000, 200000, 200000)), [pad]);
  assert.equal(full.calls.body_intersection_ms, 2);
});

test("Full excludes a disk corner but checks the tangent and an overlapping edge", () => {
  const clip = new ClipRegionBool();
  for (const [x, y, calls] of [[1190000, 5190000, 0], [1200000, 4900000, 1], [1190000, 4900000, 1]]) {
    const full = new FullContact([via("disk", 1000000)], base, clip);
    const material = rect(x, y, 200000, 200000);
    const rejected = full.scan(material, true);
    assert.equal(full.calls.body_intersection_ms ?? 0, calls);
    assert.equal(rejected.length, clip.run("intersection", via("disk", 1000000).body, material).length ? 0 : 1);
  }
});

test("local intersections keep outer and hole winding separate across windows", () => {
  const clip = new ClipRegionBool(), intersect = clip.localIntersection();
  const ring = math.lines(Array.from({ length: 128 }, (_, i) => ({
    x: Math.round(5000000 + 2000000 * Math.cos(i * Math.PI / 64)),
    y: Math.round(5000000 + 2000000 * Math.sin(i * Math.PI / 64)),
  })));
  for (const x of [2000000, 4000000, 6000000]) {
    const body = rect(x, 4000000, 2000000, 2000000);
    for (const local of [[{ outer: ring, holes: [] }], [{ outer: base[0].outer, holes: [ring] }]]) {
      assert.deepEqual(intersect(body, local), clip.run("intersection", body, local));
    }
  }
});

test("dense output sweep checks late crossings after switching to the spatial tree", () => {
  const rows = Array.from({ length: 600 }, (_, i) => rect(0, i * 100, 10000, 50)[0]);
  assert.doesNotThrow(() => checkEngineeringOutput(rows));
  assert.throws(() => checkEngineeringOutput([...rows, ...rect(5000, 59925, 100, 100)]), /self_intersection/);
});

test("Full skips disjoint bodies but checks partial contact with the center outside", () => {
  const clip = new ClipRegionBool();
  const full = new FullContact([via("pad", 1000000, 200000, 100000)], base, clip);
  assert.deepEqual(full.scan(rect(3000000, 4000000, 1000000, 2000000)), []);
  assert.equal(full.calls.separated, 1);
  assert.equal(full.calls.body_intersection_ms, undefined);
  assert.deepEqual(full.scan(rect(1100000, 4000000, 1000000, 2000000), true), []);
  assert.equal(full.calls.body_intersection_ms, 1);
});

test("layer index preserves per-zone gaps, ordering and dynamic higher copper", () => {
  const runner = new CopperNativeRun();
  const obstacles = Array.from({ length: 70 }, (_, i) => ({
    curves: rect(10200000 + 1000000 * i, 4000000, 100000, 100000), clearance: 10000,
  }));
  const tracks = obstacles.map(o => ({ edge: o.curves[0].outer[0], radius: 30000 }));
  const plan = { base, board: [], obstacles, tracks, minWidth: 0 };
  const second = { ...plan, obstacles: obstacles.map(o => ({ ...o, clearance: 400000 })).reverse() };
  const high = { id: "x", base: rect(2000000, 2000000, 200000, 200000), actual: [], clearance: 0 };
  const run = () => runner.run({ ...second, higherCopper: [high],
    obstacles: [...second.obstacles, { curves: high.base, clearance: 0, priorityId: high.id }] });
  const expected = run();
  runner.indexLayer([plan, second]);
  const indexed = run();
  assert.deepEqual(indexed.curves, expected.curves);
  assert.ok(indexed.report.obstacle_candidates! < indexed.report.obstacle_total!);
});

test("incremental Full skips distant unchanged islands and matches full scans including a removed hole", () => {
  const clip = new ClipRegionBool();
  const objects = [via("near", 1000000), via("far", 8000000)];
  const incremental = new FullContact(objects, base, clip), reference = new FullContact(objects, base, clip);
  const first = [...rect(0, 4000000, 2000000, 2000000), ...rect(7000000, 4000000, 2000000, 2000000)];
  const hole = rect(900000, 4900000, 200000, 200000)[0].outer;
  const second = [{ ...first[0], holes: [hole] }, first[1]];
  for (const material of [first, second, first]) {
    assert.deepEqual(incremental.scan(material).map(x => x.id), reference.scan(material, true).map(x => x.id));
  }
  assert.ok(incremental.scanned < reference.scanned);
  assert.deepEqual(incremental.scan(first, true), []);
  assert.deepEqual(incremental.denied.map(x => x.id), reference.denied.map(x => x.id));
});

test("material changes include deleted hole interiors and recover conservatively after unknown curves", () => {
  const changes = new MaterialChanges(), hole = rect(100, 100, 200, 200)[0].outer;
  const solid = rect(0, 0, 1000, 1000), holed = [{ ...solid[0], holes: [hole] }];
  assert.equal(changes.update(holed), undefined);
  assert.deepEqual(changes.update(solid), [{ minX: 100, minY: 100, maxX: 300, maxY: 300 }]);
  assert.deepEqual(changes.update(solid), []);
  assert.equal(changes.update([{ outer: math.circle({ x: 0, y: 0 }, 100), holes: [] }]), undefined);
  assert.equal(changes.update([]), undefined);
  assert.deepEqual(changes.update([]), []);
});

test("Full accepts interior, closed boundary and positive-area pad-edge overlap", () => {
  const clip = new ClipRegionBool(), current = rect(500000, 0, 9500000, 10000000);
  const interior = via("1", 1000000), boundary = via("2", 500000), partial = via("3", 400000);
  const full = new FullContact([interior, boundary, partial], base, clip);
  assert.deepEqual(full.scan(current).map(item => item.id), []);
  assert.deepEqual(full.scan(current), []);
  assert.equal(full.rounds, 0);
});

test("separated Full inside BASE stays inactive; exact tangent circle envelope is not separated", () => {
  const clip = new ClipRegionBool(), current = rect(1000000, 0, 9000000, 10000000);
  const separated = via("1", 200000), tangent = via("2", 700000);
  const full = new FullContact([separated, tangent], base, clip);
  assert.deepEqual(full.scan(current).map(item => item.id), ["2"]);
});

test("Full qualification uses electrical gap without shaping extras and preserves holes", () => {
  const clip = new ClipRegionBool(), object = via("1", 400000, 100000, 1000000);
  object.baseClearance = 100000;
  const full = new FullContact([object], base, clip);
  assert.deepEqual(full.scan(rect(700000, 0, 9300000, 10000000)), []);
  const hole = clip.run("difference", base, rect(300000, 4900000, 200000, 200000));
  assert.equal(full.state(hole, object.center!), -1);
  assert.equal(full.state(hole, { x: 300000, y: 5000000 }), 0);
});

test("same-net tracks use their entire physical copper and double only the shaping extra", () => {
  const clip = new ClipRegionBool(), track = via("1", 0);
  track.kind = "track";
  track.clearance = 300000; track.baseClearance = 100000;
  track.body = rect(500000, 4000000, 2000000, 100000);
  const full = new FullContact([track], base, clip);
  assert.deepEqual(full.scan(rect(2000000, 0, 8000000, 10000000)), []);
  const added = full.scan(rect(3000000, 0, 7000000, 10000000));
  assert.equal(added[0].clearance, 500000);
  assert.equal(track.clearance, 300000);
});

test("track interior proof avoids intersection but boundary and missed endpoints retain full contact", () => {
  const clip = new ClipRegionBool(), track = via("track", 0);
  track.kind = "track";
  track.body = rect(1000000, 4000000, 8000000, 200000);
  track.source = { x1_mm: 1100000, y1_mm: 4100000, x2_mm: 8900000, y2_mm: 4100000 };
  const inside = new FullContact([track], base, clip);
  assert.deepEqual(inside.scan(base), []);
  assert.equal(inside.calls.track_proof_hits, 1);
  assert.equal(inside.calls.track_intersection_ms ?? 0, 0);
  // 两端都在普通铜外，走线中段仍横穿普通铜，必须执行完整求交并保留。
  const crossing = new FullContact([track], base, clip);
  assert.deepEqual(crossing.scan(rect(4000000, 0, 1000000, 10000000)), []);
  assert.equal(crossing.calls.track_proof_hits ?? 0, 0);
  assert.equal(crossing.calls.track_intersection_ms, 1);
  const tangent = new FullContact([track], base, clip);
  assert.deepEqual(tangent.scan(rect(1000000, 4200000, 8000000, 100000)), [track]);
  assert.equal(tangent.calls.track_intersection_ms, 1);
  const hole = clip.run("difference", base, rect(500000, 3500000, 9000000, 1500000));
  const isolated = new FullContact([track], base, clip);
  assert.deepEqual(isolated.scan(hole), [track]);
  assert.equal(isolated.calls.track_outside, 1);
  assert.equal(isolated.calls.track_intersection_ms ?? 0, 0);
});

test("integer ring orientation survives large translated coordinates and cancellation", () => {
  const clip = new ClipRegionBool();
  for (const region of [rect(1900000000, 1800000000, 10, 2)[0],
    rect(-2000000000, -2000000000, 4000000000, 4000000000)[0]]) {
    const reversed = math.reverseRing(region.outer);
    const polygon = clip.contactPolygon([{ outer: reversed, holes: [] }]);
    assert.deepEqual(polygon[0].outer.map(e => e.a), reversed.map(e => e.a).reverse());
  }
});

test("contact intersections retain enclosing, touching and crossing holes across repeated queries", () => {
  const clip = new ClipRegionBool(), local = new LocalMaterial();
  const holes = Array.from({ length: 9 }, (_, i) => rect(500000 + i * 1000000, 500000, 500000, 500000)[0]);
  const material = clip.run("difference", base, holes);
  for (const body of [
    rect(600000, 600000, 100000, 100000),
    rect(1000000, 600000, 100000, 100000),
    rect(1700000, 600000, 400000, 100000),
    [...rect(600000, 600000, 100000, 100000), ...rect(8300000, 600000, 400000, 100000)],
  ]) {
    const candidate = local.forIntersection(material, body);
    assert.equal(candidate[0].holes.length, body.length);
    assert.deepEqual(clip.run("intersection", body, candidate), clip.run("intersection", body, material));
    assert.equal(material[0].holes.length, 9);
  }
});

test("local material keeps enclosing islands and holes and matches whole material intersection", () => {
  const clip = new ClipRegionBool(), local = new LocalMaterial();
  const holed = clip.run("difference", base, rect(2000000, 2000000, 6000000, 6000000));
  const distant = rect(20000000, 0, 1000000, 1000000), material = [...holed, ...distant];
  for (const body of [rect(3000000, 3000000, 1000000, 1000000),
    rect(1000000, 3000000, 2000000, 1000000), rect(10000000, 0, 1000000, 1000000)]) {
    const nearby = local.near(material, body);
    assert.equal(nearby.includes(distant[0]), false);
    assert.deepEqual(clip.run("intersection", body, nearby), clip.run("intersection", body, material));
  }
  // 同一计算中铜皮版本变化时，按新材料身份重建索引，不能沿用旧的空查询。
  assert.equal(local.near(distant, base).length, 0);
  assert.equal(local.near([...distant, ...base], base).length, 1);
});

test("Full repair cascades from original sources and stops without mutating the plan", () => {
  const contacts = [via("1", -300000, 200000, 400000), via("2", 100000)];
  const plan = { base, board: [], obstacles: [], tracks: [], minWidth: 200000, contacts };
  const original = structuredClone(plan);
  const result = new CopperNativeRun().run(plan);
  assert.equal(result.report.full_contact_rounds, 2);
  assert.equal(result.report.full_contact_rejected, 2);
  assert.equal(math.contains(result.curves, { x: 200000, y: 5000000 }), false);
  assert.equal(math.contains(result.curves, { x: 2000000, y: 5000000 }), true);
  assert.deepEqual(plan, original);
});

test("Full counts distant rejections but skips offsets only outside the complete Y band", () => {
  const disk = (id: string, y: number) => {
    const center = { x: 5000000, y };
    return { ...via(id, center.x), center, body: [{ outer: math.circle(center, 200000), holes: [] }] };
  };
  // 同高度但远离 X 的来源仍保留。靠近上边的圆心和圆盘都在区外，间距外扩后会切入。
  const sameBand = via("left", -8000000), near = disk("near", 10250000);
  const far = [disk("above", 14000000), disk("below", -4000000)];
  for (const minWidth of [0, 200000]) {
    const run = (contacts: CopperContact[]) => new CopperNativeRun().run({
      base, board: [], obstacles: [], tracks: [], minWidth, contacts,
    });
    const reference = run([sameBand, near]);
    const actual = run([far[0], sameBand, near, far[1]]);
    assert.equal(actual.report.full_contact_rejected, 4);
    assert.equal(actual.report.full_predicate_calls.skipped_offset_sources, 2);
    assert.deepEqual(actual.curves, reference.curves);
    assert.equal(math.contains(actual.curves, { x: 5000000, y: 9980000 }), false);
    const unchanged = run(far);
    assert.deepEqual(unchanged.curves, run([]).curves);
    assert.equal(unchanged.report.full_contact_rounds, 1);
    assert.equal(unchanged.report.full_predicate_calls.publications, 1);
    assert.equal(unchanged.report.full_predicate_calls.unchanged_publications, 1);
  }
});

test("a local prefilter with no effective new obstacles still requires its first complete publication", () => {
  const contacts = Array.from({ length: 64 }, (_, i) => {
    const center = { x: 5000000, y: 15000000 + 1000 * i };
    return { ...via(String(i), center.x), center, body: [{ outer: math.circle(center, 200000), holes: [] }] };
  });
  const plan = { base, board: [], obstacles: [], tracks: [], minWidth: 200000 };
  const result = new CopperNativeRun().run({ ...plan, contacts });
  assert.equal(result.report.full_contact_rejected, 64);
  assert.equal(result.report.full_predicate_calls.publications, 1);
  assert.equal(result.report.full_predicate_calls.unchanged_publications, undefined);
  assert.deepEqual(result.curves, new CopperNativeRun().run(plan).curves);
});

test("Full offset prefilter includes the opening radius and every body component", () => {
  const contact = via("multi", 5000000);
  contact.center.y = -4000000;
  contact.body = [...rect(5000000, -4000000, 200000, 200000), ...rect(5000000, 10180000, 200000, 200000)];
  const run = (minWidth: number) => new CopperNativeRun().run({
    base, board: [], obstacles: [], tracks: [], minWidth, contacts: [contact],
  });
  assert.equal(run(0).report.full_predicate_calls.skipped_offset_sources, 1);
  assert.equal(run(200000).report.full_predicate_calls.skipped_offset_sources, 0);
});

test("legacy contacts missing a Full gap do not invent a new clearance contract", () => {
  const object = via("1", -100000);
  delete object.baseClearance;
  assert.deepEqual(new FullContact([object], base, new ClipRegionBool()).scan(base), []);
});


test("noncircular Full uses the whole expanded body rather than its bounding circle", () => {
  const object = via("1", 400000);
  object.kind = "smd";
  object.body = rect(350000, 4000000, 100000, 2000000);
  const full = new FullContact([object], base, new ClipRegionBool());
  assert.deepEqual(full.scan(rect(600000, 0, 9400000, 10000000)), []);
  assert.deepEqual(full.scan(rect(500000, 0, 9500000, 10000000)).map(item => item.id), ["1"]);
});

test("Full qualification excludes thermal bodies before any bridge generation", () => {
  const center = { x: 5000000, y: 5000000 }, body = [{ outer: math.circle(center, 500000), holes: [] }];
  const contact = via("1", center.x);
  const plan = { base, board: [], obstacles: [], tracks: [], minWidth: 0, contacts: [contact],
    thermals: [{ id: "2", center, body, gap: 100000, width: 100000, w: 1000000, h: 1000000,
      angle: 0, pattern: "ortho" as const, min: 0, max: 4 }] };
  // Full 与普通铜完全分离时不伪造拒绝；热桥不能把这个空域说成原点有效。
  const clip = new ClipRegionBool();
  const ordinary = clip.run("difference", base, clip.offset(body, 100000));
  const full = new FullContact([contact], base, clip);
  assert.equal(full.state(ordinary, center), -1);
  assert.deepEqual(full.scan(ordinary), []);
  assert.equal(new CopperNativeRun().run(plan).report.full_contact_rejected, 0);
});
