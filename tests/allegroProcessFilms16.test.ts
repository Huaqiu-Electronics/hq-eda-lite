import assert from "node:assert/strict";
import test from "node:test";
import { processFilm16 } from "../src/allegro/silkFilm16";

const names = ["PLACEMENT_ALL", "ASSEMBLY_BOTTOM", "PLACEMENT_BOTTOM"];
const formats = ["FILM_LABEL_OUTLINE", "drawing"];

test("阻焊片按本面 PIN、BOARD 和显式成员选择，图签可以跨面共用", () => {
  assert.deepEqual(decode(0xfc04,0x104,0xfd01,0xfc0c,0xed01), { use:"soldermask", onBottom:true });
  assert.deepEqual(decode(0x104,0xfd01,0xfd0c,0xee01,0xf409,0xfd12), { use:"soldermask", onBottom:false });
  // 异面 VIA、铜层、未知图签和无归属的 BOARD 均不接受。
  for (const extra of [0xfc12,0x0006,0x704,0x701])
    assert.equal(decode(0x104,0xfd01,0xfd0c,0xee01,extra),undefined);
  assert.equal(decode(0x104,0xfd01,0xfc0c,0xee01),undefined);
});
const decode = (...codes: number[]) => processFilm16(new Set(codes), names, formats, 4);

test("带图签钢网及自动丝印需要同面的 DISPLAY 成员", () => {
  for (const onBottom of [false,true]) {
    const d = onBottom ? 256 : 0;
    const mask = [0xfc04,0xfb0c-d];
    assert.deepEqual(decode(...mask),{use:"pastemask",onBottom});
    assert.deepEqual(decode(...mask,0xf911-d),{use:"pastemask",onBottom});
    assert.equal(decode(...mask,0xf811+d),undefined);
    const silk = [0xfa01,0xfc04,0xfb0d-d,0xf101-d,0xf209-d];
    assert.deepEqual(decode(...silk,0xf407-d),{use:"silk",onBottom});
    assert.equal(decode(...silk,0xf307+d),undefined);
    assert.equal(decode(...silk),undefined);
  }
});

test("制片用途由原板成员决定，图签序号和层名均来自本板", () => {
  assert.deepEqual(decode(0x04,0x104,0xfd01,0xfc0d,0xfc09,0x101), { use:"assembly", onBottom:true });
  assert.deepEqual(decode(0x04,0xfd01,0xec09,0xfa0c), { use:"pastemask", onBottom:true });
  assert.deepEqual(decode(0x04,0xfd01,0xee01,0xfd12,0xfd0c,0xf409), { use:"soldermask", onBottom:false });
  // 未知层和缺少 PIN 的片不能归为钢网。图签无需使用同一个名字。
  assert.equal(decode(0x04,0xfd01,0xed09,0xfb0c,0x1234), undefined);
  assert.equal(decode(0x04,0xfd01,0xed09), undefined);
  assert.deepEqual(decode(0x104,0xfd01,0xed09,0xfb0c), { use:"pastemask", onBottom:false });
});

test("独立技术片按同面的 PIN、PACKAGE、VIA 和板级成员匹配", () => {
  assert.deepEqual(decode(0xfc04,0xfa0c,0xec09),{ use:"pastemask", onBottom:true });
  assert.deepEqual(decode(0x104,0xfd01,0xfb0c),{ use:"pastemask", onBottom:false });
  assert.deepEqual(decode(0xfa01,0xfd0c,0xee01),{ use:"soldermask", onBottom:false });
  assert.deepEqual(decode(0x104,0xfd01,0xfb0d,0xfd09,12),{ use:"assembly", onBottom:false });
  // 混面的 VIA、技术层、未定义的图签或额外的导体成员均不可用。
  for (const c of [0xfa12,0xec09,0x804,6,0xfd0c]) assert.equal(decode(0xfb0c,0xed09,c),undefined);
  assert.equal(decode(0xfb0c),undefined);
});

test("独立图签、单面装配和双面 PIN 胶片分别校验所有成员", () => {
  const silk = [0xfb0d,0xf709,0xf101];
  assert.deepEqual(decode(...silk,0xfc04),{ use:"silk",onBottom:false });
  assert.deepEqual(decode(...silk,0xfd01,12),{ use:"assembly",onBottom:false });
  assert.deepEqual(decode(0xfd01,0xfc09,0xfc0d,0x30c),{ use:"assembly",onBottom:true });
  // 混面或多余层不允许借用相似的目标。
  for (const extra of [0x30c,0x0006,0x0012]) assert.equal(decode(...silk,0xfd01,extra),undefined);
  assert.deepEqual(decode(0xfd01,12,0x30c,0xf709,0xf609,0xf101,0xf001),
    { use:"placement",onBottom:false,placementAll:true });
});

test("底面 PIN 从叠层推导，双面贴装有独立的完整成员集合", () => {
  const shared = [0xfd01,0x04,0xfd0a,0xfa09,0xf609];
  assert.deepEqual(decode(...shared,0x201,0x030c), { use:"placement", onBottom:true });
  assert.equal(decode(...shared,0x201,0x050c), undefined);
  assert.deepEqual(decode(...shared,1,0x030c,0x000c,0xfb09,0xf709),
    { use:"placement", onBottom:false, placementAll:true });
});

test("制造详图必须来自当前板子类表，不能固定使用某个序号", () => {
  const codes = new Set([0xfa0d,0xf609,0xf001,0x104,0xfd01,0x507]);
  const manufacturing: string[] = [];
  manufacturing[5] = "DETAILS";
  assert.deepEqual(processFilm16(codes,names,formats,4,manufacturing),{ use:"silk",onBottom:true });
  manufacturing[5] = "NCLEGEND";
  assert.equal(processFilm16(codes,names,formats,4,manufacturing),undefined);
});

test("制板图接受独立层跨图例或完整 NC 制片对，拒绝混层和不完整声明", () => {
  const manufacturing = ["NCLEGEND-1-4","STACKUP","NCLEGEND-1-4-copy"];
  const read = (...items:number[]) => processFilm16(new Set(items),[],["FAB_DWG"],4,manufacturing);
  const expected = {use:"dimension",onBottom:false};
  assert.deepEqual(read(4,7,0xfd01,0xf901),expected);
  assert.deepEqual(read(4,7,0xfd01,0xf707,0xf807,0x107),expected);
  for (const extra of [0xf707,0xf807,6,12,0x407,0x501,0x204]) {
    assert.equal(read(4,7,0xfd01,extra),undefined);
  }
  // 名称后缀相似、缺少图签或板框时，均无完整成员证明。
  assert.equal(read(4,0x207,0xfd01),undefined);
  assert.equal(read(7,0xfd01),undefined);
  assert.equal(read(4,7),undefined);
});

test("自定义板级图形须在本板有定义，钢网和丝印允许独立于图签", () => {
  const board=[0xfd01,0x101];
  assert.deepEqual(decode(...board,0xfa0c),{use:"pastemask",onBottom:true});
  assert.deepEqual(decode(...board,0xfa0d,0xf609,0xf001),{use:"silk",onBottom:true});
  assert.equal(decode(0xfd01,0x601,0xfa0c),undefined);
  assert.equal(decode(...board,0xfa0d,0xf709,0xf001),undefined);
});

test("禁布贴装片按叠层配对，额外封装层由本板子类表核实", () => {
  const read=(...codes:number[])=>processFilm16(new Set(codes),names,formats,6,[],["NOTES"]);
  const common=[0xfd01,0xfd0f,0xfd0a,0xfb01];
  const bot=[0x50f,0x50c,0xfc09,0xfa09];
  assert.deepEqual(read(...common,...bot,9),{use:"placement",onBottom:true});
  assert.deepEqual(read(...common,...bot,15,12,0xfd09,0xfb09),{use:"placement",onBottom:false,placementAll:true});
  assert.equal(read(...common,...bot,0x109),undefined);
  assert.equal(read(...common,0x40f,...bot.slice(1)),undefined);
  assert.equal(read(...common,...bot,15,12),undefined);
});
