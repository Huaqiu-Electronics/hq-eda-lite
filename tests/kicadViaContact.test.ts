import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { viaPadDiametersByLayer } from "../src/board/objectViews";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { convertKicadForGerber } from "../src/kicad/convert";

// 同一条圆弧同时提供两个反例。弦上有一个孔，实际弧线上有另一个孔。
// 直线从第三个过孔的外径内穿过，但没有碰到孔壁，第四个孔则由源铜区指定连接。
function board(): string {
  const via = (x: number, y: number, layer = "") =>
    `(via (at ${x} ${y}) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu")
       (remove_unused_layers yes) (keep_end_layers yes)
       (zone_layer_connections ${layer}) (net 1))`;
  return `(kicad_pcb (version 20241229) (generator "pcbnew")
    (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal))
    (setup) (net 0 "") (net 1 "GND")
    ${via(10, 10)} ${via(10, 12)} ${via(20, 10)} ${via(30, 10, '"In2.Cu"')}
    (arc (start 8 10) (mid 10 12) (end 12 10) (width 0.05) (layer "In1.Cu") (net 1))
    (segment (start 18 10.23) (end 22 10.23) (width 0.05) (layer "In1.Cu") (net 1)))`;
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 仅按真实弧段、钻孔和显式铺铜连接保留内层过孔盘`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-via-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "contact.kicad_pcb");
    const hq = path.join(dir, "contact.hqpcbx");
    fs.writeFileSync(pcb, board());
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, hq], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: hq });

    const p = loadProject(hq);
    const diameters = viaPadDiametersByLayer(p);
    const layers = p.rows("via").map(v => {
      const pads = diameters.get(v.padstackdef_id);
      assert.ok(pads);
      return [Number(v.x_mm), Number(v.y_mm), [...pads.keys()].map(Number).sort()];
    }).sort((a, b) => Number(a[0]) - Number(b[0]) || Number(b[1]) - Number(a[1]));
    assert.deepEqual(layers, [
      [10000000, -10000000, [0, 3]], [10000000, -12000000, [0, 1, 3]],
      [20000000, -10000000, [0, 3]], [30000000, -10000000, [0, 2, 3]],
    ]);
    // 导出不应再次根据直线或弦补回已移除的盘。
    const { files } = projectToGerberFiles(p);
    for (const suffix of [".G1", ".G2"]) {
      const f = files.find(file => file.name.endsWith(suffix));
      assert.ok(f);
      assert.equal(f.data.toString().match(/D03\*/g)?.length, 1);
    }
  });
}

/** 覆盖盲埋孔、条件铜环、整数纳米相切和近似孔径不共栈。 */
function connectedViasBoard(): string {
  const clipped = (x: string, keep: boolean) =>
    `(via (at ${x} 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu")
       (remove_unused_layers yes) (keep_end_layers ${keep ? "yes" : "no"})
       (zone_layer_connections "F.Cu") (net 1))`;
  const fixed = (x: string, size = "0.6", drill = "0.3") =>
    `(via (at ${x} 10) (size ${size}) (drill ${drill}) (layers "F.Cu" "B.Cu") (net 1))`;
  return `(kicad_pcb (version 20241229) (generator "pcbnew")
    (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal))
    (setup) (net 0 "") (net 1 "GND")
    ${clipped("10", true)}
    (via blind (at 10.1 10) (size 0.6) (drill 0.3) (layers "In1.Cu" "F.Cu") (net 1))
    ${clipped("20", false)} ${clipped("20.4", false)}
    ${clipped("30", false)} ${fixed("30.45")}
    ${clipped("40", false)} ${fixed("40.449999")}
    ${fixed("50", "0.600001")} ${fixed("60", "0.6", "0.300001")})`;
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 同网过孔仅在重叠层判交并保留纳米孔径`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-via-span-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "via.kicad_pcb"), hq = path.join(dir, "via.hqpcbx");
    fs.writeFileSync(pcb, connectedViasBoard());
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, hq], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: hq });
    const p = loadProject(hq);
    const diameters = viaPadDiametersByLayer(p);
    const stack = (x: number) => p.rows("via").find(v => +v.x_mm === Math.round(x * 1e6))!.padstackdef_id;
    const layers = (x: number) => [...diameters.get(stack(x))!.keys()].map(Number).sort();
    assert.deepEqual(layers(10), [0, 1, 3]); // 盲孔只跨顶层与内一层。
    assert.deepEqual(layers(20), [0]); // 两孔只有盘相交，钻孔未接触。
    assert.deepEqual(layers(30), [0]); // 孔壁与常驻铜环恰好相切。
    assert.deepEqual(layers(40), [0, 1, 2, 3]); // 相交 1 nm。
    assert.equal(new Set([stack(40.449999), stack(50), stack(60)]).size, 3);
    assert.equal(Number(diameters.get(stack(50))!.get("0")), 600001);
    // 两路重读后再检查实际导出，不能补回未连接的内二层铜环。
    const { files } = projectToGerberFiles(p);
    const inner = files.find(f => f.name.endsWith(".G2"))!.data.toString();
    const flashes = Array.from(inner.matchAll(/X(-?\d+)Y(-?\d+)D03\*/g),
      m => [Number(m[1]), Number(m[2])]).sort((a, b) => a[0] - b[0]);
    assert.deepEqual(flashes, [30450000, 40000000, 40449999, 50000000, 60000000]
      .map(x => [x, -10000000]));
  });
}
