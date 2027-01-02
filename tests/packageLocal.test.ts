import assert from "node:assert/strict";
import test from "node:test";
import { packageSegsToWorld, type PackageFig } from "../src/board/packageLocal";

// 顶点坐标和存储宽高均为 DBU。第一段包含弧心，平移必须与两端点一致。
const fig: PackageFig = { figure_type:5, ox:-1_500_000, oy:0, width:10_000_000, height:7_000_000, rotation:0 };
const local = [
  { x1:0, y1:0, x2:10_000_000, y2:0, cx:5_000_000, cy:0 },
  { x1:10_000_000, y1:0, x2:10_000_000, y2:7_000_000 },
  { x1:10_000_000, y1:7_000_000, x2:0, y2:0 },
];

test("靠近板原点的局部器件体按完整端点范围还原，世界坐标不会二次平移", () => {
  for (const [ox,oy] of [[-1_500_000,0],[0,600_000],[700_000,-900_000]] as const) {
    const source = { ...fig, ox, oy };
    const world = packageSegsToWorld(source,local);
    assert.deepEqual(world[0], { x1:ox, y1:oy, x2:ox+fig.width, y2:oy, cx:ox+5_000_000, cy:oy });
    assert.equal(packageSegsToWorld(source,world),world);
  }
  assert.equal(local[0]!.x1,0);
});

test("局部坐标证据不适用于普通面、局部子环或已在原点的世界坐标", () => {
  // 子环只覆盖部分包围盒，仍沿用原来的容差判断。
  assert.equal(packageSegsToWorld({ ...fig,figure_type:0 },local),local);
  assert.equal(packageSegsToWorld({ ...fig,height:fig.height+1000 },local),local);
  assert.equal(packageSegsToWorld({ ...fig,ox:0,rotation:90 },local),local);
  // 保留原有远离原点且外弧超出端点范围的兼容路径。
  const far = { ...fig,ox:80_000_000,height:fig.height+1000 };
  assert.equal(packageSegsToWorld(far,local)[0]!.x1,far.ox);
});
