import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertAllegroBrdToHqpcbx, loadAllegroBoard } from "../src/allegro";
import { loadProject } from "../orm";
import { solderPadFrame } from "../src/export/gerbvPhotoplot";

const SAMPLE01 = path.resolve(
  __dirname,
  "../../temp-samples/Allegro_400plus_50/boards/01_ATE-Load-Board/board.brd",
);
const SAMPLE02 = path.resolve(
  __dirname,
  "../../temp-samples/Allegro_400plus_50/boards/02_RF-1-to-16/board.brd",
);
const SAMPLE03 = path.resolve(
  __dirname,
  "../../temp-samples/Allegro_400plus_50/boards/03_OpenCellular-FEMA/board.brd",
);

test("Native17 反向底面基准同步变换引脚锚点、偏心槽和非对称轮廓", () => {
  const board = loadAllegroBoard(path.resolve(path.dirname(SAMPLE01), "../14_DAC3XJ8X/board.brd"));
  const pin = (ref: string, num: string) => {
    const owner = board.comps.find(c => c.refdes === ref)!;
    assert.ok(owner.onBottom && owner.preFlipX);
    return board.pads.find(p => p.sourceInstKey === owner.key && p.number === num)!;
  };
  // 源 PIN 的 0°、180°、270° 分别换基到 180°、0°、90°。槽偏移仍属于局部坐标。
  const a = pin("L18", "1"), b = pin("L18", "2");
  assert.deepEqual([a.xMm, a.angleDeg, b.xMm, b.angleDeg], [1.143, 180, -1.143, 0]);
  assert.equal(a.layerGeometries.find(l => l.layerIndex === 0)!.offsetXMm, 0.0635);
  assert.equal(pin("U9", "1").angleDeg, 90);
  // 原点脚仍有方向，不能从脚位坐标推断旋转。
  const origin = pin("J22", "2");
  assert.equal(Math.abs(origin.xMm) + Math.abs(origin.yMm), 0);
  assert.equal(origin.angleDeg, 180);
  assert.ok(origin.layerGeometries.some(l => l.layerIndex === 0 && l.outline.some(p => p.isArc)));
});


test("import allegro 01 ATE-Load-Board to hqpcbx", () => {
  assert.ok(fs.existsSync(SAMPLE01), "sample board.brd missing: " + SAMPLE01);
  const scanned = loadAllegroBoard(SAMPLE01);
  assert.equal(scanned.units.unitName(), "mils");
  assert.equal(scanned.units.unitsDiv, 100);
  assert.equal(scanned.copperCount, 12);
  assert.ok(scanned.nets.length >= 900, "nets " + scanned.nets.length);
  assert.ok(scanned.comps.length >= 200, "comps " + scanned.comps.length);
  assert.ok(scanned.segs.length >= 400, "segs " + scanned.segs.length);
  assert.ok(scanned.pads.length >= 1000, "pads " + scanned.pads.length);
  assert.ok(scanned.vias.length >= 500, "vias " + scanned.vias.length);
  // 自定义铜盘必须能从原生 FIG 取得轮廓，回读时还要有正式轮廓记录。
  const custom = scanned.pads.filter((pad) =>
    pad.layerGeometries.some((layer) => layer.figType === 22 && layer.outline.length >= 3),
  );
  assert.ok(custom.length >= 1, "expected a FreePoly pad");

  const out = path.join(os.tmpdir(), "lite_allegro_import_01.hqpcbx");
  const stats = convertAllegroBrdToHqpcbx({
    brdPath: SAMPLE01,
    hqpcbxPath: out,
    overwrite: true,
  });
  assert.ok(stats.trackSegs >= 400);
  assert.ok(stats.viaWritten >= 500);
  assert.ok(stats.padWritten >= 1000);
  assert.ok(stats.placeWritten >= 200);

  const proj = loadProject(out);
  // 01 的审计输出仅列外层，板内仍有十二个导体层。
  assert.equal(proj.rows("layer").filter((row) => Number(row.is_conductor)).length, 12);
  assert.ok(proj.rows("constraint_net").length >= 900);
  assert.ok(proj.rows("trace_segment").length >= 400);
  assert.ok(proj.rows("via").length >= 500);
  assert.ok(proj.rows("component_pin").length >= 1000);
  assert.ok(proj.rows("pad_geometry_contour").length >= 1);
});

test("import allegro 02 RF-1-to-16 to hqpcbx", () => {
  assert.ok(fs.existsSync(SAMPLE02), "sample board.brd missing: " + SAMPLE02);
  const scanned = loadAllegroBoard(SAMPLE02);
  assert.equal(scanned.segLayout16, false);
  assert.equal(scanned.units.unitName(), "mils");
  assert.equal(scanned.units.unitsDiv, 1000);
  assert.equal(scanned.copperCount, 2);
  assert.ok(scanned.nets.length >= 250, "nets " + scanned.nets.length);
  assert.ok(scanned.comps.length >= 250, "comps " + scanned.comps.length);
  assert.ok(scanned.pads.length >= 600, "pads " + scanned.pads.length);
  assert.ok(scanned.vias.length >= 1000, "vias " + scanned.vias.length);
  assert.ok(scanned.pours.length >= 200, "pours " + scanned.pours.length);
  // 分别检查实心极性标记和连接器框，避免总数掩盖图元误分类。
  assert.ok(scanned.gfx.length >= 30, "overlay gfx " + scanned.gfx.length);
  assert.equal(
    scanned.gfx.filter((g) => g.filled).length,
    15,
    "F7 polarity marks",
  );
  // 同一个连接器框允许按原始笔画拆分，扫描和回读都应有十七组四条边。
  const strokes = scanned.gfx.filter(g => !g.filled);
  const edgeCount = strokes.reduce((sum,g) => sum + g.pts.length - (g.closed ? 0 : 1), 0);
  assert.equal(edgeCount, 17 * 4, "connector edges");

  const out = path.join(os.tmpdir(), "lite_allegro_import_02.hqpcbx");
  const stats = convertAllegroBrdToHqpcbx({
    brdPath: SAMPLE02,
    hqpcbxPath: out,
    overwrite: true,
  });
  assert.ok(stats.pourWritten >= 200, "pourWritten " + stats.pourWritten);
  assert.ok(stats.viaWritten >= 1000, "viaWritten " + stats.viaWritten);
  assert.ok(stats.placeWritten >= 250, "placeWritten " + stats.placeWritten);
  // TOP 有 1680 次暗闪，BOTTOM 的 1032 个贯通孔两面共用。余下 648 个全为顶层引脚。
  assert.equal(stats.padWritten, 648);
  const proj = loadProject(out);
  assert.equal(proj.rows("component_pin").length, 648);
  assert.ok(proj.rows("via").length >= 1000);
  assert.equal(
    proj.rows("layer").filter((row) => Number(row.is_conductor)).length,
    2,
  );
  assert.ok(proj.rows("copper_pour").length >= 200);
  // 射频避让必须绑定到铜岛的内环，不能只验证铺铜对象总数。
  const holeContours = proj.rows("copper_pour_contour").filter((row) => Number(row.contour_type) === 2);
  assert.ok(holeContours.length >= 1, "expected ETCH VOID hole contour");
  const segs = proj.rows("copper_pour_segment");
  const holeSegN = segs.filter((s) =>
    holeContours.some((c) => String(c.id) === String(s.contour_id)),
  ).length;
  assert.ok(holeSegN >= 800, "RF clearance hole segs " + holeSegN);
  const paths = new Set(proj.rows("graphic_path").filter(r => Number(r.layer_id) === 1004).map(r => r.id));
  const edges = proj.rows("graphic_path_segment").filter(r => paths.has(r.graphic_path_id));
  assert.equal(edges.length, edgeCount);
  // 正式 DBU 端点必须精确闭合，单纯核对段数无法识别缺边和重边。
  const graph = new Map<string,Set<string>>();
  for (const r of edges) {
    const a = [r.x1_mm,r.y1_mm].join(","), b = [r.x2_mm,r.y2_mm].join(",");
    assert.equal(Number(r.segment_type),1);
    assert.notEqual(r.x1_mm === r.x2_mm, r.y1_mm === r.y2_mm);
    for (const [p,q] of [[a,b],[b,a]] as const) {
      const adjacent = graph.get(p) ?? new Set<string>();
      adjacent.add(q);
      graph.set(p,adjacent);
    }
  }
  // 每个连通分量有四个顶点，各顶点恰好连接两个不同邻点。
  assert.equal(graph.size,68);
  while (graph.size) {
    const todo = [graph.keys().next().value!];
    let vertices = 0;
    while (todo.length) {
      const point = todo.pop()!, adjacent = graph.get(point);
      if (!adjacent) continue;
      assert.equal(adjacent.size,2);
      graph.delete(point);
      todo.push(...adjacent);
      vertices++;
    }
    assert.equal(vertices,4);
  }
  // 几何只写一次，按节点父子关系还原使用该栈的实例，不能把栈数当开窗数。
  const nodes = proj.rows("object_node");
  const ids = new Map(nodes.map(n => [n.id, n.object_id]));
  const parents = new Map(nodes.map(n => [n.object_id, ids.get(n.parent_node_id)]));
  const stacks = new Set(proj.rows("pad_geometry")
    .filter(g => Number(g.layer_id) === 9100 && g.layer_scope === "SolderPad_Top")
    .map(g => parents.get(g.id)));
  const defs = proj.rows("symbol_pin_def");
  // 同目录参考图使用英寸 3.6。D15 只有 8 微英寸，逐点核对，保留同坐标的重复实例。
  const top = fs.readFileSync(path.join(path.dirname(SAMPLE02), "Gerber/01_TOP.gbr"), "utf8");
  assert.ok(top.includes("%FSLAX36Y36*MOIN*%") && top.includes("%ADD15C,.000008*%"));
  const flashes: string[] = [];
  let x = "", y = "";
  for (const match of top.split("G54D15*")[1]!.split("G54")[0]!.matchAll(/(?:X(-?\d+))?(?:Y(-?\d+))?D03\*/g)) {
    x = match[1] ?? x;
    y = match[2] ?? y;
    flashes.push([x,y].join(","));
  }
  const raw = (mm: number) => scanned.units.mmToRaw(mm);
  // 从写回后的焊盘几何沿对象节点找到引脚定义，再核对实例的绝对坐标。
  const tinyStacks = new Set(proj.rows("pad_geometry").filter(g => g.layer_scope === "Begin" &&
    Number(g.pad_use_type) === 1 && Number(g.diameter_mm) === 203).map(g => parents.get(g.id)));
  const tinyDefs = new Set(defs.filter(d => tinyStacks.has(d.padstack_def_id)).map(d => d.id));
  const centers = proj.rows("component_pin").filter(pin => tinyDefs.has(pin.symbol_pin_def_id))
    .map(pin => [raw(Number(pin.abs_x_mm) / 1e6),raw(Number(pin.abs_y_mm) / 1e6)].join(","));
  assert.equal(flashes.length, 460);
  assert.deepEqual(centers.sort(), flashes.sort());
  // 02 既无附加引脚规则，也无需重复保存尺寸、位置或胶片标志。
  assert.ok(defs.every(r => !r.raw_pin_obj));
  assert.equal(defs.filter(r => stacks.has(r.padstack_def_id)).length, 81);
  // 负片暗底以唯一设计板框为准，另一套胶片轮廓不能重复参与。
  assert.deepEqual(solderPadFrame(proj), { minX:0, minY:0, maxX:160020000, maxY:160020000 });
  // 破坏端点后，即使全部焊盘、铜岛和另一套轮廓仍在，也不能据此补框。
  const figure = proj.rows("area_figure").find(f => f.figure_name === "allegro_board_outline_0")!;
  const ring = proj.rows("area_figure_contour").find(c => c.area_figure_id === figure.id)!;
  const edge = proj.rows("area_figure_segment").find(e => e.contour_id === ring.id)!;
  edge.x2 = String(Number(edge.x2) + 1);
  assert.equal(solderPadFrame(proj), undefined);
});

test("import allegro 03 OpenCellular-FEMA Native16 pours", () => {
  assert.ok(fs.existsSync(SAMPLE03), "sample board.brd missing: " + SAMPLE03);
  const scanned = loadAllegroBoard(SAMPLE03);
  assert.equal(scanned.segLayout16, true);
  assert.equal(scanned.units.unitName(), "mils");
  assert.equal(scanned.units.unitsDiv, 1000);
  assert.equal(scanned.copperCount, 6);
  assert.ok(scanned.nets.length >= 200, "nets " + scanned.nets.length);
  assert.ok(scanned.comps.length >= 350, "comps " + scanned.comps.length);
  assert.ok(scanned.segs.length >= 1600, "segs " + scanned.segs.length);
  assert.ok(scanned.vias.length >= 1600, "vias " + scanned.vias.length);
  assert.ok(scanned.pads.length >= 900, "pads " + scanned.pads.length);
  assert.ok(scanned.pours.length >= 100, "pours " + scanned.pours.length);
  // Native16 的每个 VOID 都要从自己的实铜岛扣除。
  const holes = scanned.pours.reduce((n, p) => n + p.holes.length, 0);
  assert.ok(holes >= 1800, "pour holes " + holes);

  const out = path.join(os.tmpdir(), "lite_allegro_import_03.hqpcbx");
  const stats = convertAllegroBrdToHqpcbx({
    brdPath: SAMPLE03,
    hqpcbxPath: out,
    overwrite: true,
  });
  assert.ok(stats.pourWritten >= 100, "pourWritten " + stats.pourWritten);
  assert.ok(stats.trackSegs >= 1600, "trackSegs " + stats.trackSegs);
  assert.ok(stats.viaWritten >= 1600, "viaWritten " + stats.viaWritten);

  const proj = loadProject(out);
  assert.equal(proj.rows("layer").filter((row) => Number(row.is_conductor)).length, 6);
  assert.ok(proj.rows("copper_pour").length >= 100);
  // 层类型与铜岛数量独立，不能因平面铺铜缺失而丢掉层定义。
  const planes = proj
    .rows("layer_stack")
    .filter((r) => String(r.layer_type || "").toLowerCase() === "plane")
    .map((r) => String(r.layer_name));
  assert.ok(planes.some((n) => /gnd/i.test(n)), "expected GND plane, got " + planes.join(","));
  assert.ok(planes.some((n) => /pwr/i.test(n)), "expected PWR plane, got " + planes.join(","));
});
