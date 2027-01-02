import test from "node:test";
import assert from "node:assert/strict";
import { BoardEdit } from "../src/board/boardEdit";
import { emptyText, fillAsciiText } from "../src/altium/asciiText";
import { emptyAltiumBoard } from "../src/altium/types";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";

test("Altium full film job plots declared blank layers without modifying exposed layers", () => {
  const board = emptyAltiumBoard();
  board.copperCount = 2;
  const text = emptyText();
  assert.ok(fillAsciiText(new Map(Object.entries({
    LAYER: "TOPOVERLAY", TEXT: "TOP", FONT: "DEFAULT", WIDTH: "8mil",
    HEIGHT: "60mil", X: "500mil", Y: "100mil",
  })), text).ok);
  board.texts.push(text);
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(board, edit);
  // 删去底层锡膏声明。无曝光的顶层锡膏应出空片，未声明的底层锡膏不能凭空出现。
  const project = { path: "", kind: "hqpcbx", tableNames: () => [], stepBlob: () => null,
    rows: (name: string) => name === "layer" ? edit.rows(name).filter(x => Number(x.layer_id) !== 1003) : edit.rows(name) };
  const plot = (vendor: "altium" | "kicad", full?: boolean) =>
    new Map(projectToGerberFiles(project, { vendor, overrides: { altiumIncludeEmptyLayers: full } })
      .files.map(f => [f.name, f.data]));
  const normal = plot("altium"), all = plot("altium", true);
  assert.ok(normal.has("SilkTop.GTO"));
  for (const [name, data] of normal) assert.deepEqual(all.get(name), data);
  assert.ok(!all.has("Pastemask_Bottom.GBR"));
  for (const name of ["SilkBottom.GBO", "Soldermask_Top.GBR", "Soldermask_Bottom.GBR",
    "Pastemask_Top.GBR", "CopperTop.GTL", "CopperBottom.GBL"]) {
    assert.ok(!normal.has(name), name);
    const film = String(all.get(name));
    assert.match(film, /%MOMM\*%/);
    assert.match(film, /%FSLAX\d+Y\d+\*%/);
    assert.match(film, /M02\*\s*$/);
    assert.doesNotMatch(film, /D0?[13]\*|G36\*|%ADD/);
  }
  // 该参数不能改变其他厂商的默认层集。
  assert.deepEqual(plot("kicad", true), plot("kicad"));
});
