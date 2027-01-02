import assert from "node:assert/strict";
import test from "node:test";
import { emptyText, fillAsciiText } from "../src/altium/asciiText";
import { parseAltiumTexts } from "../src/altium/textScan";
import type { AltiumText } from "../src/altium/types";

// 墨区宽高是存档值。只有正式段落能把它们当排版框。
test("inline control cells survive import separately from framed line breaks", () => {
  for (const frame of [true, false]) {
    for (const value of ["A\r", "A\r\nB", "A\nB"]) {
      const ascii = emptyText();
      fillAsciiText(new Map(Object.entries({
        LAYER: "BOTTOMOVERLAY", FONT: "DEFAULT", USETTFONTS: "FALSE", HEIGHT: "30mil",
        INVRECTWIDTH: "60mil", INVRECTHEIGHT: "42mil", MULTILINE: frame ? "TRUE" : "FALSE",
        WIDESTRING: Array.from(value, c => c.charCodeAt(0)).join(","),
      })), ascii);
      const bin = Buffer.alloc(237);
      bin[0] = 5;
      bin.writeUInt32LE(232, 1);
      const body = bin.subarray(5);
      body[0] = 34;
      body.writeInt32LE(300000, 21);
      body.writeInt32LE(600000, 124);
      body.writeInt32LE(420000, 128);
      body[230] = Number(frame);
      const texts: AltiumText[] = [];
      parseAltiumTexts(bin, new Map([[0, value]]), texts, null);
      // 两个读入器都保留单行码位，CRLF 则只计一次换行。
      const expected = frame || value.includes("\n") ? value.replace(/\r\n?/g, "\n") : value;
      assert.equal(ascii.text, expected);
      assert.equal(texts[0]?.text, expected);
    }
  }
});
