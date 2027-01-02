import test from "node:test";
import assert from "node:assert/strict";
import { projectFilms172 } from "../src/allegro/films172.js";
import { AllegroUnits } from "../src/allegro/units.js";
import type { AllegroBoard } from "../src/allegro/types.js";
import type { CopperFilm } from "../src/allegro/copperFilm.js";

/** 17.2 放置 101 下有两个 SYMBOL，分别持有自己的编号。第二个有状态位。 */
function fixture() {
  const data=Buffer.alloc(1800);
  function put(at:number,...words:number[]) {
    words.forEach((x,i)=>data.writeUInt32LE(x>>>0,at+4*i));
  }
  put(0,0x140400);
  put(256,0x80036,109,0,0,1);
  // 字块自带 50 个板格笔宽。把胶片默认笔宽设为零，防止缺失字块的用例错误通过。
  put(296,2000,1200,100,0,0,50);
  put(400,0x2d,101,0,102);
  put(448,103,101);
  // +24 后继，+28 放置，+36 定义脚，+60 引脚文字。文字原点已经在板坐标系。
  for (let i=0;i<2;i++) {
    const at=512+100*i, wrap=800+100*i, body=1100+100*i;
    put(at,i ? 0x800c0032 : 0xc0032,103+i);
    put(at+24,i ? 101 : 104,101,0,105+i);
    put(at+60,200+i);
    put(wrap,0xf9090030,200+i,103+i,103+i,0,0x30001,0,300+i,0,0,-5010+i,2020,0,90000);
    put(body,0xf9090031,300+i,200+i,-5010+i,2020,0x20000,65+i);
  }
  function collect(members:number[][]) {
    const board={comps:[{key:101,definitionKey:102}],texts:[],gfx:[],vias:[],pads:[],
      copperCount:members.length,units:new AllegroUnits(3,1000),filmOutlineByLayer:[]} as unknown as AllegroBoard;
    projectFilms172(data,240,board,members.map(drawingFormats=>({drawingFormats,width:0} as CopperFilm)));
    return board.texts.map(t=>[t.text,t.copperLayer,t.strokeMm,t.angleDeg,t.align,t.xMm,t.yMm,t.use]);
  }
  return {put,collect};
}

test("PIN_NUMBER 只沿已放置的引脚链展开，保持原点、字块和实际胶片顺序",()=>{
  const {collect}=fixture();
  assert.deepEqual(collect([[0xf909],[0xfd09],[0xf909]]),[0,2].flatMap(layer=>[
    ["A",layer,0.05,90,"center",-5.01,2.02,"etch"],["B",layer,0.05,90,"center",-5.009,2.02,"etch"]]));
  assert.deepEqual(collect([[0xfd09],[0xfc09]]),[]);
});

// 断在第二脚也不能发布第一脚。重复键、错归属和模板不能按键值顺序补链。
test("放置和 SYMBOL 的闭链验证覆盖后继、父键、脚定义及键冲突",()=>{
  for (const [at,value] of [[412,999],[448,999],[636,103],[640,999],[648,0]] as const) {
    const {put,collect}=fixture();
    put(at,value);
    assert.deepEqual(collect([[0xf909]]),[],String(at));
  }
  const {put,collect}=fixture();
  put(1400,0xc0032,104);
  assert.deepEqual(collect([[0xf909]]),[]);
});

test("引脚编号的文字链独立回到引脚，正文、原点及层类须与包装互证",()=>{
  // 只破坏 A 的文字链或正文，不改变放置的引脚成员链。B 必须保持独立可见。
  for (const [at,value] of [[808,101],[812,101],[1108,123],[1112,0],[1100,0xfd090031],[800,0xfd090030]] as const) {
    const {put,collect}=fixture();
    put(at,value);
    assert.deepEqual(collect([[0xf909,0xfd09]]).map(t=>t[0]),["B"],String(at));
  }
});
