import assert from "node:assert/strict";
import test from "node:test";
import { resolveThermalPins, ringContainsPin } from "../src/allegro/thermalConnection";
import { emptyPt, type AllegroBoard } from "../src/allegro/types";

// 首尾明确重复，首点也携带了末弧属性。闭合边只参与一次。
const hole = [[2, 0], [0, 2], [-2, 0], [0, -2], [2, 0]].map(([xMm, yMm]) =>
  ({ ...emptyPt(), xMm, yMm, isArc: true, radiusMm: 2 }));
const outer = [[-4, -4], [4, -4], [4, 4], [-4, 4]].map(([xMm, yMm]) =>
  ({ ...emptyPt(), xMm, yMm }));

function source() {
  const layer = { layerIndex: 1, sizeXMm: 2, sizeYMm: 2, figType: 2, outline: [],
    antipad: { fig: 2, w: 5, h: 5, x: 0, y: 0 }, thermalSizeXMm: 5, thermalSizeYMm: 5 };
  // 两个实例共用一份层几何，第二个实例落在同网实铜上。
  const pin = { drillMm: 3, boardLevel: true, xMm: 0, yMm: 0, netName: "GND", layerGeometries: [layer] };
  return {
    segLayout16: true, segs: [], comps: [], vias: [], copperCount: 3,
    plotNegByLayer: [false, false, false], viaSuppressByLayer: [false, true, false],
    suppressDynamicByLayer: [false, false, false],
    pours: [{ layerIndex: 1, netName: "GND", pts: outer, holes: [structuredClone(hole)] }],
    pads: [pin, { ...pin, xMm: 3 }],
  } as unknown as AllegroBoard;
}

test("显式闭环与去重闭环对圆心的包含判定一致，圆周保持未决", () => {
  assert.equal(ringContainsPin(hole, 0, 0), true);
  assert.equal(ringContainsPin(hole.slice(0, -1), 0, 0), true);
  assert.equal(ringContainsPin(hole, 2000000, 0), undefined);
});

test("仅省略同心孔内已隔离实例的 Regular，同栈其他实例及热槽和避让槽保持原值", () => {
  const b = source();
  const before = b.pads[0]!.layerGeometries[0]!;
  resolveThermalPins(b);
  assert.deepEqual(b.pads[0]!.layerGeometries[0], { ...before, suppressRegular: true });
  assert.equal(b.pads[1]!.layerGeometries[0], before);
});

test("保留未用盘、其它岛、同网走线、非整圆和 DYNAMIC 都不得走隔离规则", () => {
  // 从同一有效隔离样例出发，逐项改变一条必要条件。
  const edits: ((b: AllegroBoard) => void)[] = [
    b => { b.pads[0]!.keepUnusedInternal = true; },
    b => { b.pours.push({ ...b.pours[0]!, holes: [] }); },
    b => { b.segs.push({ layerIndex: 1, netName: "GND" } as AllegroBoard["segs"][number]); },
    b => { b.pours[0]!.holes[0]![2]!.isArc = false; },
    b => { b.suppressDynamicByLayer[1] = true; },
    b => { b.viaSuppressByLayer[1] = false; },
    b => { b.pads[0]!.drillMm = 4; },
    b => { b.pads[0]!.drillMm = 1; },
  ];
  for (const edit of edits) {
    const b = source();
    edit(b);
    resolveThermalPins(b);
    assert.equal(b.pads[0]!.layerGeometries[0]!.suppressRegular, undefined, String(edit));
  }
});
