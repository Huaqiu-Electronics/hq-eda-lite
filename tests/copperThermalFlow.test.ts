import { before, test } from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CurveMath } from "../src/geometry/curveMath";
import { EngineeringCover } from "../src/geometry/engineeringCover";
import { CopperNativeRun, type CopperPlan } from "../src/board/copper/nativeRun";
import { CopperRouteLimits } from "../src/board/copper/routeLimits";
import { ThermalProof } from "../src/board/copper/thermalProof";
import { ThermalShape } from "../src/board/copper/thermalShape";
import { ThermalGeometry, type CopperThermal } from "../src/board/copper/thermalGeometry";
import { SqliteBoard } from "../src/board/sqliteBoard";
import { CopperBatch } from "../src/service/copper/batch";
import { prepareCopperInput } from "../src/service/copper/input";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { CopperSource } from "../src/service/copper/source";
import { computeCopperLayers } from "../src/service/copper/layerParallel";
import { openHqpcbxText } from "../orm/openHqpcbxProject";

before(() => ClipperRuntime.load());
const math = new CurveMath();
const rect = (x: number, y: number, w: number, h: number) => [{
  outer: math.lines([{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]), holes: [],
}];
function pad(overrides: Partial<CopperThermal> = {}): CopperThermal {
  const center = { x: 2000000, y: 2000000 };
  return { id: "71", center, body: [{ outer: math.circle(center, 500000), holes: [] }],
    w: 1000000, h: 1000000, gap: 200000, width: 100000, angle: 0,
    pattern: "ortho", min: 4, max: 4, ...overrides };
}
function plan(p: CopperThermal = pad()): CopperPlan {
  return { base: rect(0, 0, 4000000, 4000000), board: [], tracks: [], obstacles: [], minWidth: 200000, thermals: [p] };
}

test("thermal window filtering preserves enclosing and crossing obstacles in input order", () => {
  const geometry = new ThermalGeometry(new ClipRegionBool());
  const near = [...rect(0, 0, 4000000, 4000000), ...rect(0, 2000000, 6000000, 100000)];
  const far = Array.from({length: 128}, (_, i) => rect(8000000 + i * 5000, 0, 1000, 1000)[0]);
  assert.deepEqual(geometry.nearWindows([pad()], 200000, [near[0], ...far, near[1]]), near);
});

test("separated windows share a large contour and preserve individual thermal landings", () => {
  const clip = new ClipRegionBool(), geometry = new ThermalGeometry(clip);
  const outer = math.lines(Array.from({ length: 640 }, (_, i) => ({
    x: Math.round(10000000 * Math.cos(i * Math.PI / 320)),
    y: Math.round(10000000 * Math.sin(i * Math.PI / 320)),
  })));
  const material = [{ outer, holes: [] }];
  const pads = [-4000000, 4000000].map(x => {
    const center = { x, y: 0 };
    return pad({ id: String(x), center, body: [{ outer: math.circle(center, 500000), holes: [] }] });
  });
  const counts: Record<string, number> = {};
  const both = geometry.generate(pads, material, material, 200000, undefined, {}, counts);
  const separate = pads.map(p => geometry.generate([p], material, material, 200000));
  assert.equal(counts.window_clips_saved, 2);
  assert.deepEqual(both.report, separate.flatMap(s => s.report));
  assert.equal(counts.additions, both.additions.length);
  assert.deepEqual(both.additions, separate.flatMap(s => s.additions));
  assert.deepEqual(both.curves, clip.run("union", material, both.additions));
  assert.ok(both.roots.length > 0);
  assert.deepEqual(both.roots, separate.flatMap(s => s.roots));
});

test("initial publication reuse requires a Full center strictly inside ordinary copper", () => {
  const run = (x: number) => {
    const center = { x, y: 2000000 };
    return new CopperNativeRun().run({ ...plan(), contacts: [{
      id: "via", layer: 0, net: 1, kind: "via", center, source: {},
      body: [{ outer: math.circle(center, 50000), holes: [] }],
      clearance: 100000, baseClearance: 100000,
      connection: { pattern: "full", min: 0, max: 0, width: 0, oversize: 0 },
    }] });
  };
  const inside = run(500000);
  assert.equal(inside.report.full_predicate_calls?.initial_publication_reused, 1);
  assert.deepEqual(inside.curves, new CopperNativeRun().run(plan()).curves);
  assert.equal(run(2000000).report.full_predicate_calls?.initial_publication_reused, 0);
});

test("thermal body is excluded from ACTUAL while full-width bridges and ordinary copper remain", () => {
  const result = new CopperNativeRun().run(plan());
  assert.equal(math.contains(result.curves, { x: 2000000, y: 2000000 }), false);
  assert.equal(math.contains(result.curves, { x: 2600000, y: 2000000 }), true);
  assert.equal(math.contains(result.curves, { x: 2420000, y: 2420000 }), false);
  assert.equal(result.report.thermal_isolation_before_opening, true);
  assert.equal(result.report.thermal_generation_passes, 1);
});

test("manufacturing opening removes a thin copper cap beside the full thermal isolation", () => {
  const p = pad({ center: { x: 600000, y: 2000000 }, min: 0, max: 0 });
  p.body = [{ outer: math.circle(p.center, 300000), holes: [] }];
  p.w = p.h = 600000;
  const input = { ...plan(p), minWidth: 400000 };
  const result = new CopperNativeRun().run(input);
  // 左侧只剩 0.1mm 铜帽，低于 0.4mm 最小铜宽；事后扣隔离环会错误保留它。
  assert.equal(math.contains(result.curves, { x: 50000, y: 2000000 }), false);
  assert.equal(math.contains(result.curves, { x: 2000000, y: 2000000 }), true);
});

test("higher BASE reserves ordinary copper, but only higher ACTUAL blocks a thermal bridge", () => {
  const input = plan(), base = rect(2510000, 1900000, 180000, 200000);
  input.obstacles.push({ curves: base, clearance: 0, priorityId: "99" });
  input.higherCopper = [{ id: "99", clearance: 0, base, actual: [] }];
  const emptyActual = new CopperNativeRun().run(input);
  assert.equal(emptyActual.report.thermal[0].count, 4);
  assert.equal(math.contains(emptyActual.curves, { x: 2600000, y: 2000000 }), true);
  const blocked = new CopperNativeRun().run({ ...input, higherCopper: [{ ...input.higherCopper[0], actual: base }] });
  assert.equal(blocked.report.thermal[0].count, 0);
  assert.equal(math.contains(blocked.curves, { x: 2600000, y: 2000000 }), false);
});

test("group minimum retracts all bridges; maximum limits selected directions", () => {
  const input = plan();
  input.obstacles.push({ curves: rect(2510000, 1900000, 400000, 200000), clearance: 0 });
  const failed = new CopperNativeRun().run(input);
  assert.deepEqual(failed.report.thermal[0], { source: "71", count: 0, min: 4, max: 4, ok: false });
  assert.equal(math.contains(failed.curves, { x: 2000000, y: 2600000 }), false);
  const limited = new CopperNativeRun().run(plan(pad({ min: 1, max: 1 })));
  assert.equal(limited.report.thermal[0].count, 1);
  assert.equal(math.contains(limited.curves, { x: 2600000, y: 2000000 }), true);
  assert.equal(math.contains(limited.curves, { x: 2000000, y: 2600000 }), false);
});

test("each thermal bridge avoids the same-net isolation of neighboring thermal pads", () => {
  const make = (id: string, y: number): CopperThermal => {
    const center = { x: 2000000, y };
    return {
      id, center, body: rect(center.x - 875000, center.y - 225000, 1750000, 450000),
      shape: { x: center.x, y: center.y, w: 1750000, h: 450000, angle: 0, shape: "rect" },
      w: 1750000, h: 450000, gap: 200000, width: 500000, angle: 0,
      pattern: "ortho", min: 0, max: 4,
    };
  };
  const upper = make("71", 2000000), lower = make("72", 2650000);
  const input = { ...plan(upper), thermals: [upper, lower] };
  const result = new CopperNativeRun().run(input);
  assert.deepEqual(result.report.thermal.map(row => [row.source, row.count]), [["71", 1], ["72", 1]]);
  // 两焊盘净距恰为 0.2 mm；0.5 mm 横桥比 0.45 mm 焊盘每侧宽 0.025 mm，必须被相邻隔离区否决。
  assert.equal(math.contains(result.curves, { x: 2600000, y: 2250000 }), false);
  assert.equal(math.contains(result.curves, { x: 2600000, y: 2400000 }), false);
});

test("final bridge landings root ordinary islands without re-closing after island filtering", () => {
  const input = plan();
  input.base.push(...rect(5000000, 0, 1000000, 1000000));
  input.islandMinArea = 0;
  const result = new CopperNativeRun().run(input);
  assert.equal(result.report.thermal[0].count, 4);
  assert.equal(result.report.islands!.removed, 1);
  assert.equal(result.report.island_filter_passes, 1);
  assert.equal(result.curves.length, 1);
});

test("thermal relevance uses body versus BASE, and zero-gap thermal still isolates its body", () => {
  const clip = new ClipRegionBool(), heat = new ThermalGeometry(clip), p = pad();
  assert.deepEqual(heat.prepare([p], rect(2600000, 1900000, 100000, 200000)), []);
  const zero = pad({ gap: 0 });
  const result = new CopperNativeRun().run(plan(zero));
  assert.equal(math.contains(result.curves, zero.center), false);
  assert.equal(result.report.thermal[0].count, 4);
});

test("related thermal bridges may span BASE gaps but never physical board gaps", () => {
  const input = plan(pad({ min: 1, max: 4 }));
  input.base = [...rect(1400000, 1800000, 300000, 400000), ...rect(2650000, 0, 1350000, 4000000)];
  const connected = new CopperNativeRun().run(input);
  assert.equal(connected.report.thermal[0].count, 1);
  assert.equal(math.contains(connected.curves, { x: 2600000, y: 2000000 }), true);
  const boardGap = new CopperNativeRun().run({ ...input, board: input.base });
  assert.equal(boardGap.report.thermal[0].count, 0);
  assert.equal(math.contains(boardGap.curves, { x: 2600000, y: 2000000 }), false);
});

test("source parameter expansion keeps sharp rotated rectangle corners at each budget", () => {
  const clip = new ClipRegionBool(), shape = new ThermalShape(clip), p = pad({
    shape: { x: 2000000, y: 2000000, w: 1000000, h: 500000, angle: 90, shape: "rect" },
  });
  const grown = shape.expand(p, 6032 + 100000);
  const x = 2000000 + 250000 + p.gap + 6032 + 100000 - 10;
  const y = 2000000 + 500000 + p.gap + 6032 + 100000 - 10;
  assert.equal(math.contains(grown, { x, y }), true);
});

test("fixed diagonal circular thermals retain all four proved directions", () => {
  const result = new CopperNativeRun().run(plan(pad({ pattern: "diag", fixedWidth: true })));
  assert.equal(result.report.thermal[0].count, 4);
  assert.equal(math.contains(result.curves, { x: 2420000, y: 2420000 }), true);
  assert.equal(math.contains(result.curves, { x: 2600000, y: 2000000 }), false);
});

test("uncertain coarse thermal failure rebuilds the original plan at the fine budget", () => {
  const input = plan();
  input.obstacles.push({ curves: rect(2805000, 1900000, 200000, 200000), clearance: 0 });
  const original = structuredClone(input);
  const coarse = new CopperNativeRun().run(input);
  const fine = new CopperNativeRun(new ClipRegionBool(100)).run(input);
  assert.equal(coarse.report.thermal_refined, true);
  assert.equal(coarse.report.chord_error_dbu, 100);
  assert.equal(coarse.report.construction_guard_dbu, 632);
  assert.deepEqual(coarse.curves, fine.curves);
  assert.deepEqual(input, original);
});

test("exact cover rejects sub-DBU-area holes and accepts shared closed boundaries", () => {
  const cover = new EngineeringCover(), required = rect(0, 0, 10, 10);
  assert.equal(cover.covers(required, required), true);
  const hole = math.lines([{ x: 4, y: 4 }, { x: 4, y: 5 }, { x: 5, y: 4 }]);
  const missing = [{ ...required[0], holes: [hole] }];
  assert.equal(cover.covers(required, missing), false);
  assert.equal(cover.covers([], required), false);
});

test("thermal plan matches worker output and survives official draft export and reopen", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const board = new SqliteBoard(db, readFileSync("samples/copper_solid_compare.hqpcbx", "utf8"));
    const batch = new CopperBatch();
    const prepared = board.editDatabase(connection => {
      const id = batch.list(connection)[0].id;
      const [via] = prepareCopperInput(connection, id).viaObstacles;
      connection.prepare("UPDATE via SET net_id=(SELECT net_id FROM copper_pour WHERE id=?) WHERE id=?").run(id, via.id);
      connection.prepare("UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json',?) WHERE id=?").run(JSON.stringify({
        thermal: { through: { pattern: "full" }, smd: { pattern: "full" },
          via: { pattern: "orthogonal", min: 4, max: 4 }, width_mm: 0.1, gap_mm: 0.2 },
      }), id);
      connection.exec(`INSERT INTO area_figure(id,layer_id,figure_type,usage_raw,origin_x_mm,rotation_deg)
        VALUES(990001,4000,1,'Route Keepin',7000000,45),(990002,4001,1,'Footprint Keepin',0,0);
        INSERT INTO area_figure_contour(id,area_figure_id,contour_type) VALUES(990003,990001,1),(990004,990001,2)`);
      const put = connection.prepare("INSERT INTO area_figure_segment(id,contour_id,seq_no,segment_type,x1,y1,x2,y2) VALUES(?,?,?,1,?,?,?,?)");
      for (const [j, region] of [rect(-100000000,-100000000,200000000,200000000),rect(-90000000,-90000000,1000000,1000000)].entries())
        for (const [i, edge] of region[0].outer.entries())
          put.run(990010+j*4+i,990003+j,i,edge.a.x,edge.a.y,edge.b.x,edge.b.y);
      const input = prepareCopperInput(connection,id);
      assert.deepEqual(input.routeIn.map(area => area.id),["990001"]);
      assert.deepEqual(input.routeIn[0].rings.map(ring => ring.role),[1,2]);
      return batch.prepare(connection, [id]);
    });
    const serial = new CopperFillSvc().fill(prepared.sources[0], prepared.completed);
    const parallel = await computeCopperLayers(prepared.sources, prepared.completed);
    const result = parallel.get(prepared.sources[0].id)!;
    assert.deepEqual(result.curves, serial.curves);
    assert.deepEqual(result.report.thermal, serial.report.thermal);
    assert.equal(result.report.thermal[0].count, 4);
    board.editDatabase(connection => batch.publish(connection, prepared.sources, parallel));
    const reopened = openHqpcbxText(board.exportText());
    assert.ok(reopened.ok && reopened.database, reopened.detail);
    try {
      assert.deepEqual(new CopperSource().read(reopened.database!, prepared.sources[0].id, "ACTUAL").curves, serial.curves);
      const id = prepared.sources[0].id;
      const restored = new CopperFillSvc().prepare(reopened.database!,id);
      assert.deepEqual(restored.plan.limits!.routeIn,prepared.sources[0].plan.limits!.routeIn);
      assert.deepEqual(new CopperFillSvc().fill(restored,prepared.completed).curves,serial.curves);
      // 把允许区移出热目标，证明是文件规则实际控制桥，而不只是读到空数组。
      reopened.database!.exec("UPDATE area_figure_segment SET x1=x1-500000000,x2=x2-500000000 WHERE contour_id IN (990003,990004)");
      const blocked = new CopperFillSvc().fill(new CopperFillSvc().prepare(reopened.database!,id),prepared.completed);
      assert.equal(blocked.report.thermal[0].count,0);
      assert.ok(blocked.curves.length);
      reopened.database!.exec("DELETE FROM area_figure_segment WHERE contour_id=990003");
      assert.throws(() => new CopperFillSvc().prepare(reopened.database!,id),/缺少完整轮廓/);
    } finally { reopened.database?.close(); }
  } finally { db.close(); }
});


test("route-only prohibition preserves ordinary copper and vetoes full thermal footprints", () => {
  const input = plan();
  input.limits = { copperOut: [], routeOut: input.base };
  const result = new CopperNativeRun().run(input);
  assert.equal(result.report.thermal[0].count, 0);
  assert.equal(math.contains(result.curves, { x: 1000000, y: 1000000 }), true);
  assert.equal(math.contains(result.curves, { x: 2600000, y: 2000000 }), false);
});

test("copper-only prohibition reserves ordinary copper without vetoing thermal routes", () => {
  const input = plan();
  input.limits = { copperOut: rect(2510000, 1900000, 180000, 200000), routeOut: [] };
  const result = new CopperNativeRun().run(input);
  assert.equal(result.report.thermal[0].count, 4);
  assert.equal(math.contains(result.curves, { x: 2600000, y: 2000000 }), true);
  assert.equal(math.contains(result.curves, { x: 2600000, y: 2070000 }), false);
});

test("route keepin unions regions, preserves holes and checks round endcaps beyond nominal bands", () => {
  const clip = new ClipRegionBool(100);
  const limits = new CopperRouteLimits(clip, { routeOut: [], routeIn: rect(0, 0, 1000000, 1000000) });
  const band = rect(100000, 450000, 850000, 100000);
  assert.equal(limits.allows(band), true);
  const capsule = clip.stroke({ a: { x: 100000, y: 500000 }, b: { x: 980000, y: 500000 } }, 50000);
  assert.equal(limits.allows(capsule), false);
  const holed: CopperPlan["base"] = rect(0, 0, 1000000, 1000000);
  holed[0].holes = [rect(450000, 450000, 100000, 100000)[0].outer];
  assert.equal(new CopperRouteLimits(clip, { routeOut: [], routeIn: holed }).allows(band), false);
  assert.equal(new CopperRouteLimits(clip, { routeOut: [], routeIn: [
    ...rect(0, 0, 550000, 1000000), ...rect(450000, 0, 550000, 1000000),
  ] }).allows(band), true);
  assert.equal(new CopperRouteLimits(clip, { routeOut: [], routeIn: rect(0, 0, 100, 100) }).allows(band), false);
});

test("thermal electrical safety strips shaping extras but ordinary copper retains full gap", () => {
  const input = plan();
  input.obstacles.push({ curves: rect(2540000, 2080000, 40000, 100000), clearance: 100000, baseClearance: 0 });
  const aligned = new CopperNativeRun().run(input);
  assert.equal(aligned.report.thermal[0].count, 4);
  assert.equal(math.contains(aligned.curves, { x: 2600000, y: 2000000 }), true);
  assert.equal(math.contains(aligned.curves, { x: 2650000, y: 2060000 }), false);
  const legacy = new CopperNativeRun().run({ ...input, obstacles: input.obstacles.map(({ baseClearance, ...rest }) => rest) });
  assert.equal(legacy.report.thermal[0].count, 0);
  assert.throws(() => new CopperNativeRun().run({ ...input,
    obstacles: [{ ...input.obstacles[0], baseClearance: 100001 }] }), /electrical_gap_range/);
});


test("track electrical radius differs from ordinary shaping radius and survives plan transfer", () => {
  const input = plan();
  const edge = { a: { x: 2580000, y: 2130000 }, b: { x: 2600000, y: 2130000 } };
  input.tracks = [{ edge, radius: 140000, electricalRadius: 40000 }];
  const result = new CopperNativeRun().run(structuredClone(input));
  assert.equal(result.report.thermal[0].count, 4);
  const legacy = new CopperNativeRun().run({ ...input, tracks: [{ edge, radius: 140000 }] });
  assert.equal(legacy.report.thermal[0].count, 0);
  assert.throws(() => new CopperNativeRun().run({ ...input,
    tracks: [{ edge, radius: 140000, electricalRadius: 140001 }] }), /electrical_radius_range/);
});

test("full-width landing must start within one quarter of the spoke width", () => {
  const input = plan(pad({ min: 0 }));
  input.limits = { copperOut: rect(2510000, 1900000, 230000, 200000), routeOut: [] };
  assert.equal(new CopperNativeRun().run(input).report.thermal[0].count, 3);
});

test("an early full-width landing succeeds even if the far end is blocked", () => {
  const input = plan();
  input.obstacles.push({ curves: rect(2720000, 1900000, 300000, 200000), clearance: 0 });
  input.minWidth = 0;
  const result = new CopperNativeRun().run(input);
  assert.equal(result.report.thermal[0].count, 4);
  assert.equal(math.contains(result.curves, { x: 2730000, y: 2000000 }), false);
});

test("two separated islands cannot jointly prove a full-width landing", () => {
  const proof = new ThermalProof(new ClipRegionBool(100));
  const grown = rect(1300000, 1300000, 1400000, 1400000);
  const split = [...rect(2700000, 1900000, 25000, 99999), ...rect(2700000, 2000001, 25000, 99999)];
  assert.equal([...proof.windows(pad(), 0, grown, split)].length, 0);
  assert.equal([...proof.windows(pad(), 0, grown, rect(2700000, 1900000, 25000, 200000))].length, 1);
});
