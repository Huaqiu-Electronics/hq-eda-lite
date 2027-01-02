import test from "node:test";
import assert from "node:assert/strict";
import { BoardEdit } from "../src/board/boardEdit";
import { emptyText, fillAsciiText } from "../src/altium/asciiText";
import { emptyAltiumBoard } from "../src/altium/types";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";

function fixture(value: string) {
  const board = emptyAltiumBoard();
  board.copperCount = 2;
  // 同一日期变量可同时位于丝印与阻焊，底层镜像不能影响变量的识别。
  for (const layer of ["TOPOVERLAY", "BOTTOMSOLDER"]) {
    const text = emptyText();
    assert.ok(fillAsciiText(new Map(Object.entries({
      LAYER: layer, TEXT: value, FONT: "DEFAULT", WIDTH: "8mil", HEIGHT: "60mil",
      X: "500mil", Y: "100mil", MIRROR: layer === "BOTTOMSOLDER" ? "TRUE" : "FALSE",
    })), text).ok);
    board.texts.push(text);
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(board, edit);
  const saved = new BoardEdit(edit.serialize());
  return (altiumPrintDate?: string) => {
    const project = { path: "", kind: "hqpcbx", rows: (name: string) => saved.rows(name),
      tableNames: () => [], stepBlob: () => null };
    const files = projectToGerberFiles(project, { vendor: "altium", overrides: { altiumPrintDate } }).files;
    return ["SilkTop.GTO", "Soldermask_Bottom.GBR"].map(name => String(files.find(f => f.name === name)!.data));
  };
}

test("print date is a per-job value on all layers and never rewrites a saved label", () => {
  const plot = fixture(".Print_Date");
  const unchanged = plot();
  const leap = plot("2024/2/29");
  assert.deepEqual(leap, fixture("2024/2/29")());
  for (let i = 0; i < leap.length; i++) assert.notEqual(leap[i], unchanged[i]);
  assert.deepEqual(plot(), unchanged);
  assert.deepEqual(fixture("'.PRINT_DATE'")("2024/02/29"), fixture("2024/02/29")());
  assert.deepEqual(fixture("'.Print_Date'\n")("2026/12/27"), fixture("2026/12/27\n")());
  for (const value of [".Print_Date\nfooter", ".Date", "ref.Print_Date", ".Print_Date_2"]) {
    const literal = fixture(value);
    assert.deepEqual(literal("2024/2/29"), literal());
  }
  for (const invalid of ["2025/02/29", "2024/13/1", "20/3/3", ""]) {
    assert.throws(() => plot(invalid), /Invalid Altium print date/);
  }
});
