#!/usr/bin/env node
/**
 * npm run package：
 *   1) 清空 dist/
 *   2) npm run build
 *   3) 将 dist/ 打成 zip（不含 node_modules），文件名：{package.name}-{YYYYMMDD}.zip
 */
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");

function die(msg, code = 1) {
  process.stderr.write("package: " + msg + "\n");
  process.exit(code);
}

function readPkgName() {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
  );
  const name = String(pkg.name || "hqpcb-lite")
    .trim()
    .replace(/[^\w.-]+/g, "-");
  return name || "hqpcb-lite";
}

function dateStamp(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

function rmDist() {
  if (!fs.existsSync(DIST)) {
    console.log("  clean: dist/ (absent)");
    return;
  }
  fs.rmSync(DIST, { recursive: true, force: true });
  console.log("  clean: removed dist/");
}

function runBuild() {
  console.log("  build: npm run build");
  const r = spawnSync("npm", ["run", "build"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (r.status !== 0) die("build failed", r.status || 1);
}

function zipDist(outZip, folderName) {
  if (!fs.existsSync(DIST) || !fs.statSync(DIST).isDirectory()) {
    die("dist/ missing after build");
  }

  // 暂存：zip 根目录为工程名-日期/，内容为 dist（无 node_modules）
  const stagingParent = fs.mkdtempSync(path.join(ROOT, ".package-"));
  const stagingRoot = path.join(stagingParent, folderName);
  try {
    fs.mkdirSync(stagingRoot, { recursive: true });
    // Node 16+ cpSync；跳过 node_modules
    fs.cpSync(DIST, stagingRoot, {
      recursive: true,
      filter: (src) => {
        const base = path.basename(src);
        if (base === "node_modules") return false;
        if (base === ".DS_Store") return false;
        return true;
      },
    });

    if (fs.existsSync(outZip)) fs.rmSync(outZip, { force: true });

    // 优先系统 zip（跨平台常见）；失败再用 ditto（macOS）
    const zipBin = process.platform === "win32" ? null : "zip";
    let ok = false;
    if (zipBin) {
      const r = spawnSync(
        zipBin,
        ["-r", "-q", outZip, folderName, "-x", "*/node_modules/*", "-x", "*node_modules*"],
        { cwd: stagingParent, stdio: "inherit" }
      );
      ok = r.status === 0 && fs.existsSync(outZip);
    }
    if (!ok && process.platform === "darwin") {
      const r = spawnSync(
        "ditto",
        ["-c", "-k", "--sequesterRsrc", "--keepParent", folderName, outZip],
        { cwd: stagingParent, stdio: "inherit" }
      );
      ok = r.status === 0 && fs.existsSync(outZip);
    }
    if (!ok && process.platform === "win32") {
      // PowerShell Compress-Archive
      const ps = `Compress-Archive -Path '${folderName}\\*' -DestinationPath '${outZip}' -Force`;
      const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], {
        cwd: stagingParent,
        stdio: "inherit",
      });
      ok = r.status === 0 && fs.existsSync(outZip);
    }
    if (!ok) die("failed to create zip (need zip, ditto, or PowerShell)");

    // 二次确认包内无 node_modules
    if (zipBin && fs.existsSync(outZip)) {
      const list = spawnSync(zipBin, ["-sf", outZip], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      const text = String(list.stdout || "") + String(list.stderr || "");
      if (/node_modules\//i.test(text)) {
        die("zip unexpectedly contains node_modules/; abort");
      }
    }
  } finally {
    try {
      fs.rmSync(stagingParent, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

function main() {
  const name = readPkgName();
  const stamp = dateStamp();
  const folderName = `${name}-${stamp}`;
  const outZip = path.join(ROOT, `${folderName}.zip`);

  console.log("package " + folderName);
  rmDist();
  runBuild();
  console.log("  zip: " + outZip + " (exclude node_modules)");
  zipDist(outZip, folderName);

  const st = fs.statSync(outZip);
  const mb = (st.size / (1024 * 1024)).toFixed(1);
  console.log("  ok " + path.basename(outZip) + " (" + mb + " MB)");
}

main();
