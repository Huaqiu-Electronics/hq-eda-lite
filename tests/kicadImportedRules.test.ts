import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { copperBoardGap } from "../src/service/copper/gapRules";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";

/** 导入后重新打开，检查工作库和实际送入重铺器的 DBU 数值。 */
async function prepare(t: TestContext, opts: {
  extraPad?: string; gap?: string; angle?: string; shape?: string; mode?: string; setup?: string; project?: object;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ki-rules-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "a.kicad_pcb"), hqpcbxPath = path.join(dir, "a.hqpcbx");
  if (opts.project) fs.writeFileSync(path.join(dir, "a.kicad_pro"), JSON.stringify(opts.project));
  // 圆形显示的等宽 oval 与 circle 必须保留不同的源形状。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup ${opts.setup ?? ""})
    (net 1 "GND") (net 2 "SIG")
    (footprint "J" (layer "F.Cu") (at 0 0)
      (pad "1" thru_hole ${opts.shape ?? "oval"} (at 3 3) (size 1 1) (drill 0.5)
        (layers "*.Cu" "*.Mask") (net 1 "GND") ${opts.angle ?? ""}) ${opts.extraPad ?? ""})
    (via (at 7 4) (size 1) (drill 0.5) (layers "F.Cu" "B.Cu") (net 2))
    (zone (net 1) (net_name "GND") (layer "B.Cu") (min_thickness 0.1)
      (connect_pads ${opts.mode ?? ""} ${opts.gap == null ? "" : "(clearance " + opts.gap + ")"})
      (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.4))
      (polygon (pts (xy 0 0) (xy 12 0) (xy 12 8) (xy 0 8)))))`);
  const stats = convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  await ClipperRuntime.load();
  const [zone] = new CopperBatch().list(db);
  const { plan, rules } = new CopperFillSvc().prepare(db, zone.id);
  // 直接读异网过孔的最终间距，避免仅靠源快照判断。
  const via = plan.contacts!.find(item => item.kind === "via")!;
  return { plan, rules, gap: via.clearance, edge: copperBoardGap(db, 1), stats };
}

test("KiCad 局部间距仅供追溯，普通间距、铜桥宽度和板边规则各自生效", async t => {
  // connect_pads 的 0.254 mm 仅保留来源；普通间距取工程 0.15 mm，板框取 0.2 mm。
  const r = await prepare(t, { gap: "0.254",
    project: { board: { design_settings: { rules: { min_copper_edge_clearance: 0.2, min_clearance: 0.15 } } } } });
  assert.equal(r.gap, 150000);
  assert.equal(r.edge, 200000);
  assert.equal(r.rules.values.clearance_mm, undefined);
  assert.equal(r.rules.clearance, undefined);
  assert.deepEqual(r.rules.values.source_kicad.connect_pads, ["connect_pads", ["clearance", "0.254"]]);
  assert.equal(r.plan.thermals![0].pattern, "diag");
  assert.equal(r.plan.thermals![0].width, 400000);
});

test("零间距、缺省、无效输入和过大间距分别处理", async t => {
  const zero = await prepare(t, { gap: "0" });
  assert.equal(zero.rules.clearance, undefined);
  assert.equal(zero.gap, 200000);
  assert.deepEqual(zero.rules.values.source_kicad.connect_pads, ["connect_pads", ["clearance", "0"]]);
  const r = await prepare(t, {});
  assert.equal(r.rules.clearance, undefined);
  assert.equal(r.gap, 200000);
  assert.ok(r.stats.notes.some(n => n.includes("未指定板边间距")));
  for (const gap of ["-1", "nan", "2148", "0.1 0.2"]) {
    await assert.rejects(prepare(t, { gap }), /clearance 无效/);
  }
});

test("旧版板边键不污染异网间距，板内配置优先", async t => {
  // 旧键没有 min_ 前缀，仍然不能作为普通异网间距。
  const project = { design_settings: { copper_edge_clearance: 0.35 } };
  const r = await prepare(t, { project });
  assert.equal(r.edge, 350000);
  assert.equal(r.gap, 200000);
  assert.equal((await prepare(t, { project, setup: "(min_copper_edge_clearance 0)" })).edge, 0);
});

test("铜区不得放宽工程最小间距和网类规则", async t => {
  const project = { board: { design_settings: { rules: { min_clearance: 0.32 } } },
    net_settings: { classes: [{ name: "Default", clearance: 0.21 }] } };
  assert.equal((await prepare(t, { gap: "0.1", project })).gap, 320000);
  assert.equal((await prepare(t, { gap: "0.508", project })).gap, 320000);
});

test("焊盘形状和局部角度不改写铜区模式，直连与隔离不生成热桥", async t => {
  const circle = await prepare(t, { shape: "circle", angle: "(thermal_bridge_angle 0)" });
  assert.equal(circle.plan.thermals![0].pattern, "diag");
  const oval = await prepare(t, { angle: "(thermal_bridge_angle 45)" });
  assert.equal(oval.plan.thermals![0].pattern, "diag");
  for (const mode of ["yes", "no"]) {
    assert.equal((await prepare(t, { mode })).plan.thermals?.length ?? 0, 0);
  }
});

test("铜区间距跨越不同网类时不降低更严格的规则", async t => {
  // SIG 的 0.42 mm 直接来自网类矩阵，GND 铜区的 0.254 mm 仅保留为来源快照。
  const project = { net_settings: {
    classes: [{ name: "Default", clearance: 0.2 }, { name: "Signal", clearance: 0.42 }],
    netclass_assignments: { SIG: "Signal" },
  } };
  const r = await prepare(t, { gap: "0.254", project });
  assert.equal(r.gap, 420000);
  assert.ok(!r.stats.notes.some(n => n.includes("最严值")));
  assert.equal(r.rules.values.clearance_mm, undefined);
});

test("焊盘 thermal_bridge_angle 不转换为有效热桥模式", async t => {
  const r = await prepare(t, { angle: "(thermal_bridge_angle 30)" });
  assert.equal(r.plan.thermals![0].pattern, "diag");
  assert.equal(r.plan.thermals![0].bridgeAngleDeg, undefined);
  assert.equal((await prepare(t, { angle: "(thermal_bridge_angle invalid)" })).plan.thermals![0].pattern, "diag");
});

test("同一 KiCad 铜区的圆形和长圆通孔统一继承 through 模式", async t => {
  const extraPad = '(pad "2" thru_hole circle (at 6 3) (size 1 1) (drill 0.5) (layers "*.Cu" "*.Mask") (net 1 "GND"))';
  const r = await prepare(t, { extraPad });
  assert.deepEqual(r.plan.thermals!.map(p => p.pattern), ["diag", "diag"]);
  const explicit = await prepare(t, { angle: "(thermal_bridge_angle 45)",
    extraPad: extraPad.slice(0, -1) + " (thermal_bridge_angle 0))" });
  assert.deepEqual(explicit.plan.thermals!.map(p => [p.pattern, p.bridgeAngleDeg]), [["diag", undefined], ["diag", undefined]]);
});
