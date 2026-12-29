import { before, test } from "node:test";
import assert from "node:assert/strict";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CurveMath } from "../src/geometry/curveMath";
import { CopperNativeRun } from "../src/board/copper/nativeRun";
import { CopperOptions } from "../src/service/copper/options";
import { roundSharp, smoothBase } from "../src/board/copper/corners";
import { checkEngineeringOutput } from "../src/geometry/engineeringOutput";

before(() => ClipperRuntime.load());
const math = new CurveMath(), clip = new ClipRegionBool(), mm = 1000000;
const ring = (...xy: number[][]) => math.lines(xy.map(([x,y]) => ({ x: x*mm, y: y*mm })));
const square = ring([0,0],[10,0],[10,10],[0,10]);
const triangle = ring([0,0],[10,0],[0,10]);
const plan = { base: [{ outer: triangle, holes: [] }], board: [], minWidth: 0, obstacles: [], tracks: [] };

test("V5 corner lengths, legacy KiCad, disabled defaults and invalid options", () => {
  const read = (values: object) => new CopperOptions().read({ version: 1, fill_options_json: JSON.stringify(values) });
  assert.equal(read({}).sharpRadius, undefined);
  assert.equal(read({sharp_radius_mm:0.1}).sharpRadius, 100000);
  assert.equal(read({sharp_radius:1234}).sharpRadius, 1234);
  assert.equal(read({source_kicad:{fill:["fill","yes",["smoothing","fillet"],["radius","0.25"]]}}).smoothRadius, 250000);
  assert.equal(read({smooth_mode:" Chamfer ",smooth_radius_mm:1}).smoothMode, "chamfer");
  for (const opts of [{smooth_mode:"fillet"}, {smooth_mode:"chamfer", smooth_radius_mm:0},
    {smooth_mode:"other"}, {sharp_radius:-1}, {sharp_radius_mm:1,sharp_radius:2}, {smooth_radius_mm:-1}])
    assert.throws(() => read(opts));
  assert.throws(() => read({hatch:true}), /pattern_unsupported/);
});

test("fillet and chamfer have different footprints and never exceed BASE", () => {
  const base = [{outer:square, holes:[]}];
  const chamfer = smoothBase(clip, base, "chamfer", mm);
  const fillet = smoothBase(clip, base, "fillet", mm);
  assert.equal(chamfer[0].outer.length, 8);
  assert.equal(math.area(chamfer[0].outer), 98 * mm ** 2);
  assert.ok(Math.abs(math.area(fillet[0].outer) / mm ** 2 - (96 + Math.PI)) < 0.01);
  const concave = [{outer:ring([0,0],[10,0],[10,6],[6,6],[6,10],[0,10]),
    holes:[ring([2,2],[2,4],[4,4],[4,2])]}];
  for (const mode of ["fillet","chamfer"] as const) {
    const result = smoothBase(clip, concave, mode, 20*mm);
    checkEngineeringOutput(result);
    assert.deepEqual(clip.run("difference",result,concave), []);
    assert.equal(math.contains(result,{x:3*mm,y:3*mm}),false);
  }
});

test("sharp rounding cuts acute tips only, keeps right angles and respects the requested radius", () => {
  const run = new CopperNativeRun();
  const original = run.run(plan).curves;
  const rounded = run.run({...plan,sharpRadius:mm}).curves;
  assert.deepEqual(run.run({...plan,sharpRadius:0}).curves,original);
  assert.ok(rounded[0].outer.length > 10);
  assert.deepEqual(clip.run("difference",rounded,original),[]);
  assert.ok(math.contains(rounded,{x:10000,y:10000}));
  assert.ok(!math.contains(rounded,{x:9.5*mm,y:0.1*mm}));
  assert.deepEqual(run.run({...plan,sharpRadius:100*mm}).curves,original);
  const box = {...plan,base:[{outer:square,holes:[]}]};
  assert.deepEqual(run.run({...box,sharpRadius:mm}).curves,run.run(box).curves);
});

test("sharp rounding respects forbidden holes and does not refill clearances", () => {
  const cut = ring([2,2],[8,2],[2,8]);
  const body = [{outer:square,holes:[math.reverseRing(cut)]}];
  assert.deepEqual(roundSharp(clip,body,100000,[{outer:square,holes:[]}],[{outer:cut,holes:[]}]),body);
  const obstacle = [{outer:cut,holes:[]}];
  const result = new CopperNativeRun().run({...plan,base:[{outer:square,holes:[]}],
    sharpRadius:200000, smoothMode:"fillet",smoothRadius:mm,minWidth:100000,
    obstacles:[{curves:obstacle,clearance:200000}]}).curves;
  assert.ok(result.length);
  assert.deepEqual(clip.run("intersection",result,clip.offset(obstacle,200000)),[]);
});
