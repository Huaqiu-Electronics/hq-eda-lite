import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fractureIsland } from "../src/kicad/fractureRing";
import { inflateLegacyZoneFills, simplifyLegacyChain } from "../src/kicad/legacyZoneFill";
import { applyPadRules } from "../src/kicad/padRules";
import type { KicadBoard } from "../src/kicad/types";

const ring = (...points: number[][]) => points.map(([x, y]) => ({ x, y }));

test("KiCad 水平桥可以落在前一个孔的边上，输入孔序不决定连接顺序", () => {
  const outer = ring([0,0], [40,0], [40,30], [0,30]);
  const left = ring([5,5], [5,20], [10,20], [10,5]);
  const right = ring([15,8], [15,12], [20,12], [20,8]);
  assert.deepEqual(fractureIsland(outer, [right, left]), [
    ...outer, ...ring([0,5], [5,5], [5,20], [10,20], [10,8]),
    ...right, ...ring([15,8], [10,8], [10,5], [5,5], [0,5]),
  ]);
  assert.equal(fractureIsland(outer, [ring([-3,2], [-3,4], [-1,4])]), null);
});

test("KiCad 在斜边上按整数增量取整，半纳米远离零", () => {
  const hole = ring([6,5], [6,7], [8,7], [8,5]);
  for (const x of [-3, 3]) {
    const outer = ring([0,0], [20,0], [20,10], [x,10]);
    const result = fractureIsland(outer, [hole])!;
    const cut = { x: Math.sign(x), y: 5 };
    assert.deepEqual(result[4], cut);
    assert.deepEqual(result.at(-1), cut);
  }
});

test("KiCad 旧版按层合并重叠岛，奇数纳米线宽先整除再外扩", () => {
  const square = (x: number, layer: string) => ({ layer, pts: ring(
    [x,0], [x+2,0], [x+2,2], [x,2]).map(p => ({ xMm:p.x, yMm:p.y })) });
  const result = inflateLegacyZoneFills([
    square(0,"F.Cu"), square(1,"F.Cu"), square(0,"B.Cu"), square(5,"F.Cu"),
  ], "F.Cu", 0.200001);
  const bounds = result.map(r => {
    const xs = r.pts.map(pt => Math.round(pt.xMm * 1e6));
    return [r.layer, Math.min(...xs), Math.max(...xs)];
  });
  assert.deepEqual(bounds.sort(), [["B.Cu",-100000,2100000], ["F.Cu",-100000,3100000], ["F.Cu",4900000,7100000]]);
});

test("焊盘继承封装模式，显式禁连独立生效，热桥新旧键按源顺序解析", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"kicad-thermal-"));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const file = path.join(dir,"board.kicad_pcb");
  const board = { setup: {}, footprints: [{ pads: [{}, {}, {}] }] } as KicadBoard;
  const read = (mode: string) => {
    fs.writeFileSync(file, `(kicad_pcb (module J (zone_connect 3)
      (pad 1 (zone_connect -1) (thermal_width 0.3))
      (pad 2 (zone_connect ${mode}) (thermal_bridge_width 0.4) (thermal_width 0.2))
      (pad 3 (zone_connect 1) (thermal_width 0.3) (thermal_bridge_width 0.5))))`);
    applyPadRules(board, file);
  };
  read("0");
  assert.deepEqual(board.footprints[0].pads.map(p => [p.zoneConnect, p.thermalWidthMm]),
    [[3,0.3], [0,0.2], [1,0.5]]);
  assert.throws(() => read("1oops"), /zone_connect/);
});

test("旧版拆桥前按 KiCad 的整数平方距离判断，真实短边及弧不丢失", () => {
  const chain = (x: number) => ring([0,0], [1,1], [x,1], [x,10], [0,10], [0,0])
    .map(p => ({ xMm: p.x / 1e6, yMm: p.y / 1e6 }));
  // 到斜边的距离平方分别为 4/10、9/17 IU²，取整后前者为零，后者为一。
  const a = chain(3), b = chain(4);
  assert.deepEqual(simplifyLegacyChain(a), [a[0], a[2], a[3], a[4]]);
  assert.deepEqual(simplifyLegacyChain(b), b.slice(0, -1));
  assert.equal(a.length, 6);
  const arc = a.map((p, i) => ({ ...p, isArc: i === 1 }));
  assert.deepEqual(simplifyLegacyChain(arc), arc);
});

test("旧版简化跨越闭合边，保留回头的往返桥", () => {
  const a = ring([0,0], [10,0], [10,10], [0,10], [0,6], [4,6], [0,6], [0,3])
    .map(p => ({ xMm: p.x, yMm: p.y }));
  assert.deepEqual(simplifyLegacyChain(a), a.slice(0,-1));
});
