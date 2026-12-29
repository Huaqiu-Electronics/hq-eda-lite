import { before } from "node:test";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
before(() => ClipperRuntime.load());
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { dbu } from "../src/board/boardEdit";
import { closeOpenedProject, openHqpcbxFile } from "../orm/openHqpcbxProject";
import { loadProject } from "../orm";
import { distPointToSegment } from "../src/board/trackGeometry";
import { CurveMath } from "../src/geometry/curveMath";
import { CLIP_CLEAR_DBU } from "../src/geometry/clipRegionBool";
import { CopperGeometry } from "../src/board/copper/copperGeometry";
import type { CopperPoint } from "../src/board/copper/storedGeometry";
import { previewSolidCopper, previewSolidCopperTracks } from "../src/service/copper/solidPreview";
import { createCopperInputCache, prepareCopperInput } from "../src/service/copper/input";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { CopperRingCodec } from "../src/board/copper/ringCodec";
import { CopperBatch } from "../src/service/copper/batch";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import { boardToCloud, projectToBoardItems } from "../src/scene/fromProject";
import { resolvePluginsRoot } from "../src/infra/paths";

function rectangle(x1: number, y1: number, x2: number, y2: number) {
  return {
    outer: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]].map(([x, y]) => ({ X: dbu(x), Y: dbu(y) })),
    holes: [],
  };
}

for (const key of ["ad_npth", "kicad_ab12", "native_npth"]) test(`${key}: NPTH keeps the hole and blocks foreign copper only on flashed layers`, () => {
  const opened = openHqpcbxFile("samples/copper_solid_compare.hqpcbx");
  assert.ok(opened.database);
  const db = opened.database;
  try {
    // 复用样板中有钻孔及双面铜盘的焊盘栈。
    db.exec(`UPDATE via SET is_mechanical=1;
      UPDATE drill_geometry SET drill_type=2;
      UPDATE padstack_def SET definition_key='${key}', drill_type=2 WHERE object_type=2;
      UPDATE symbol_pin_def SET padstack_def_id=(SELECT id FROM padstack_def WHERE object_type=2 LIMIT 1),
        padstack_object_type=2;
      UPDATE component_pin SET layer_to_id=1, is_mechanical=${key === "kicad_ab12" ? 1 : 0};`);
    const id = String(db.prepare("SELECT CAST(id AS TEXT) id FROM copper_pour").get()!.id);
    const input = prepareCopperInput(db, id);
    // 两个实例虽然引用同一焊盘栈，但位置不同；各自只提交一次物理孔。
    const holeSources = (value: typeof input) => value.mechanicalHoles.map(({ source, x, y }) => [source, x, y]);
    const expectedHoles = [["pin", 15000000, -4000000], ["via", 15000000, -9000000]];
    assert.deepEqual(holeSources(input), expectedHoles);
    assert.equal(input.padObstacles.length, 1);
    assert.equal(input.padObstacles[0].holeDbu, 0);
    assert.equal(input.padObstacles[0].drill, undefined);
    assert.ok(previewSolidCopper(db, id).islands.length > 0);
    db.exec("UPDATE component_pin SET net_id=1");
    const same = prepareCopperInput(db, id);
    assert.deepEqual(holeSources(same), expectedHoles);
    assert.equal(same.padObstacles.length + same.padAnchors.length, 0);
    assert.equal(same.viaObstacles.length + same.viaAnchors.length, 0);
    db.exec("UPDATE component_pin SET net_id=2");
    const diameter = input.mechanicalHoles[0].w;
    db.prepare("UPDATE pad_geometry SET shape_class='circle', width_mm=?, height_mm=? WHERE layer_id=0")
      .run(diameter, diameter);
    assert.equal(prepareCopperInput(db, id).padObstacles.length, 0);
    db.exec("UPDATE pad_geometry SET offset_x_mm=100000 WHERE layer_id=0");
    assert.equal(prepareCopperInput(db, id).padObstacles.length, 1);
    db.exec("UPDATE pad_geometry SET pad_use_type=0 WHERE layer_id=0");
    const noFlash = prepareCopperInput(db, id);
    assert.deepEqual(holeSources(noFlash), expectedHoles);
    assert.equal(noFlash.padObstacles.length, 0);
  } finally { db.close(); }
});

test("batch input snapshot preserves per-zone rule resolution", () => {
  const opened = openHqpcbxFile("samples/copper_solid_compare.hqpcbx");
  assert.ok(opened.database);
  const db = opened.database;
  try {
    const id = String(db.prepare("SELECT CAST(id AS TEXT) AS id FROM copper_pour").get()?.id);
    const cache = createCopperInputCache(db);
    for (const clearance of [100000, 300000]) {
      const options = { clearance };
      assert.deepEqual(prepareCopperInput(db, id, options, cache), prepareCopperInput(db, id, options));
    }
    assert.deepEqual(prepareCopperInput(db, id, {}, createCopperInputCache(db)), prepareCopperInput(db, id));
  } finally { db.close(); }
});

test("V5-aligned input skips a quantized collinear midpoint arc", () => {
  const opened = openHqpcbxFile("samples/copper_solid_compare.hqpcbx");
  assert.ok(opened.database);
  const db = opened.database;
  try {
    const pour = db.prepare("SELECT CAST(id AS TEXT) id,layer_id FROM copper_pour LIMIT 1").get()!;
    const track = db.prepare("SELECT CAST(id AS TEXT) id FROM trace_segment WHERE layer_id=? LIMIT 1").get(pour.layer_id);
    assert.ok(track);
    db.prepare(`UPDATE trace_segment SET segment_type=2,x1_mm=0,y1_mm=0,x2_mm=1000,y2_mm=1000,
      cx_mm=500,cy_mm=500,radius_mm=1000 WHERE id=?`).run(track.id);
    const input = prepareCopperInput(db, String(pour.id));
    assert.equal(input.trackObstacles.some(item => item.id === String(track.id)), false);
    assert.equal(input.trackAnchors.some(item => item.id === String(track.id)), false);
  } finally { db.close(); }
});

function insertAreaRing(db: DatabaseSync, contourId: number, seed: number, ring: CopperPoint[]) {
  const insert = db.prepare(`
    INSERT INTO area_figure_segment(id,contour_id,seq_no,x1,y1,x2,y2) VALUES(?,?,?,?,?,?,?)
  `);
  for (const [i, start] of ring.entries()) {
    const end = ring[(i + 1) % ring.length];
    insert.run(seed + i, contourId, i, start.X, start.Y, end.X, end.Y);
  }
}

test("V5 compact BASE rings produce the same solid copper as line segments", () => {
  const opened = openHqpcbxFile("samples/copper_solid_compare.hqpcbx");
  assert.ok(opened.ok && opened.database, opened.detail || "无法打开铺铜对照板");
  const db = opened.database;
  try {
    const id = String(db.prepare("SELECT CAST(id AS TEXT) AS id FROM copper_pour").get()?.id);
    const contourId = String(db.prepare("SELECT CAST(id AS TEXT) AS id FROM copper_pour_contour").get()?.id);
    const original = previewSolidCopper(db, id);
    const points = db.prepare("SELECT x1, y1 FROM copper_pour_segment WHERE contour_id=? ORDER BY seq_no").all(contourId);
    const blob = Buffer.alloc(24 + points.length * 16);
    blob.write("PCBRING1");
    blob.writeBigUInt64LE(BigInt(points.length), 8);
    for (const [index, point] of points.entries()) {
      blob.writeBigInt64LE(BigInt(point.x1 as number | bigint), 24 + index * 16);
      blob.writeBigInt64LE(BigInt(point.y1 as number | bigint), 32 + index * 16);
    }
    const checksum = [...blob.subarray(0, 16), ...blob.subarray(24)].reduce(
      (hash, byte) => ((hash ^ BigInt(byte)) * 1099511628211n) & 0xffffffffffffffffn, 14695981039346656037n,
    );
    blob.writeBigUInt64LE(checksum, 16);
    const update = db.prepare("UPDATE copper_pour_contour SET ring_data=? WHERE id=?");
    update.run(blob, contourId);
    assert.throws(() => previewSolidCopper(db, id), /copper\.ring_duplicate_material/);
    db.prepare("DELETE FROM copper_pour_segment WHERE contour_id=?").run(contourId);
    const compact = previewSolidCopper(db, id);
    assert.deepEqual(compact.islands, original.islands);
    assert.deepEqual(compact.curves, original.curves);
    assert.equal(compact.sourceRevision, original.sourceRevision);
    assert.equal(compact.fillState, original.fillState);
    blob[24] ^= 1;
    update.run(blob, contourId);
    assert.throws(() => previewSolidCopper(db, id), /copper\.ring_payload_checksum/);
  } finally {
    db.close();
  }
});

test("V5-aligned input accepts a positive-width zero-length track during repour", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-copper-worker-failure-"));
  const file = path.join(dir, "board.hqpcbx");
  fs.copyFileSync("samples/copper_solid_compare.hqpcbx", file);
  const sessions = new SessionHub({ mode: "multi", baseUrl: "http://127.0.0.1" });
  const lite = new LiteServer({ assets: path.resolve("pcbview"), plugins: resolvePluginsRoot(), sessions });
  const server = http.createServer((req, res) => {
    lite.dispatch(req, res).catch(error => { res.statusCode = 500; res.end(String(error)); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const post = (route: string, body: unknown) => fetch(`http://127.0.0.1:${address.port}${route}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const opened = await (await post("/api/pcb/open", { path: file })).json();
    assert.equal(opened.ok, true);
    sessions.documents.editDatabase(file, db => db.prepare(
      "UPDATE trace_segment SET x2_mm=x1_mm,y2_mm=y1_mm WHERE id=(SELECT id FROM trace_segment LIMIT 1)").run());
    const id = sessions.documents.readDatabase(file, db => String(db.prepare("SELECT CAST(id AS TEXT) id FROM copper_pour").get()?.id));
    const snapshot = () => sessions.documents.readDatabase(file, db => db.prepare(
      "SELECT CAST(id AS TEXT) id,source_rev,generation,fill_state FROM copper_pour_geometry ORDER BY id").all());
    const before = snapshot();
    const response = await post(`/api/pcb/copper/repour?session=${opened.session.id}`, { pourId: id });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
    assert.notDeepEqual(snapshot(), before);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    sessions.documents.discard(file);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("repour command writes ACTUAL to the draft, supports undo and saves a reopenable board", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-copper-repour-"));
  const file = path.join(dir, "board.hqpcbx");
  const original = readFileSync("samples/copper_solid_compare.hqpcbx", "utf8");
  fs.writeFileSync(file, original);
  const sessions = new SessionHub({ mode: "multi", baseUrl: "http://127.0.0.1" });
  const lite = new LiteServer({ assets: path.resolve("pcbview"), plugins: resolvePluginsRoot(), sessions });
  const server = http.createServer((req, res) => {
    lite.dispatch(req, res).catch(error => { res.statusCode = 500; res.end(String(error)); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const post = async (route: string, body: unknown = {}) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${route}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: response.status, result: await response.json() };
  };
  try {
    const opened = await post("/api/pcb/open", { path: file });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
    const session = opened.result.session.id;
    const readCopperScene = async () => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/pcb/scene?session=${session}`);
      assert.equal(response.status, 200);
      return (await response.text()).trim().split("\n").flatMap(line => {
        const chunk = JSON.parse(line);
        return chunk.part === "coppers" ? chunk.coppers : [];
      });
    };
    const initialCopperScene = await readCopperScene();
    const initialActual = sessions.documents.readDatabase(file, db =>
      Number(db.prepare("SELECT count(*) AS n FROM copper_pour_geometry WHERE geom_role='ACTUAL'").get()?.n));
    const id = sessions.documents.readDatabase(file, db =>
      String(db.prepare("SELECT CAST(id AS TEXT) AS id FROM copper_pour").get()?.id));
    const route = `/api/pcb/copper/repour?session=${session}`;
    const listing = await fetch(`http://127.0.0.1:${address.port}${route}`);
    assert.equal(listing.status, 200);
    assert.deepEqual((await listing.json()).zones.map(zone => zone.id), [id]);
    const pluginEntry = await fetch(`http://127.0.0.1:${address.port}/api/plugins`);
    assert.ok((await pluginEntry.json()).plugins.some(plugin => plugin.id === "builtin.area_figure"));
    const pluginScript = await fetch(`http://127.0.0.1:${address.port}/api/plugins/builtin.area_figure/main.js`);
    assert.match(await pluginScript.text(), /openCopperRepourPanel/);
    const first = await post(route, { pourId: id });
    assert.equal(first.status, 200, JSON.stringify(first.result));
    assert.equal(first.result.islands, 1);
    assert.equal(first.result.holes, 3);
    const copperScene = await readCopperScene();
    assert.equal(copperScene.filter(ring => !ring.hole).length, 1);
    assert.equal(copperScene.filter(ring => ring.hole).length, 3);
    assert.equal(new Set(copperScene.map(ring => ring.region_id)).size, 1);
    assert.equal(readFileSync(file, "utf8"), original);
    const countActual = () => sessions.documents.readDatabase(file, db =>
      Number(db.prepare("SELECT count(*) AS n FROM copper_pour_geometry WHERE geom_role='ACTUAL'").get()?.n));
    assert.equal(countActual(), 1);
    assert.equal((await post(`/api/session/${session}/undo`)).status, 200);
    assert.equal(countActual(), initialActual);
    assert.deepEqual(await readCopperScene(), initialCopperScene);
    assert.equal((await post(`/api/session/${session}/redo`)).status, 200);
    assert.equal(countActual(), 1);
    assert.deepEqual(await readCopperScene(), copperScene);
    assert.equal((await post(route, { pourId: "999" })).status, 404);
    assert.equal(countActual(), 1);
    const all = await post(route, { scope: "all", minWidthMm: 0.25 });
    assert.equal(all.status, 200, JSON.stringify(all.result));
    assert.equal(all.result.completed, 1);
    const second = { result: all.result.results[0] };
    assert.equal(second.result.report.min_width_dbu, 250000);
    assert.equal(second.result.generation, first.result.generation + 1);
    assert.equal(countActual(), 1);
    const finalCopperScene = await readCopperScene();
    assert.equal((await post("/api/pcb/save", { session })).status, 200);
    closeOpenedProject(file);
    const saved = openHqpcbxFile(file);
    assert.ok(saved.ok && saved.database, saved.detail || "无法重新读取已保存的铜区");
    const actual = saved.database.prepare(`
      SELECT CAST(g.id AS TEXT) AS id, g.source_rev, g.generation, g.fill_state, count(c.id) AS contours
      FROM copper_pour_geometry g JOIN copper_pour_region r ON r.geometry_id=g.id
      JOIN copper_pour_contour c ON c.region_id=r.id WHERE g.geom_role='ACTUAL' GROUP BY g.id
    `).get();
    assert.equal(actual?.id, second.result.geometryId);
    assert.equal(Number(actual?.fill_state), 2);
    assert.equal(Number(actual?.contours), 4);
    assert.equal(Number(actual?.generation), second.result.generation);
    assert.equal(Number(actual?.source_rev), second.result.sourceRevision);
    const actualSegments = saved.database.prepare(`
      SELECT count(*) AS n FROM copper_pour_segment s
      JOIN copper_pour_contour c ON c.id=s.contour_id
      JOIN copper_pour_region r ON r.id=c.region_id
      WHERE r.geometry_id=?
    `).get(BigInt(String(actual.id)));
    assert.equal(Number(actualSegments?.n), 0);
    saved.database.close();
    const savedProject = loadProject(file);
    const savedCopper = boardToCloud(projectToBoardItems(savedProject)).coppers;
    assert.deepEqual(savedCopper.map(({ points, hole }) => ({ points, hole })),
      finalCopperScene.map(({ points, hole }) => ({ points, hole })));
    const staleProject = {
      ...savedProject,
      rows(name: string) {
        const rows = savedProject.rows(name);
        return name === "copper_pour_geometry"
          ? rows.map(row => row.geom_role === "BASE" ? { ...row, source_rev: String(+row.source_rev + 1) } : row)
          : rows;
      },
    };
    assert.deepEqual(boardToCloud(projectToBoardItems(staleProject)).coppers, []);
    const createRoute = `/api/pcb/copper/create?session=${session}`;
    const options = await fetch(`http://127.0.0.1:${address.port}${createRoute}`).then(response => response.json());
    assert.deepEqual(options.layers.map(layer => layer.id), [0, 1]);
    assert.deepEqual(options.layers.map(layer => layer.occupied), [true, false]);
    assert.ok(options.nets.some(net => net.name === "GND"));
    const shape = [{ x: 1, y: -1 }, { x: 21, y: -1 }, { x: 21, y: -13 }, { x: 1, y: -13 }];
    const failed = await post(createRoute, { layer: 1, netId: "1",
      outline: shape.map(point => ({ x: point.x + 100, y: point.y })) });
    assert.equal(failed.result.ok, false);
    assert.equal(countActual(), 1);
    const created = await post(createRoute, { layer: 1, netId: "1", outline: shape });
    assert.equal(created.status, 200, JSON.stringify(created.result));
    assert.equal(created.result.islands, 1);
    assert.equal(created.result.holes, 1);
    const roles = () => sessions.documents.readDatabase(file, db =>
      db.prepare("SELECT geom_role FROM copper_pour_geometry WHERE pour_id=? ORDER BY geom_role")
        .all(created.result.pourId).map(row => row.geom_role));
    assert.deepEqual(roles(), ["ACTUAL", "BASE"]);
    assert.equal((await post(`/api/session/${session}/undo`)).status, 200);
    assert.deepEqual(roles(), []);
    assert.equal((await post(`/api/session/${session}/redo`)).status, 200);
    assert.deepEqual(roles(), ["ACTUAL", "BASE"]);
    const batch = await post(route, { scope: "all" });
    assert.equal(batch.status, 200, JSON.stringify(batch.result));
    assert.equal(batch.result.completed, 2);
    const cornerTarget = { pourId: created.result.pourId };
    const lower = await post(createRoute, { layer: 1, netId: "0", outline: shape, minCopperSideMm: 0.25 });
    assert.equal(lower.status, 200, JSON.stringify(lower.result));
    const local = await post(route, { ...cornerTarget, minCopperSideMm: 0.5 });
    assert.equal(local.status, 200, JSON.stringify(local.result));
    assert.equal(local.result.pourId, cornerTarget.pourId);
    assert.equal(local.result.completed, 2);
    assert.deepEqual(local.result.related, [lower.result.pourId]);
    const floor = (pourId: string) => sessions.documents.readDatabase(file, db => JSON.parse(String(db.prepare(
      "SELECT raw_geom_json FROM copper_pour WHERE id=?").get(pourId)?.raw_geom_json)).fill_options.min_copper_area);
    assert.equal(floor(cornerTarget.pourId), 250000000000);
    assert.equal(floor(lower.result.pourId), 62500000000);
    assert.equal((await post(`/api/session/${session}/undo`)).status, 200);
    assert.equal(floor(cornerTarget.pourId), undefined);
    assert.equal(floor(lower.result.pourId), 62500000000);
    assert.equal((await post(`/api/session/${session}/undo`)).status, 200);
    assert.equal(countActual(), 2);
    assert.equal((await post(route, { ...cornerTarget, smooth_mode: "fillet", smooth_radius_mm: 0 })).status, 409);
    const smoothed = await post(route, { ...cornerTarget, smooth_mode: "chamfer", smooth_radius_mm: 0.4, sharp_radius_mm: 0.1 });
    assert.equal(smoothed.status, 200, JSON.stringify(smoothed.result));
    const savedOptions = sessions.documents.readDatabase(file, db => JSON.parse(String(db.prepare(
      "SELECT raw_geom_json FROM copper_pour WHERE id=?").get(cornerTarget.pourId)?.raw_geom_json)).fill_options);
    assert.equal(savedOptions.smooth_mode, "chamfer");
    assert.equal(savedOptions.smooth_radius_mm, 0.4);
    assert.equal(savedOptions.sharp_radius_mm, 0.1);
    // SQL 重铺与点列编辑交替执行时，草稿不能重复插入已发布的对象节点。
    const line = await post(`/api/pcb/line?session=${session}`, {
      layerId: 1, points: [[1, -1], [2, -1], [2, -2]],
    });
    assert.equal(line.status, 201, JSON.stringify(line.result));
    assert.equal(line.result.line.segments, 2);
    const lineCount = () => sessions.documents.readDatabase(file, db =>
      Number(db.prepare("SELECT count(*) AS n FROM line_figure WHERE id=?").get(line.result.line.id)?.n));
    assert.equal(lineCount(), 1);
    assert.equal((await post(`/api/session/${session}/undo`)).status, 200);
    assert.equal(lineCount(), 0);
    assert.equal(countActual(), 2);
    assert.equal((await post(`/api/session/${session}/redo`)).status, 200);
    assert.equal(lineCount(), 1);
    assert.equal(countActual(), 2);
    assert.equal((await post("/api/pcb/save", { session })).status, 200);
    closeOpenedProject(file);
    const finalProject = loadProject(file);
    assert.ok(finalProject.rows("line_figure").some(row => row.id === line.result.line.id));
    assert.equal(finalProject.rows("copper_pour_geometry").filter(row => row.geom_role === "ACTUAL").length, 2);
  } finally {
    sessions.close(sessions.currentId);
    closeOpenedProject(file);
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
});

test("opens the comparison board and measures all three obstacle gaps", (t) => {
  const scene = projectToBoardItems(loadProject("samples/copper_solid_compare.hqpcbx"));
  assert.ok(scene.layers.some(layer => layer.id === 1 && layer.name === "Conductor2"));
  const opened = openHqpcbxFile("samples/copper_solid_compare.hqpcbx");
  assert.ok(opened.ok && opened.database, opened.detail || "无法打开铺铜对照板");
  const db = opened.database;
  try {
    const id = String(db.prepare("SELECT CAST(id AS TEXT) AS id FROM copper_pour").get()?.id);
    const input = prepareCopperInput(db, id);
    const result = previewSolidCopper(db, id);
    assert.equal(result.islands.length, 1);
    assert.equal(result.islands[0].holes.length, 3);
    assert.equal(input.trackObstacles.length, 1);
    assert.equal(input.padObstacles.length, 1);
    assert.equal(input.viaObstacles.length, 1);
    const [track] = input.trackObstacles;
    const sx = Number(track.x1_mm);
    const tx = Number(track.x2_mm);
    const y = Number(track.y1_mm);
    const { pad } = input.padObstacles[0];
    const [via] = input.viaObstacles;
    const distances = [Infinity, Infinity, Infinity];
    const math = new CurveMath();
    // 使用正式发布轮廓测量间距，覆盖保留的折线与恢复的圆弧。
    for (const hole of result.curves[0].holes) {
      for (const edge of hole) {
        const p = { X: edge.a.x, Y: edge.a.y };
        const trackDistance = Math.min(
          distPointToSegment(p.X, p.Y, sx, y, tx, y),
          math.edgeDistance(edge, { x: sx, y }),
          math.edgeDistance(edge, { x: tx, y }),
        );
        distances[0] = Math.min(distances[0], trackDistance - Number(track.width_dbu) / 2);
        distances[1] = Math.min(distances[1], Math.hypot(
          Math.max(0, Math.abs(p.X - pad.x) - pad.w / 2), Math.max(0, Math.abs(p.Y - pad.y) - pad.h / 2),
        ));
        distances[2] = Math.min(distances[2],
          math.edgeDistance(edge, { x: via.x, y: via.y }) - via.diameterDbu / 2);
      }
    }
    const margin = "clearance_margin_dbu" in result.report ? Number(result.report.clearance_margin_dbu) : 0;
    assert.ok(distances.every(gap => gap >= dbu(0.2) - 1 && gap <= dbu(0.2) + margin + 2), String(distances));
    assert.ok(margin > 0);
    const viaHole = result.curves[0].holes.find(hole => math.winding(hole, { x: via.x, y: via.y }));
    assert.ok(viaHole && viaHole.length > 8);
    assert.ok(viaHole.every(edge => !edge.center));
    t.diagnostic(`track, pad, via gaps (mm): ${distances.map(gap => (gap / dbu(1)).toFixed(6)).join(", ")}`);
  } finally {
    db.close();
  }
});

test("repour reads V5 thermal settings and stores the resulting via spokes as line rings", () => {
  const opened = openHqpcbxFile("samples/copper_solid_compare.hqpcbx");
  assert.ok(opened.ok && opened.database);
  const db = opened.database;
  try {
    const id = String(db.prepare("SELECT CAST(id AS TEXT) AS id FROM copper_pour").get()?.id);
    const [via] = prepareCopperInput(db, id).viaObstacles;
    db.prepare("UPDATE via SET net_id=(SELECT net_id FROM copper_pour WHERE id=?) WHERE id=?").run(id, via.id);
    db.prepare("UPDATE copper_pour SET raw_geom_json=? WHERE id=?").run(JSON.stringify({
      thermal: { through: { pattern: "full" }, smd: { pattern: "full" },
        via: { pattern: "orthogonal", min: 4, max: 4 }, width_mm: 0.1, gap_mm: 0.2 },
    }), id);
    const [result] = new CopperBatch().run(db, [id]);
    assert.ok("thermal" in result.report);
    assert.deepEqual(result.report.thermal, [{ source: via.id, count: 4, min: 4, max: 4, ok: true }]);
    assert.equal(Number(db.prepare(`SELECT count(*) AS n FROM copper_pour_contour c
      JOIN copper_pour_region r ON r.id=c.region_id WHERE r.geometry_id=? AND c.ring_data IS NULL`)
      .get(result.geometryId)?.n), 0);
  } finally { db.close(); }
});

test("changing the spacing rule moves the solid copper edge", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("orm/generated/HQPCBLite_Table_Initialization.sql", "utf8"));
    db.exec(`
      INSERT INTO constraint_net(id, netname, diffnetspace) VALUES (1,'GND','zone'),(2,'VCC','');
      INSERT INTO designrule_space(id,object1,object2,space,layer,rulename) VALUES(1,1,2,0.50,0,'zone');
      INSERT INTO copper_pour(id,layer_id,net_id) VALUES(21,0,1);
      INSERT INTO copper_pour_geometry(id,pour_id,geom_role,source_rev) VALUES(31,21,'BASE',5);
      INSERT INTO copper_pour_region(id,geometry_id) VALUES(41,31);
      INSERT INTO copper_pour_contour(id,region_id,contour_type,is_closed) VALUES(51,41,1,1);
    `);
    const insertEdge = db.prepare(`
      INSERT INTO copper_pour_segment(id,contour_id,seq_no,x1,y1,x2,y2) VALUES(?,51,?,?,?,?,?)
    `);
    const corners = [[0, 0], [10, 0], [10, 10], [0, 10]];
    for (const [i, start] of corners.entries())
      insertEdge.run(i + 1, i, ...[...start, ...corners[(i + 1) % corners.length]].map(dbu));
    const insertTrack = db.prepare(`
      INSERT INTO trace_segment(id,layer_id,x1_mm,y1_mm,x2_mm,y2_mm,width_mm,raw_geom_json)
      VALUES(?,?,?,?,?,?,?,?)
    `);
    insertTrack.run(61, 0, dbu(3), dbu(5), dbu(7), dbu(5), dbu(0.2), '{"netId":"2"}');
    insertTrack.run(62, 1, dbu(3), dbu(8), dbu(7), dbu(8), dbu(0.2), '{"netId":"2"}');
    insertTrack.run(63, 0, dbu(3), dbu(2), dbu(7), dbu(2), dbu(0.2), '{"netId":"1"}');

    const measure = () => {
      const result = previewSolidCopperTracks(db, "21");
      assert.equal(result.sourceRevision, 5);
      assert.equal(result.islands.length, 1);
      assert.equal(result.islands[0].holes.length, 1);
      const hole = result.islands[0].holes[0];
      return (Math.max(...hole.map(point => point.Y)) - dbu(5.1)) / dbu(1);
    };
    const first = measure();
    db.exec("UPDATE designrule_space SET space=0.80 WHERE id=1");
    const second = measure();
    assert.ok(first >= 0.50 && first <= 0.5071, String(first));
    assert.ok(second >= 0.80 && second <= 0.8071, String(second));
    // 不同半径按ArcApprox重新离散，规则增量误差受1000 DBU曲线预算约束。
    assert.ok(Math.abs(second - first - 0.3) < 0.001, `${first}, ${second}`);
    db.exec(`
      INSERT INTO layer(id,layer_id,is_conductor,conductor_index) VALUES (1,0,1,0),(2,1,1,1);
      UPDATE copper_pour SET raw_geom_json='{"min_thickness":["0.2"]}' WHERE id=21;
      INSERT INTO area_figure(id,layer_id,usage_raw,raw_geom_json) VALUES
        (101,3000,'Edge.Cuts',''),(102,5000,'F.Cu','{"keepoutRules":"copperpour=not_allowed"}');
      INSERT INTO area_figure_contour(id,area_figure_id) VALUES (201,101),(202,102);
    `);
    insertAreaRing(db, 201, 301, rectangle(0.5, 0.5, 9.5, 9.5).outer);
    insertAreaRing(db, 202, 401, rectangle(2, 2, 3, 3).outer);
    const full = previewSolidCopper(db, "21");
    assert.equal(full.islands.length, 1);
    assert.equal(full.islands[0].holes.length, 2);
    // V5 engineering 的构造guard为6*1000+32，不再使用原生分支radius-1配方。
    assert.equal(Math.min(...full.islands[0].outer.map(point => point.X)), dbu(0.5) + CLIP_CLEAR_DBU);
    assert.equal(Math.max(...full.islands[0].outer.map(point => point.X)), dbu(9.5) - CLIP_CLEAR_DBU);
    assert.ok(full.islands[0].holes.some(hole =>
      Math.min(...hole.map(point => point.X)) <= dbu(2) &&
      Math.max(...hole.map(point => point.X)) >= dbu(3) &&
      Math.max(...hole.map(point => point.Y)) < dbu(4)));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM copper_pour_geometry WHERE geom_role='ACTUAL'").get()?.n, 0);
  } finally {
    db.close();
  }
});

test("a slanted copper boundary with a via survives integer clipping", () => {
  const outer = [[12.5, -7.25], [18.8, -7], [18.4, -11.9], [13.6, -11.85]]
    .map(([x, y]) => ({ X: dbu(x), Y: dbu(y) }));
  const center = { x: dbu(15), y: dbu(-9) };
  const math = new CurveMath();
  const geometry = new CopperGeometry();
  const ring = (points: CopperPoint[]) => math.lines(points.map(p => ({ x: p.X, y: p.Y })));
  const result = geometry.run({
    base: [{ outer: ring(outer), holes: [] }],
    board: [{ outer: ring(rectangle(0, -14, 22, 0).outer), holes: [] }],
    obstacles: [geometry.circularObstacle(center.x, center.y, dbu(1), dbu(0.2))],
    tracks: [], minWidth: dbu(0.25),
  });
  assert.equal(result.curves.length, 1);
  assert.equal(result.curves[0].holes.length, 1);
  for (const edge of result.curves[0].holes[0])
    assert.ok(math.edgeDistance(edge, center) >= dbu(0.7));
});

test("minimum copper width removes a narrow neck and retains pad clearance", () => {
  const outline = [[0,0], [4,0], [4,1.9], [6,1.9], [6,0], [10,0],
    [10,4], [6,4], [6,2.1], [4,2.1], [4,4], [0,4]];
  const math = new CurveMath();
  const geometry = new CopperGeometry();
  const board = [{ outer: math.lines(rectangle(-1, -1, 11, 5).outer.map(({ X, Y }) => ({ x: X, y: Y }))), holes: [] }];
  const plan = {
    base: [{ outer: math.lines(outline.map(([x, y]) => ({ x: dbu(x), y: dbu(y) }))), holes: [] }],
    board, tracks: [],
    obstacles: [geometry.circularObstacle(dbu(2), dbu(2), dbu(1), dbu(.3))],
  };
  assert.equal(geometry.run({ ...plan, minWidth: 0 }).curves.length, 1);
  const planar = geometry.run({ ...plan, minWidth: dbu(.5) }).curves;
  assert.equal(planar.length, 2);
  const hole = planar.find(region => region.holes.length === 1)?.holes[0];
  assert.ok(hole && hole.length > 8);
  assert.ok(hole.every(edge => !edge.center));
  assert.ok(hole.every(edge => math.edgeDistance(edge, { x: dbu(2), y: dbu(2) }) >= dbu(.8) - 1));
  assert.deepEqual(geometry.run({
    ...plan, obstacles: [{ curves: board, clearance: 0 }], minWidth: dbu(.5),
  }).curves, []);
});

test("standard pad obstacles and anchors share the board angle across repeated pours", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("orm/generated/HQPCBLite_Table_Initialization.sql", "utf8"));
    db.exec(`
      INSERT INTO layer(id,layer_id,is_conductor,conductor_index) VALUES (1,0,1,0);
      INSERT INTO constraint_net(id,netname) VALUES (1,'GND'),(2,'VCC');
      INSERT INTO copper_pour(id,layer_id,net_id) VALUES(21,0,1);
      INSERT INTO copper_pour_geometry(id,pour_id,geom_role) VALUES(31,21,'BASE');
      INSERT INTO copper_pour_region(id,geometry_id) VALUES(41,31);
      INSERT INTO copper_pour_contour(id,region_id,ring_data) VALUES(51,41,x'0102');
      INSERT INTO component_instance(id,placed_flag,angle_deg) VALUES(300,1,45);
      INSERT INTO padstack_def(id,definition_key) VALUES(500,'ad_test');
      INSERT INTO symbol_pin_def(id,padstack_def_id,rotation_deg) VALUES(400,500,90);
      INSERT INTO component_pin(id,symbol_pin_def_id,net_id,layer_from_id,layer_to_id)
        VALUES(410,400,2,0,0),(411,400,1,0,0);
      INSERT INTO object_node(id,object_id,parent_node_id) VALUES
        (1,500,0),(2,510,1),(3,300,0),(4,410,3),(5,411,3);
      INSERT INTO pad_geometry(id,layer_id,pad_use_type,shape_class,width_mm,height_mm)
        VALUES(510,0,1,'rect',900000,500000);
    `);
    function check(world: number) {
      const cache = createCopperInputCache(db);
      for (let pass = 0; pass < 2; pass++) {
        const input = prepareCopperInput(db, "21", {}, cache);
        for (const pad of [input.padObstacles[0].pad, input.padAnchors[0].pad]) {
          assert.equal(pad.worldAngle, world);
          assert.equal(pad.angle, -world);
        }
      }
    }
    check(135);
    db.exec("UPDATE component_instance SET is_mirrored=1");
    check(-45);
    db.exec("UPDATE padstack_def SET definition_key='kicad_abcd'");
    check(-135);
    db.exec("UPDATE padstack_def SET definition_key='native'; UPDATE component_instance SET angle_deg=0,is_mirrored=0");
    check(90);
  } finally { db.close(); }
});

test("prepares board and keepout contours and resolves layer-specific pad and via clearances", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("orm/generated/HQPCBLite_Table_Initialization.sql", "utf8"));
    db.exec(`
      INSERT INTO layer(id,layer_id,is_conductor,conductor_index) VALUES (1,0,1,0),(2,1,1,1);
      INSERT INTO constraint_net(id,netname,diffnetspace) VALUES (1,'GND','zone'),(2,'VCC','');
      INSERT INTO designrule_space(id,object1,object2,space,layer,rulename) VALUES
        (1,2,6,0.31,0,'zone'),(2,2,3,0.42,0,'zone');
      INSERT INTO copper_pour(id,layer_id,net_id) VALUES(21,0,1);
      INSERT INTO copper_pour_geometry(id,pour_id,geom_role) VALUES(31,21,'BASE');
      INSERT INTO copper_pour_region(id,geometry_id) VALUES(41,31);
      INSERT INTO copper_pour_contour(id,region_id,ring_data) VALUES(51,41,x'0102');
      INSERT INTO area_figure(id,layer_id,usage_raw,raw_geom_json) VALUES
        (101,3000,'Edge.Cuts',''),
        (102,5000,'F.Cu','{"keepoutRules":"copperpour=not_allowed"}'),
        (103,5000,'B.Cu','{"keepoutRules":"copperpour=not_allowed"}'),
        (104,5000,'*.Cu','{"keepoutRules":"tracks=not_allowed;copperpour=allowed"}');
      INSERT INTO area_figure_contour(id,area_figure_id,contour_type) VALUES
        (201,101,1),(202,101,2),(203,102,1),(204,104,1);
      INSERT INTO area_figure_segment(id,contour_id,segment_type,x1,y1,x2,y2,cx,cy,radius,clockwise) VALUES
        (301,201,2,0,0,10,0,5,0,5,1),(302,202,1,1,1,2,1,0,0,0,0),(303,203,1,4,4,5,4,0,0,0,0),(304,204,1,6,6,7,6,0,0,0,0);
      INSERT INTO symbol_pin_def(id,padstack_def_id) VALUES (400,500),(401,501);
      INSERT INTO component_pin(id,symbol_pin_def_id,net_id,abs_x_mm,abs_y_mm,layer_from_id,layer_to_id) VALUES
        (410,400,2,1000000,2000000,0,0),(411,400,1,2000000,2000000,0,0),
        (412,401,2,3000000,2000000,1,1);
      INSERT INTO via(id,net_id,padstackdef_id,x_mm,y_mm,layer_from_id,layer_to_id) VALUES
        (420,2,502,4000000,5000000,0,1),(421,1,502,4000000,5000000,0,1),
        (422,2,502,4000000,5000000,1,1);
      INSERT INTO object_node(id,object_id,parent_node_id) VALUES
        (1,500,0),(2,501,0),(3,502,0),(4,510,1),(5,511,2),(6,512,3),(7,513,3);
      INSERT INTO pad_geometry(id,layer_id,pad_use_type,shape_class,width_mm,height_mm) VALUES
        (510,0,1,'rect',900000,500000),(511,1,1,'rect',900000,500000),
        (512,0,1,'circle',600000,600000),(513,1,1,'circle',800000,800000);
    `);
    const input = prepareCopperInput(db, "21");
    assert.deepEqual(input.padAnchors.map(({ id }) => id), ["411"]);
    assert.deepEqual(input.viaAnchors.map(({ x, y }) => [x, y]), [[4000000, 5000000]]);
    assert.deepEqual(input.boardOutlines.map(area => area.id), ["101"]);
    assert.deepEqual(input.boardOutlines[0].rings.map(ring => ring.role), [1, 2]);
    assert.equal(input.boardOutlines[0].rings[0].segments[0].radius, 5);
    assert.deepEqual(input.keepouts.map(area => area.id), ["102"]);
    assert.deepEqual(input.routeOut.map(area => area.id), ["104"]);
    assert.deepEqual(prepareCopperInput(db, "21", { avoid: false }).routeOut.map(area => area.id), ["104"]);
    db.exec(`UPDATE area_figure SET raw_geom_json='{"keepoutRules":"tracks=invalid"}' WHERE id=104`);
    assert.throws(() => prepareCopperInput(db, "21"), /用途规则无效/);
    db.exec(`UPDATE area_figure SET raw_geom_json='{"keepoutRules":"tracks=not_allowed;copperpour=allowed"}' WHERE id=104`);

    assert.deepEqual(input.padObstacles.map(({ id, pad, clearanceDbu }) =>
      [id, pad.x, pad.y, pad.w, pad.h, clearanceDbu]),
    [["410", 1000000, 2000000, 900000, 500000, dbu(0.31)]]);
    assert.deepEqual(input.viaObstacles.map(({ id, x, y, diameterDbu, clearanceDbu }) =>
      [id, x, y, diameterDbu, clearanceDbu]),
    [["420", 4000000, 5000000, 600000, dbu(0.42)]]);
    // 用有效 BASE 装配正式计划；Full 对象必须保留 ID、中心和重新避让所需的间距。
    db.prepare("UPDATE copper_pour_contour SET ring_data=? WHERE id=51").run(
      new CopperRingCodec().encode([{ x: 0, y: 0 }, { x: 10000000, y: 0 },
        { x: 10000000, y: 10000000 }, { x: 0, y: 10000000 }]));
    db.exec("DELETE FROM area_figure_segment; DELETE FROM area_figure_contour; DELETE FROM area_figure");
    const plan = new CopperFillSvc().prepare(db, "21").plan;

    const fullVia = plan.contacts!.find(item => item.id === "421")!;
    assert.deepEqual([fullVia.kind, fullVia.net, fullVia.layer, fullVia.connection.pattern], ["via", 1, 0, "full"]);
    assert.deepEqual(fullVia.center, { x: 4000000, y: 5000000 });
    assert.ok(fullVia.clearance > 0);
    assert.equal(plan.contacts!.find(item => item.id === "411")!.kind, "smd");
    const extraFull = prepareCopperInput(db, "21", {
      values: { source_allegro_rules: { smd_oversize_mm: 0.05, via_oversize_mm: 0.08 } },
    });
    assert.equal(extraFull.viaAnchors[0].clearanceDbu - extraFull.viaAnchors[0].baseClearanceDbu, dbu(0.08));
    assert.equal(extraFull.padAnchors[0].clearanceDbu - extraFull.padAnchors[0].baseClearanceDbu, dbu(0.05));

    assert.deepEqual(structuredClone(plan), plan);
    db.exec(`
      UPDATE constraint_net SET netclass='POWER' WHERE id=1;
      INSERT INTO constraint_net_class(id,name,samenetspace) VALUES(601,'POWER','same-power');
      INSERT INTO designrule_space(id,object1,object2,space,layer,rulename)
        VALUES(602,2,6,0.12,0,'same-power'),(603,2,3,0.17,0,'same-power');
      UPDATE symbol_pin_def SET raw_pin_obj='{"zoneConnection":"thermal","thermalWidthMm":0.15}' WHERE id=400;
      INSERT INTO "global"(id,value) VALUES(30,
        '{"version":1,"via_connections":{"421":{"zoneConnection":"thermal","thermalGapMm":0.23}}}');
    `);
    const withOverrides = prepareCopperInput(db, "21");
    const pin = withOverrides.padObstacles.find(row => row.id === "411");
    const via = withOverrides.viaObstacles.find(row => row.id === "421");
    assert.deepEqual([pin?.thermal?.pattern, pin?.thermal?.width, pin?.clearanceDbu], ["ortho", dbu(0.15), dbu(0.12)]);
    assert.deepEqual([via?.thermal?.pattern, via?.thermal?.width, via?.clearanceDbu], ["diag", dbu(0.1), dbu(0.17)]);
    assert.equal(withOverrides.padObstacles.find(row => row.id === "410")?.thermal, undefined);
    const withExtras = prepareCopperInput(db, "21", {
      values: { source_allegro_rules: { smd_oversize_mm: 0.05, via_oversize_mm: 0.08 } },
    });
    assert.equal(withExtras.padObstacles.find(row => row.id === "410")?.clearanceDbu, dbu(0.36));
    // 热连接只用同网矩阵；来源造型附加值和实例间隙不再覆盖它。
    assert.equal(withExtras.padObstacles.find(row => row.id === "411")?.clearanceDbu, dbu(0.12));
    assert.equal(withExtras.padObstacles.find(row => row.id === "410")?.baseClearanceDbu, dbu(0.31));
    assert.equal(withExtras.viaObstacles.find(row => row.id === "421")?.baseClearanceDbu, dbu(0.17));

    assert.equal(withExtras.viaObstacles.find(row => row.id === "420")?.clearanceDbu, dbu(0.50));
    assert.equal(withExtras.viaObstacles.find(row => row.id === "421")?.clearanceDbu, dbu(0.17));
    db.prepare('UPDATE "global" SET value=? WHERE id=30').run(JSON.stringify({
      version: 1, via_connections: {},
      source_allegro: { layers: ["Top", "Bottom"], areas: [{
        layer: "CONSTRAINT REGION/ALL",
        groups: [{ type: "REGION", properties: { SPACING_CONSTRAINT_SET: "zone" } }],
      }] },
    }));
    assert.throws(() => prepareCopperInput(db, "21"), /geom.rule_area_path_scope/);
    assert.equal(prepareCopperInput(db, "21", { clearance: dbu(0.21) }).padObstacles[0]?.clearanceDbu, dbu(0.21));
  } finally {
    db.close();
  }
});
