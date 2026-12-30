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
