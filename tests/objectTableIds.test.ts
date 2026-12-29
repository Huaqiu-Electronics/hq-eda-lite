import assert from "node:assert/strict";
import { test } from "node:test";
import { typedId } from "../src/board/sections";
import { TableId } from "../src/kicad/write/ids";
import { makeNodeId, objectId2Kind, ObjectNodeTableId } from "../src/service/ObjectService";

test("器件分组使用 V5 的持久化表号，写入器和对象服务共用一份编号", () => {
  assert.equal(TableId.ComponentInstance, 10);
  assert.equal(TableId.BackdrillOperation, 58);
  assert.equal(TableId.ComponentGroup, 59);
  // 两端即使共用了重复编号也会深比较相等，因此单独检查表号唯一性。
  assert.deepEqual(ObjectNodeTableId, TableId);
  const prefixes = Object.values(TableId);
  assert.equal(new Set(prefixes).size, prefixes.length);

  // 前缀从 32 起，完整 ID 可能超出安全整数范围。用奇数及最大表内序号检查低位。
  for (const prefix of prefixes) {
    for (const local of [1, 2, 3, 2 ** 48 - 1]) {
      const id = BigInt(typedId(prefix, local));
      assert.equal(id, (BigInt(prefix) << 48n) | BigInt(local));
      const serviceId = makeNodeId(prefix, local);
      assert.equal(BigInt(serviceId), id);
      assert.equal(objectId2Kind(serviceId), prefix);
    }
  }
});

test("对象 ID 以安全整数上限为界选择数值类型，越界参数仍返回 0", () => {
  const maxLocal = 2 ** 48 - 1;
  // 表号 31 的末条记录正好是最大安全整数，32 起偶数也统一返回 bigint。
  assert.equal(makeNodeId(TableId.TraceSegment, maxLocal), Number.MAX_SAFE_INTEGER);
  assert.equal(makeNodeId(TableId.Via, 1), (1n << 53n) + 1n);
  assert.equal(makeNodeId(TableId.Via, 2), (1n << 53n) + 2n);
  assert.equal(makeNodeId(TableId.ComponentGroup, 0), 0);
  assert.equal(makeNodeId(TableId.ComponentGroup, maxLocal + 1), 0);
  assert.equal(makeNodeId(256, 1), 0);
});
