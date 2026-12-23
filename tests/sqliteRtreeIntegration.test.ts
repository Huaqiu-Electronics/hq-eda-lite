import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { boardToCloud, projectToBoardItems } from "../src/scene/fromProject";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { pinGeometry } from "../src/board/pinGeometry";
import { loadProject } from "../orm";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { BoardEdit } from "../src/board/boardEdit";
import { listBoardMetadata } from "../src/board/boardMetadata";
import { editComponentFootprint, readComponentFootprint } from "../src/board/componentFootprint";
import { checkComponentPlacement, checkViaPlacement } from "../src/board/placementChecks";
import { editComponent } from "../src/board/components";
import { layerId } from "../src/board/footprintXml";
import { importFootprintXml } from "../src/board/footprint";
import { componentView, viaDrillDiameters, viaView } from "../src/board/objectViews";
import { SqliteBoard } from "../src/board/sqliteBoard";
import {
  queryBoardMetadataSql,
  queryComponentsSql,
  queryViasSql,
  readComponentFootprintSql,
} from "../src/board/sqliteQueries";
import { editViaDetailed } from "../src/board/vias";
import { prepareComponentPlacement } from "../src/http/kicadPlacement";
import { LiteServer } from "../src/http/server";
import { TableId } from "../src/kicad/write/ids";
import { applyConstraintChanges, readConstraintSnapshot } from "../src/service/constraintSnapshots";
import { readTrackWidthRules } from "../src/service/trackWidthRules";
import { BoardDocuments } from "../src/session/boardDocuments";
import { SessionHub } from "../src/session/hub";

const SAMPLE = path.join(__dirname, "../samples/04_all_basics.hqpcbx");

async function httpJson(url: string, method = "GET", body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

function openSampleSqlite() {
  const source = fs.readFileSync(SAMPLE, "utf8");
  const db = new DatabaseSync(":memory:", { readBigInts: true });
  const board = new SqliteBoard(db, source);
  return { source, db, board };
}

test("SqliteBoard builds RTree with safe 64-bit via IDs and non-zero pin pad bboxes", () => {
  const { db, board } = openSampleSqlite();
  try {
    assert.equal(board.spatial.tableExists(), true);
    assert.equal(board.spatial.idsForTable("via").size, 3);
    assert.equal(board.spatial.idsForTable("component_instance").size, 3);
    assert.equal(board.spatial.idsForTable("component_pin").size, 6);
    assert.equal(board.spatial.idsForTable("trace_segment").size, 6);
    assert.equal(board.spatial.idsForTable("copper_pour").size, 2);
    assert.equal(board.spatial.idsForTable("graphic_path").size, 6);
    assert.equal(board.spatial.idsForTable("graphic_path_segment").size, 6);
    assert.equal(board.spatial.idsForTable("graphic_label").size, 7);
    assert.equal(board.spatial.idsForTable("area_figure").size, 3);
    assert.equal(board.spatial.idsForTable("area_figure_segment").size, 7);
    assert.equal(board.spatial.count(), 49);

    // Via ID 9007199254741017 exceeds Number.MAX_SAFE_INTEGER and must still resolve via RTree.
    const proj = loadProject(SAMPLE);
    const firstVia = proj.rows("via")[0]!;
    assert.equal(BigInt(firstVia.id) > BigInt(Number.MAX_SAFE_INTEGER), true);
    const vx = Number(firstVia.x_mm);
    const vy = Number(firstVia.y_mm);
    const hits = board.spatial.queryBox(vx - 10, vy - 10, vx + 10, vy + 10, [TableId.Via]);
    assert.equal(hits.has(firstVia.id), true);

    // Pins have real pad extents so querying offset from pin center by 10um still hits.
    const pin0 = proj.rows("component_pin")[0]!;
    const px = Number(pin0.abs_x_mm);
    const py = Number(pin0.abs_y_mm);
    const pinHits = board.spatial.queryBox(px + 10_000, py + 10_000, px + 20_000, py + 20_000, [TableId.ComponentPin]);
    assert.equal(pinHits.has(pin0.id), true);
  } finally {
    db.close();
  }
});

test("Direct SQL queries match ORM/BoardEdit views and footprint revision", () => {
  const { source, db, board } = openSampleSqlite();
  try {
    const proj = loadProject(SAMPLE);
    const drills = viaDrillDiameters(proj);
    const expectedVias = proj.rows("via").map((r) => viaView(r, drills.get(r.padstackdef_id)));
    const sqlVias = board.readDatabase((conn) => queryViasSql(conn, { limit: Infinity }));
    assert.equal(sqlVias.total, expectedVias.length);
    assert.deepEqual(sqlVias.vias, expectedVias);

    const limitedVias = board.readDatabase((conn) =>
      queryViasSql(conn, { id: expectedVias[0]!.id, netId: expectedVias[0]!.netId, limit: 1 }),
    );
    assert.equal(limitedVias.total, 1);
    assert.deepEqual(limitedVias.vias, [expectedVias[0]!]);

    const expectedComps = proj.rows("component_instance").map(componentView);
    const sqlComps = board.readDatabase((conn) => queryComponentsSql(conn, { ref: "r", limit: 10 }));
    const filteredExpected = expectedComps.filter((c) => c.refdes.toLowerCase().startsWith("r"));
    assert.equal(sqlComps.total, filteredExpected.length);
    assert.deepEqual(sqlComps.components, filteredExpected);

    const expectedMeta = listBoardMetadata(proj);
    const sqlMeta = board.readDatabase((conn) => queryBoardMetadataSql(conn));
    assert.deepEqual(sqlMeta, expectedMeta);

    const targetComp = expectedComps[0]!;
    const scope = "test-session";
    const boardFp = readComponentFootprint(new BoardEdit(source), targetComp.id, scope);
    const sqlFp = board.readDatabase((conn) => readComponentFootprintSql(conn, targetComp.id, scope));
    assert.deepEqual(sqlFp, boardFp);
  } finally {
    db.close();
  }
});

test("R1 flip, save and flip back keep scene and Gerber on the same side", () => {
  const { board } = openSampleSqlite();
  try {
    for (const side of ["bottom", "top"]) {
      const part = board.edit(b => editComponent(b, {
        action: "move", ref: "R1", x: 20, y: 5, angle: 90, side,
      }));
      const reopened = new SqliteBoard(new DatabaseSync(":memory:"), board.exportText());
      try {
        const project = reopened.project(SAMPLE);
        const layer = side === "top" ? 0 : 1;
        const pads = boardToCloud(projectToBoardItems(project)).pads.filter(p => p.root_id === part.id);
        assert.deepEqual(pads.map(p => [p.x, p.y, p.layer_id]).sort(), [[20, 4, layer], [20, 6, layer]]);
        const files = new Map(projectToGerberFiles(project).files.map(f => [f.name, f.data.toString()]));
        for (const [i, name] of ["CopperTop.GTL", "CopperBottom.GBL"].entries()) {
          const flashes = files.get(name)?.match(/X0*20000000Y0*[46]000000D03\*/g) ?? [];
          assert.equal(flashes.length, layer === i ? 2 : 0, name);
        }
      } finally { reopened.close(); }
    }
  } finally { board.close(); }
});

test("FPT layer offsets rotate separately from the drill and survive a round trip", () => {
  const { board } = openSampleSqlite();
  const fptXml = `<Footprint Name="IndependentOffsets"><Units Type="Millimeter"/>
    <Padstacks><Padstack Name="P"><Drill Plating="Plated"><Hole Type="Circle" FinishedSize="0.4"/></Drill>
    <DesignLayers><DesignLayer Name="Top"><RegularPad Geometry="Circle" Diameter="1.6" OffsetY="0.25"/></DesignLayer>
      <DesignLayer Name="Bottom"><RegularPad Geometry="Circle" Diameter="1.4" OffsetX="0.1"/></DesignLayer>
    </DesignLayers></Padstack></Padstacks><Pins><Pin Number="1" Padstack="P"/></Pins></Footprint>`;
  try {
    const part = board.edit(b => editComponent(b, {
      action: "place", ref: "F_OFFSET", x: 60, y: 10, angle: 90, side: "bottom", fptXml,
    }));
    const saved = new BoardEdit(board.exportText());
    const pin = saved.rows("component_pin").find(p => saved.children(part.id).has(p.id))!;
    const { pads, holeX, holeY } = pinGeometry(saved).projectPin(pin);
    assert.deepEqual([holeX, holeY], [60e6, 10e6]);
    const stackId = saved.rows("symbol_pin_def").find(d => d.id === pin.symbol_pin_def_id)!.padstack_def_id;
    const stack = saved.rows("padstack_def").find(s => s.id === stackId)!;
    stack.raw_definition = '<?xml version="1.0"?> <!-- local --> ' + stack.raw_definition;
    assert.deepEqual(pinGeometry(saved).projectPin(pin).pads, pads);
    assert.deepEqual(pads.map(p => [p.layer, p.x, p.y]), [["1", 59.75e6, 10e6], ["0", 60e6, 9.9e6]]);
  } finally { board.close(); }
});

test("off-center FPT contour blocks moving or deleting a touching via after SQLite reload", () => {
  const { board } = openSampleSqlite();
  const xml = `<Footprint Name="Offset"><Units Type="Millimeter"/>
    <Padstacks><Padstack Name="P"><DesignLayer Name="Top">
      <RegularPad Geometry="Shape_Symbol"><ShapeSymbol><Shapes>
        <Polygon Points="4,-0.5 5,-0.5 5,0.5 4,0.5"/>
      </Shapes></ShapeSymbol></RegularPad>
    </DesignLayer></Padstack></Padstacks><Pins><Pin Number="1" Padstack="P"/></Pins></Footprint>`;
  try {
    const via = board.edit(b => editViaDetailed(b, { action: "add", x: 64.5, y: 10, net: "GND" }).via);
    board.edit(b => {
      const part = editComponent(b, { action: "place", fptXml: xml, ref: "P_OFF", x: 60, y: 10 });
      const pin = b.rows("component_pin").find(p => b.children(part.id).has(p.id))!;
      pin.net_id = "1";
    });
    const text = board.exportText();
    const restored = new SqliteBoard(new DatabaseSync(":memory:"), text);
    try {
      for (const db of [board, restored]) {
        for (const change of [{ action: "delete" }, { action: "move", dx: 1 }]) {
          assert.throws(() => db.edit(b => editViaDetailed(b, { ...change, id: via.id })),
            { status: 409, message: /same-net component pad/ });
          assert.equal(db.exportText(), text);
        }
      }
    } finally { restored.close(); }
  } finally { board.close(); }
});

test("Via CRUD updates RTree incrementally and matches standalone BoardEdit clearance checks", () => {
  const { source, db, board } = openSampleSqlite();
  try {
    const standalone = new BoardEdit(source);
    const proj = loadProject(SAMPLE);
    const gnd = proj.rows("constraint_net").find((r) => r.netname === "GND")!;

    // Place a new via, move connected via with reroute + clearance, and delete.
    const addedSql = board.edit((b) => editViaDetailed(b, { action: "add", x: 18, y: -15, net: "GND" }).via);
    const addedMem = editViaDetailed(standalone, { action: "add", x: 18, y: -15, net: "GND" }).via;
    assert.equal(addedSql.id, addedMem.id);
    assert.equal(board.spatial.idsForTable("via").has(addedSql.id), true);

    const hitsAtNew = board.spatial.queryBox(17.5e6, -15.5e6, 18.5e6, -14.5e6, [TableId.Via]);
    assert.equal(hitsAtNew.has(addedSql.id), true);

    // Move a disconnected via and verify old coords no longer hit while new coords hit.
    board.edit((b) => editViaDetailed(b, { action: "move", id: addedSql.id, x: 25, y: -22 }));
    const oldHits = board.spatial.queryBox(17.9e6, -15.1e6, 18.1e6, -14.9e6, [TableId.Via]);
    assert.equal(oldHits.has(addedSql.id), false);
    const newHits = board.spatial.queryBox(24.9e6, -22.1e6, 25.1e6, -21.9e6, [TableId.Via]);
    assert.equal(newHits.has(addedSql.id), true);

    // Connected via move onto another net's pin must fail identically with 409 in both modes, leaving RTree unchanged.
    const connectedVia = proj.rows("via").find((v) => v.net_id === gnd.id)!;
    const foreignPin = proj.rows("component_pin").find((p) => p.net_id && p.net_id !== "0" && p.net_id !== gnd.id)!;
    const fx = Number(foreignPin.abs_x_mm) / 1e6;
    const fy = Number(foreignPin.abs_y_mm) / 1e6;
    assert.throws(
      () => board.edit((b) => editViaDetailed(b, { action: "move", id: connectedVia.id, x: fx, y: fy, rerouteConnected: true })),
      { status: 409 },
    );
    assert.throws(
      () => editViaDetailed(standalone, { action: "move", id: connectedVia.id, x: fx, y: fy, rerouteConnected: true }),
      { status: 409 },
    );
    assert.equal(board.spatial.idsForTable("via").size, 4);

    // Delete via and check RTree shrinkage.
    board.edit((b) => editViaDetailed(b, { action: "delete", id: addedSql.id }));
    assert.equal(board.spatial.idsForTable("via").has(addedSql.id), false);
    assert.equal(board.spatial.idsForTable("via").size, 3);
  } finally {
    db.close();
  }
});

test("Component & FPT workflows update SQLite + RTree cleanly and roundtrip via openHqpcbxText", async () => {
  const { db, board } = openSampleSqlite();
  try {
    const scope = "test-fp-session";
    const { args } = await prepareComponentPlacement({
      action: "place",
      ref: "U90",
      x: 50,
      y: -40,
      side: "top",
      kicadMod: [
        '(footprint "TEST_0603"',
        '  (pad "1" smd rect (at -0.8 0) (size 0.9 1.0) (layers "F.Cu" "F.Mask" "F.Paste"))',
        '  (pad "2" smd rect (at 0.8 0) (size 0.9 1.0) (layers "F.Cu" "F.Mask" "F.Paste"))',
        ")",
      ].join("\n"),
    });

    const placed = board.edit((b) => editComponent(b, args));
    assert.equal(placed.refdes, "U90");
    assert.equal(board.spatial.idsForTable("component_instance").has(placed.id), true);

    const sqlRead = board.readDatabase((conn) => readComponentFootprintSql(conn, placed.id, scope));
    const pad0GeomId = sqlRead.padstacks[0]!.geometries.find((g) => g.use === "1")!.id;

    // Edit footprint using revision returned from SQL read.
    const edited = board.edit((b) =>
      editComponentFootprint(
        b,
        {
          id: placed.id,
          revision: sqlRead.revision,
          changes: [{ id: sqlRead.pins[0]!.id, x: -1.5, y: 0.5 }],
          padstackChanges: [{ padstackId: sqlRead.padstacks[0]!.id, geometryId: pad0GeomId, widthMm: 2.0, heightMm: 1.8 }],
        },
        scope,
      ),
    );
    assert.equal(edited.pins[0]!.x, -1.5);
    assert.equal(edited.pins[0]!.y, 0.5);

    // Pin's moved & resized pad must now hit RTree at (50 - 1.5 + 0.9, -40 + 0.5).
    const hitAfterEdit = board.spatial.queryBox(49.3e6, -39.6e6, 49.5e6, -39.4e6, [TableId.ComponentPin]);
    assert.equal(hitAfterEdit.has(sqlRead.pins[0]!.id), true);

    // Place extra standalone XML footprint, then translate and delete U90.
    board.edit((b) =>
      editComponent(b, { action: "move", id: placed.id, dx: 5, dy: -5, angle: 90, side: "bottom" }),
    );
    const movedComp = board.readDatabase((conn) => queryComponentsSql(conn, { id: placed.id, limit: 1 })).components[0]!;
    assert.equal(movedComp.x, 55);
    assert.equal(movedComp.y, -45);
    assert.equal(movedComp.side, "bottom");

    // Verify FPT direct XML import + edit unplace/delete preserves full project RTree integrity.
    const auxFpt = board.edit((b) =>
      importFootprintXml(
        b,
        '<Footprint Name="AUX_2PIN"><Units Type="Millimeter"/><Padstacks><Padstack Name="P1"><DesignLayers><DesignLayer Name="Top"><RegularPad Geometry="Circle" Diameter="1.2"/></DesignLayer></DesignLayers></Padstack></Padstacks><Pins><Pin Number="1" Padstack="P1" OriginX="0" OriginY="0"/></Pins></Footprint>',
        "H99",
      ),
    );
    board.edit((b) => editComponent(b, { action: "place", id: auxFpt.id, x: 70, y: -10 }));
    board.edit((b) => editComponent(b, { action: "unplace", id: auxFpt.id }));
    board.edit((b) => editComponent(b, { action: "delete", id: auxFpt.id }));
    board.edit((b) => editComponent(b, { action: "delete", id: placed.id }));
    assert.equal(board.spatial.idsForTable("component_instance").size, 3);
    assert.equal(board.spatial.idsForTable("component_pin").size, 6);

    // Connected component check must throw 409 via RTree when a pin touches a trace.
    const r1 = board.readDatabase((conn) => queryComponentsSql(conn, { ref: "R1", limit: 1 })).components[0]!;
    assert.throws(
      () => board.edit((b) => editComponent(b, { action: "unplace", id: r1.id })),
      { status: 409 },
    );

    const exported = board.exportText();
    const reopened = openHqpcbxText(exported);
    assert.equal(reopened.ok, true, reopened.detail);
    reopened.database?.close();
  } finally {
    db.close();
  }
});

test("BoardDocuments with readBigInts supports constraints/rules alongside RTree", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pcb-lite-sqlite-"));
  const file = path.join(dir, "board.hqpcbx");
  fs.copyFileSync(SAMPLE, file);
  const docs = new BoardDocuments();
  try {
    const snap = docs.readDatabase(file, (db) => readConstraintSnapshot(db, "nets", false));
    assert.equal(snap.rows.length, 3);

    const rules = docs.readDatabase(file, (db) => readTrackWidthRules(db, false));
    assert.ok(Array.isArray(rules.rows));

    const firstRow = snap.edit.rows[0] as { id: string; voltage?: number | string };
    const updated = docs.editDatabase(
      file,
      (db) =>
        applyConstraintChanges(db, "nets", {
          revision: snap.edit.revision,
          changes: [{ id: firstRow.id, fields: { voltage: 3.3 } }],
        }),
      { syncSpatialTables: [] },
    );
    const reloaded = updated.rows.find((r) => r.id === firstRow.id) as { voltage?: number | string } | undefined;
    assert.equal(Number(reloaded?.voltage), 3.3);
  } finally {
    docs.discard(file);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP GET/POST via, component, metadata, and footprint endpoints work over SQLite + RTree", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pcb-lite-http-"));
  const file = path.join(dir, "board.hqpcbx");
  fs.copyFileSync(SAMPLE, file);
  const sessions = new SessionHub({ mode: "multi", baseUrl: "http://127.0.0.1" });
  const lite = new LiteServer({
    assets: path.join(__dirname, "../pcbview"),
    plugins: path.join(__dirname, "../plugins"),
    sessions,
  });
  const server = http.createServer((req, res) => {
    lite.dispatch(req, res).catch((err) => {
      res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const created = await httpJson(`${base}/api/session`, "POST", { board: file });
    assert.equal(created.status, 201);
    const sid = created.json.session.id as string;

    const viasRes = await httpJson(`${base}/api/pcb/vias?session=${encodeURIComponent(sid)}`);
    assert.equal(viasRes.status, 200);
    assert.equal(viasRes.json.total, 3);

    const compsRes = await httpJson(`${base}/api/pcb/components?session=${encodeURIComponent(sid)}`);
    assert.equal(compsRes.status, 200);
    assert.equal(compsRes.json.total, 3);
    const compId = compsRes.json.components[0].id as string;

    const metaRes = await httpJson(`${base}/api/pcb/metadata?session=${encodeURIComponent(sid)}`);
    assert.equal(metaRes.status, 200);
    assert.equal(metaRes.json.symbols.length, 3);

    const fpGet = await httpJson(`${base}/api/pcb/components/footprint?session=${encodeURIComponent(sid)}&id=${compId}`);
    assert.equal(fpGet.status, 200);
    assert.ok(fpGet.json.revision);

    const fpPost = await httpJson(`${base}/api/pcb/components/footprint`, "POST", {
      session: sid,
      id: compId,
      revision: fpGet.json.revision,
      changes: [{ id: fpGet.json.pins[0].id, rotation: 90 }],
    });
    assert.equal(fpPost.status, 200);
    assert.equal(fpPost.json.pins[0].rotation, 90);

    const patch = (args: object) => httpJson(base + "/api/pcb/component", "PATCH", { session: sid, id: compId, ...args });
    assert.equal((await patch({ locked: true })).json.component.locked, true);
    assert.equal((await patch({ dx: 1 })).status, 409);
    assert.equal((await patch({ locked: false })).json.component.locked, false);

    const via = (args: object) => httpJson(base + "/api/pcb/vias", "POST", { session: sid, ...args });
    const added = await via({ action: "add", net: "GND", x: 65, y: 5 });
    const id = added.json.via.id;
    const updated = await via({ action: "update", id, drillMm: 0.5 });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.via.drillDiameter, 0.5);
    assert.equal((await via({ action: "move", id, x: 66, y: 5 })).json.via.x, 66);
    assert.equal((await via({ action: "delete", id })).json.via.deleted, true);
    const stitch = (dryRun: boolean) => httpJson(base + "/api/pcb/vias/stitch", "POST", {
      session: sid, net: "GND", mode: "grid", pitchMm: 2, dryRun,
      bounds: { minX: 80, minY: 10, maxX: 85, maxY: 15 },
    });
    const preview = await stitch(true);
    assert.ok(preview.json.placedCount > 0);
    assert.equal((await httpJson(base + "/api/pcb/vias?session=" + sid)).json.total, 3);
    assert.equal((await stitch(false)).json.placedCount, preview.json.placedCount);
    assert.equal((await stitch(true)).json.placedCount, 0);
    assert.equal((await httpJson(base + "/api/pcb/vias?session=" + sid)).json.total, 3 + preview.json.placedCount);
  } finally {
    for (const rec of sessions.list()) sessions.close(rec.id);
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FPT accepts KiCad copper, mask, paste and silkscreen aliases", () => {
  const b = new BoardEdit(fs.readFileSync(SAMPLE, "utf8"));
  assert.deepEqual(["F.Cu", "B.Cu", "F.SilkS", "B.SilkS", "F.Mask", "B.Paste"].map(k => layerId(b, k)),
    ["0", "1", "1004", "1005", "1000", "1003"]);
});

test("update via geometry without changing shared stacks, reject invalid edits and persist locks", () => {
  const { board } = openSampleSqlite();
  try {
    const edit = (args: Record<string, unknown>) => board.edit(b => editViaDetailed(b, args).via);
    const first = edit({ action: "add", x: 65, y: 5, net: "GND" });
    const second = edit({ action: "add", x: 67, y: 5, net: "GND" });
    const update = (args: object) => edit({ action: "update", id: first.id, ...args });
    const before = board.exportText();
    for (const args of [{ drillMm: 0 }, { padMm: 0.3 }, { drillMm: 0.8 }, { fromLayer: 1, toLayer: 1 }, { net: "unknown-net" }]) {
      assert.throws(() => update(args), {status: 400});
      assert.equal(board.exportText(), before);
    }
    update({ drillMm: 0.5, padMm: 1, locked: true });
    assert.throws(() => update({ drillMm: 0.4 }), {status: 409});
    assert.throws(() => edit({ action: "move", id: first.id, dx: 2 }), {status: 409});
    const saved = new BoardEdit(board.exportText());
    const drills = viaDrillDiameters(saved);
    const get = (id: string) => {
      const via = saved.rows("via").find(v => v.id === id)!;
      return viaView(via, drills.get(via.padstackdef_id));
    };
    const a = get(first.id), b = get(second.id);
    assert.notEqual(a.padstackId, b.padstackId);
    const next = edit({action: "add", x: 69, y: 5, net: "GND"});
    assert.ok("padstackId" in next && next.padstackId === b.padstackId);
    assert.deepEqual([a.drillDiameter, a.padDiameter, a.locked], [0.5, 1, true]);
    assert.deepEqual([b.drillDiameter, b.padDiameter, b.locked], [0.4, 0.8, false]);
    assert.ok(board.spatial.queryBox(65.49e6, 5e6, 65.5e6, 5e6, [TableId.Via]).has(first.id));
    update({locked: false});
    update({padstackId: b.padstackId, fromLayer: 0, toLayer: 1});
  } finally { board.close(); }
});

test("SQL edits and computed writes invalidate both the serialized rows and the RTree", async () => {
  const {board} = openSampleSqlite();
  try {
    const via = board.edit(b => editViaDetailed(b, {action: "add", x: 70, y: 5, net: "GND"}).via);
    const hit = (x: number) => board.spatial.queryBox(x * 1e6, 5e6, x * 1e6, 5e6, [TableId.Via]).has(via.id);
    const move = (db: DatabaseSync) => db.prepare(
      "UPDATE via SET x_mm = x_mm + 2000000, bbox_min_x = bbox_min_x + 2000000, bbox_max_x = bbox_max_x + 2000000 WHERE id = ?"
    ).run(BigInt(via.id));
    board.editDatabase(move);
    assert.ok(!hit(70) && hit(72));
    await board.computeDatabase(async db => move(db));
    assert.ok(!hit(72) && hit(74));
    assert.equal(new BoardEdit(board.exportText()).rows("via").find(r => r.id === via.id)?.x_mm, "74000000");
  } finally { board.close(); }
});

test("Placement checks reject invalid Component and Via edits atomically and return opt-in feedback", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pcb-placement-"));
  const file = path.join(dir, "board.hqpcbx");
  fs.copyFileSync(SAMPLE, file);
  const sessions = new SessionHub({ mode: "multi", baseUrl: "http://127.0.0.1" });
  const lite = new LiteServer({
    assets: path.join(__dirname, "../pcbview"), plugins: path.join(__dirname, "../plugins"), sessions,
  });
  const server = http.createServer((req, res) => lite.dispatch(req, res));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  try {
    const session = (await httpJson(base + "/api/session", "POST", { board: file })).json.session.id;
    const api = base + "/api/pcb/";
    const move = (body: object) => httpJson(api + "component", "PATCH", { session, ref: "C1", ...body });
    const via = (body: object) => httpJson(api + "via", "POST", { session, ...body });
    const state = async () => [
      sessions.documents.historyState(file),
      (await httpJson(api + "components?session=" + session)).json.components,
      (await httpJson(api + "vias?session=" + session)).json.vias,
    ];
    const rejected = (response: Awaited<ReturnType<typeof httpJson>>, gate: string, status = 409) => {
      assert.equal(response.status, status, JSON.stringify(response.json));
      assert.equal(response.json.details.gate, gate);
    };
    const before = await state();
    rejected(await move({ x: 12, y: -12 }), "placement_clearance");
    rejected(await move({ x: 1.5, y: -20 }), "placement_board_edge");
    rejected(await via({ action: "add", net: "VCC", x: 11, y: -12 }), "via_in_pad");
    rejected(await via({ action: "add", net: "GND", x: 0.2, y: -20 }), "via_board_edge");
    assert.deepEqual(await state(), before);

    const placed = await move({ x: 12, y: -12, side: "bottom", feedback: true });
    assert.equal(placed.status, 200, JSON.stringify(placed.json));
    assert.equal(placed.json.drcDelta.delta, placed.json.drcDelta.afterErrors - placed.json.drcDelta.beforeErrors);
    const rats = placed.json.remainingRatlines;
    assert.equal(rats.total, rats.unroutedNets.reduce((n, r) => n + r.unroutedRatlines, 0));
    assert.ok(rats.total > 0);
    const added = await httpJson(api + "via?feedback=1", "POST", { session, net: "GND", x: 45, y: -20 });
    assert.equal(added.status, 200);
    assert.equal(added.json.drcDelta.beforeErrors, placed.json.drcDelta.afterErrors);
    assert.deepEqual(added.json.remainingRatlines, rats);
    const id = added.json.via.id;
    const after = await state();
    rejected(await via({ action: "add", net: "GND", x: 45, y: -20 }), "via_clearance");
    rejected(await via({ action: "move", id, x: 11, y: -12 }), "via_in_pad");
    rejected(await via({ action: "update", id, drillMm: 0.1 }), "via_drill_min", 400);
    rejected(await via({ action: "update", id, drillMm: 0.6 }), "via_annular_ring", 400);
    assert.deepEqual(await state(), after);
    const deleted = await httpJson(api + "via?session=" + session + "&id=" + id, "DELETE");
    assert.equal(deleted.json.via.deleted, true);
    assert.equal(deleted.json.drcDelta, undefined);
    assert.equal(fs.readFileSync(file, "utf8"), fs.readFileSync(SAMPLE, "utf8"));
  } finally {
    for (const rec of sessions.list()) sessions.close(rec.id);
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Keepout flags, board policy, layer spans and FPT offset pads use projected geometry", () => {
  const board = new BoardEdit(fs.readFileSync(SAMPLE, "utf8"));
  const zone = board.rows("area_figure").find(f => f.figure_type === "0")!;
  // Simple parametric rectangle, independent of sample area contours.
  board.table("area_figure").add({ ...zone, id: "123456", figure_type: "2",
    origin_x_mm: "30000000", origin_y_mm: "-25000000", width_mm: "5000000", height_mm: "5000000",
    raw_geom_json: JSON.stringify({ layers: [0], noVias: true, noComponents: true }) });
  const part = board.rows("component_instance").find(r => r.refdes === "C1")!;
  editComponent(board, { action: "move", ref: "C1", x: 32, y: -22 });
  assert.throws(() => checkComponentPlacement(board, part), { status: 409, details: { gate: "placement_keepout", keepoutId: "123456" } });
  const check = (x: number, y: number) => {
    const { via } = editViaDetailed(board, { action: "add", x, y, net: "GND" });
    assert.ok("padDiameter" in via);
    checkViaPlacement(board, via);
  };
  assert.throws(() => check(32, -24), { status: 409, details: { gate: "via_keepout", keepoutId: "123456" } });
  const keepout = board.rows("area_figure").find(r => r.id === "123456")!;
  keepout.raw_geom_json = JSON.stringify({ layers: [42] });
  checkComponentPlacement(board, part);
  check(31, -24);
  keepout.raw_geom_json = "{}";
  keepout.usage_raw = "B.Cu";
  checkComponentPlacement(board, part);
  assert.throws(() => check(31.5, -24), { status: 409, details: { gate: "via_keepout", keepoutId: "123456" } });
  keepout.usage_raw = "";
  keepout.raw_geom_json = JSON.stringify({ keepoutRules: "vias=allowed;footprints=allowed" });
  checkComponentPlacement(board, part);
  check(33, -24);

  const xml = `<Footprint Name="Offset"><Units Type="Millimeter"/>
    <Padstacks><Padstack Name="P"><DesignLayer Name="Top">
      <RegularPad Geometry="Circle" Diameter="1" OffsetX="2"/>
    </DesignLayer></Padstack></Padstacks><Pins><Pin Number="1" Padstack="P"/></Pins></Footprint>`;
  editComponent(board, { action: "place", ref: "P1", x: 40, y: -20, side: "bottom", angle: 90, fptXml: xml });
  check(40, -20);
  assert.throws(() => check(40, -22), (error: any) => error.status === 409 && error.details.gate === "via_in_pad");
  board.table("global").add({ key: "pcb_lite.policy", value: JSON.stringify({ allowViaInPad: true }) });
  check(40, -22);
  const policy = board.rows("global").find(r => r.key === "pcb_lite.policy")!;
  policy.value = JSON.stringify({ minAnnularRingMm: 0.25 });
  assert.throws(() => check(35, -18), (error: any) => error.details.gate === "via_annular_ring");
});
