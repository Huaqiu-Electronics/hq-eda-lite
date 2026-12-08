import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { BoardEdit } from "../src/board/boardEdit";
import { editComponent } from "../src/board/components";
import { importFootprintXml } from "../src/board/footprint";
import {
  attachStepToComponent,
  loadLocalFootprintXml,
  mergeComponentAttrs,
} from "../src/board/footprintLibrary";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { LiteServer } from "../src/http/server";
import { convertFootprint } from "../src/kicadToVenus/index";
import { readStepFromProject } from "../src/scene/stepUnwrap";
import {
  fetchXinlingAsset,
  getXinlingCategories,
  getXinlingPartDetail,
  normalizeAssetUrl,
  searchXinlingParts,
} from "../src/service/xinlingLibrary";
import { SessionHub } from "../src/session/hub";

const SAMPLE_KICAD_MOD = `(footprint "XINLING_QFN_TEST"
  (version 20240108)
  (generator "pcbnew")
  (layer "F.Cu")
  (property "Reference" "REF**" (at 0 -2.2 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "TEST_IC" (at 0 2.2 0) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
  (fp_circle (center -1.8 -1.8) (end -1.6 -1.8) (stroke (width 0.15) (type solid)) (fill yes) (layer "F.SilkS"))
  (fp_poly (pts (xy -1.4 -1.4) (xy -1.0 -1.4) (xy -1.2 -1.0)) (stroke (width 0.1) (type solid)) (fill solid) (layer "F.SilkS"))
  (fp_arc (start -1 1.5) (mid 0 1.8) (end 1 1.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
  (fp_line (start -2 -2) (end 2 2) (stroke (width 0.05) (type solid)) (layer "F.CrtYd"))
  (fp_line (start -2 2) (end 2 -2) (stroke (width 0.05) (type solid)) (layer "F.CrtYd"))
  (pad "1" smd roundrect (at -1 0 0) (size 0.8 0.4) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  (pad "2" smd rect (at 1 0 0) (size 0.8 0.4) (layers "F.Cu" "F.Paste" "F.Mask"))
)`;

const SAMPLE_STEP_TEXT = "ISO-10303-21;\nHEADER;\nFILE_NAME('test.step','2026-12-07',(''),(''),'','','');\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";

test("Xinling Open API client normalizes responses, URLs, CAD URLs, and caches assets on disk", async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "xinling-cache-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  let fetchCalls = 0;
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    fetchCalls += 1;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    assert.ok(url.startsWith("https://"));

    if (url.endsWith("/openapi/products/elecfans/chosenCateTree")) {
      assert.equal((init?.headers as Record<string, string>)["Access-Key"], "test-key");
      return new Response(
        JSON.stringify({
          code: 200000,
          message: "success",
          result: [{ cateId: 1380, cateName: "32位MCU", cateDisplayName: "32-bit MCU", parentId: 1378, level: 2 }],
        }),
        { status: 200 },
      );
    }

    if (url.endsWith("/openapi/products/elecfans/queryPage")) {
      return new Response(
        JSON.stringify({
          code: 200000,
          message: "success",
          total: 1,
          pages: 1,
          pageNum: 1,
          pageSize: 10,
          result: [
            {
              mpn: "STM32F103C8T6",
              Value: "STM32F103C8T6",
              manufacturer: "STMicroelectronics",
              manufacturer_id: "12",
              category: "MCU",
              category_id: "1380",
              package: "QFP48",
              Description: "ARM Cortex-M3 MCU",
              image: "//file.elecfans.com/img.png",
              Datasheet: "//file.elecfans.com/ds.pdf",
              footprintFileUrl: "https://file.eda.cn/web1/M00/fp.kicad_mod",
              footprintName: "STM-LQFP48_V",
              strHtml: "810198295",
              attrs: [],
            },
          ],
        }),
        { status: 200 },
      );
    }

    if (url.endsWith("/openapi/products/elecfans/detail/810198295")) {
      return new Response(
        JSON.stringify({
          code: 200,
          message: "success",
          result: {
            leaderPartId: "LP1",
            mfgId: 3,
            mfg: "STMicroelectronics",
            mpn: "STM32F103C8T6",
            description: "ARM MCU",
            datasheet: "//file.elecfans.com/ds.pdf",
            cadUrlList: [
              { type: "3d", fileUrl: "https://file.eda.cn/web1/M00/model.step", fileName: null },
              { type: "symbol", fileUrl: "https://file.eda.cn/web1/M00/sym.kicad_sym", fileName: "MC-STM32" },
              { type: "footprint", fileUrl: "https://file.eda.cn/web1/M00/fp.kicad_mod", fileName: "STM-LQFP48_V" },
            ],
          },
        }),
        { status: 200 },
      );
    }

    if (url === "https://file.eda.cn/web1/M00/fp.kicad_mod") {
      return new Response(SAMPLE_KICAD_MOD, { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  assert.equal(normalizeAssetUrl("//file.elecfans.com/a.pdf"), "https://file.elecfans.com/a.pdf");
  assert.equal(normalizeAssetUrl("ftp://invalid.example/a"), "");

  const opts = { accessKey: "test-key", cacheDir, fetchImpl: mockFetch };
  const cats = await getXinlingCategories(opts);
  assert.equal(cats.length, 1);
  assert.equal(cats[0].cateId, 1380);

  const page = await searchXinlingParts({ desc: "STM32F103C8T6" }, opts);
  assert.equal(page.total, 1);
  assert.equal(page.records[0].package, "QFP48");
  assert.equal(page.records[0].datasheet, "https://file.elecfans.com/ds.pdf");
  assert.equal(page.records[0].image, "https://file.elecfans.com/img.png");

  const detail = await getXinlingPartDetail({ strHtml: "810198295" }, opts);
  assert.equal(detail.cad.footprintUrl, "https://file.eda.cn/web1/M00/fp.kicad_mod");
  assert.equal(detail.cad.symbolName, "MC-STM32");
  assert.equal(detail.cad.stepUrl, "https://file.eda.cn/web1/M00/model.step");

  const callsBeforeAsset = fetchCalls;
  const fp1 = await fetchXinlingAsset("https://file.eda.cn/web1/M00/fp.kicad_mod", opts);
  const fp2 = await fetchXinlingAsset("https://file.eda.cn/web1/M00/fp.kicad_mod", opts);
  assert.equal(fp1.toString("utf8"), SAMPLE_KICAD_MOD);
  assert.deepEqual(fp2, fp1);
  assert.equal(fetchCalls, callsBeforeAsset + 1);
});

test("Lenient kicadToVenus + footprintGraphics support Circle, Polygon, Arc, courtyard fallback, and Soldermask/Pastemask Gerber", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xinling-fp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const conv = convertFootprint(SAMPLE_KICAD_MOD, { lenient: true, lenientCourtyard: true });
  assert.ok(conv.warnings.some((w) => w.message.includes("Non-closed courtyard")));
  assert.ok(conv.xml.includes('IsDesignator="true"'));

  const board = new BoardEdit(fs.readFileSync("src/kicad/assets/empty_2layer.hqpcbx", "utf8"));
  const comp = importFootprintXml(board, conv.xml, "U1");
  assert.equal(comp.refdes, "U1");
  editComponent(board, { action: "place", id: comp.id, x: 10, y: -10 });

  const padLayers = new Set(board.rows("pad_geometry").map((r) => String(r.layer_id)));
  assert.ok(padLayers.has("0"), "missing CopperTop pads");
  assert.ok(padLayers.has("1000"), "missing Soldermask Top pads");
  assert.ok(padLayers.has("1002"), "missing Pastemask Top pads");
  assert.ok(board.rows("area_figure").length >= 2, "expected Circle/Polygon Area figures + Courtyard");
  assert.ok(board.rows("graphic_path").length >= 1, "expected Silkscreen paths");
  assert.ok(
    board.rows("graphic_label").some((l) => l.text === "U1" && l.is_designator === "1"),
    "Reference designator label should map to U1",
  );

  const tmpFile = path.join(dir, "virtual.hqpcbx");
  fs.writeFileSync(tmpFile, board.serialize(), "utf8");
  const proj = loadProject(tmpFile);
  const { files } = projectToGerberFiles(proj);
  const names = files.map((f) => f.name);
  assert.ok(names.includes("Soldermask_Top.GBR"), `missing Soldermask_Top.GBR in ${names}`);
  assert.ok(names.includes("Pastemask_Top.GBR"), `missing Pastemask_Top.GBR in ${names}`);
  assert.ok(names.includes("SilkTop.GTO"), `missing SilkTop.GTO in ${names}`);
});

async function requestJson(
  baseUrl: string,
  route: string,
  method: "GET" | "POST",
  body?: Record<string, unknown>,
) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, any>,
  };
}

test("Local KiCad Lib:Name resolver, STEP baking, mask/paste Gerber, and HTTP placement + library routes", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xinling-http-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "lib-base.hqpcbx");
  fs.copyFileSync("src/kicad/assets/empty_2layer.hqpcbx", file);

  const prettyDir = path.join(dir, "TestLib.pretty");
  fs.mkdirSync(prettyDir, { recursive: true });
  fs.writeFileSync(path.join(prettyDir, "TestQFN.kicad_mod"), SAMPLE_KICAD_MOD, "utf8");

  const loaded = loadLocalFootprintXml("TestLib:TestQFN", [dir]);
  assert.ok(loaded && loaded.name === "TestQFN");

  // Direct board flow: import KiCad Lib:Name footprint, merge MPN attrs, bake 3D STEP, verify Gerber + STEP unwrap
  const board = new BoardEdit(fs.readFileSync(file, "utf8"));
  const comp = importFootprintXml(board, loaded.fptXml, "U1");
  editComponent(board, { action: "place", id: comp.id, x: 20, y: -15 });
  const u1Row = board.rows("component_instance").find((r) => r.id === comp.id)!;
  mergeComponentAttrs(u1Row, {
    Manufacturer_Part: "TEST-MPN-001",
    Manufacturer: "ACME",
    Value: "STM32-TEST",
  });
  const defId = attachStepToComponent(board, u1Row, Buffer.from(SAMPLE_STEP_TEXT, "utf8"), "TestQFN.step");
  assert.ok(String(u1Row.custom_attr_raw || "").includes("TEST-MPN-001"));

  const outBoardPath = path.join(dir, "real-fp-board.hqpcbx");
  fs.writeFileSync(outBoardPath, board.serialize(), "utf8");

  const proj = loadProject(outBoardPath);
  const unwrapped = readStepFromProject(proj, defId);
  assert.ok(unwrapped.toString("utf8").includes("ISO-10303-21"));

  const { files } = projectToGerberFiles(proj);
  const gerberNames = files.map((f) => f.name);
  assert.ok(gerberNames.includes("Soldermask_Top.GBR"), `missing Soldermask_Top.GBR in ${gerberNames}`);
  assert.ok(gerberNames.includes("Pastemask_Top.GBR"), `missing Pastemask_Top.GBR in ${gerberNames}`);

  // Verify HTTP POST /api/pcb/components accepts kicadFootprint + footprintDirs and /api/pcb/library/* routes respond
  const httpBoardPath = path.join(dir, "http-base.hqpcbx");
  fs.copyFileSync(path.join(__dirname, "../samples/04_all_basics.hqpcbx"), httpBoardPath);
  const sessions = new SessionHub({ mode: "multi", baseUrl: "http://127.0.0.1" });
  const lite = new LiteServer({
    assets: path.join(__dirname, "../pcbview"),
    plugins: path.join(__dirname, "../plugins"),
    sessions,
  });
  const server = http.createServer((req, res) => {
    lite.dispatch(req, res).catch((error) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const openRes = await requestJson(baseUrl, "/api/pcb/open", "POST", { path: httpBoardPath });
    assert.equal(openRes.status, 200, JSON.stringify(openRes.json));
    assert.equal(openRes.json.ok, true, JSON.stringify(openRes.json));
    const sessionId = openRes.json.session.id as string;

    const placeRes = await requestJson(baseUrl, "/api/pcb/components", "POST", {
      session: sessionId,
      action: "place",
      ref: "U99",
      kicadFootprint: "TestLib:TestQFN",
      footprintDirs: [dir],
      mpn: "HTTP-MPN-99",
      value: "HTTP-VAL",
      manufacturer: "ACME",
      x: 15,
      y: -15,
    });
    assert.equal(placeRes.status, 200, JSON.stringify(placeRes.json));
    assert.equal(placeRes.json.component.refdes, "U99");
    assert.ok(Array.isArray(placeRes.json.warnings));

    const badCat = await requestJson(baseUrl, "/api/pcb/library/categories", "POST", {});
    assert.equal(badCat.status, 405);

    const badDetail = await requestJson(baseUrl, "/api/pcb/library/detail", "POST", {});
    assert.equal(badDetail.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
