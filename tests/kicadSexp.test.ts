import assert from "node:assert/strict";
import test from "node:test";
import { atomAt, child, children, parseKicadSexpr, prop1 } from "../src/kicad/sexp";

test("分号不截断未加引号的原子，也不吞掉同一行的坐标", () => {
  const root = parseKicadSexpr('(board (ref K;7 (at 3 4)) (net ;V#1) (tag #PWR) (name "x;# y"))');
  assert.equal(prop1(root, "ref"), "K;7");
  assert.equal(atomAt(child(child(root, "ref")!, "at")!, 2), "4");
  assert.equal(prop1(root, "net"), ";V#1");
  assert.equal(prop1(root, "tag"), "#PWR");
  assert.equal(prop1(root, "name"), "x;# y");
});

test("仅跳过行首井号注释，包含括号、引号和缩进也不影响列表", () => {
  const root = parseKicadSexpr('# ")\r\n(board\n \t# (ref invalid)\r\n(ref A\u00a0B)\n# )\n)\n# last');
  assert.equal(children(root, "ref").length, 1);
  assert.equal(prop1(root, "ref"), "A\u00a0B");
});
