import test from "node:test";
import assert from "node:assert/strict";
import { appendDistanceLines } from "../src/altium/copperDimension";
import { asciiWantType } from "../src/altium/asciiPrim";
import { emptyAltiumBoard } from "../src/altium/types";

const row = () => new Map(Object.entries({
  DIMENSIONKIND: "8", DIMENSIONLAYER: "BOTTOMOVERLAY", REFERENCES_COUNT: "0",
  STYLE: "Brackets", ARROWPOSITION: "Inside", TEXTPOSITION: "Auto", TEXT1MIRROR: "FALSE",
  X1: "0mil", Y1: "0mil", X2: "12mm", Y2: "16mm", TEXT1X: "5mm", TEXT1Y: "5mm",
  LINEWIDTH: "0.1mm", TEXTGAP: "1mm", ARROWSIZE: "3mm", ARROWLINEWIDTH: "0.2mm",
  EXTENSIONOFFSET: "10mil", EXTENSIONLINEWIDTH: "0.3mm",
}));

test("independent ASCII distance uses the label projection and three stroke widths", () => {
  assert.ok(asciiWantType("Dimension"));
  const b = emptyAltiumBoard();
  assert.ok(appendDistanceLines(b, row()));
  assert.equal(b.lines.length, 8);
  assert.ok(b.lines.every(l => l.altiumLayer === 34));
  assert.deepEqual(b.lines.slice(0, 4).map(l => l.widthMm), [0.1, 0.3, 0.2, 0.2]);
  // 轴向起点距原点 7 mm，扣掉 1 mm 间距后，两端各绘制 6 mm。
  const [a, ext,,, z] = b.lines;
  assert.ok(Math.abs(a!.x2Mm - 3.6) < 1e-10 && Math.abs(a!.y2Mm - 4.8) < 1e-10);
  assert.ok(Math.abs(z!.x2Mm - 8.4) < 1e-10 && Math.abs(z!.y2Mm - 11.2) < 1e-10);
  assert.ok(Math.abs(Math.hypot(ext!.x1Mm, ext!.y1Mm) - 0.254) < 1e-10);
  assert.equal(b.texts.length, 0);
});

test("unsupported and incomplete distance records never publish partial strokes", () => {
  const b = emptyAltiumBoard();
  for (const [key, value] of Object.entries({ DIMENSIONKIND: "1", DIMENSIONLAYER: "TOP",
    X2: "5", Y1: "", TEXT1X: "invalid", TEXTGAP: "10mm", ARROWPOSITION: "Outside" })) {
    assert.equal(appendDistanceLines(b, row().set(key, value)), false);
  }
  assert.equal(b.lines.length, 0);
});
