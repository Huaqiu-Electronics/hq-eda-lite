import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const INSTALLED_PKG = process.env.HQPCB_DSH_TEST_PACKAGE;
const PLUGIN_ROOT = INSTALLED_PKG || ROOT;
const ENTRY_FILE = path.join(PLUGIN_ROOT, "lib", "index.mjs");
const RUNTIME_DIR = INSTALLED_PKG ? path.join(INSTALLED_PKG, "runtime") : path.join(ROOT, "runtime");

let cachedPlugin: any;
async function getPlugin() {
  if (!cachedPlugin) {
    cachedPlugin = await import(pathToFileURL(ENTRY_FILE).href);
  }
  return cachedPlugin;
}

function createMockCtx(options: { includeWebServer?: boolean; sessionCwd?: string } = {}) {
  const registeredSkills: any[] = [];
  const registeredTools = new Map<string, any>();
  const registeredRoutes: any[] = [];
  const injectDisposed = { count: 0 };

  const ctx: any = {
    skills: {
      register(skill: any) {
        registeredSkills.push(skill);
        return () => {
          const idx = registeredSkills.indexOf(skill);
          if (idx >= 0) registeredSkills.splice(idx, 1);
        };
      },
    },
    tools: {
      register(tool: any) {
        registeredTools.set(tool.name, tool);
        return () => {
          registeredTools.delete(tool.name);
        };
      },
    },
    sessions: {
      get(id: string) {
        if (id === "sess-1" && options.sessionCwd) {
          return { header: { cwd: options.sessionCwd } };
        }
        return undefined;
      },
    },
  };

  if (options.includeWebServer) {
    const webCtx: any = {
      webServer: {
        register(route: any) {
          registeredRoutes.push(route);
          return () => {
            const idx = registeredRoutes.indexOf(route);
            if (idx >= 0) registeredRoutes.splice(idx, 1);
          };
        },
      },
      effect(fn: () => () => void) {
        const undo = fn();
        return undo;
      },
    };
    ctx.inject = (deps: string[], cb: (subCtx: any) => void) => {
      if (deps.includes("webServer")) cb(webCtx);
      return {
        dispose() {
          injectDisposed.count += 1;
          registeredRoutes.length = 0;
        },
      };
    };
  } else {
    ctx.inject = () => ({
      dispose() {
        injectDisposed.count += 1;
      },
    });
  }

  return { ctx, registeredSkills, registeredTools, registeredRoutes, injectDisposed };
}

function invokeMockRoute(
  handler: (req: any, res: any) => Promise<void> | void,
  opts: { method?: string; url: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; headers: Record<string, any>; body: string }> {
  return new Promise((resolve, reject) => {
    const req: any = Readable.from(opts.body !== undefined ? [Buffer.from(opts.body, "utf8")] : []);
    req.method = opts.method || "GET";
    req.url = opts.url;
    req.headers = opts.headers || { host: "127.0.0.1:3080" };

    const chunks: Buffer[] = [];
    const res: any = new EventEmitter();
    let status = 200;
    let headers: Record<string, any> = {};
    res.headersSent = false;
    res.writableEnded = false;
    res.writeHead = (code: number, hdrs: Record<string, any> = {}) => {
      status = code;
      headers = { ...hdrs };
      res.headersSent = true;
    };
    res.flushHeaders = () => {};
    res.write = (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    };
    res.end = (chunk?: Buffer | string) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      res.writableEnded = true;
      resolve({ status, headers, body: Buffer.concat(chunks).toString("utf8") });
    };
    res.destroy = () => resolve({ status, headers, body: Buffer.concat(chunks).toString("utf8") });

    Promise.resolve(handler(req, res)).catch(reject);
  });
}

test("plugin metadata matches DSH contract", async () => {
  const { name, inject } = await getPlugin();
  assert.equal(name, "@huaqiu/dsh-hqpcb-lite");
  assert.deepEqual(inject, ["skills", "tools", "sessions"]);
});

test("plugin declares active geometry libraries without legacy geometry dependencies", () => {
  const { dependencies } = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
  assert.ok(dependencies["clipper2-wasm"]);
  assert.ok(dependencies["polygon-clipping"]);
  assert.equal(dependencies["clipper2-js"], undefined);
  assert.equal(dependencies["@turf/turf"], undefined);
});

test("parseSkillFrontmatter supports single-line and folded block descriptions", async () => {
  const { parseSkillFrontmatter } = await getPlugin();
  const folded = parseSkillFrontmatter(
    "---\nname: sample-skill\ndescription: >-\n  First line\n  second line.\n---\n\n# Body\n",
    "fallback"
  );
  assert.equal(folded.name, "sample-skill");
  assert.equal(folded.description, "First line second line.");

  const single = parseSkillFrontmatter(
    '---\nname: "quoted-skill"\ndescription: \'Simple text\'\n---\n',
    "fallback"
  );
  assert.equal(single.name, "quoted-skill");
  assert.equal(single.description, "Simple text");
});

test("isTrustedRequest restricts routes to loopback hosts and origins", async () => {
  const { isTrustedRequest } = await getPlugin();
  assert.equal(isTrustedRequest({ headers: { host: "127.0.0.1:3080" } }), true);
  assert.equal(
    isTrustedRequest({ headers: { host: "localhost:13080", origin: "http://localhost:13080" } }),
    true
  );
  assert.equal(isTrustedRequest({ headers: { host: "example.com" } }), false);
  assert.equal(
    isTrustedRequest({ headers: { host: "127.0.0.1:3080", origin: "https://evil.example" } }),
    false
  );
});

test("discoverBundledSkills discovers all 8 hqpcb-lite skills", async () => {
  const { discoverBundledSkills } = await getPlugin();
  const skills = discoverBundledSkills(RUNTIME_DIR);
  assert.equal(skills.length, 8);
  assert.deepEqual(
    skills.map((s: any) => s.name),
    [
      "hqpcb-lite-cli",
      "hqpcb-lite-export",
      "hqpcb-lite-hqpcbx",
      "hqpcb-lite-pcb-api",
      "hqpcb-lite-python",
      "hqpcb-lite-sch-api",
      "hqpcb-lite-service",
      "hqpcb-lite-session-view",
    ]
  );
  for (const s of skills) {
    assert.ok(s.description.length > 10, `expected description for ${s.name}`);
    assert.ok(fs.existsSync(path.join(s.dir, "SKILL.md")));
  }
});

test("resolveWorkspacePath resolves relative paths against active session cwd", async () => {
  const { resolveWorkspacePath } = await getPlugin();
  const { ctx } = createMockCtx({ sessionCwd: "/tmp/demo-ws" });
  assert.equal(
    resolveWorkspacePath(ctx, { sessionId: "sess-1" }, "out/board.hqpcbx"),
    path.resolve("/tmp/demo-ws", "out/board.hqpcbx")
  );
  assert.equal(
    resolveWorkspacePath(ctx, { sessionId: "sess-1" }, "/abs/board.hqpcbx"),
    path.resolve("/abs/board.hqpcbx")
  );
});

test("apply registers skills/tools without webServer and handles live service, api, cli, proxy & stop", async () => {
  const { apply } = await getPlugin();
  const withoutWeb = createMockCtx({ includeWebServer: false });
  const disposeNoWeb = apply(withoutWeb.ctx, { runtimeDir: RUNTIME_DIR });
  assert.equal(withoutWeb.registeredSkills.length, 8);
  assert.deepEqual([...withoutWeb.registeredTools.keys()], [
    "hqpcb_lite_service",
    "hqpcb_lite_api",
    "hqpcb_lite_cli",
    "hqpcb_lite_drawing",
  ]);
  disposeNoWeb();
  assert.equal(withoutWeb.registeredSkills.length, 0);
  assert.equal(withoutWeb.registeredTools.size, 0);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "hqpcb-dsh-test-"));
  const withWeb = createMockCtx({ includeWebServer: true, sessionCwd: workDir });
  const dispose = apply(withWeb.ctx, { runtimeDir: RUNTIME_DIR });

  try {
    assert.equal(withWeb.registeredSkills.length, 8);
    assert.equal(withWeb.registeredRoutes.length, 1);
    const route = withWeb.registeredRoutes[0];
    assert.equal(route.kind, "prefix");
    assert.equal(route.path, "/hqpcb-lite");

    const serviceTool = withWeb.registeredTools.get("hqpcb_lite_service");
    const apiTool = withWeb.registeredTools.get("hqpcb_lite_api");
    const cliTool = withWeb.registeredTools.get("hqpcb_lite_cli");

    const initialStatus = await serviceTool.execute({ action: "status" }, {});
    assert.equal(initialStatus.ok, true);
    assert.equal(initialStatus.running, false);

    const routeForbidden = await invokeMockRoute(route.handler, {
      url: "/hqpcb-lite/status",
      headers: { host: "evil.example" },
    });
    assert.equal(routeForbidden.status, 403);

    const ensured = await serviceTool.execute({ action: "ensure" }, {});
    assert.equal(ensured.ok, true);
    assert.equal(ensured.running, true);
    assert.ok(ensured.port > 0);
    assert.ok(String(ensured.url).startsWith("http://127.0.0.1:"));

    const healthRes = await apiTool.execute(
      { method: "GET", path: "/api/health" },
      { sessionId: "sess-1" }
    );
    assert.equal(healthRes.ok, true);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.data.ok, true);

    const routeStatus = await invokeMockRoute(route.handler, { url: "/hqpcb-lite/status" });
    assert.equal(routeStatus.status, 200);
    const statusJson = JSON.parse(routeStatus.body);
    assert.equal(statusJson.running, true);
    assert.equal(statusJson.skills.length, 8);

    const proxyHealth = await invokeMockRoute(route.handler, { url: "/hqpcb-lite/api/health" });
    assert.equal(proxyHealth.status, 200);
    assert.equal(JSON.parse(proxyHealth.body).ok, true);

    const openRedirect = await invokeMockRoute(route.handler, {
      url: "/hqpcb-lite/open?view=sch",
    });
    assert.equal(openRedirect.status, 302);
    assert.ok(String(openRedirect.headers.location).includes("/schview"));

    // Preview open on real .hqpcbx + cache hit + error paths
    const createdBoard = await apiTool.execute(
      { method: "POST", path: "/api/pcb/create", body: { path: "board.hqpcbx", overwrite: true } },
      { sessionId: "sess-1" }
    );
    assert.equal(createdBoard.ok, true);
    const boardPath = path.join(workDir, "board.hqpcbx");
    assert.equal(fs.existsSync(boardPath), true);

    const previewFirst = await invokeMockRoute(route.handler, {
      method: "POST",
      url: "/hqpcb-lite/preview/open",
      headers: { host: "127.0.0.1:3080", "content-type": "application/json" },
      body: JSON.stringify({ absolutePath: boardPath, kind: "pcb" }),
    });
    assert.equal(previewFirst.status, 200);
    const previewJson1 = JSON.parse(previewFirst.body);
    assert.equal(previewJson1.ok, true);
    assert.equal(previewJson1.cached, false);
    assert.equal(previewJson1.kind, "pcb");
    assert.ok(String(previewJson1.viewUrl).includes("/pcbview"));

    const previewCached = await invokeMockRoute(route.handler, {
      method: "POST",
      url: "/hqpcb-lite/preview/open",
      headers: { host: "127.0.0.1:3080", "content-type": "application/json" },
      body: JSON.stringify({
        resourceAddress: `dsh-resource://file/session/sess-1/board.hqpcbx`,
        kind: "pcb",
      }),
    });
    assert.equal(previewCached.status, 200);
    const previewJson2 = JSON.parse(previewCached.body);
    assert.equal(previewJson2.ok, true);
    assert.equal(previewJson2.cached, true);
    assert.equal(previewJson2.sessionId, previewJson1.sessionId);

    fs.writeFileSync(path.join(workDir, "Top.SchDoc"), [
      "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0",
      "|RECORD=31|SHEETSTYLE=0",
      "|RECORD=27|OWNERINDEX=0|LOCATIONCOUNT=2|X1=10|Y1=20|X2=30|Y2=20",
    ].join("\n"));
    fs.writeFileSync(path.join(workDir, "Demo.PrjPcb"), "[Design]\n[Document1]\nDocumentPath=Top.SchDoc\n");
    const viewKeys = new Set<string>();
    for (const file of ["Top.SchDoc", "Demo.PrjPcb"]) {
      const preview = await invokeMockRoute(route.handler, {
        method: "POST",
        url: "/hqpcb-lite/preview/open",
        body: JSON.stringify({ path: file, sessionId: "sess-1" }),
      });
      assert.equal(preview.status, 200, preview.body);
      const sch = JSON.parse(preview.body);
      assert.equal(sch.kind, "sch");
      assert.equal(new URL(sch.viewUrl).searchParams.get("readonly"), "1");
      const scene = await fetch(new URL(`/api/sch/scene?session=${sch.sessionId}`, sch.viewUrl));
      assert.equal(scene.status, 200);
      assert.equal((await scene.json()).rootSchematic, "Top");
      const key = new URL(sch.viewUrl).searchParams.get("viewKey");
      assert.ok(key && !viewKeys.has(key));
      viewKeys.add(key);
      const reopened = await invokeMockRoute(route.handler, {
        method: "POST",
        url: "/hqpcb-lite/preview/open",
        body: JSON.stringify({ path: file, sessionId: "sess-1", reload: true }),
      });
      assert.equal(reopened.status, 200, reopened.body);
      const next = JSON.parse(reopened.body);
      assert.equal(new URL(next.viewUrl).searchParams.get("viewKey"), key);
      assert.notEqual(next.sessionId, sch.sessionId);
    }

    const schImported = await apiTool.execute({
      method: "POST",
      path: "/api/sch/import/altium",
      body: { prjpcb: "Demo.PrjPcb", hqsch: "demo.HQSch", session: false },
    }, { sessionId: "sess-1" });
    assert.equal(schImported.status, 201);
    assert.equal(schImported.data.hqsch, path.join(workDir, "demo.HQSch"));

    const previewMissing = await invokeMockRoute(route.handler, {
      method: "POST",
      url: "/hqpcb-lite/preview/open",
      headers: { host: "127.0.0.1:3080", "content-type": "application/json" },
      body: JSON.stringify({ absolutePath: path.join(workDir, "missing.brd") }),
    });
    assert.equal(previewMissing.status, 404);

    const txtFile = path.join(workDir, "notes.txt");
    fs.writeFileSync(txtFile, "hello", "utf8");
    const previewUnsupported = await invokeMockRoute(route.handler, {
      method: "POST",
      url: "/hqpcb-lite/preview/open",
      headers: { host: "127.0.0.1:3080", "content-type": "application/json" },
      body: JSON.stringify({ absolutePath: txtFile }),
    });
    assert.equal(previewUnsupported.status, 400);

    // Exercise both commands through DSH with session-relative paths.
    const exec = { sessionId: "sess-1" };
    fs.writeFileSync(path.join(workDir, "small.kicad_pcb"), [
      '(kicad_pcb (version 20240108) (generator pcbnew)',
      '(layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))',
      '(setup) (net 0 "") (net 1 "GND")',
      '(gr_rect (start 0 0) (end 30 30) (stroke (width 0.05) (type default)) (fill none) (layer "Edge.Cuts"))',
      '(footprint "Test" (layer "F.Cu") (at 10 10) (property "Reference" "R1")',
      '(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "GND"))))',
    ].join("\n"));
    const dsn = await cliTool.execute({
      command: "export-dsn", inPath: "small.kicad_pcb", outPath: "small.dsn",
      extraArgs: ["--hqpcbx", "small.hqpcbx"], overwrite: false,
    }, exec);
    assert.equal(dsn.ok, true, dsn.stderr);
    assert.match(fs.readFileSync(path.join(workDir, "small.dsn"), "utf8"), /\(network/);
    fs.writeFileSync(path.join(workDir, "small.ses"),
      "(session b (routes (network_out (net GND (wire (path F.Cu 2200 0 0 10000 0))))))");
    const routed = await cliTool.execute({
      command: "import-ses", inPath: "small.hqpcbx", outPath: "routed.hqpcbx",
      extraArgs: ["--ses", "small.ses"], overwrite: false,
    }, exec);
    assert.equal(routed.ok, true, routed.stderr);
    assert.equal(routed.result.wireCount, 1);
    assert.deepEqual(routed.result.unboundNets, []);
    assert.ok(fs.statSync(path.join(workDir, "routed.hqpcbx")).size > 0);

    const cliHelp = await cliTool.execute({ command: "help" }, { sessionId: "sess-1" });
    assert.equal(cliHelp.ok, true);
    assert.equal(cliHelp.exitCode, 0);
    assert.match(cliHelp.stderr, /hqpcb-lite-cli/);

    const stopped = await serviceTool.execute({ action: "stop" }, {});
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.running, false);
  } finally {
    dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("browser client.js registers documentPreviews and keyed body slots", () => {
  const clientFile = path.join(PLUGIN_ROOT, "lib", "client.js");
  const code = fs.readFileSync(clientFile, "utf8");

  let registeredModule: any = null;
  const sandbox: any = {
    window: {
      __ModuleLoader__: {
        load(entry: any) {
          registeredModule = entry;
        },
      },
    },
  };
  vm.runInNewContext(code, sandbox, { filename: clientFile });
  assert.equal(registeredModule?.id, "@huaqiu/dsh-hqpcb-lite");

  const mockReact = {
    createElement: (type: any, props: any, ...children: any[]) => ({ type, props, children }),
    useRef: (init: any) => ({ current: init }),
    useState: (init: any) => [init, () => {}],
    useEffect: () => {},
  };
  const plugin = registeredModule.factory((id: string) => {
    if (id === "react") return mockReact;
    throw new Error(`unexpected client require(${id})`);
  });
  assert.equal(plugin.name, "@huaqiu/dsh-hqpcb-lite");
  assert.deepEqual([...plugin.inject], ["slots"]);

  const previews: any[] = [];
  const slotBodies: any[] = [];
  const clientCtx: any = {
    documentPreviews: {
      register(def: any) {
        previews.push(def);
        return () => {
          const idx = previews.indexOf(def);
          if (idx >= 0) previews.splice(idx, 1);
        };
      },
    },
    slots: {
      inject(_slot: string, fn: () => () => void) {
        return fn();
      },
      register(spec: any, component: any) {
        slotBodies.push({ spec, component });
        return () => {
          const idx = slotBodies.findIndex((x) => x.spec === spec);
          if (idx >= 0) slotBodies.splice(idx, 1);
        };
      },
    },
    inject(deps: string[], cb: (scope: any) => void) {
      if (deps.includes("documentPreviews")) {
        cb(clientCtx);
      }
      return {
        dispose() {
          previews.length = 0;
          slotBodies.length = 0;
        },
      };
    },
  };

  const disposeClient = plugin.apply(clientCtx);
  assert.equal(previews.length, 2);
  assert.deepEqual([...previews[0].extensions], ["hqpcbx", "hqpcb", "brd", "pcbdoc"]);
  assert.deepEqual([...previews[0].binaryExtensions], ["hqpcb", "brd", "pcbdoc"]);
  assert.equal(previews[0].loading, "renderer");
  assert.deepEqual([...previews[1].extensions], ["hqsch", "schdoc", "prjpcb"]);
  assert.deepEqual([...previews[1].binaryExtensions], ["schdoc"]);
  assert.equal(slotBodies.length, 2);
  assert.equal(slotBodies[0].spec.name, "sidebar.right.tab.document");
  assert.equal(slotBodies[0].spec.key, previews[0].id);
  assert.equal(slotBodies[1].spec.key, previews[1].id);
  assert.deepEqual({ ...slotBodies[0].spec.inject() }, { kind: "pcb" });
  assert.deepEqual({ ...slotBodies[1].spec.inject() }, { kind: "sch" });

  disposeClient();
  assert.equal(previews.length, 0);
  assert.equal(slotBodies.length, 0);
});
test('AD unselected board and project are queryable through the DSH drawing tool', {skip: !process.env.AD_SAMPLE}, async () => {
  const {apply} = await getPlugin()
  const mock = createMockCtx({includeWebServer:true,sessionCwd:process.env.AD_SAMPLE})
  const dispose = apply(mock.ctx, {runtimeDir:RUNTIME_DIR})
  try {
    const tool = mock.registeredTools.get('hqpcb_lite_drawing')
    const call = (args: any) => tool.execute(args,{agent:{session:{id:'sess-1'}}})
    async function send(op: string, body: any) {
      const res = await invokeMockRoute(mock.registeredRoutes[0].handler, {
        method:'POST',url:'/hqpcb-lite/preview/'+op,headers:{host:'127.0.0.1:3080','content-type':'application/json'},
        body:JSON.stringify(body),
      })
      assert.equal(res.status,200,res.body)
      return JSON.parse(res.body)
    }
    // The root SchDoc follows its child sheets. The MCU leaf opens as a single page.
    for (const [file, pages] of [
      ['Bluetooth_Sentinel.PcbDoc', 0], ['Bluetooth_Sentinel.hqpcbx', 0],
      ['Bluetooth_Sentinel.PrjPcb', 21], ['Bluetooth_Sentinel.SchDoc', 21],
      ['Microcontroller_STM32F101.SchDoc', 1],
    ] as const) {
      const preview = await send('open',{path:file,sessionId:'sess-1'})
      const pcb = pages === 0
      assert.equal(preview.kind, pcb ? 'pcb' : 'sch')
      assert.ok(preview.drawingKey)
      await send('drawing',{key:preview.drawingKey,seq:1,drawing:{kind:pcb?'pcb':'schematic',summary:{},count:0,selected:[]}})
      const result = await call({})
      assert.equal(path.basename(result.file),file)
      if (pcb) {
        // The current AD importer preserves polygon hatch segments as tracks.
        // A legacy HQPCBX fixture stores these as filled islands instead.
        const traces = file.endsWith('.PcbDoc') ? 7074 : 601
        for (const [include,n] of [['components',73],['pads',224],['vias',173],['traces',traces],['nets',57]]) {
          const rows=await call({include})
          assert.equal(rows.total,n,include as string)
          assert.equal(rows.objects.length,40)
        }
        assert.equal((await call({include:'components',offset:40})).objects.length,33)
        assert.equal((await call({include:'components',search:'LED6'})).objects[0].refdes,'LED6')
      } else {
        assert.equal((await call({include:'sheets'})).total,pages)
        if (file.endsWith('.PrjPcb')) {
          const led = await call({include:'components',reference:'LED6'})
          assert.equal(led.total, 1)
          assert.equal(led.objects[0].page,4)
          assert.equal((await call({include:'components'})).total,74)
          const pins = await call({include:'pins',reference:'LED6'})
          assert.deepEqual(pins.objects.map((p:any)=>[p.pinNumber,p.net]).sort(), [['1','VBAT'],['2','NETLED6_2']])
          assert.equal((await call({include:'nets'})).total,57)
          assert.ok((await call({include:'wires',page:4,net:'NETLED6_2'})).total>0)
          const pending = call({action:'locate',reference:'LED6',pinNumber:'2'})
          const {command} = await send('command',{key:preview.drawingKey})
          assert.equal(command.reference,'LED6')
          assert.equal(command.pinNumber,'2')
          assert.deepEqual(await send('command',{key:preview.drawingKey}),{})
          assert.ok((await send('command',{key:preview.drawingKey,reply:{id:command.id,status:'ok',page:4,count:1}})).accepted)
          assert.equal((await pending).status,'ok')
        }
      }
      await send('drawing',{key:preview.drawingKey,seq:2,close:true})
      assert.equal((await call({})).status,'empty')
    }
  } finally { dispose() }
})
