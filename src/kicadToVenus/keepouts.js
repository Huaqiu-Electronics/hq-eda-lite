import { child, children, fail, tag, value } from './common.js';
import { polygonPath } from './graphic-geometry.js';

const fields = new Map([
  ['tracks', 'KEEPOUT_TRACK'], ['vias', 'KEEPOUT_VIA'],
  ['copperpour', 'KEEPOUT_SHAPE'], ['footprints', 'KEEPOUT_PACKAGE'],
]);

function targetLayers(zone) {
  const layers = child(zone, 'layers') ?? child(zone, 'layer');
  if (!layers?.values.length) fail(zone, 'Keepout has no target layer', 'INVALID_GEOMETRY');
  const selected = new Set();
  for (const layer of layers.values) {
    switch (layer) {
      case '*.Cu': for (const name of ['Top', 'Internal', 'Bottom']) selected.add(name); break;
      case 'F&B.Cu': selected.add('Top'); selected.add('Bottom'); break;
      case 'F.Cu': selected.add('Top'); break;
      case 'B.Cu': selected.add('Bottom'); break;
      default: fail(layers, 'FPT cannot express this keepout layer selection: ' + layer);
    }
  }
  return ['Top', 'Internal', 'Bottom'].filter(layer => selected.has(layer)).join(',');
}

export function convertKeepout(zone, ctx) {
  const keepout = child(zone, 'keepout');
  if (!keepout) fail(zone, 'Copper zones without keepout rules cannot be exported as keepouts');
  const layers = targetLayers(zone);
  const rules = new Map();
  for (const rule of keepout.children) {
    const setting = value(rule);
    if (!['allowed', 'not_allowed'].includes(setting)) fail(rule, 'Unknown keepout setting: ' + setting);
    if (rules.has(rule.key)) fail(rule, 'Duplicate keepout rule: ' + rule.key);
    if (!fields.has(rule.key) && (rule.key !== 'pads' || setting !== 'allowed'))
      fail(rule, 'No independent FPT keepout parameter for ' + rule.key);
    rules.set(rule.key, setting);
  }
  const params = tag('Params', {}, Array.from(fields, ([source, Name]) => {
    // KiCad's standalone ZONE_SETTINGS defaults restrict tracks and vias.
    // Its file reader clears the newer pads and footprints flags for legacy files.
    const implicit = source === 'tracks' || source === 'vias' ? 'not_allowed' : 'allowed';
    const Value = (rules.get(source) ?? implicit) === 'not_allowed' ? 'True,' + layers : 'False';
    return tag('Param', { Name, Value });
  }));
  const polygons = children(zone, 'polygon');
  if (polygons.length !== 1) fail(zone, 'Expected one unambiguous keepout polygon per zone');
  const shape = polygonPath(zone, child(polygons[0], 'pts'), ctx);
  ctx.addShape('Keepout/Keepout', tag(shape.type, { Usage: 'Area', ...shape.attrs }, [params]));
  ctx.warn(zone, 'Verify keepout rules after saving in Venus: older builds can discard shape parameters.');
}
