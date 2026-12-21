import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { loadProject } from "../orm";
import { convertKicadToGerber } from "../src/cli/convert";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { convertKicadForGerber } from "../src/kicad/convert";
import { createGerbvSession } from "../src/export/gerbvSession";
import { renderGerbvCopperPours } from "../src/export/gerbvCopperPours";
import { createGerbvPadState } from "../src/export/gerbvPadState";
import { renderGerbvPins } from "../src/export/gerbvPins";
import { MASK_LAYER_TOP } from "../src/export/gerbvCommon";

test("KiCad Gerber 只按各层实际铜岛出图，不根据铺铜和热连接参数重建", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-gerber-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pcb = path.join(dir, "board.kicad_pcb");
  const hqpcbx = path.join(dir, "board.hqpcbx"), out = path.join(dir, "board.zip");
  // 第一岛通过往返桥描述内孔，第二岛独立。背面只有 BASE，必须保持无铜。
  async function plot(mode: string, gap: number) {
    fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "GND")
      (footprint "Test" (layer "F.Cu") (at 14.5 0.75)
        (pad "1" smd circle (at 0 0) (size 0.3 0.3) (layers "F.Cu") (net 1 "GND")))
      (zone (net 1) (net_name "GND") (layers "F&B.Cu")
        (connect_pads ${mode} (clearance 0.2)) (min_thickness 0.1)
        (fill yes (thermal_gap ${gap}) (thermal_bridge_width 0.2))
        (polygon (pts (xy 10 0) (xy 9 -1) (xy 10 -1) (xy 10.000001 0) (xy 30 0) (xy 30 10) (xy 10 10)))
        (filled_areas_thickness no)
        (filled_polygon (layer "F.Cu") (pts (xy 12 0) (xy 16 0) (xy 16 1)
          (xy 15 1) (xy 15 0.5) (xy 14 0.5) (xy 14 1) (xy 15 1)
          (xy 16 1) (xy 16 2) (xy 12 2)))
        (filled_polygon (layer "F.Cu") (island) (pts (xy 18 1) (xy 19 1) (xy 19 2) (xy 18 2)))))`);
    await convertKicadToGerber({ pcb, hqpcbx, out, overwrite: true, skipHqpcbx: false });
    const p = loadProject(hqpcbx);
    const pours = p.rows("copper_pour");
    assert.equal(pours.length, 2);
    assert.ok(pours.every(r => !r.raw_geom_json && !r.fill_options_json));
    const actual = p.rows("copper_pour_geometry").filter(g => g.geom_role === "ACTUAL");
    assert.equal(actual.length, 1);
    const regions = p.rows("copper_pour_region").filter(r => r.geometry_id === actual[0].id);
    assert.deepEqual(regions.map(r => Number(r.seq_no)), [0, 1]);
    // 两层各七条 BASE 边。1 nm 的差不能被浮点容差解释成提前闭合。
    const segments = p.rows("copper_pour_segment");
    assert.equal(segments.filter(s => Number(s.x1) === 10000001).length, 2);
    assert.equal(segments.length, 2 * 7 + 11 + 4);
    const zip = await JSZip.loadAsync(fs.readFileSync(out));
    const front = await zip.file("board/CopperTop.GTL")!.async("string");
    const back = await zip.file("board/CopperBottom.GBL")?.async("string");
    assert.equal(front.match(/G36\*/g)?.length, 2);
    assert.equal(front.match(/D03\*/g)?.length, 1);
    assert.doesNotMatch(back ?? "", /G36\*/);
    return front;
  }
  // 使用相同填充缓存，改变规则不能改变任一 Gerber 绘制指令。
  assert.equal(await plot("yes", 0.3), await plot("no", 0.6));
  const edit = path.join(dir, "edit.hqpcbx");
  convertKicadPcbToHqpcbx({ kicadPath: pcb, hqpcbxPath: edit });
  assert.ok(loadProject(edit).rows("copper_pour").every(r => JSON.parse(r.raw_geom_json).source_kicad));
});

test("有最小阻焊桥宽时，环形开窗保留内孔及孔内独立焊盘", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-mask-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pcb = path.join(dir, "ring.kicad_pcb"), hqpcbx = path.join(dir, "ring.hqpcbx");
  // 锚盘位于圆环上，圆心另有一个与圆环分离的焊盘。二者在阻焊开窗中仍应分离。
  fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (39 "F.Mask" user))
    (setup (pad_to_mask_clearance 0.05) (solder_mask_min_width 0.1)) (net 0 "")
    (footprint "Ring" (layer "F.Cu") (at 10 10)
      (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
      (pad "1" smd custom (at 2 0) (size 0.3 0.3) (layers "F.Cu" "F.Mask")
        (options (clearance outline) (anchor circle))
        (primitives (gr_circle (center -2 0) (end 0 0) (width 0.4) (fill no))))
      (pad "2" smd circle (at 0 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask"))))`);
  await convertKicadToGerber({ pcb, hqpcbx, out: path.join(dir, "ring.zip") });
  const project = loadProject(hqpcbx);
  assert.ok(project.rows("pad_geometry").every(g => !g.raw_geom_json));
  const session = createGerbvSession(project);
  const copper = renderGerbvCopperPours(session);
  const pads = createGerbvPadState({ ...session, ...copper });
  renderGerbvPins({ ...session, ...copper, ...pads });
  const merged = () => pads.mergeMaskOpenings(pads.maskOpenings.get(MASK_LAYER_TOP)!);
  assert.deepEqual(merged().map(p => p.holes.length).sort(), [0, 1]);
  // 另加一个空心描边和一个笔宽等于直径的圆点。只应多出一个孔。
  pads.pushMaskStrokeCircle(MASK_LAYER_TOP, 20000000, -10000000, 3, 0.4);
  pads.pushMaskStrokeCircle(MASK_LAYER_TOP, 30000000, -10000000, 1, 1);
  assert.deepEqual(merged().map(p => p.holes.length).sort(), [0, 0, 1, 1]);
});

// 配置 HQPCB_CLI 时，对两个导入器执行相同的落库断言，默认无需安装原生程序。
for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 锚盘内缩至零时仍按有效轮廓计算阻焊尺寸`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-anchor-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "anchor.kicad_pcb"), out = path.join(dir, "anchor.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (39 "F.Mask" user))
      (setup) (net 0 "")
      (footprint "Anchor" (layer "F.Cu") (at 10 10)
        (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
        (pad "1" smd custom (at 0 0) (size 0.02 0.02) (layers "F.Cu" "F.Mask")
          (solder_mask_margin -0.08) (options (clearance outline) (anchor circle))
          (primitives (gr_poly (pts (xy -0.3 -0.2) (xy 0.3 -0.2) (xy 0.3 0.2)
            (xy -0.3 0.2)) (width 0) (fill yes))))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    const mask = p.rows("pad_geometry").find(g => g.layer_scope === "Solder_Top");
    assert.ok(mask && !mask.raw_geom_json);
    const ring = p.rows("pad_geometry_contour").find(c => c.pad_geometry_id === mask.id);
    assert.ok(ring);
    const edges = p.rows("pad_geometry_contour_segment").filter(s => s.contour_id === ring.id);
    const span = (values: number[]) => Math.max(...values) - Math.min(...values);
    // 负余量限制为锚盘短边的一半，矩形两侧各内缩 10000 DBU。
    assert.deepEqual([span(edges.map(e => Number(e.x1))), span(edges.map(e => Number(e.y1)))],
      [580000, 380000]);
    assert.deepEqual([Number(mask.width_mm), Number(mask.height_mm)], [580000, 380000]);
  });
}

// 版本 1 的 QR 码共 21 格。阴文三个定位器各有 5×5 的岛和同心 3×3 的孔。
// 直接核对转换后的轮廓归属，避免仅凭外框、总面积或 G36 数量判断。
for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 阴文定位器的孔内岛保留直接孔`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-nested-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "nested.kicad_pcb"), out = path.join(dir, "nested.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20260206) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
      (setup) (net 0 "")
      (barcode (at 20.5 20.5 0) (layer "F.SilkS") (size 21 21)
        (text "A") (type qr) (ecc_level M) (hide yes) (knockout yes) (margins 1 1)))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    assert.ok(p.rows("area_figure").every(a => !a.raw_geom_json));
    const rings = p.rows("area_figure_contour").map(c => {
      const edges = p.rows("area_figure_segment").filter(e => e.contour_id === c.id);
      const x = edges.map(e => Number(e.x1) / 1e6);
      const y = edges.map(e => -Number(e.y1) / 1e6);
      return { owner: c.area_figure_id, kind: Number(c.contour_type),
        box: [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)] };
    });
    for (const [x, y] of [[11, 11], [25, 11], [11, 25]]) {
      const outer = rings.find(r => r.kind === 1 && r.box.join() === [x, y, x+5, y+5].join());
      assert.ok(outer);
      const holes = rings.filter(r => r.owner === outer.owner && r.kind === 2);
      assert.deepEqual(holes.map(r => r.box), [[x+1, y+1, x+4, y+4]]);
    }
  });
}
