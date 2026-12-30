import assert from "node:assert/strict";
import test from "node:test";
import { drcStatus } from "../pcbview/drcStatus.mjs";

for (const en of [false, true]) {
  const lang = en ? "en" : "zh";
  const clean = /未发现违例|no violations found/i;

  test(lang + " · DRC 区分未启用和已执行的零违例", () => {
    for (const meta of [{ enabledCount: 0 }, { selection: { mode: "settings", enabled: [] } }]) {
      const skipped = drcStatus({ ...meta, rows: [] }, en);
      assert.equal(skipped.state, "disabled");
      assert.doesNotMatch(skipped.empty, clean);
    }
    const normal = drcStatus({ enabledCount: 1, rows: [] }, en);
    assert.equal(normal.state, "complete");
    assert.match(normal.empty, clean);
  });

  test(lang + " · 精度提示保留完整 ID、几何角色和规则，禁止将零条判为通过", () => {
    const id = "9223372036854775807";
    const meta = { precision: { pours: [{ id, roles: ["BASE", "ACTUAL"], ruleIds: ["hole", "sameNet"] }] } };
    for (const rows of [[], [{}]]) {
      const status = drcStatus({ ...meta, rows }, en);
      assert.equal(status.state, "incomplete");
      assert.match(status.title, /不完整|incomplete/i);
      assert.ok(status.details.some(line => line.includes(id) && line.includes("BASE, ACTUAL") && line.includes("hole, sameNet")));
      assert.doesNotMatch(status.empty, clean);
    }
  });

  test(lang + " · 兼容规则不完整、普通告警和后端布尔下界信号", () => {
    for (const meta of [{ partial: true }, { results: [{ id: "hole", partial: true }] },
      { summary: { complete: false } }, { warnings: ["incomplete geometry"] },
      { summary: { errorsLowerBound: true } }]) {
      const status = drcStatus({ ...meta, rows: [] }, en);
      assert.equal(status.state, "incomplete");
      assert.doesNotMatch(status.empty, clean);
    }
  });

  test(lang + " · 截断不等于漏检，同时出现时保留警告与已确认数量", () => {
    const meta = { rows: [{}], truncated: true, summary: { errors: 30 } };
    const limited = drcStatus(meta, en);
    assert.equal(limited.state, "truncated");
    assert.doesNotMatch(limited.empty, clean);
    const status = drcStatus({ ...meta, warnings: ["geometry missing"] }, en);
    assert.equal(status.state, "incomplete");
    assert.match(status.title, /30/);
    assert.ok(status.details.includes("geometry missing"));
    assert.match(status.details.join(" "), /截断|part of the report/i);
  });
}
