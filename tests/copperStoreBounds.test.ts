import test from 'node:test';
import assert from 'node:assert/strict';
import { actualCopperBounds } from '../src/service/copper/store';
import type { CurveEdge } from '../src/geometry/curveTypes';

test('ACTUAL bounds handle large outer rings, arc extrema and empty results', () => {
  const edges: CurveEdge[] = Array.from({length: 150000}, (_, i) => ({a:{x:i,y:10},b:{x:i+1,y:10}}));
  edges.push({a:{x:10,y:0},b:{x:-10,y:0},center:{x:0,y:0},radius:10,clockwise:false});
  assert.deepEqual(actualCopperBounds([{outer:edges,holes:[]}]), {minX:-10,minY:0,maxX:150000,maxY:10});
  assert.deepEqual(actualCopperBounds([]), {minX:0,minY:0,maxX:0,maxY:0});
});
