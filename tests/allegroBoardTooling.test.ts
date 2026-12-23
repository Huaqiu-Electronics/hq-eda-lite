import assert from "node:assert/strict";
import test from "node:test";
import { boardToolingTexts, readTexts } from "../src/allegro/textScan";
import { AllegroUnits } from "../src/allegro/units";
import type { AllegroBoard } from "../src/allegro/types";

test("ETCH and named BOARD labels have independent body keys and use the physical film pen", () => {
  const data = Buffer.alloc(1024);
  const write = (at: number, ...words: number[]) => words.forEach((w,i) => data.writeUInt32LE(w,at+i*4));
  write(192,0x80036,50,0,1);
  write(228,1500,800,100);
  // 板级包装在文件中更早，正文键跨类复用。两类文字映射到同一物理层。
  for (const [at,head,text] of [[320,0x03010030,"BOARD"],[512,0x01060030,"ETCH"]] as const) {
    write(at,head,at,0,110,0,1,100,200);
    write(at+64,head+1,110,at,0,0,text.length<<16);
    data.write(text,at+88);
  }
  const board = {units:new AllegroUnits(3,1000),magic:0x130c03,copperCount:2,
    layerNames:["TOP","BOTTOM"],boardSubNames:["","","","BOTTOM"],notes:[]} as unknown as AllegroBoard;
  const widths = new Map([["ETCH/1",0.125]]);
  readTexts(board,data,widths);
  assert.deepEqual(board.texts.map(t=>[t.text,t.strokeMm]),[["ETCH",0.125],["BOARD",0.125]]);
  // 字块显式指定笔宽时不得被胶片默认值替换。
  write(248,175);
  readTexts(board,data,widths);
  assert.deepEqual(board.texts.map(t=>t.strokeMm),[0.175,0.175]);
});

function source(ptr: number) {
  const b = Buffer.alloc(720);
  const write = (i: number, ...v: number[]) => v.forEach((w, j) => b.writeUInt32LE(w, i + 4*j));
  write(0x8c, 100, 101);
  // 主链含属性和工艺字。另一个同类包装挂在封装定义上。
  write(160, 0x015a0003, 101, 102);
  write(224, 0xfa010030, 102, 100);
  write(224 + ptr, 201);
  write(320, 0xfa010031, 201, 102);
  write(416, 0xfa010030, 103, 999);
  write(416 + ptr, 202);
  write(512, 0xfa010031, 202, 103);
  return b;
}

test("板级工艺字只按源链和正文回指归属，排除 FDEF 副本", () => {
  for (const [magic, ptr] of [[0x130c03, 12], [0x140400, 28]]) {
    const b = source(ptr);
    assert.deepEqual([...boardToolingTexts(b, magic)], [[224, 320]]);
    // 载荷中的伪包装缺少相符的正文，不与真正的文字冲突。
    b.writeUInt32LE(0x03010030, 608);
    b.writeUInt32LE(102, 612);
    assert.deepEqual([...boardToolingTexts(b, magic)], [[224, 320]]);
  }
});

test("错误主链、同键正文、子类不符及错误回指都不发布工艺字", () => {
  for (const [i, v] of [[0x90, 103], [232, 101], [232, 998], [516, 201],
                        [320, 0xf1010031], [328, 103]]) {
    const data = source(12);
    data.writeUInt32LE(v, i);
    assert.equal(boardToolingTexts(data, 0x130c03).size, 0, String(i));
  }
});
