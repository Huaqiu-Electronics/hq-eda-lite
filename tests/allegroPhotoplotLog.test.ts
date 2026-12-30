import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findPhotoplotLog,
  findPhotoplotLogInDir,
  readCopperPlotOptions,
} from "../src/allegro/artworkSuppress.ts";

describe("photoplot log discovery", () => {
  it("reads the unique same-directory Gerber log", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allegro-photoplot-"));
    try {
      fs.mkdirSync(path.join(dir, "Gerber"));
      const text = "PROCESSING FILM < L4_SIG >\nSuppress unconnected internal pads YES\n";
      fs.writeFileSync(path.join(dir, "Gerber", "photoplot.log"), text);
      assert.equal(findPhotoplotLog(path.join(dir, "board.brd")), text);
      assert.equal(findPhotoplotLogInDir(dir), text);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects conflicting audit and Gerber logs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allegro-photoplot-"));
    try {
      fs.mkdirSync(path.join(dir, "audit"));
      fs.mkdirSync(path.join(dir, "Gerber"));
      fs.writeFileSync(path.join(dir, "audit", "photoplot.log"), "audit log\n");
      fs.writeFileSync(path.join(dir, "Gerber", "photoplot.log"), "gerber log\n");
      assert.equal(findPhotoplotLog(path.join(dir, "board.brd")), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps copper suppress flags when the unique log lives under Gerber/", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allegro-photoplot-"));
    try {
      fs.mkdirSync(path.join(dir, "Gerber"));
      const body = [
        "PROCESSING FILM < L4_SIG >",
        "Plot negative NO",
        "Suppress unconnected internal pads YES",
        "",
      ].join("\n");
      fs.writeFileSync(path.join(dir, "Gerber", "photoplot.log"), body);
      const plot = readCopperPlotOptions(path.join(dir, "board.brd"), [
        { name: "L4_SIG", negative: false, etchAfterPads: false, outline: false, width: 0, tooling: false, composite: false },
      ]);
      assert.equal(plot.logPresent, true);
      assert.equal(plot.layers[0]?.suppress, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
