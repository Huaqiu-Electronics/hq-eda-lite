#!/usr/bin/env node
/**
 * hqpcb-lite：独立 HTTP + 会话（REST），不依赖 PCB_V5_Service / Arrow。
 *
 * 用法：
 *   node bin/hqpcb-lite.js --session-mode multi
 *   curl -X POST localhost:PORT/api/session -d '{"board":".../samples/04_all_basics.hqpcbx"}'
 */
import { start, stop, wait, openBrowser } from "../src/app";
import { DEFAULT_PORT } from "../src/http/server";

function usage() {
  process.stderr.write(
    "usage: hqpcb-lite [flags]\n" +
      "  --listen ADDR          默认 127.0.0.1:" +
      DEFAULT_PORT +
      "（:0/random 仍可临时端口）\n" +
      "  --port N               同 --listen 127.0.0.1:N\n" +
      "  --assets DIR           前端目录（默认 lite/web；或 PCB_WEB_ASSETS）\n" +
      "  --plugins DIR          插件根（默认 lite/plugins；或 PCB_WEB_PLUGINS）\n" +
      "  --board PATH           启动时创建首个会话（.hqpcb/.hqpcbx）\n" +
      "  --session-mode MODE    multi|single（默认 multi；或 PCB_LITE_SESSION_MODE）\n" +
      "  --port-file PATH       发现 JSON\n" +
      "  --readonly             会话默认 readonly=1\n" +
      "  --open-browser         打开首个会话 viewUrl（或 /swagger）\n" +
      "  --no-ready-json        不打印 ready JSON\n"
  );
}

function parseArgs(argv) {
  const opts = {
    listen: "127.0.0.1:" + DEFAULT_PORT,
    assets: "",
    plugins: "",
    board: "",
    portFile: "",
    sessionMode: "multi",
    readonly: false,
    openBrowser: false,
    readyJson: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      usage();
      process.exit(0);
    }
    if (a === "--listen") {
      opts.listen = String(argv[++i] || "").trim() || opts.listen;
      continue;
    }
    if (a === "--port") {
      const n = String(argv[++i] || "").trim();
      opts.listen = "127.0.0.1:" + (n || DEFAULT_PORT);
      continue;
    }
    if (a === "--assets") {
      opts.assets = String(argv[++i] || "").trim();
      continue;
    }
    if (a === "--plugins") {
      opts.plugins = String(argv[++i] || "").trim();
      continue;
    }
    if (a === "--board") {
      opts.board = String(argv[++i] || "").trim();
      continue;
    }
    if (a === "--session-mode") {
      opts.sessionMode = String(argv[++i] || "multi").trim().toLowerCase();
      continue;
    }
    if (a === "--port-file") {
      opts.portFile = String(argv[++i] || "").trim();
      continue;
    }
    if (a === "--readonly") {
      opts.readonly = true;
      continue;
    }
    if (a === "--open-browser") {
      opts.openBrowser = true;
      continue;
    }
    if (a === "--no-ready-json") {
      opts.readyJson = false;
      continue;
    }
    // 已移除 Arrow/RPC：旧旗标忽略
    if (
      a === "--no-arrow" ||
      a === "--no-rpc" ||
      a === "--pipe" ||
      a === "--ipc-pipe" ||
      a === "--rpc-pipe"
    ) {
      if (a === "--pipe" || a === "--ipc-pipe" || a === "--rpc-pipe") i++;
      process.stderr.write(
        "hqpcb-lite: ignore deprecated " + a + " (REST only, no Arrow/RPC)\n"
      );
      continue;
    }
    process.stderr.write("unknown flag: " + a + "\n");
    usage();
    process.exit(2);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const res = await start({
    listen: opts.listen,
    assets: opts.assets,
    plugins: opts.plugins,
    board: opts.board,
    portFile: opts.portFile,
    readonly: opts.readonly,
    sessionMode: opts.sessionMode,
    mode: "process",
  });

  const ready = {
    ok: true,
    url: res.url,
    viewUrl: res.viewUrl,
    swaggerUrl: res.swaggerUrl,
    openapiUrl: res.openapiUrl,
    port: res.port,
    pid: process.pid,
    assets: res.assets,
    plugins: res.plugins,
    portFile: res.portFile,
    board: res.board,
    readonly: !!opts.readonly,
    mode: res.mode,
    sessionMode: res.sessionMode,
    session: res.session,
    sessions: res.sessions,
    standalone: true,
    host: "hqpcb-lite",
  };
  const pcbviewUrl = String(res.url).replace(/\/$/, "") + "/pcbview";
  const openPcbview = !opts.openBrowser && process.env.npm_lifecycle_event === "lite";
  if (openPcbview) ready.viewUrl = pcbviewUrl;
  if (opts.readyJson) {
    process.stdout.write(JSON.stringify(ready) + "\n");
  }
  process.stderr.write(
    "hqpcb-lite listening on " +
      res.url +
      " sessionMode=" +
      res.sessionMode +
      " swagger=" +
      res.swaggerUrl +
      "\n"
  );
  if (opts.openBrowser) {
    openBrowser(res.viewUrl || res.swaggerUrl);
  } else if (openPcbview) {
    process.stderr.write("opening browser " + pcbviewUrl + "\n");
    openBrowser(pcbviewUrl);
  }

  const onSignal = () => {
    process.stderr.write("hqpcb-lite: shutting down\n");
    stop()
      .catch(() => {})
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  await wait();
}

main().catch((err) => {
  process.stderr.write(
    "hqpcb-lite: " + (err && err.stack ? err.stack : String(err)) + "\n"
  );
  process.exit(1);
});
