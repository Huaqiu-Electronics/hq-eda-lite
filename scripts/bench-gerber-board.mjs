#!/usr/bin/env node
/**
 * 对指定 .hqpcbx 计时：load → projectToGerberFiles → zip
 *
 *   node scripts/bench-gerber-board.mjs [board.hqpcbx] [--no-zip]
 */
import path from "path";
import fs from "fs";
import { createRequire } from "module";
import { pathToFileURL } from "url";

const require = createRequire(import.meta.url);
const liteRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const board =
  process.argv.find((a) => a.endsWith(".hqpcbx") || a.endsWith(".hqpcb")) ||
  "/Users/xiejing/huaqiu/PCB_V5/temp-samples/allegro/UCM4-20200722_1630.hqpcbx";
const noZip = process.argv.includes("--no-zip");

function ms(t0) {
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

async function main() {
  const abs = path.resolve(board);
  if (!fs.existsSync(abs)) {
    console.error("missing board", abs);
    process.exit(1);
  }
  console.log("board", abs);
  console.log("size", (fs.statSync(abs).size / 1048576).toFixed(1) + "MB");

  // Prefer compiled dist; else tsx-load via dynamic import of compiled paths
  let loadProject;
  let projectToGerberFiles;
  const distOrm = path.join(liteRoot, "dist/orm/index.js");
  const distGerber = path.join(liteRoot, "dist/src/export/toGerbv.js");
  if (fs.existsSync(distOrm) && fs.existsSync(distGerber)) {
    loadProject = require(distOrm).loadProject;
    projectToGerberFiles = require(distGerber).projectToGerberFiles;
  } else {
    // tsx register
    await import("tsx/esm");
    const orm = await import(pathToFileURL(path.join(liteRoot, "orm/index.ts")).href);
    const tg = await import(
      pathToFileURL(path.join(liteRoot, "src/export/toGerbv.ts")).href
    );
    loadProject = orm.loadProject;
    projectToGerberFiles = tg.projectToGerberFiles;
  }

  const gerbvPath = require.resolve("@huaqiu/js-gerbv");
  console.log("js-gerbv", gerbvPath);

  const tAll = process.hrtime.bigint();

  const t0 = process.hrtime.bigint();
  const proj = loadProject(abs);
  const loadMs = ms(t0);
  const tableNames = Object.keys(proj.tables || proj || {}).length;
  console.log(`loadProject   ${loadMs.toFixed(0)}ms`);

  const t1 = process.hrtime.bigint();
  const { files } = projectToGerberFiles(proj);
  const buildMs = ms(t1);
  console.log(`toGerberFiles ${buildMs.toFixed(0)}ms  files=${files.length}`);
  for (const f of files) {
    console.log(`  ${f.name}  ${(f.data.length / 1024).toFixed(1)}KB`);
  }

  const base = path.basename(abs, path.extname(abs));
  const outDir = path.join(liteRoot, "samples", "out_bench", base);
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of files) {
    fs.writeFileSync(path.join(outDir, f.name), f.data);
  }
  console.log(`wrote        ${files.length} files → ${outDir}`);

  let zipMs = 0;
  let zipBytes = 0;
  if (!noZip) {
    const t2 = process.hrtime.bigint();
    const jszipMod = await import("jszip");
    const JSZip = jszipMod.default || jszipMod;
    const zip = new JSZip();
    const folder = zip.folder(base) || zip;
    for (const f of files) folder.file(f.name, f.data);
    const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    zipMs = ms(t2);
    zipBytes = buf.length;
    const out = path.join(liteRoot, "samples", "out_bench", base + ".gerbers.zip");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, buf);
    console.log(`zip          ${zipMs.toFixed(0)}ms  ${(zipBytes / 1048576).toFixed(2)}MB → ${out}`);
  }

  const total = ms(tAll);
  // 目标：只计导出（不含 load）；zip 可选
  const exportMs = buildMs;
  console.log("---");
  console.log(
    JSON.stringify(
      {
        board: abs,
        loadMs: +loadMs.toFixed(1),
        toGerberMs: +buildMs.toFixed(1),
        zipMs: +zipMs.toFixed(1),
        exportMs: +exportMs.toFixed(1),
        totalMs: +total.toFixed(1),
        files: files.length,
        okUnder4s: exportMs <= 4000,
        okUnder5s: exportMs <= 5000,
      },
      null,
      2
    )
  );
  if (exportMs > 4000) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
