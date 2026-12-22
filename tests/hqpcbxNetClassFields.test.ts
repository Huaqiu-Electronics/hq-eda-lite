import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadProject } from "../orm/load";

// 类表放在网表之后，避免读入顺序对关联产生影响。ID 不可转成浮点数。
const id = "9007199254740993";
function readNet(line: string, groups: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "net-class-"));
  try {
    const file = join(dir, "test.hqpcbx");
    writeFileSync(file, [
      "file:hq-pcbx|version:1.0|encoding:utf-8mb4",
      "begin:constraint_net|id:INTEGER:-1|netname:TEXT:''|space:TEXT:''|netclass:TEXT:''|pair:TEXT:''|tail:TEXT:''",
      id + "|" + line,
      "end:constraint_net",
      "begin:constraint_net_class|id:INTEGER:-1|name:TEXT:''|member:TEXT:''",
      ...groups, "end:constraint_net_class", "",
    ].join("\n"));
    return loadProject(file).rows("constraint_net")[0];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("net class membership resolves a leading slash plus multiple embedded pipes", () => {
  const net = readNet("/bank/a|/b|/c|gap|ClassA", ["1|ClassA|2 " + id + " 8"]);
  assert.equal(net.netname, "/bank/a|b|c");
  assert.equal(net.space, "gap");
  assert.equal(net.netclass, "ClassA");
  assert.equal(net.pair, "");
});

test("a slash at a field boundary and an explicit escaped pipe keep their values", () => {
  const classes = ["1|ClassA|" + id];
  assert.equal(readNet("/bank|/rule|ClassA", classes).space, "/rule");
  assert.equal(readNet("/bank\\|b|gap|ClassA", classes).netname, "/bank|b");
});

test("missing, conflicting or ambiguous class membership cannot repair fields", () => {
  const input = "/bank|/b|gap|ClassA";
  const plain = readNet(input, []);
  assert.deepEqual(readNet(input, ["1|ClassA|9007199254740992"]), plain);
  assert.deepEqual(readNet(input, ["1|ClassA|" + id, "2|ClassB|" + id]), plain);
  assert.deepEqual(readNet(input, ["1|ClassB|" + id]), plain);
  // 两个候选中只需合并一处就能对齐，不能任意选择。
  const ambiguous = "/bank|/b|/gap|ClassA";
  assert.deepEqual(readNet(ambiguous, ["1|ClassA|" + id]), readNet(ambiguous, []));
});

test("without classes the two spacing references require an exact rule pair", () => {
  const dir = mkdtempSync(join(tmpdir(), "net-rule-"));
  try {
    const file = join(dir, "test.hqpcbx");
    // 故意使用不同的间距名，验证按表引用而非命名惯例或两列相等选择。
    const load = (refs: string[]) => {
      writeFileSync(file, [
        "begin:constraint_net|id:INTEGER:-1|netname:TEXT:''|diffnetspace:TEXT:''|samenetspace:TEXT:''|widthrule:TEXT:''|type:TEXT:''",
        "9|/prefix/a|/b|/c|wide|narrow",
        "end:constraint_net",
        "begin:designrule_space|id:INTEGER:-1|rulename:TEXT:''",
        ...refs.map((ref, i) => (i + 1) + "|" + ref),
        "end:designrule_space", "",
      ].join("\n"));
      return loadProject(file).rows("constraint_net")[0];
    };
    const resolved = load(["wide", "narrow"]);
    assert.equal(resolved.netname, "/prefix/a|b|c");
    assert.equal(resolved.diffnetspace, "wide");
    assert.equal(resolved.samenetspace, "narrow");
    // 缺少引用或更早的字段也是合法间距名时，不重排字段。
    assert.deepEqual(load(["wide"]), load([]));
    assert.deepEqual(load(["wide", "narrow", "/b"]), load([]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
