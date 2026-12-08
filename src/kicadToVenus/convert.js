import { parseSexpr } from './sexpr.js';
import { child, children, fail, tag, value } from './common.js';
import { convertPads } from './pads.js';
import { convertGraphics } from './graphics.js';

const handled = new Set([
  'version', 'generator', 'generator_version', 'layer', 'uuid', 'tstamp', 'descr', 'tags',
  'fp_text', 'property', 'fp_line', 'fp_rect', 'fp_circle', 'fp_arc', 'fp_poly',
  'pad', 'group', 'zone', 'solder_mask_margin', 'solder_paste_margin', 'solder_paste_ratio',
  'solder_paste_margin_ratio',
]);
const metadata = new Set(['model', 'attr', 'embedded_fonts', 'embedded_files', 'path',
  'sheetname', 'sheetfile', 'tedit', 'locked', 'placed']);

function parameters(root) {
  const params = new Map();
  for (const [key, name] of [['descr', 'description'], ['tags', 'tags']]) {
    const item = child(root, key);
    if (item) params.set(name, value(item));
  }
  for (const item of children(root, 'fp_text')) {
    if (value(item) === 'value') params.set('Value', value(item, 1));
    if (value(item) === 'reference') params.set('Reference', value(item, 1));
  }
  for (const item of children(root, 'property')) params.set(value(item), value(item, 1));
  return tag('Params', {}, Array.from(params, ([Name, Value]) => tag('Param', { Name, Value })));
}

function formatXml(xml) {
  let depth = 0;
  return xml.replace(/></g, '>\n<').split('\n').map(line => {
    if (line.startsWith('</')) depth--;
    const formatted = '  '.repeat(depth) + line;
    if (!line.startsWith('</') && !line.endsWith('/>')) depth++;
    return formatted;
  }).join('\n') + '\n';
}

/**
 * @param {string} text
 * @param {{ lenient?: boolean; lenientCourtyard?: boolean }} [options]
 */
export function convertFootprint(text, options = {}) {
  if (typeof text !== 'string') fail(null, 'Expected KiCad footprint text', 'INVALID_INPUT');
  const root = parseSexpr(text);
  if (!value(root)) fail(root, 'Missing footprint name', 'INVALID_INPUT');
  const layers = new Map();
  const warnings = [];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const ctx = {
    warn(node, message) { warnings.push({ message, line: node.line, column: node.column }); },
    addShape(layerName, xml) {
      if (!layerName) fail(root, 'Missing target layer');
      if (!layers.has(layerName)) layers.set(layerName, []);
      layers.get(layerName).push(xml);
    },
    include(x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) fail(root, 'Invalid extent', 'INVALID_INPUT');
      minX = Math.min(x, minX); maxX = Math.max(x, maxX);
      minY = Math.min(y, minY); maxY = Math.max(y, maxY);
    },
  };
  for (const item of root.children) {
    if (handled.has(item.key)) continue;
    if (metadata.has(item.key)) ctx.warn(item, 'Source metadata omitted: ' + item.key);
    else if (options?.lenient) ctx.warn(item, 'Unsupported footprint field omitted: ' + item.key);
    else fail(item, 'Unsupported footprint field: ' + item.key);
  }
  convertGraphics(root, ctx, options);
  const { padstacks, pins, type } = convertPads(root, ctx, options);
  const elements = [
    tag('FileInfo', { Version: '1.0' }, [
      tag('Signature', { Type: 'Header', Content: '' }),
      tag('AppInfo', { Name: 'kicad-to-venus', Version: '0.1.1' }),
      tag('Version', { Major: '1', Minor: '0' }),
    ]),
    tag('Units', { Type: 'Millimeter', Precision: '6' }),
  ];
  if (Number.isFinite(minX)) {
    elements.push(tag('Extents', { MinX: minX - 1, MinY: minY - 1, Width: maxX - minX + 2, Height: maxY - minY + 2 }));
  }
  elements.push(
    tag('Layers', {}, Array.from(layers, ([Name, shapes]) => tag('Layer', { Name }, [tag('Shapes', {}, shapes)]))),
    tag('Padstacks', {}, padstacks), tag('Pins', {}, pins),
    tag('Pivot', {}, [tag('_3dmodel', { ScaleX: 1, ScaleY: 1, ScaleZ: 1 })]), parameters(root),
  );
  return { xml: formatXml(tag('Footprint', { Name: value(root), Type: type }, elements)), warnings };
}
