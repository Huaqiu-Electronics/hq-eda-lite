import { drawingShapes16, placedMaskArcs16, nativeOpenings } from "../src/allegro/drawingShapes16.js";
import { AllegroUnits } from "../src/allegro/units.js";
import { drawingPlot16, plotLine16, plotText16 } from "../src/allegro/filmShapes16.js";
import { emptyPt } from "../src/allegro/types.js";
import { manufacturingFilm16, processFilm16, silkFilm16 } from "../src/allegro/silkFilm16.js";
import assert from "node:assert/strict";
import test from "node:test";

import { cartFilm172, framedFilm172, standaloneSilk172, titledFilm172 } from "../src/allegro/films172.js";

import { silkLines16 } from "../src/allegro/silkLines16.js";

test("两份相同板框仅发布一次，笔宽冲突不借用任一张片", () => {
  const b = Buffer.alloc(704);
  const put = (at: number, ...words: number[]) =>
    words.forEach((value, i) => b.writeUInt32LE(value >>> 0, at + i * 4));
  put(0, 0x131504);
  put(0xac, 60, 61);
  // 两条独立的 FILM → GROUP → OUTLINE 成员链。
  for (const offset of [0, 10]) {
    const at = 192 + offset * 16;
    put(at, 0x38, 61 + offset, offset ? 60 : 71, 62 + offset, 0, 0, 600);
    put(at + 64, 0x39, 62 + offset, 61 + offset, 63 + offset);
    put(at + 96, 0xfd01003a, 63 + offset, 62 + offset);
  }
  const board = { units: new AllegroUnits(3, 1000), comps: [], copperCount: 2,
    plotNegByLayer: [false, false], filmOutlineByLayer: [false, false] };
  const read = () => silkFilm16(b, 192, board, new Map()).outlineFilms;
  assert.deepEqual(read().map(f => [f.use, f.widthMm]), [["outline", 0.6]]);
  put(376, 500);
  assert.equal(read().length, 0);
});

test("不带板框的定位角丝印必须同面，附加的封装机械层按名称校验", () => {
  for (const onBottom of [false, true]) {
    const d = onBottom ? 256 : 0;
    const expected = { use: "silk", onBottom };
    const read = (...extra: number[]) => processFilm16(
      new Set([0xfa01, 0xfb0d-d, 0xf709-d, 0xf101-d, ...extra]), [], [], 4, [], ["OTHER", "ASSEMBLY_MECH"]);
    assert.deepEqual(read(), expected);
    assert.deepEqual(read(0x109), expected);
    assert.equal(read(9), undefined);
    assert.equal(read(0x109, 12), undefined);
    assert.equal(read(0xf609+d), undefined);
  }
});

test("板级 PACKAGE 丝印只投影完整回指且被同面制片选中的直线", () => {
  const data = Buffer.alloc(480);
  const put = (at: number, ...words: number[]) =>
    words.forEach((value, i) => data.writeUInt32LE(value >>> 0, at + i * 4));
  put(0, 0x131003);
  put(0x5c, 90, 91);
  put(256, 0x15, 92, 91, 91, 0, 125, 0, 0, 3000, 0);
  const board = { units: new AllegroUnits(3, 1000) };
  for (const bottom of [false, true]) {
    const code = bottom ? 0xf609 : 0xf709;
    const film = { use: "silk", onBottom: bottom, widthMm: 0.1 } as const;
    const read = (member: number) => silkLines16(data, board, 192, new Set(), new Map(), [],
      new Map([[member, film]]));
    put(192, (code << 16) | 0x14, 91, 90, 90, 0, 92);
    const lines = read(code);
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.onBottom, bottom);
    assert.equal(lines[0]!.widthMm, 0.125);
    assert.equal(lines[0]!.placeWith, undefined);
    assert.equal(read(code ^ 0x100).length, 0);
    // 母链断尾、LINE 错父和线段错父均不得输出残线。
    for (const [offset, value] of [[200, 90], [204, 90], [268, 91]] as const) {
      put(offset, 77);
      assert.equal(read(code).length, 0);
      put(offset, value);
    }
  }
});

test("17.2 定位角丝印与钢网按同面图签名称判定，拒绝混面、缺项和重复名称", () => {
  const names=["CART_BOTTOM","CART_TOP","TEXT_ETP","TEXT_EBP","CART_TOP"];
  const read=(...m:number[]) => cartFilm172(new Set(m),names);
  for (const onBottom of [false,true]) {
    const d=onBottom ? 256 : 0, cart=257-d, text=513+d;
    const silk=[cart,0xfa01,0xfb0d-d,0xf709-d,0xf101-d];
    const paste=[cart,text,0xfa01,0xfb0c-d,0xfb12-d];
    assert.deepEqual(read(...silk),{use:"silk",onBottom});
    assert.deepEqual(read(...paste),{use:"pastemask",onBottom});
    assert.deepEqual(read(...paste,0xed09-d),{use:"pastemask",onBottom});
    // 字典缺失、异面图签和额外的铜焊盘均不得改变目标工艺。
    assert.equal(cartFilm172(new Set(silk)),undefined);
    assert.equal(read(1+d,...silk.slice(1)),undefined);
    assert.equal(read(...silk,12),undefined);
    assert.equal(read(...silk,1025),undefined);
    assert.equal(read(...paste.slice(0,-1)),undefined);
    assert.equal(read(cart,769-d,...paste.slice(2)),undefined);
    assert.equal(read(...paste,0xec09+d),undefined);
  }
});

test("板级实填链的 16.x 封装丝印与 17.2 弧弦丝印只接受所属面的闭合轮廓", () => {
  const data=Buffer.alloc(640);
  const put=(at:number,...words:number[])=>words.forEach((w,i)=>data.writeUInt32LE(w>>>0,at+i*4));
  const read=(onBottom=false)=>drawingShapes16(data,192,{units:new AllegroUnits(3,1000)},new Set(),
    new Map([[0xf709,{use:"silk",onBottom,widthMm:0.1}]]));
  put(0,0x131504);
  put(0x54,100,101);
  put(192,0xf7090028,101,100,100,0,0,0,0,110,0,1);
  // 16.x 的 PACKAGE GEOMETRY 可以直接在板级实填链上，不能跨面复用。
  put(288,0x15,110,111,101,0,0,0,0,900,0);
  put(328,0x16,111,112,101,0,0,900,0,0,900);
  put(368,0x17,112,101,101,0,0,0,900,0,0);
  assert.equal(read()[0]?.pts.length,3);
  assert.equal(read(true).length,0);
  // 17.2 以有向半圆起笔，直线回到起点，独立的整圆 VOID 必须保留。
  data.fill(0,192);
  put(0,0x140400);
  put(192,0xf7090028,101,100,100,0,1,0,0,0,102,110);
  put(288,0x40000001,110,111,101,0,0,0,-1000,0,1000,0);
  put(348,0x408f4000);
  put(376,0x15,111,101,101,0,0,0,1000,0,-1000,0);
  put(424,0xf7090034,102,101,101,0,0,120);
  put(464,1,120,102,102,0,0,0,250,500,250,500);
  put(516,0x407f4000);
  put(524,0x406f4000);
  const shape=read()[0]!;
  assert.deepEqual(shape.pts.map(p=>p.isArc),[true,false]);
  assert.equal(shape.holes?.[0]?.length,1);
  assert.equal(shape.holes?.[0]?.[0]?.radiusMm,0.25);
  // 退化直线、错父、断尾及非闭合几何均拒绝整组。
  for (const [at,value] of [[288,0x15],[388,77],[384,999],[412,0],[476,33]] as const) {
    const old=data.readUInt32LE(at);
    put(at,value);
    assert.equal(read().length,0);
    put(at,old);
  }
});

test("16.x 电镀边与板框同片时，丝印、阻焊和钢网各自校验完整成员", () => {
  for (const onBottom of [false,true]) {
    const d = onBottom ? 256 : 0;
    const read = (...members:number[]) => processFilm16(new Set([0xfd01,0xfc01,...members]),undefined,undefined,4);
    assert.deepEqual(read(0xfb0d-d,0xf709-d,0xf101-d),{use:"silk",onBottom});
    assert.deepEqual(read(0xfd0c-d,0xee01-d,0xf409-d,0xfd12-d),{use:"soldermask",onBottom});
    assert.deepEqual(read(0xfb0c-d,0xed09-d,0xfb12-d),{use:"pastemask",onBottom});
    // 异面、物理过孔和混入 PIN 的装配片都不能冒充技术层。
    assert.equal(read(0xfa0d+d,0xf709-d,0xf101-d),undefined);
    assert.equal(read(0xfb0d-d,0xf709-d,0xf101-d,12),undefined);
    assert.equal(read(0xfd0c-d,0xee01-d,0xf409-d,18),undefined);
    assert.equal(read(0xfb0c-d,0xed09-d,0xfa12+d),undefined);
  }
});

test("17.2 带标题栏的工艺片校验成员、图签名称和板级开窗", () => {
  for (const onBottom of [false, true]) {
    const d = onBottom ? 256 : 0;
    const titles = onBottom ? ["TITLE_DATA_SSB","TITLE_DATA_SMB","TITLE_DATA_PMB"] :
      ["TITLE_DATA_SST","TITLE_DATA_SMT","TITLE_DATA_PMT"];
    const read = (title:number, ...group:number[]) => titledFilm172(
      new Set([0xfd01,0xfd07,0xfd04,0xfc04,(title<<8)+4,...group]), titles, ["PASTEMASK_TOP","PASTEMASK_BOTTOM"]);
    const silk = [0xf101-d,0xfd09-d,0xfd0d-d], mask = [0xee01-d,0xf409-d,0xfd0c-d,0xfd12-d];
    const paste = [0xed09-d,0xfb0c-d,0xfb12-d];
    assert.deepEqual(read(0,...silk),{use:"silk",onBottom});
    assert.deepEqual(read(1,...mask),{use:"soldermask",onBottom});
    assert.deepEqual(read(2,...paste),{use:"pastemask",onBottom});
    assert.deepEqual(read(2,...paste,1+d),{use:"pastemask",onBottom});
    // 错误标题、异面开窗和多余的焊盘均不能改变制片用途。
    assert.equal(read(1,...silk), undefined);
    assert.equal(read(0,...silk,12), undefined);
    assert.equal(read(1,...mask.slice(0,3),0xfc12+d), undefined);
    assert.equal(read(2,...paste,257-d), undefined);
    assert.equal(read(2,...paste,4), undefined);
  }
});

test("17.2 独立丝印可省位号，禁止借用另一面的成员或混入焊盘", () => {
  const read = (...members:number[]) => standaloneSilk172(new Set(members));
  for (const onBottom of [false, true]) {
    const d = onBottom ? 256 : 0;
    const board = 0xf101-d, pkg = 0xf709-d, ref = 0xfb0d-d;
    assert.deepEqual(read(board, pkg), {use:"silk",onBottom});
    assert.deepEqual(read(ref, pkg, board), {use:"silk",onBottom});
    // 缺封装、混面、带导体 PIN 的装配图都不能清掉原有的独立丝印。
    assert.equal(read(board, ref), undefined);
    assert.equal(read(board, 0xf609+d), undefined);
    assert.equal(read(board, pkg, 0xfa0d+d), undefined);
    assert.equal(read(board, pkg, 12+d), undefined);
    assert.equal(read(board, pkg, ref, 12+d), undefined);
  }
});

test("17.2 独立板框须完整选择设计框和开槽，不能混入铜片或装配成员", () => {
  const read = (...codes:number[]) => framedFilm172(new Set(codes));
  const profile = {use:"outline",onBottom:false};
  assert.deepEqual(read(0xea01,0xe901),profile);
  assert.deepEqual(read(0xfd01,0xea01,0xe901),profile);
  // 布线与封装范围只允许成对进入同时选择新旧板框与开槽的片。
  assert.deepEqual(read(0xfd0e,0xfd0a,0xfd01,0xea01,0xe901),profile);
  for (const member of [0xfd0a,0xfd0e]) assert.equal(read(member,0xfd01,0xea01,0xe901),undefined);
  assert.equal(read(0xfd0e,0xfd0a,0xea01,0xe901),undefined);
  assert.equal(read(0xfd0e,0xfd0a,0xfd01,0xea01,0xe901,0x06),undefined);
  // 单独的旧式 OUTLINE 仍走原路径，不能用它替代 DESIGN_OUTLINE。
  assert.equal(read(0xfd01,0xe901),undefined);
  assert.equal(read(0xea01,0xe901,0x06),undefined);
  assert.equal(read(0xea01,0xe901,0xfd09),undefined);
});

test("17.2 无图签设计框的属性丝印须同面完整", () => {
  for (const onBottom of [false,true]) {
    const d = onBottom ? 256 : 0;
    const members = [0xfb0d,0xf709,0xf101,0xfb02,0xfb03,0xfb10,0xfb11].map(c => c-d);
    const read = (...codes:number[]) => framedFilm172(new Set(codes));
    assert.deepEqual(read(0xea01,...members),{use:"silk",onBottom});
    // 缺属性、异面属性、混入铜和把设计框替换成旧版 OUTLINE 均不应成立。
    const partial = members.slice(0,-1);
    assert.equal(read(0xea01,...partial),undefined);
    assert.equal(read(0xea01,...partial,0xfa11+d),undefined);
    assert.equal(read(0xea01,...members,0x06),undefined);
    assert.equal(read(0xfd01,...members),undefined);
  }
});

test("17.2 设计外框、标题与出片框仅接收同面完整工艺组", () => {
  const framed = (...c:number[])=>framedFilm172(new Set([0xea01,0xfb04,0xfd07,...c]));
  for (const onBottom of [false,true]) {
    const d = onBottom ? 256 : 0;
    const mask = [0xfd0c-d,0xf409-d,0xee01-d];
    assert.deepEqual(framed(...mask), {use:"soldermask",onBottom});
    assert.deepEqual(framed(...mask,0xfd12-d), {use:"soldermask",onBottom});
    assert.deepEqual(framed(0xfb0c-d,0xed09-d), {use:"pastemask",onBottom});
    assert.deepEqual(framed(0xfb0d-d,0xf709-d,0xf101-d), {use:"silk",onBottom});
    assert.equal(framed(...mask,0xfc12+d),undefined);
    assert.equal(framed(...mask,0xfd01),undefined);
    assert.equal(framedFilm172(new Set([0xea01,0xfd07,...mask])),undefined);
  }
});

test("物理 VIA 只可与本面阻焊 VIA 共同出片", () => {
  const viaFilm=(c:number)=>processFilm16(new Set([0xfd04,0xfc0c,0xed01,0xf309,0xfc12,c]),[],[],4);
  assert.deepEqual(viaFilm(0x312),{use:"soldermask",onBottom:true});
  assert.equal(viaFilm(0x112),undefined);
  assert.equal(viaFilm(0x12),undefined);
});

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
test("双面 AUTOSILK 各自选择器件类型，不能混入其他面或额外的焊盘", () => {
  for (const onBottom of [false, true]) {
    const d = onBottom ? 256 : 0;
    const read = (...extra: number[]) => processFilm16(
      new Set([0xfd01, 0xfb0d-d, 0xf709-d, ...extra]), [], [], 4);
    // 每个成员均按源子类编号识别，缺省器件类型不补画文字。
    const auto = 0xf407-d;
    assert.deepEqual(read(auto), {use:"silk", onBottom});
    assert.deepEqual(read(auto, 0xfb03-d), {use:"silk", onBottom});
    assert.deepEqual(read(auto, 0xfb02-d), {use:"silk", onBottom});
    const member = (...codes:number[]) => processFilm16(new Set(codes),[],[],4);
    assert.deepEqual(member(auto),{use:"silk",onBottom});
    assert.equal(member(auto, 0xf307+d),undefined);
    // 板框阻焊仅支持本面过孔。DRC 片允许两个几何层同时选自另一面。
    assert.deepEqual(member(0xfd01,0xfd0c-d),{use:"soldermask",onBottom});
    assert.deepEqual(member(0xfd01,0xfd0c-d,0xfd12-d),{use:"soldermask",onBottom});
    assert.equal(member(0xfd01,0xfd0c-d,0xfc12+d),undefined);
    const drc = (...extra:number[]) => framedFilm172(new Set([0xea01,0xfd0c-d,0xfd12-d,...extra]));
    assert.deepEqual(drc(0xfa05-d,0xee01,0xf409),{use:"soldermask",onBottom});
    assert.equal(drc(0xf905+d,0xee01,0xf409),undefined);
    assert.equal(drc(0xfa05-d,0xee01,0xf309),undefined);
    assert.equal(read(0xf307+d), undefined);
    assert.equal(read(auto, 0xfa03+d), undefined);
    assert.equal(read(auto, 0xfb03-d, 12+d), undefined);
  }
});

test("自动丝印的自定义文字层和双图签按完整成员取用", () => {
  for (const bottom of [false,true]) {
    const d = bottom ? 256 : 0, auto = 0xf407-d, silk = 0xf101-d;
    const names = ["TITLE", "CTEXT_TOP", "CTEXT_BOTTOM"];
    const read = (...cs:number[]) => processFilm16(new Set([auto,...cs]),names,[],4);
    const key = {use:"silk",onBottom:bottom};
    // 子类的编号顺序无约定，另一面、其他自定义名称都不表示本面文字。
    // 原板选择三类丝印而未选位号。少选一类或混入反面时不认作该组合。
    assert.deepEqual(read(silk,0xf709-d),key);
    assert.equal(read(silk,0xf609+d),undefined);
    assert.equal(read(silk),undefined);
    assert.equal(read(silk,0xf709-d,12),undefined);
    assert.deepEqual(read(0x101+d),key);
    assert.deepEqual(read(0x101+d,silk),key);
    assert.equal(read(0x201-d,silk),undefined);
    assert.equal(read(1,silk),undefined);
    // 图签组合与自定义文字组合不能拼接，也不能把焊盘当成器件类型。
    const frame=[0xfd01,0xfb04,0xfc04,silk,0xf709-d,0xfb0d-d];
    assert.deepEqual(read(...frame),key);
    assert.deepEqual(read(...frame,0xfb03-d),key);
    assert.equal(read(...frame,0xfa03+d),undefined);
    assert.equal(read(...frame,12),undefined);
    assert.equal(read(...frame,0x101+d),undefined);
  }
});

test("16.x 丝印内环允许直线携带位 30，其他状态和断链仍拒绝整个图形", () => {
  const data = Buffer.alloc(640);
  const put = (at:number,...words:number[]) => words.forEach((w,i)=>data.writeUInt32LE(w,at+i*4));
  put(0,0x131504);
  put(0x54,100,101);
  put(192,0xf1010028,101,100,100,0,0,0,102,110,0,1);
  put(256,0xf1010034,102,101,101,0,120);
  // 三角形内外环使用各自的父键和尾哨兵。
  for (const [at,id,parent,a,b] of [[288,110,101,0,900],[416,120,102,100,300]] as const) {
    put(at,0x15,id,id+1,parent,0,0,a,a,b,a);
    put(at+40,0x16,id+1,id+2,parent,0,0,b,a,a,b);
    put(at+80,0x17,id+2,parent,parent,0,0,a,b,a,a);
  }
  const read = () => drawingShapes16(data,192,{units:new AllegroUnits(3,1000)},new Set(),
    new Map([[0xf101,{use:"silk",process:true,onBottom:false,widthMm:0.1}]]));
  const original = read();
  assert.equal(original[0]?.holes?.[0]?.length,3);
  put(456,0x40000016);
  assert.deepEqual(read(),original);
  // 未知高位不能通过只检查低字节混入图形，同样不能跨父键拼接。
  put(456,0x20000016);
  assert.deepEqual(read(),[]);
  put(456,0x40000016,121,122,101);
  assert.deepEqual(read(),[]);
});

const decode = (...codes: number[]) => processFilm16(new Set(codes), names, formats, 4);

test("制造图签钻孔片只接受同一张片的全跨图例和板级尺寸", () => {
  const codes = new Set([0xfd01,0xf901,0x307,0x107,7]);
  const names = ["NOTES","NCLEGEND-1-4","","TITLEBLOCK"];
  const read = (n: number) => processFilm16(codes, [], [], n, names);
  assert.deepEqual(read(4), {use:"dimension", onBottom:false});
  // 内层或越界孔表、未登记的图签、混入 PIN 均不得打开这条通路。
  assert.equal(read(6),undefined);
  assert.equal(read(2),undefined);
  codes.add(12);
  assert.equal(read(4),undefined);
  codes.delete(12);
  names[3]="";
  assert.equal(read(4),undefined);
});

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

test("PHOTOPLOT_OUTLINE 与 BOARD OUTLINE 可同片，丝印须按本面完整组合选择", () => {
  for (const onBottom of [false,true]) {
    const d = onBottom ? 256 : 0;
    const members = [0xfd07,0xfd01,0xf709-d,0xf101-d];
    assert.deepEqual(decode(...members), { use:"silk", onBottom });
    // 装配 PIN、异面丝印及不完整组合均不能触发这张工艺片。
    assert.equal(decode(...members,0x000c), undefined);
    assert.equal(decode(0xfd07,0xfd01,0xf709-d,0xf001+d), undefined);
    assert.equal(decode(0xfd07,0xf709-d,0xf101-d), undefined);
  }
});

test("无独立阻焊胶片时，只恢复已放置封装的弧首闭合开窗", () => {
  const data = Buffer.alloc(1024);
  const put = (at: number, ...words: number[]) =>
    words.forEach((n,i) => data.writeUInt32LE(n, at + 4*i));
  put(0, 0x131504);
  put(192, 0x2d, 81, 0, 92);
  put(244, 101);
  put(320, 0xf4090028, 101, 81, 81);
  put(352, 201, 0, 1);
  // 半圆与三条直线。从实例的实填槽读入，端点和归属必须全部闭合。
  put(448, 1, 201, 202, 101, 0, 0, 100, 200, 300, 200);
  for (const [i,value] of [200,200,100].entries()) {
    const tmp = Buffer.alloc(8);
    tmp.writeDoubleLE(value);
    put(488 + 8*i, tmp.readUInt32LE(4), tmp.readUInt32LE(0));
  }
  put(544, 23, 202, 203, 101, 0, 0, 300, 200, 300, 500);
  put(592, 21, 203, 204, 101, 0, 0, 300, 500, 100, 500);
  put(640, 23, 204, 101, 101, 0, 0, 100, 500, 100, 200);
  const board = { units:new AllegroUnits(3,1000), comps:[], copperCount:2,
    plotNegByLayer:[false,false], filmOutlineByLayer:[false,false] };
  const film = silkFilm16(data,192,board,new Map());
  const read = () => placedMaskArcs16(data,192,board,film);
  assert.deepEqual(read(), []);
  film.placed.add(81);
  film.compKeys.set(81,92);
  const [opening] = read();
  assert.deepEqual(opening!.pts.map(p => p.isArc), [true,false,false,false]);
  assert.equal(opening!.pts[0]!.radiusMm, 0.1);
  assert.equal(opening!.onBottom, false);
  // 显式制片不重复。切到底面、破坏链尾、错父键时分别检查归属。
  film.processFilms!.set("soldermask/false//", null);
  assert.deepEqual(read(), []);
  put(320, 0xf3090028);
  assert.equal(read()[0]!.onBottom, true);
  put(648, 888);
  assert.deepEqual(read(), []);
  put(648, 101); put(204, 93);
  assert.deepEqual(read(), []);
});

test("16.6 独立制造图签不能替代放置实例的原生丝印", () => {
  const data = Buffer.alloc(1024);
  const put = (at:number,...words:number[]) => words.forEach((v,i)=>data.writeUInt32LE(v>>>0,at+i*4));
  put(0,0x131503);
  put(0xac,60,61);
  for (const side of [0,1]) {
    const at=256+side*256, group=71+side, key=100+side*10;
    put(at,0x1000038,61+side,side ? 60 : 62,group,0,0,140);
    put(at+64,0x39,group,61+side,key);
    // 图签、板框和自定义制造子类均声明，普通丝印不在所选成员中。
    const codes=[0xf407-256*side,0xfd01,0xfd04,0x107,0x101];
    codes.forEach((c,i)=>put(at+128+i*16,(c<<16)|0x3a,key+i,i===4 ? group : key+i+1));
  }
  const board = { units:new AllegroUnits(3,1000), comps:[], copperCount:2, manufacturingSubNames:["","DETAILS"],
    plotNegByLayer:[false,false], filmOutlineByLayer:[false,false] };
  const read=(b:Buffer)=>silkFilm16(b,192,board,new Map());
  assert.deepEqual([...read(data).silkFaces],[[false,true],[true,true]]);
  // 重复面、缺图签、未注册制造层、明确选择原生丝印或损坏链均不满足。
  for (const [offset,word] of [[640,0xf407003a],[416,0xfb04003a],[432,0x207003a],[448,0xf101003a],[648,71]]) {
    const copy=Buffer.from(data);
    copy.writeUInt32LE(word,offset);
    assert.equal(read(copy).silkFaces.size,0);
  }
});

test("16.6 仅存两张外铜片时补板级阻焊，17.2 无片时只补已放置实例的原生工艺面", () => {
  for (const code of [0xed01,0xf409,0xec09]) {
    const modern = (code & 255) === 9;
    const data = Buffer.alloc(1024);
    const put = (at:number,...words:number[]) => words.forEach((v,i)=>data.writeUInt32LE(v>>>0,at+4*i));
    put(0,modern ? 0x140400 : 0x131503);
    // 17.2 只读已放置实例的实填链，16.6 只读板级实填链。
    if (modern) {
      put(192,0x2d,90,0,79);
      put(252,91);
    } else put(0x54,90,91);
    put(288,(code<<16)|0x28,91,90,90);
    put(modern ? 308 : 328,1);
    put(modern ? 328 : 320,120);
    const xy=[0,0,900,0,0,900,0,0];
    for (let i=0;i<3;i++) {
      const at=400+64*i;
      put(at,0x15,120+i,i===2 ? 91 : 121+i,91);
      put(at+(modern ? 28 : 24),...xy.slice(2*i,2*i+4));
    }
    const board = {units:new AllegroUnits(3,1000),gfx:[] as import("../src/allegro/types.js").AllegroGfx[]};
    const run=()=>nativeOpenings(data,192,board,new Set(modern ? [90] : []),new Map([[90,79]]));
    run();
    assert.equal(board.gfx.length,1);
    const g=board.gfx[0]!;
    assert.equal(g.use,code===0xec09 ? "pastemask" : "soldermask");
    assert.equal(g.onBottom,code!==0xf409);
    assert.ok(g.filled && g.filmMember16 && g.pts.length===3);
    // 已有实例开窗不可重复发布，错误父键、错定义、未闭合的边均应拒绝。
    if (modern) { run(); assert.equal(board.gfx.length,1); }
    board.gfx.length=0;
    for (const off of modern ? [204,300,412,536] : [300,412,536]) {
      const old=data.readUInt32LE(off);
      put(off,99); run(); assert.equal(board.gfx.length,0); put(off,old);
    }
  }
});

test("仅含完整同层铜片时使用双面原生丝印，不为缺片、跨层或断链猜测成员", () => {
  const data = Buffer.alloc(1024);
  const put = (at:number, ...words:number[]) =>
    words.forEach((v,i) => data.writeUInt32LE(v>>>0, at + i*4));
  put(0, 0x131504);
  put(0xac, 60, 61);
  // 每片只含同一物理层的 ETCH、PIN 和 VIA。末片回到板头，末成员回到本片的分组。
  for (const layer of [0,1]) {
    const at = 256 + layer*256, group = 71+layer, key = 100+layer*10;
    put(at,0x1000038,61+layer,layer ? 60 : 62,group,0,0,140);
    put(at+64,0x39,group,61+layer,key);
    for (const [i,cls] of [6,12,18].entries())
      put(at+128+i*16,((layer*256+cls)<<16)|0x3a,key+i,i===2 ? group : key+i+1);
  }
  const board = { units:new AllegroUnits(3,1000), comps:[], copperCount:2,
    plotNegByLayer:[false,false], filmOutlineByLayer:[false,false] };
  const read = (input:Buffer) => silkFilm16(input,192,board,new Map());
  const film = read(data);
  // 四层板的两张片须正好为首末两层。顶层与内层的组合不能补绘。
  const outer = Buffer.from(data);
  const four = () => silkFilm16(outer,192,{...board,copperCount:4},new Map());
  assert.ok(!four().outerPair);
  for (const [i,cls] of [6,12,18].entries()) outer.writeUInt32LE(((768+cls)<<16)|0x3a,640+i*16);
  assert.equal(four().outerPair,true);
  assert.equal(four().silkFaces.size,2);
  outer.writeUInt32LE(63,520);
  assert.ok(!four().outerPair);
  assert.deepEqual([...film.silkFaces], [[false,true],[true,true]]);
  // 丝印与铜片不共享笔宽。铜片的 140 个源单位不应覆盖 0.1 mm 的默认丝印笔。
  assert.equal(film.drawingFilms.get(0xf709)?.widthMm, 0.1);
  assert.equal(film.drawingFilms.get(0xf609)?.onBottom, true);
  // 缺底片、混入别层 VIA、组回指错误、重复物理层均保留原先的非制片路径。
  for (const [at,v] of [[264,60],[672,0x12003a],[584,81],[648,71]] as const) {
    const bad = Buffer.from(data);
    bad.writeUInt32LE(v,at);
    assert.equal(read(bad).silkFaces.size, 0);
  }
  // 两组结构都完整，但都指向顶层。仅比较制片数与叠层数会误判。
  const duplicate = Buffer.from(data);
  for (const [i,cls] of [6,12,18].entries()) duplicate.writeUInt32LE((cls<<16)|0x3a,640+i*16);
  assert.equal(read(duplicate).silkFaces.size,0);
});

test("16.x 制造标记按登记名和同一面的完整成员选择", () => {
  const names = ["unused","MARK_RA","MARK_RB","MARK_SA","MARK_SB","MARK_MA","MARK_MB","TITLEBLOCK"];
  const read = (...codes:number[]) => manufacturingFilm16(new Set(codes),names);
  for (const onBottom of [false,true]) {
    const d = onBottom ? 256 : 0;
    const ref = 0xfb0d-d, silk = 0xf101-d, pkg = 0xf709-d;
    const mask = [0xfd12-d,0xfd0c-d,0xf409-d,0xee01-d];
    assert.deepEqual(read(0x107+d,...mask),{use:"soldermask",onBottom});
    assert.deepEqual(read(0x307+d,ref,silk),{use:"silk",onBottom});
    assert.deepEqual(read(0x507+d,0xfb0c-d,0xed09-d),{use:"pastemask",onBottom});
    assert.deepEqual(read(0x707,ref,silk,pkg,0xfb10-d,0xfb11-d),{use:"silk",onBottom});
    // 异面、混入普通自定义子类、标记未知或多标记均不匹配。
    assert.equal(read(0x207-d,...mask),undefined);
    assert.equal(read(0x107+d,...mask,0xd01),undefined);
    assert.equal(read(0x707,ref,silk,pkg,0xfa02+d),undefined);
    assert.equal(read(0x807,ref,silk,pkg),undefined);
    assert.equal(read(0x707,0x307+d,ref,silk,pkg),undefined);
    assert.deepEqual(read(0xfd07,0xfd01,0xfd04,ref,silk,pkg),{use:"silk",onBottom});
    assert.equal(read(0xfd07,0xfd04,ref,silk,pkg),undefined);
  }
});

test("图签出片范围需唯一且板级链闭合，触边线和跨界文字保留", () => {
  const buf = Buffer.alloc(512);
  const put = (at:number,v:number) => buf.writeUInt32LE(v,at);
  put(0,0x131503); put(0x74,10); put(0x78,11);
  for (const i of [160,240]) {
    put(i,0xfd070024); put(i+4,i===160?11:12); put(i+8,10); put(i+12,10);
    put(i+28,10000); put(i+32,5000);
  }
  const read = () => drawingPlot16(buf,128,new AllegroUnits(3,1000));
  const box = read()!;
  assert.deepEqual(box,{left:0,bottom:0,right:10,top:5});
  // 原点在框外，文字重叠的部分不应截断。
  const t = {text:"A",xMm:1,yMm:-0.5,heightMm:1,advanceMm:1,angleDeg:0};
  assert.ok(plotText16(box,t));
  assert.ok(!plotText16(box,{...t,yMm:-2}));
  assert.ok(plotText16(box,{...t,xMm:10.5,yMm:1,mirror:true}));
  const point = (xMm:number) => ({...emptyPt(),xMm,yMm:1});
  assert.ok(plotLine16(box,point(-1),point(12),0.1));
  assert.ok(!plotLine16(box,point(12),point(16),0.1));
  put(168,12);
  assert.equal(read(),undefined);
  put(168,999);
  assert.equal(read(),undefined);
});
