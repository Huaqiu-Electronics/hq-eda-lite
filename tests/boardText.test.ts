import assert from "node:assert/strict";
import test from "node:test";
import {
  expandImportedBoardText,
  resolveBoardText,
  unescapeKicadString,
} from "../src/kicad/boardText";
import type { KicadBoard, KicadSheetMeta, KicadText } from "../src/kicad/types";

function sheet(
  partial: Partial<KicadSheetMeta> & { textVars?: Record<string, string> },
): KicadSheetMeta {
  return {
    paperName: "A4",
    landscape: true,
    title: "",
    date: "",
    revision: "",
    company: "",
    comments: [],
    textVars: {},
    ...partial,
  };
}

test("empty VERSION property expands to empty (no literal ${VERSION})", () => {
  const s = sheet({
    revision: "${VERSION}",
    textVars: { TITLE: "Mainboard", VERSION: "" },
  });
  assert.equal(resolveBoardText("${VERSION}", s, "mainboard.kicad_pcb"), "");
  assert.equal(
    resolveBoardText("${TITLE}\n${REVISION}", s, "mainboard.kicad_pcb"),
    "\n",
  );
});

test("non-empty VERSION property is kept for ${VERSION} and via ${REVISION}", () => {
  const s = sheet({
    revision: "${VERSION}",
    textVars: { TITLE: "Mainboard", VERSION: "1.2.3" },
  });
  assert.equal(
    resolveBoardText("${VERSION}", s, "mainboard.kicad_pcb"),
    "1.2.3",
  );
  assert.equal(
    resolveBoardText("${REVISION}", s, "mainboard.kicad_pcb"),
    "1.2.3",
  );
  assert.equal(
    resolveBoardText("${TITLE}\n${REVISION}", s, "mainboard.kicad_pcb"),
    "\n1.2.3",
  );
});

test("literal title_block revision is not dropped when VERSION property also exists", () => {
  const s = sheet({
    revision: "RevA",
    textVars: { VERSION: "9.9.9" },
  });
  assert.equal(resolveBoardText("${REVISION}", s, "board.kicad_pcb"), "RevA");
  assert.equal(resolveBoardText("${VERSION}", s, "board.kicad_pcb"), "9.9.9");
});

test("non-empty COMPANY property still expands (041-style field indirection)", () => {
  const s = sheet({
    company: "${COMPANY}",
    textVars: { COMPANY: "the78mole" },
  });
  assert.equal(
    resolveBoardText("${COMPANY}", s, "board.kicad_pcb"),
    "the78mole",
  );
});

test("undefined text variable stays literal", () => {
  const s = sheet({ textVars: { VERSION: "1.0" } });
  assert.equal(
    resolveBoardText("${UNKNOWN}", s, "board.kicad_pcb"),
    "${UNKNOWN}",
  );
});

test("empty ${} token is dropped like KiCad ExpandTextVars", () => {
  const s = sheet({ textVars: { VERSION: "1.0" } });
  assert.equal(resolveBoardText("${}", s, "board.kicad_pcb"), "");
  assert.equal(resolveBoardText("A${}B", s, "board.kicad_pcb"), "AB");
});

test("expandImportedBoardText keeps non-empty VERSION on board silk text", () => {
  const board = {
    sourcePath: "mainboard.kicad_pcb",
    sheet: sheet({
      revision: "${VERSION}",
      textVars: { VERSION: "2.0.1" },
    }),
    texts: [
      {
        text: "${TITLE}\n${REVISION}",
        ownerRef: "",
        layer: "F.SilkS",
      } as KicadText,
      {
        text: "${VERSION}",
        ownerRef: "",
        layer: "F.SilkS",
      } as KicadText,
    ],
  } as KicadBoard;

  expandImportedBoardText(board);
  assert.equal(board.texts[0]!.text, "\n2.0.1");
  assert.equal(board.texts[1]!.text, "2.0.1");
});

test("unescapeKicadString restores dblquote and slash but keeps markup braces", () => {
  assert.equal(
    unescapeKicadString("ПИР СЦХ {dblquote}Карно{dblquote} V2.0"),
    "ПИР СЦХ \"Карно\" V2.0",
  );
  assert.equal(unescapeKicadString("E_D{slash}C"), "E_D/C");
  assert.equal(unescapeKicadString("${REVISION}"), "${REVISION}");
  assert.equal(unescapeKicadString("~{OE}"), "~{OE}");
  assert.equal(unescapeKicadString("plain"), "plain");
});
