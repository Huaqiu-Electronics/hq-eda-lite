import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { textLines } from "../orm/codec/textLines";
import { parseSections, sectionChunks, serializeSections } from "../src/board/sections";

test("HQPCBX chunk boundaries preserve escaped cells, UTF-8, line endings and the last frame", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "altium-frames-"));
  const file = path.join(dir, "board.hqpcbx");
  try {
    for (const newline of ["\n", "\r\n"]) for (const end of [false, true]) {
      // 分块位置覆盖多字节字符内部和 CR/LF 之间，不能补写末行。
      const rows = ["# 走线🟢", "", "begin:labels|txt:TEXT:", "一\\|二", "abc", "end:labels"];
      if (end) rows.push("");
      const input = rows.join(newline);
      const doc = parseSections(input);
      assert.equal(serializeSections(doc), input);
      // 写出块按字符计数，读取块按字节计数。两端的块边界不需要重合。
      for (const n of [1, 2, 3, 4, 7, 17, 64]) {
        const parts = Array.from(sectionChunks(doc, n));
        // 额外逐字节核对落盘内容，避免两端同时错误改变 CRLF 而测试仍通过。
        fs.writeFileSync(file, parts.join(doc.newline));
        assert.deepEqual(fs.readFileSync(file), Buffer.from(input));
        assert.deepEqual([...textLines(file, n)], rows);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("circular Board bounds include both half arcs without moving the declared origin", async () => {
  const { loadAltiumAsciiBoard } = await import("../src/altium/asciiScan");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "altium-origin-"));
  const file = path.join(dir, "arcs.PcbDoc");
  try {
    const header = "|RECORD=Board|ORIGINX=0mil|ORIGINY=5000mil|SHOWSHEET=FALSE";
    const arc = "|VX0=5100mil|VY0=5000mil|KIND0=1|CX0=5000mil|CY0=5000mil|R0=100mil|SA0=0|EA0=180" +
      "|VX1=4900mil|VY1=5000mil|KIND1=1|CX1=5000mil|CY1=5000mil|R1=100mil|SA1=180|EA1=360" +
      "|VX2=5100mil|VY2=5000mil";
    for (const outline of [arc, ""]) {
      // 无板框时也不能把图元范围当作原点，两个坐标中有一个为零也有效。
      fs.writeFileSync(file, header + outline + "\r\n" +
        "|RECORD=Track|LAYER=TOP|X1=4900mil|Y1=4990mil|X2=5000mil|Y2=5010mil|WIDTH=10mil\r\n");
      const { sheet } = loadAltiumAsciiBoard(file);
      assert.deepEqual([sheet.xMm, sheet.yMm], [0, 127]);
      if (outline) {
        assert.ok(Math.abs(sheet.widthMm - 5.08) < 1e-8);
        assert.ok(Math.abs(sheet.heightMm - 5.08) < 1e-8);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
