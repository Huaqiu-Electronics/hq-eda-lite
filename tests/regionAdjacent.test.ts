import test from 'node:test';
import assert from 'node:assert/strict';
import { RegionCheck } from '../src/geometry/regionCheck';
import { CurveMath } from '../src/geometry/curveMath';

test('adjacent line and arc skip intersection test like V5; nonadjacent crossing remains invalid', () => {
  const a = {x:140579113,y:-60429913}, b = {x:140579113,y:-60429894}, c = {x:141838226,y:-59179704};
  const d = {x:145000000,y:-62000000}, e = {x:140000000,y:-62000000};
  const ring = [{a,b}, {a:b,b:c,center:{x:140588000,y:-59179700},radius:1250226,clockwise:false},
    {a:c,b:d}, {a:d,b:e}, {a:e,b:a}];
  assert.doesNotThrow(() => new RegionCheck().ring(ring));
  const crossing = new CurveMath().lines([{x:0,y:0},{x:10,y:10},{x:0,y:10},{x:10,y:0}]);
  assert.throws(() => new RegionCheck().ring(crossing), /ring_self_intersection/);
});
