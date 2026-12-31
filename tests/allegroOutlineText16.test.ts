import test from "node:test";
import assert from "node:assert/strict";
import { readOutlineText16 } from "../src/allegro/outlineText16";
import { AllegroUnits } from "../src/allegro/units";

const units = new AllegroUnits(1, 1000);
function fixture() {
  const b = Buffer.alloc(704);
  function put(at: number, ...words: number[]) {
    words.forEach((w,i) => b.writeUInt32LE(w >>> 0, at + 4*i));
  }
  put(0,0x130c03);
  put(0x8c,80,81);
  // 文字链包含独立属性记录，字体表有一个字块，笔宽未定义。
  put(0xd4,69,70);
  put(544,0x80036,70,69,1);
  put(580,79900,59800,20100,100000,0,0);
  put(240,0x150003,81,82);
  put(280,0xfd010030,82,80,83,0,0x01020001,-1000,2000,0,90000);
  put(336,0xfd010031,83,82,-1000,2000,3<<16);
  b.write("AB",360);
  // 同类封装标签没有从板级首键进入，不应复制到铜胶片。
  put(384,0xfd010030,84,91,85,0,0x10001,0,0,0,0);
  put(440,0xfd010031,85,84,0,0,3<<16);
  b.write("CD",464);
  return b;
}

test("字体按板头定义链读取，拒绝链外同型载荷、断链和多表", () => {
  const b = fixture();
  [0x80036,71,69,1].forEach((w,i) => b.writeUInt32LE(w,620+4*i));
  const read = () => readOutlineText16(b,160,units,[6]).map(t => t.text);
  assert.deepEqual(read(),["AB"]);
  for (const next of [70,71,72]) {
    b.writeUInt32LE(next,552);
    assert.deepEqual(read(),[]);
  }
});

test("板级 OUTLINE 文字按各胶片宽度展开，保留源字宽与进给", () => {
  const b = fixture();
  const labels = readOutlineText16(b,160,units,[6,undefined,0,4]);
  assert.deepEqual(labels.map(t=>[t.copperLayer,t.strokeMm]),[[0,6*0.0254],[3,4*0.0254]]);
  assert.ok(labels.every(t=>t.text==="AB" && t.align==="right" && t.mirror && t.angleDeg===90));
  assert.equal(labels[0]!.charWidthMm,units.rawToMm(59800));
  assert.equal(labels[0]!.advanceMm,units.rawToMm(59800)+units.rawToMm(20100));
  // 非零源宽度优先，未启用 OUTLINE 的层仍不能出字。
  b.writeUInt32LE(5000,600);
  assert.deepEqual(readOutlineText16(b,160,units,[0,undefined]).map(t=>t.strokeMm),[units.rawToMm(5000)]);
});

test("STR 键低字与包装类型相同，互指证明它是字串字段", () => {
  const b = fixture();
  b.writeUInt32LE(0x1aa70030,292);
  b.writeUInt32LE(0x1aa70030,340);
  assert.deepEqual(readOutlineText16(b,160,units,[6]).map(t => t.text), ["AB"]);
  // 破坏回指，不能用同一键的无效记录代替包装。
  b.writeUInt32LE(99,344);
  assert.deepEqual(readOutlineText16(b,160,units,[6]), []);
});

test("断链、循环、源键冲突、内容坐标不符和字块缺失均不出字", () => {
  for (const [at,w] of [[144,99],[288,81],[288,91],[344,81],[348,0],[300,0x10002],[388,82]] as const) {
    const b=fixture();
    b.writeUInt32LE(w,at);
    assert.deepEqual(readOutlineText16(b,160,units,[6]),[],String(at));
  }
});

test("板级丝印保留负坐标，字串面别必须与包装一致", () => {
  for (const head of [0xf0010030, 0xf1010030]) {
    const b = fixture();
    b.writeUInt32LE(5000, 600);
    // 只修改包装，不同步修改字串图层时，应拒绝这对记录。
    b.writeUInt32LE(head, 280);
    assert.deepEqual(readOutlineText16(b, 160, units, []), []);
    b.writeUInt32LE(head + 1, 336);
    const labels = readOutlineText16(b, 160, units, []);
    assert.deepEqual(labels.map(t => [t.use, t.onBottom, t.xMm, t.advanceMm]),
      [["silk", head === 0xf0010030, units.rawToMm(-1000), units.rawToMm(59800) + units.rawToMm(20100)]]);
  }
});

test("放置文字链独立验尾，拒绝定义与断链，保留针号属性", () => {
  const b = fixture();
  b.writeUInt32LE(5000, 600);
  b.writeUInt32LE(0xf7090030, 384);
  b.writeUInt32LE(0xf7090031, 440);
  b.write("12", 464);
  // 实例 91 的首键为 84，末节点 next 也必须指回 91。
  b.writeUInt32LE(0x2d, 480);
  b.writeUInt32LE(91, 484);
  b.writeUInt32LE(84, 524);
  const read = () => readOutlineText16(b, 160, units, [], new Set([91]));
  assert.deepEqual(readOutlineText16(b, 160, units, []), []);
  assert.deepEqual(read().map(t => [t.text, t.packagePin, t.onBottom]), [["12", true, false]]);
  b.writeUInt32LE(84, 392);
  assert.deepEqual(read(), []);
});

test("零宽丝印字使用本面制片声明，不能从其他胶片借用笔宽", () => {
  const b = fixture();
  b.writeUInt32LE(0xf0010030, 280);
  b.writeUInt32LE(0xf0010031, 336);
  // 底面文字不能使用顶层笔宽，也不能借用铜层 OUTLINE 宽度。
  const widths = new Map([["SILK_TOP", 8]]);
  const read = () => readOutlineText16(b, 160, units, [10], new Set(), widths);
  assert.deepEqual(read(), []);
  widths.set("SILK_BOTTOM", 6);
  assert.equal(read()[0]!.strokeMm, 6 * units.unitToMm());
  b.writeUInt32LE(5000, 600);
  assert.equal(read()[0]!.strokeMm, units.rawToMm(5000));
});

test("板外 ETCH 层名按源层序和 02 字串互指还原，不重复普通字串", () => {
  const b = fixture();
  b.writeUInt32LE(5000, 600);
  b.writeUInt32LE(0x01060030, 280);
  b.writeUInt32LE(0x01060231, 336);
  const read = (count: number) => readOutlineText16(b, 160, units, [], new Set(), new Map(), count);
  assert.deepEqual(read(2).map(t => [t.text, t.use, t.copperLayer]), [["AB", "etch", 1]]);
  assert.deepEqual(read(1), []);
  // 第一种是普通 ETCH 字串，第二种虽然标志正确但铜层序号不符。
  for (const h of [0x01060031, 0x00060231]) {
    b.writeUInt32LE(h, 336);
    assert.deepEqual(read(2), []);
  }
});

test("PIN 文字链须独立回指引脚，完整引脚链须回到放置实例", () => {
  const b = fixture();
  const put = (at: number, ...words: number[]) =>
    words.forEach((v,i) => b.writeUInt32LE(v >>> 0,at+4*i));
  // 91 是放置实例，92 是带高字节状态的 PIN。84 是该 PIN 所有的文字。
  put(480,0x2d,91);
  put(520,92,91);
  put(612,0x080c0032,92,0,0,0,91,91);
  put(664,84);
  put(384,0xf1010030,84,92);
  put(440,0xf1010031);
  const view = { use:"assembly" as const, onBottom:false, widthMm:0.127, process:true };
  const labels = (src: Buffer, layer=0xf101) => readOutlineText16(src,160,units,[],
    new Set([91]),new Map(),0,new Map(),new Map([[layer,view]]),view).map(x => x.text);
  assert.deepEqual(labels(b),["CD"]);
  assert.deepEqual(labels(b,0xf001),[]);
  // 分别破坏 PIN 尾键、父键、文字尾键和字串回指。
  for (const [at,value] of [[632,92],[636,99],[392,91],[448,92]]) {
    const bad = Buffer.from(b);
    bad.writeUInt32LE(value!,at!);
    assert.deepEqual(labels(bad),[]);
  }
});

test("多页 PTR_ARRAY 内的键不能伪造第二个文字包装，断链仍拒绝重键", () => {
  const b = Buffer.concat([fixture(),Buffer.alloc(960)]);
  function put(at: number, ...words: number[]) {
    words.forEach((w,i) => b.writeUInt32LE(w >>> 0, at + 4*i));
  }
  // 末页前四个对象键按字节扫描恰好与有效包装 82 冲突。
  put(704,0x110002c,130,0,0,0,131);
  put(740,0x37,131,130,132,100,1,0,133);
  put(1168,0x37,132,131,0,100,4,0,0x9a10030,82,134,135);
  const read = () => readOutlineText16(b,160,units,[6]).map(t=>t.text);
  assert.deepEqual(read(),["AB"]);
  put(1176,130);
  assert.deepEqual(read(),[]);
  put(1176,131);
  put(1192,5);
  assert.deepEqual(read(),[]);
  // 真实重复记录位于有效页以外，仍须拒绝。
  put(1192,0);
  put(1600,0xfd010030,82,80,83);
  assert.deepEqual(read(),[]);
});

test("Native16 在放置文字链上读取无状态 ETCH 文字，板级同类字不重复", () => {
  const b = fixture();
  const put = (at: number, ...words: number[]) =>
    words.forEach((w,i) => b.writeUInt32LE(w >>> 0,at+4*i));
  // 板级和放置实例同层，分别回到板头和实例。文字的前导空格占一个字位。
  put(280,0x01060030);
  put(336,0x01060031);
  put(384,0x01060030);
  put(440,0x01060031);
  b.write(" 2",464);
  put(480,0x2d,91,92,0);
  put(524,84);
  const read = () => readOutlineText16(b,160,units,[],new Set([91]),new Map([["ETCH/1",6]]),2);
  assert.deepEqual(read().map(t=>[t.use,t.copperLayer,t.text]),[["etch",1," 2"]]);
  assert.deepEqual(readOutlineText16(b,160,units,[],new Set(),new Map([["ETCH/1",6]]),2),[]);
  // 异层同键不会覆盖本层有效正文，同层重键必须拒绝。
  put(620,0x02060031,85,84,0,0,3<<16);
  assert.equal(read().length,1);
  put(620,0x01060031);
  assert.deepEqual(read(),[]);
  b.fill(0,620);
  // 错误尾键、错层、锚点不一致、正文不回指及首键缺失都不能借模板补字。
  for (const [at,word] of [[392,92],[440,0x060031],[452,1],[448,89],[524,0]] as const) {
    const before=b.readUInt32LE(at);
    put(at,word);
    assert.deepEqual(read(),[]);
    put(at,before);
  }
});
