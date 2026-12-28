import test from "node:test";
import assert from "node:assert/strict";
import { pcbOrderFacts } from "../src/export/pcbOrder";

type Row = Record<string, string>;
type Fixture = Parameters<typeof pcbOrderFacts>[0] & { tables: Record<string, Row[]> };

function fixture(): Fixture {
  const tables: Record<string, Row[]> = {
    layer: [0, 1].map(i => ({ layer_id: String(i), conductor_index: String(i), is_conductor: '1' })),
    area_figure: [{ figure_name: 'board_outline', width_mm: '80000000', height_mm: '55000000' }],
    layer_stack: [
      { layer_type: 'signal', thickness: '0.035' },
      { layer_type: 'dielectric', thickness: '0.73', material: 'FR-4' },
      { layer_type: 'signal', thickness: '0.035' },
      { layer_type: 'soldermask', thickness: '0.01' },
    ],
    trace_segment: [{ layer_id: '1', width_mm: '125000' }, { layer_id: '3000', width_mm: '200' }],
    via: [{ padstackdef_id: '5' }],
    object_node: [{ id: '20', object_id: '5' }, { object_id: '7', parent_node_id: '20' }],
    drill_geometry: [{ id: '7', diameter_mm: '300000' }],
  };
  return { tables, rows: (name: string) => tables[name] || [] } as unknown as Fixture;
}

test('orders total the V5 physical stack including mask and exclude non-copper traces', () => {
  const project = fixture();
  assert.deepEqual(pcbOrderFacts(project), {
    layers: 2, widthMm: 80, heightMm: 55, thicknessMm: 0.81, outerOz: 1, innerOz: undefined,
    minTrackMm: 0.125, minViaDrillMm: 0.3, materials: ['FR-4'], warnings: [],
  });
  project.tables.project_meta = [{ key: 'altium_stack_defaults', value: 'copper' }];
  assert.equal(pcbOrderFacts(project).thicknessMm, undefined);
  assert.equal(pcbOrderFacts(project).outerOz, undefined);
  project.tables.area_figure.push({ figure_name: 'board_cutout', width_mm: '81000000' });
  assert.throws(() => pcbOrderFacts(project), /超出板框/);
  project.tables.area_figure = [];
  assert.throws(() => pcbOrderFacts(project), /板框/);
});

test('board dimensions include native arc extrema only on the selected sweep', () => {
  const project = fixture();
  project.tables.area_figure = [{ id: '1', figure_name: 'board_outline' }];
  project.tables.area_figure_contour = [{ id: '8', area_figure_id: '1' }];
  const arc = { contour_id: '8', segment_type: '2', clockwise: '0', cx: '0', cy: '0',
    radius: '5000000', x1: '-3000000', y1: '4000000', x2: '3000000', y2: '4000000' };
  project.tables.area_figure_segment = [arc, { contour_id: '8', x1: arc.x2, y1: arc.y2, x2: arc.x1, y2: arc.y1 }];
  const dimensions = () => {
    const { widthMm, heightMm } = pcbOrderFacts(project);
    return [widthMm, heightMm];
  };
  assert.deepEqual(dimensions(), [10, 9]);
  arc.clockwise = '1';
  assert.deepEqual(dimensions(), [6, 1]);
  arc.x2 = arc.x1;
  project.tables.area_figure_segment = [arc];
  assert.deepEqual(dimensions(), [10, 10]);
  arc.radius = '0';
  assert.throws(dimensions, /圆弧/);
});

test('V5 physical page, mixed units and profile segments override cached dimensions', () => {
  const project = fixture();
  project.tables.layer_stack_template = [{ id: '1', is_current: '1' }];
  project.tables.layer_stack = [
    { page_name: 'Electrical', layer_type: 'Conductor', thickness: '9' },
    { page_name: 'Physical', layer_type: 'Conductor', thickness: '35μm' },
    { page_name: 'physical', layer_type: 'Core', thickness: '30mil' },
    { page_name: 'Physical', layer_type: 'Conductor', thickness: '0,070 mm' },
  ].map((row, ordinal) => ({ ...row, template_id: '0', ordinal: String(ordinal) }));
  project.tables.area_figure = [{ id: '1', figure_type: '3', width_mm: '1', height_mm: '1' }];
  project.tables.area_figure_contour = [{ id: '8', area_figure_id: '1' }];
  project.tables.area_figure_segment = [
    { contour_id: '8', x1: '1000000', y1: '0', x2: '4000000', y2: '0' },
    { contour_id: '8', x1: '4000000', y1: '0', x2: '4000000', y2: '2000000' },
    { contour_id: '8', x1: '4000000', y1: '2000000', x2: '1000000', y2: '0' },
  ];
  const facts = pcbOrderFacts(project);
  assert.equal(facts.widthMm, 3);
  assert.equal(facts.heightMm, 2);
  assert.equal(facts.thicknessMm, 0.867);
  assert.equal(facts.outerOz, 2);
});

test('rejects blind, buried and micro vias', () => {
  const project = fixture();
  project.tables.via = [{ padstackdef_id: '5', is_blind_buried: '1' }];
  assert.throws(() => pcbOrderFacts(project), /盲埋孔/);

  project.tables.via = [{ padstackdef_id: '5', ismicro: '1' }];
  assert.throws(() => pcbOrderFacts(project), /盲埋孔|微孔/);
});

test('rejects mismatched or incomplete layer stacks', () => {
  // 铜层数与绘图不一致时直接抛错拒绝
  const mismatched = fixture();
  mismatched.tables.layer_stack = [
    { layer_type: 'signal', thickness: '0.035' },
    { layer_type: 'dielectric', thickness: '0.73', material: 'FR-4' },
  ];
  assert.throws(() => pcbOrderFacts(mismatched), /叠层与绘图铜层数量不一致/);

  // 缺少介质层（insulation.length < layers - 1）
  const missingDielectric = fixture();
  missingDielectric.tables.layer_stack = [
    { layer_type: 'signal', thickness: '0.035' },
    { layer_type: 'signal', thickness: '0.035' },
    { layer_type: 'soldermask', thickness: '0.01' },
  ];
  const missingDielectricFacts = pcbOrderFacts(missingDielectric);
  assert.equal(missingDielectricFacts.thicknessMm, undefined);
  assert.equal(missingDielectricFacts.outerOz, 1);

  // 介质层厚度缺失或非正
  const badDielectric = fixture();
  badDielectric.tables.layer_stack[1] = { layer_type: 'dielectric', thickness: '0', material: 'FR-4' };
  const badDielectricFacts = pcbOrderFacts(badDielectric);
  assert.equal(badDielectricFacts.thicknessMm, undefined);
  assert.equal(badDielectricFacts.outerOz, 1);

  // 铜层厚度缺失或非正
  const badCopper = fixture();
  badCopper.tables.layer_stack[0] = { layer_type: 'signal', thickness: '' };
  const badCopperFacts = pcbOrderFacts(badCopper);
  assert.equal(badCopperFacts.thicknessMm, undefined);
  assert.equal(badCopperFacts.outerOz, undefined);

  // 空叠层表
  const emptyStack = fixture();
  emptyStack.tables.layer_stack = [];
  const emptyStackFacts = pcbOrderFacts(emptyStack);
  assert.equal(emptyStackFacts.thicknessMm, undefined);
  assert.equal(emptyStackFacts.outerOz, undefined);
  assert.equal(emptyStackFacts.innerOz, undefined);
});
