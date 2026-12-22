import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertAltiumPcbToHqpcbx, loadAltiumBoard } from "../src/altium";
import { buildTraceParentLookup } from "../src/board/copperClearance";
import { loadProject } from "../orm";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { projectToSceneGzip } from "../src/scene/fromProject";

const SAMPLE = path.resolve(
  __dirname,
  "../../temp-samples/Altium_400plus/AD001/Board.PcbDoc",
);

test("import altium PcbDoc to hqpcbx and build scene", () => {
  assert.ok(fs.existsSync(SAMPLE), "sample Board.PcbDoc missing: " + SAMPLE);
  const scanned = loadAltiumBoard(SAMPLE);
  assert.ok(scanned.nets.length >= 50);
  assert.ok(scanned.comps.length >= 50);
  assert.ok(scanned.segs.length >= 100);
  assert.ok(scanned.vias.length >= 10);
  assert.ok(scanned.pads.length >= 100);
  assert.ok(scanned.embeddedFonts.length >= 4, "EmbeddedFonts6");
  assert.ok(
    scanned.embeddedFonts.some((f) => /mister/i.test(f.familyName)),
    "MiSTer embedded",
  );

  const out = path.join(os.tmpdir(), "lite_altium_import_ad001.hqpcbx");
  const stats = convertAltiumPcbToHqpcbx({
    pcbPath: SAMPLE,
    hqpcbxPath: out,
    overwrite: true,
  });
  assert.ok(stats.trackSegs >= 100);
  assert.ok(stats.viaWritten >= 10);
  assert.ok(stats.padWritten >= 100);
  assert.ok(stats.placeWritten >= 50);

  // 从写盘结果重建对象关系，避免内存中的父路径掩盖漏写。
  const proj = loadProject(out);
  assert.ok(proj.rows("constraint_net").length >= 50);
  assert.ok(proj.rows("component_instance").length >= 50);
  const segments = proj.rows("trace_segment");
  const { parentObjOf, routesById } = buildTraceParentLookup(proj);
  // 通过外键回查源网名，不能只比较两组可能重排的数字 ID。
  const nets = new Map(proj.rows("constraint_net").map(n => [n.id, n.netname]));
  // 以原始 Track 顺序验证网络和端点，不能因相邻线段同网而合并源对象。
  const sourceTracks = scanned.segs.filter(t => !t.keepout && Math.round(t.widthMm * 1e6) > 0);
  assert.equal(segments.length, sourceTracks.length);
  assert.equal(routesById.size, segments.length);
  const used = new Set<string>();
  for (const [i, seg] of segments.entries()) {
    const route = routesById.get(parentObjOf.get(seg.id)!);
    assert.ok(route);
    assert.equal(route.segment_count, "1");
    assert.equal(nets.get(route.net_id) ?? "", sourceTracks[i]!.netName.trim());
    // 走线端点和归属必须能由正式列完整恢复。
    assert.equal(seg.raw_geom_json || "", "");
    for (const key of ["layer_id", "width_mm", "x1_mm", "y1_mm", "x2_mm", "y2_mm"]) {
      assert.equal(seg[key], route[key]);
    }
    used.add(route.id);
  }
  // 即使每条段都找到父路径，仍需排除共用或悬空的路径。
  assert.equal(used.size, segments.length);
  assert.ok(proj.rows("via").length >= 10);
  assert.ok(proj.rows("component_pin").length >= 100);
  assert.ok(proj.rows("copper_pour").length >= 1);
  assert.equal(proj.rows("project_font").length, scanned.embeddedFonts.length);
  assert.ok(
    proj.rows("graphic_label").some((r) => Number(r.font_id) > 0),
    "TTF labels bind font_id",
  );

  const gz = projectToSceneGzip(proj);
  assert.ok(gz.length > 1000);

  const { files } = projectToGerberFiles(proj, { vendor: "altium" });
  const profile = files.find((file) => file.name === "BoardOutline.GKO");
  assert.ok(profile, "exported profile");
  // 板框开槽使用切线弦，G36 内残留圆弧会改变轮廓。
  const cutouts = [...profile.data.toString().matchAll(/G36\*\s*([\s\S]*?)G37\*/g)];
  assert.equal(cutouts.length, 8, "eight filled profile cutouts");
  for (const [, cutout] of cutouts) {
    assert.doesNotMatch(cutout!, /G0[23]\*/, "cutout corners plot as tangent polygons");
  }
});