import { child, fail, number, tag, value } from './common.js';
import { arcThrough, courtyardEdge, courtyardLoops, equal, includeArc, includeBox, polygonPath, xy } from './graphic-geometry.js';
import { convertKeepout } from './keepouts.js';

const faceLayers = {
  Cu: 'Conductor', SilkS: 'Silkscreen', Fab: 'Assembly', Mask: 'Soldermask',
  Paste: 'Pastemask', CrtYd: 'Component Area', Adhes: 'Film', Adhesive: 'Film',
};
const userLayers = new Map(Object.entries({
  'Dwgs.User': 3, 'User.Drawings': 3, 'Cmts.User': 6, 'User.Comments': 6,
  'Eco1.User': 4, 'User.Eco1': 4, 'Eco2.User': 5, 'User.Eco2': 5,
  'User.1': 7, 'User.2': 8, 'User.3': 9, 'User.4': 10,
}));

function targetLayer(node) {
  const layer = value(child(node, 'layer'));
  const face = /^([FB])\.(\w+)$/.exec(layer);
  if (face && Object.hasOwn(faceLayers, face[2])) {
    const side = face[1] === 'F' ? 'Top' : 'Bottom';
    return face[2] === 'Cu' ? 'Conductor/' + side : 'Component/' + faceLayers[face[2]] + ' ' + side;
  }
  if (layer === 'In1.Cu') return 'Conductor/Inner';
  if (userLayers.has(layer)) return 'User/Userdefined' + userLayers.get(layer);
  fail(node, 'Unsupported footprint graphics layer: ' + (layer || '(missing)'));
}

function isCourtyard(layer) {
  return layer.startsWith('Component/Component Area ');
}

function heightParams(height) {
  if (height === undefined) return [];
  return [tag('Params', {}, [tag('Param', { Name: 'PACKAGE_HEIGHT_MAX', Value: height })])];
}

function readWidth(node, ctx, options) {
  const stroke = child(node, 'stroke');
  const style = value(child(stroke, 'type'), 0, 'default');
  if (!['default', 'solid'].includes(style)) {
    if (options?.lenient) ctx.warn(node, 'Non-solid line style treated as solid: ' + style);
    else fail(node, 'Unsupported line style: ' + style);
  }
  const width = number(child(stroke, 'width') ?? child(node, 'width'), 0, 0);
  if (width < 0) fail(node, 'Stroke width must be nonnegative', 'INVALID_GEOMETRY');
  return width;
}

function fillShape(node, ctx, options) {
  const fill = value(child(node, 'fill'), 0, 'no');
  if (!['no', 'none', 'yes', 'solid'].includes(fill)) {
    if (options?.lenient) {
      ctx.warn(node, 'Unknown fill treated as none: ' + fill);
      return false;
    }
    fail(node, 'Unsupported fill: ' + fill);
  }
  return fill === 'yes' || fill === 'solid';
}

function graphic(node, ctx, layer, height, options) {
  const width = readWidth(node, ctx, options);
  const courtyard = isCourtyard(layer);
  const filled = courtyard || fillShape(node, ctx, options);
  const margin = courtyard ? 0 : width / 2;
  const areaParams = courtyard ? heightParams(height) : [];
  const add = (name, attrs, content = []) => ctx.addShape(layer, tag(name, attrs, content));
  if (node.key === 'fp_line') {
    const a = xy(node, 'start'), b = xy(node, 'end');
    includeBox(ctx, a, b, margin);
    add('Line', { OriginX: 0, OriginY: 0, X1: a[0], Y1: a[1], X2: b[0], Y2: b[1], LineWidth: width, LineCap: 'Round' });
    return;
  }
  if (node.key === 'fp_arc') {
    const arc = arcThrough(node);
    includeArc(ctx, arc, margin);
    // Venus reads (cx+r*cos(angle), cy-r*sin(angle)) from these XML attributes.
    add('Arc', { OriginX: arc.origin[0], OriginY: arc.origin[1], Radius: arc.radius,
      StartAngle: (360 - arc.startAngle) % 360, EndAngle: (360 - arc.endAngle) % 360,
      Anticlockwise: !arc.ccw, LineWidth: width, LineCap: 'Round' });
    return;
  }
  let type, attrs;
  if (node.key === 'fp_rect') {
    const a = xy(node, 'start'), b = xy(node, 'end');
    includeBox(ctx, a, b, margin);
    type = 'Rect';
    attrs = { OriginX: (a[0] + b[0]) / 2, OriginY: (a[1] + b[1]) / 2,
      Width: Math.abs(a[0] - b[0]), Height: Math.abs(a[1] - b[1]) };
  } else if (node.key === 'fp_circle') {
    const center = xy(node, 'center'), end = xy(node, 'end');
    if (equal(center, end)) fail(node, 'Circle has zero radius', 'INVALID_GEOMETRY');
    const radius = Math.hypot(end[0] - center[0], end[1] - center[1]);
    includeBox(ctx, center, center, radius + margin);
    type = 'Circle';
    attrs = { OriginX: center[0], OriginY: center[1], Radius: radius };
  } else {
    ({ type, attrs } = polygonPath(node, child(node, 'pts'), ctx, margin));
  }
  // In Venus an Area ignores stroke thickness; preserve both painted regions.
  if (filled) add(type, { ...attrs, Usage: 'Area' }, areaParams);
  if (!filled || (!courtyard && width > 0)) add(type, { ...attrs, LineWidth: width, LineCap: 'Round' });
}

function enabled(node, flag) {
  if (node?.values.includes(flag)) return true;
  const field = child(node, flag);
  return !!field && value(field, 0, 'yes') === 'yes';
}

function labelRotation(node, at) {
  const angle = at.values[2] === 'unlocked' ? 0 : number(at, 2, 0);
  const unlocked = child(node, 'unlocked');
  if (unlocked ? value(unlocked, 0, 'yes') === 'yes' : at.values.includes('unlocked')) return angle;

  // KiCad draws keep-upright footprint text in (-90, 90], including -90 as +90.
  const halfTurn = angle % 180;
  if (halfTurn <= -90) return halfTurn + 180;
  if (halfTurn > 90) return halfTurn - 180;
  return halfTurn;
}

function label(node, ctx, substitutions) {
  const effects = child(node, 'effects'), font = child(effects, 'font');
  if (enabled(node, 'hide') || enabled(effects, 'hide')) return;
  const propKey = value(node).toUpperCase();
  const rawText = value(node, 1);
  const isDesignator = propKey === 'REFERENCE' || /^\s*(?:\$\{REFERENCE\}|%R)\s*$/.test(rawText);
  let text = rawText;
  if (!text || (node.key === 'property' && !child(node, 'layer'))) return;
  text = text.replace(/\$\{(REFERENCE|VALUE)\}|%([RV])/g, (original, variable, shorthand) => {
    const key = variable ?? (shorthand === 'R' ? 'REFERENCE' : 'VALUE');
    return substitutions.get(key) ?? original;
  });
  if (text.includes('${')) ctx.warn(node, 'Unresolved text variable retained in label');
  const layer = targetLayer(node);
  const at = child(node, 'at'), [x, y] = xy(node, 'at');
  const size = child(font, 'size'), width = number(size, 0, 1), height = number(size, 1, width);
  if (height <= 0 || width <= 0) fail(node, 'Label font dimensions must be positive', 'INVALID_GEOMETRY');
  const rotation = labelRotation(node, at);
  const justify = child(effects, 'justify')?.values ?? [];
  const align = justify.includes('left') ? 'Left' : justify.includes('right') ? 'Right' : 'Center';
  const baseline = justify.includes('top') ? 'Top' : justify.includes('bottom') ? 'Bottom' : 'Middle';
  const attrs = { OriginX: x, OriginY: y, Text: text, FontSize: height,
    StrokeWidth: number(child(font, 'thickness'), 0, 0.15 * height), TextAlign: align, TextBaseline: baseline };
  if (isDesignator) attrs.IsDesignator = 'true';
  if (rotation) attrs.Rotation = rotation;
  if (justify.includes('mirror')) attrs.Mirrored = 'Horizontal';
  if (enabled(font, 'bold')) attrs.FontWeight = 'bold';
  if (enabled(font, 'italic')) {
    attrs.FontStyle = 'italic';
    ctx.warn(node, 'Italic font rendering depends on the Venus version');
  }
  if (width !== height || child(font, 'face')) ctx.warn(node, 'Verify label font metrics in Venus');
  ctx.addShape(layer, tag('Label', attrs));
  // Extents enclose the text using source font dimensions, including multiline text.
  const lines = text.split('\n');
  const w = Math.max(...lines.map(l => Array.from(l).length)) * width, h = lines.length * height;
  const left = align === 'Left' ? 0 : align === 'Right' ? -w : -w / 2;
  const bottom = baseline === 'Bottom' ? 0 : baseline === 'Top' ? -h : -h / 2;
  const a = rotation * Math.PI / 180;
  for (const dx of [left, left + w]) for (const dy of [bottom, bottom + h])
    ctx.include(x + dx * Math.cos(a) - dy * Math.sin(a), y + dx * Math.sin(a) + dy * Math.cos(a));
}

function courtyardFallbackRect(segments) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const seg of segments) {
    for (const p of [seg.start, seg.end]) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
  }
  const w = maxX - minX;
  const h = maxY - minY;
  if (!(w > 0 && h > 0)) return null;
  return { OriginX: (minX + maxX) / 2, OriginY: (minY + maxY) / 2, Width: w, Height: h };
}

export function convertGraphics(root, ctx, options = {}) {
  const substitutions = new Map(), heights = new Map(), edges = new Map();
  for (const node of root.children) {
    if (node.key !== 'property' && node.key !== 'fp_text') continue;
    const key = value(node).toUpperCase();
    if (key === 'REFERENCE' || key === 'VALUE') substitutions.set(key, value(node, 1));
    const layer = value(child(node, 'layer'));
    if (/^[FB]\.CrtYd$/.test(layer)) {
      const match = /^Height\s*-\s*(\d+(?:\.\d+)?)\s*$/i.exec(value(node, 1));
      if (match) heights.set(targetLayer(node), Number(match[1]));
    }
  }
  for (const node of root.children) {
    if (node.key === 'zone') { convertKeepout(node, ctx); continue; }
    if (node.key === 'property' || node.key === 'fp_text') { label(node, ctx, substitutions); continue; }
    if (!node.key.startsWith('fp_')) continue;
    if (!['fp_line', 'fp_arc', 'fp_rect', 'fp_circle', 'fp_poly'].includes(node.key)) {
      if (options?.lenient) { ctx.warn(node, 'Unsupported graphic omitted: ' + node.key); continue; }
      fail(node, 'Unsupported graphic: ' + node.key);
    }
    const layer = targetLayer(node);
    if (isCourtyard(layer) && (node.key === 'fp_line' || node.key === 'fp_arc')) {
      if (!edges.has(layer)) edges.set(layer, []);
      edges.get(layer).push(courtyardEdge(node, ctx));
    } else {
      graphic(node, ctx, layer, heights.get(layer), options);
    }
  }
  for (const [layer, segments] of edges) {
    try {
      ctx.addShape(layer, tag('Path', { Usage: 'Area', OriginX: 0, OriginY: 0, D: courtyardLoops(segments) },
        heightParams(heights.get(layer))));
    } catch (error) {
      if (!(options?.lenientCourtyard || options?.lenient)) throw error;
      ctx.warn(segments[0].node, 'Non-closed courtyard approximated as bounding box');
      const box = courtyardFallbackRect(segments);
      if (box) {
        ctx.addShape(layer, tag('Rect', { Usage: 'Area', ...box }, heightParams(heights.get(layer))));
      }
    }
  }
}
