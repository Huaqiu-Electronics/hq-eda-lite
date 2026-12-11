import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { ClipperRuntime } from '../src/geometry/clipperRuntime';
import { ClipRegionBool } from '../src/geometry/clipRegionBool';
import { CurveMath } from '../src/geometry/curveMath';
import type { CurveSet } from '../src/geometry/curveTypes';

before(() => ClipperRuntime.load());
const math = new CurveMath();
function rect(x: number, y: number, size: number): CurveSet {
  return [{ outer: math.lines([{x,y}, {x:x+size,y}, {x:x+size,y:y+size}, {x,y:y+size}]), holes: [] }];
}

test('WASM rectangle offset includes the side missed by clipper2-js 1.2.4', () => {
  const result = new ClipRegionBool().offset(rect(300000,300000,200000), 90253);
  assert.equal(math.contains(result, {x:220000,y:400000}), true);
  assert.equal(math.contains(result, {x:209000,y:400000}), false);
});

test('WASM preserves a hole and the separate island nested inside it', () => {
  const boolean = new ClipRegionBool();
  const donut = boolean.run('difference', rect(0,0,1000000), rect(200000,200000,600000));
  const result = boolean.run('union', donut, rect(400000,400000,200000));
  assert.equal(result.length, 2);
  assert.equal(result.reduce((n,r) => n+r.holes.length, 0), 1);
  for (const [x,y,expected] of [[100000,100000,true],[300000,300000,false],[500000,500000,true]] as const)
    assert.equal(math.contains(result,{x,y}),expected);
});

test('WASM repeated tree disposal retains exact large-coordinate geometry', () => {
  const boolean = new ClipRegionBool(), x = 1900000000, y = -1900000000;
  for (let i=0;i<200;i++) {
    const result = boolean.run('difference', rect(x,y,1000000), rect(x+200000,y+200000,600000));
    assert.equal(result.length,1);
    assert.equal(result[0].holes.length,1);
    assert.equal(math.contains(result,{x:x+500000,y:y+500000}),false);
    assert.equal(math.contains(result,{x:x+100000,y:y+100000}),true);
  }
});
