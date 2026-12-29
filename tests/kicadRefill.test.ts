import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertKicadToGerber, convertKicadToHqpcbx } from "../src/cli/convert";
import { convertKicadForGerber } from "../src/kicad/convert";

test("显式重铺不能复用已有 HQPCBX，失败时不覆盖，常规导入无需 Python", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-refill-test-"));
  const python = process.env.KICAD_PYTHON;
  t.after(() => {
    if (python === undefined) delete process.env.KICAD_PYTHON;
    else process.env.KICAD_PYTHON = python;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // 强制不可用的解释器，检验默认路径没有启动重铺进程。
  process.env.KICAD_PYTHON = path.join(dir, "missing-python");
  const pcb = path.join(dir, "input.kicad_pcb");
  fs.writeFileSync(pcb, '(kicad_pcb (version 20241229) (generator "pcbnew") ' +
    '(layers (0 "F.Cu" signal) (2 "B.Cu" signal)) (setup) (net 0 ""))');
  const hqpcbx = path.join(dir, "saved.hqpcbx");
  convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: hqpcbx });
  const saved = fs.readFileSync(hqpcbx);
  fs.writeFileSync(path.join(dir, "input.kicad_pro"), "{}");
  assert.throws(() => convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: hqpcbx, overwrite: true }), /ENOENT|refill|KiCad/);
  assert.deepEqual(fs.readFileSync(hqpcbx), saved);
  const opts = { pcb, hqpcbx, out: path.join(dir, "plot.zip"), refillZones: true, overwrite: true };
  // 默认会复用中间工程，显式重铺必须重新导入。两种强制模式冲突时拒绝。
  await assert.rejects(convertKicadToGerber(opts), /ENOENT/);
  await assert.rejects(convertKicadToGerber({ ...opts, skipHqpcbx: true }), /incompatible/);
  assert.throws(() => convertKicadToHqpcbx({ ...opts, out: hqpcbx, skipHqpcbx: true }), /incompatible/);
  assert.deepEqual(fs.readFileSync(hqpcbx), saved);
  assert.equal(fs.existsSync(opts.out), false);
});
