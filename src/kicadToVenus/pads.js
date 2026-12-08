import { tag, child, children, value, number, point, fail } from './common.js';
import { customPadContours, trapezoidContours, mixedCornerContours, offsetContours, bounds, pathData } from './pad-geometry.js';
import { createHash } from 'node:crypto';

const units = () => tag('Units', { Type: 'Millimeter', Precision: 6 });
const supportedPadFields = new Set((
  'at size layers drill rect_delta roundrect_rratio chamfer_ratio chamfer options primitives ' +
  'solder_mask_margin solder_paste_margin solder_paste_margin_ratio tstamp uuid ' +
  'property net pinfunction pintype locked thermal_bridge_angle clearance zone_connect ' +
  'thermal_bridge_width thermal_gap remove_unused_layers keep_end_layers'
).split(/\s+/));
const maskRules = [
  ['F.Mask', 'Solder_Top', 'Component/Soldermask Top'],
  ['B.Mask', 'Solder_Bottom', 'Component/Soldermask Bottom'],
  ['F.Paste', 'Paste_Top', 'Component/Pastemask Top'],
  ['B.Paste', 'Paste_Bottom', 'Component/Pastemask Bottom'],
];

function expandLayers(node) {
  const field = child(node, 'layers');
  if (!field || !field.values.length) fail(node, 'Missing pad layers');
  const result = new Set();
  const aliases = {
    '*.Cu': ['F.Cu', 'Internal', 'B.Cu'], 'F&B.Cu': ['F.Cu', 'B.Cu'],
    '*.Mask': ['F.Mask', 'B.Mask'], '*.Paste': ['F.Paste', 'B.Paste'],
  };
  for (const name of field.values) {
    if (Object.hasOwn(aliases, name)) {
      for (const layer of aliases[name]) result.add(layer);
    } else if (/^[FB]\.(Cu|Mask|Paste)$/.test(name)) {
      result.add(name);
    } else fail(field, 'Unsupported pad layer ' + name);
  }
  return result;
}

function inherited(pad, root, key) {
  const rootValue = child(root, key) ?? (key === 'solder_paste_margin_ratio' ? child(root, 'solder_paste_ratio') : undefined);
  return number(child(pad, key) ?? rootValue, 0, 0);
}

function dimensions(node) {
  const size = child(node, 'size');
  if (!size || size.values.length !== 2) fail(node, 'A pad needs two size dimensions');
  const w = number(size, 0), h = number(size, 1);
  if (!(w > 0 && h > 0)) fail(size, 'Pad dimensions must be positive');
  return [w, h];
}

function shapeForPad(node) {
  const [w, h] = dimensions(node);
  const shape = value(node, 2);
  const rounded = number(child(node, 'roundrect_rratio'), 0, 0);
  const chamfer = number(child(node, 'chamfer_ratio'), 0, 0);
  if (Math.min(rounded, chamfer) < 0 || Math.max(rounded, chamfer) > 0.5) fail(node, 'Invalid pad corner ratio');
  const r = Math.min(w, h) * rounded;
  switch (shape) {
    case 'circle':
      if (w !== h) fail(node, 'Circle pad has unequal dimensions');
      return { Geometry: 'Circle', w, h };
    case 'rect': return { Geometry: w === h ? 'Square' : 'Rectangle', w, h };
    case 'oval': return { Geometry: 'Oblong', w, h };
    case 'roundrect': {
      const selected = child(node, 'chamfer')?.values ?? [];
      if (selected.some(c => !['bottom_right','top_right','top_left','bottom_left'].includes(c))) fail(node, 'Unknown pad corner');
      if (chamfer && selected.length) {
        return { w, h, contours: mixedCornerContours(node, w, h, r, chamfer * Math.min(w,h), selected) };
      }
      return { Geometry: 'Rounded_Rectangle', w, h, r };
    }
    case 'trapezoid': return { w, h, contours: trapezoidContours(node, w, h) };
    case 'custom': return { w, h, contours: customPadContours(node, w, h) };
    default: fail(node, 'Unsupported pad shape ' + shape);
  }
}

function maskShape(shape, margin, ratio, node) {
  if (!margin && !ratio) return shape;
  const dx = margin + ratio * shape.w, dy = margin + ratio * shape.h;
  if (shape.contours) {
    if (Math.abs(dx - dy) > 1e-10) fail(node, 'Anisotropic mask expansion of a custom contour is unsupported');
    const contours = offsetContours(shape.contours, dx, node);
    return contours.length ? { ...shape, contours } : null;
  }
  const w = shape.w + 2 * dx, h = shape.h + 2 * dy;
  if (Math.min(w, h) <= 0) return null;
  const result = { ...shape, w, h };
  if ('r' in shape) result.r = Math.max(0, Math.min(w/2, h/2, shape.r + Math.min(dx,dy)));
  return result;
}

function offsetAttrs([x, y]) {
  return { ...(x ? { OffsetX: x } : {}), ...(y ? { OffsetY: y } : {}) };
}

function shapeSymbol(contours) {
  const d = pathData(contours);
  const id = createHash('sha256').update(d).digest('hex').slice(0, 20);
  const path = tag('Path', { Usage: 'Area', Fill: 'Solid', OriginX: 0, OriginY: 0, D: d });
  return tag('ShapeSymbol', { Source: 'kicad_' + id }, [
    units(), tag('Extents', bounds(contours)), tag('Shapes', {}, [path]),
  ]);
}

function designPad(name, shape, offset) {
  if (shape.contours) return tag(name, { Geometry: 'Shape_Symbol', ...offsetAttrs(offset) }, [shapeSymbol(shape.contours)]);
  const attrs = { Geometry: shape.Geometry, ...offsetAttrs(offset) };
  if (shape.Geometry === 'Circle') attrs.Diameter = shape.w;
  else { attrs.Width = shape.w; attrs.Height = shape.h; }
  if ('r' in shape) attrs.CornerRadius = shape.r;
  return tag(name, attrs);
}

function rotate(x, y, deg) {
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  return [c * x - s * y, s * x + c * y];
}

function includeShape(ctx, shape, [ox, oy], rotation, offset) {
  const area = shape.contours ? bounds(shape.contours) :
    { MinX: -shape.w/2, MinY: -shape.h/2, Width: shape.w, Height: shape.h };
  for (const x of [area.MinX, area.MinX + area.Width]) {
    for (const y of [area.MinY, area.MinY + area.Height]) {
      const [dx, dy] = rotate(x + offset[0], y + offset[1], rotation);
      ctx.include(ox + dx, oy + dy);
    }
  }
}

function aperture(shape, [x, y], angle) {
  const attrs = { Usage: 'Area', OriginX: x, OriginY: y };
  if (angle) attrs.Rotation = angle;
  if (shape.contours) return tag('Path', { ...attrs, D: pathData(shape.contours) });
  if (shape.Geometry === 'Circle') return tag('Circle', { ...attrs, Radius: shape.w/2, Diameter: shape.w });
  attrs.Width = shape.w; attrs.Height = shape.h;
  if (shape.Geometry === 'Oblong') return tag('Oblong', { ...attrs, CornerRadius: Math.min(shape.w,shape.h)/2 });
  if ('r' in shape) return tag('RoundedRect', { ...attrs, CornerRadius: shape.r });
  return tag('Rect', attrs);
}

function drillTag(node, plated) {
  const drill = child(node, 'drill');
  if (!drill) fail(node, 'A drilled pad needs a drill size');
  const slot = value(drill) === 'oval';
  if (drill.values.length !== (slot ? 3 : 1)) fail(drill, 'Invalid drill size');
  const w = number(drill, slot ? 1 : 0), h = slot ? number(drill, 2) : w;
  if (!(w > 0 && h > 0)) fail(drill, 'Drill dimensions must be positive');
  const hole = slot ? tag('Slot', { Type: 'Oval', XSize: w, YSize: h }) :
    tag('Hole', { Type: 'Circle', FinishedSize: w });
  return { xml: tag('Drill', { Plating: plated ? 'Plated' : 'None' }, [hole]), w, h };
}

// All classification and interning state belongs to this footprint.
export function convertPads(root, ctx, options = {}) {
  const padNodes = children(root, 'pad');
  const smdNumbers = new Set(padNodes.filter(p => value(p, 1) === 'smd' && value(p)).map(p => value(p)));
  const members = new Set(children(root, 'group').flatMap(g => child(g, 'members')?.values ?? []));
  const definitions = new Map(), instances = new Set(), pins = [], padstacks = [];
  let electrical = false;
  for (const node of padNodes) {
    for (const flag of node.values.slice(3)) {
      if (flag !== 'locked') fail(node, 'Unsupported pad flag ' + flag);
    }
    for (const field of node.children) {
      if (!supportedPadFields.has(field.key)) {
        if (options?.lenient) { ctx.warn(field, 'Unsupported pad field omitted: ' + field.key); continue; }
        fail(field, 'Unsupported pad field ' + field.key);
      }
      if (['remove_unused_layers','keep_end_layers'].includes(field.key) && value(field) === 'yes') fail(field, 'Pad layer suppression requires board context');
      if (['thermal_gap','thermal_bridge_width','clearance','zone_connect','thermal_bridge_angle','property','net','pinfunction','pintype'].includes(field.key)) {
        ctx.warn(field, 'Pad ' + field.key + ' is not represented in FPT');
      }
    }
    const [num, type] = node.values;
    if (typeof num !== 'string' || !['smd','connect','thru_hole','np_thru_hole'].includes(type)) fail(node, 'Unsupported pad type ' + type);
    const shape = shapeForPad(node), layers = expandLayers(node);
    const smd = type === 'smd' || type === 'connect', plated = type === 'thru_hole';
    const hasCopper = [...layers].some(l => l === 'Internal' || l.endsWith('.Cu'));
    const id = value(child(node, 'uuid') ?? child(node, 'tstamp'));
    const via = !smd && (!num || members.has(id) || (plated && smdNumbers.has(num)));
    const usage = via ? 'VIA' : smd ? 'SMD_PIN' : 'THRU_PIN';
    if (num && (plated || (smd && hasCopper))) electrical = true;
    const at = child(node, 'at');
    if (!at || at.values.length < 2) fail(node, 'Missing pad location');
    const origin = point(at), rotation = number(at, 2, 0);
    const drill = child(node, 'drill');
    for (const field of drill?.children ?? []) {
      if (field.key !== 'offset') fail(field, 'Unsupported drill field ' + field.key);
    }
    const offsetNode = child(drill, 'offset');
    // 'at' is the pin anchor. KiCad's drill/offset is a local copper offset
    // even when a surface pad has no drilled hole. Rotate it only when
    // computing absolute layer shapes or enclosing bounds.
    const offset = offsetNode ? point(offsetNode) : [0,0];
    if (smd && drill?.values.length) fail(drill, 'A surface pad cannot specify a drilled hole');
    const stackParts = [units()], designLayers = [], maskLayers = [];
    let mechanicalOnly = false;
    if (!smd) {
      const hole = drillTag(node, plated);
      stackParts.push(hole.xml);
      includeShape(ctx, hole, origin, rotation, [0,0]);
      mechanicalOnly = !plated && !offset[0] && !offset[1] && shape.w === hole.w && shape.h === hole.h
        && ['Circle','Oblong'].includes(shape.Geometry);
    }
    for (const [layer, attrs] of [
      ['F.Cu',{ Name:'Top', Usage:'Begin' }], ['Internal',{ Usage:'Internal' }], ['B.Cu',{ Name:'Bottom', Usage:'End' }],
    ]) {
      if (layers.has(layer) && !mechanicalOnly) designLayers.push(tag('DesignLayer', attrs, [designPad('RegularPad',shape,offset)]));
    }
    includeShape(ctx, shape, origin, rotation, offset);
    for (const [layer, use, drawingLayer] of maskRules) {
      if (!layers.has(layer)) continue;
      const paste = layer.endsWith('.Paste');
      const mask = maskShape(shape, inherited(node,root,paste ? 'solder_paste_margin' : 'solder_mask_margin'),
        paste ? inherited(node,root,'solder_paste_margin_ratio') : 0, node);
      if (!mask) continue;
      includeShape(ctx,mask,origin,rotation,offset);
      if (!hasCopper && smd && !num) {
        const [dx, dy] = rotate(...offset, rotation);
        ctx.addShape(drawingLayer, aperture(mask, [origin[0]+dx, origin[1]+dy], rotation));
      } else maskLayers.push(tag('MaskLayer',{ Usage:use },[designPad('Pad',mask,offset)]));
    }
    if (!hasCopper && smd) {
      if (num) fail(node, 'Numbered surface pad has no conductor layer');
      continue;
    }
    stackParts.push(tag('DesignLayers',{},designLayers), tag('MaskLayers',{},maskLayers));
    const key = usage + stackParts.join('');
    let name = definitions.get(key);
    if (!name) {
      name = 'Pad' + (definitions.size + 1);
      definitions.set(key,name);
      padstacks.push(tag('Padstack',{ Name:name, Usage:usage, Source:'' },stackParts));
    }
    const attrs = { Padstack:name, OriginX: origin[0], OriginY: origin[1] };
    if (smd && layers.has('B.Cu') && !layers.has('F.Cu')) attrs.OnTop = 'false';
    if (!via) attrs.Number = num;
    if (rotation) attrs.Rotation = rotation;
    const pin = tag(via ? 'Via' : 'Pin',attrs);
    if (!instances.has(pin)) { instances.add(pin); pins.push(pin); }
  }
  return { padstacks, pins, type: electrical ? 'Electrical' : padNodes.length ? 'Mechanical' : 'Drawing' };
}
