import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertAllegroBrdToHqpcbx } from "../src/allegro";
import { loadProject } from "../orm";
import { buildTraceParentLookup } from "../src/board/copperClearance";

// 与导入套件使用相同的真实样板。每次独立创建工程，防止旧转换结果掩盖回归。
const boards = path.resolve(__dirname, "../../temp-samples/Allegro_400plus_50/boards");
for (const [name, expected] of [
  ["28_Kinoma-LCD", [[11, 2], [11, 2], [11, 2]]],
  ["29_Kinoma-Create-v2", [[4, 0], [27, 5]]],
] as const) {
  test(`Native16 ${name} 板级胶片独立闭环和字块`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allegro-film-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hqpcbxPath = path.join(dir, "film.hqpcbx");
    convertAllegroBrdToHqpcbx({ brdPath: path.join(boards, name, "board.brd"), hqpcbxPath });
    const p = loadProject(hqpcbxPath);
    const figures = p.rows("area_figure").filter(f => f.figure_name?.startsWith("allegro_film_outline_"));
    const contours = p.rows("area_figure_contour");
    const segments = p.rows("area_figure_segment");
    // 逐环检查端点，避免将同尺寸的独立板框合并，或把弧离散成直线。
    const counts = figures.map(f => {
      const rings = contours.filter(c => c.area_figure_id === f.id);
      assert.equal(rings.length, 1);
      const edges = segments.filter(s => s.contour_id === rings[0]!.id)
        .sort((a, b) => Number(a.seq_no) - Number(b.seq_no));
      edges.forEach((edge, i) => {
        const next = edges[(i + 1) % edges.length]!;
        assert.deepEqual([Number(edge.x2), Number(edge.y2)], [Number(next.x1), Number(next.y1)]);
        if (Number(edge.segment_type) === 2) assert.ok(Number(edge.radius) > 0);
      });
      return [edges.length, edges.filter(e => Number(e.segment_type) === 2).length] as const;
    });
    assert.deepEqual(counts.sort((a,b) => a[0]-b[0]), expected);
    // 每个段在对象树中拥有唯一父路径。网号必须能从正式字典还原，空网例外。
    const { parentObjOf, routesById } = buildTraceParentLookup(p);
    const nets = new Set(p.rows("constraint_net").map(n => n.id));
    if (name === "29_Kinoma-Create-v2") {
      // 两个独立地层通过同一 BRANCH 指向 GND。SHAPE 后紧邻的 0x26
      // 与另一网络载荷中的键碰撞，绝不能成为本铜岛的网络依据。
      const netNames = new Map(p.rows("constraint_net").map(n => [n.id, n.netname]));
      for (const layer of [1, 4]) {
        const islands = p.rows("copper_pour").filter(r => Number(r.layer_id) === layer);
        assert.deepEqual(islands.map(r => netNames.get(r.net_id)), ["GND"]);
      }
    }
    const next = new Map<string, number>();
    assert.ok(routesById.size > 0);
    for (const row of p.rows("trace_segment")) {
      const parent = routesById.get(parentObjOf.get(row.id)!);
      assert.ok(parent);
      assert.ok(Number(parent.net_id) <= 0 || nets.has(parent.net_id));
      assert.equal(Number(row.layer_id), Number(parent.layer_id));
      const seq = next.get(parent.id) ?? 0;
      assert.equal(Number(row.seq_no), seq);
      next.set(parent.id, seq + 1);
    }
    for (const route of routesById.values()) {
      assert.equal(next.get(route.id), Number(route.segment_count));
    }
    for (const table of ["area_figure", "copper_pour", "pad_geometry", "trace_segment"] as const) {
      assert.ok(p.rows(table).every(r => !r.raw_geom_json && !r.fill_options_json));
    }
    // 不能在外层列为空时把配方或轮廓转移到基础属性中。
    for (const row of p.rows("copper_pour")) {
      const props = JSON.parse(row.properties_json!);
      assert.equal(props.version, 1);
      for (const key of ["raw_geom_json", "fill_options_json", "raw_pin_obj"])
        assert.ok(!Object.hasOwn(props, key));
    }
    // 字块按胶片展开。直接检查导入端的尺度，四位小数会在字间累积误差。
    const labels = p.rows("graphic_label").filter(l => l.text === "cut out");
    // 逐层校验 OUTLINE，29 的两面钢网和制板图均显式声明了板框，任何工艺层都不能抵消缺失的铜层。
    const ids = labels.map(l => Number(l.layer_id)).sort((a,b) => a-b);
    assert.deepEqual(ids,name === "29_Kinoma-Create-v2" ? [0,1,2,3,4,5,6,7,1000,1001,1002,1003,1004,1005,2002,2003,6000] : []);
    for (const label of labels) {
      const metrics = JSON.parse(label.properties_json!);
      assert.equal(Number(label.stroke_width_mm), 152400);
      assert.equal(Math.round(metrics.charWidthMm * 1e6), 1518920);
      assert.equal(Math.round(metrics.fixedAdvanceMm * 1e6), 2029460);
    }
  });
}
