import { silkFilm16 } from "../src/allegro/silkFilm16";
import type { CopperFilm } from "../src/allegro/copperFilm";
import { silkLines16 } from "../src/allegro/silkLines16";
import assert from "node:assert/strict";
import test from "node:test";
import { placedBoardRects16, readFilmShapes16 } from "../src/allegro/filmShapes16";
import { readPours } from "../src/allegro/polyScan";
import type { AllegroBoard } from "../src/allegro/types";
import { AllegroUnits } from "../src/allegro/units";

const units = new AllegroUnits(3, 1000);
const read = (b: Buffer) => readFilmShapes16(b, 128, units);

/** 链序与物理顺序相反。一个封装同类矩形和跨类的填充对象不应进入胶片描边。 */
function source() {
  const b = Buffer.alloc(640);
  const put = (at: number, ...values: number[]) =>
    values.forEach((v,i) => b.writeUInt32LE(v >>> 0, at + 4*i));
  put(0, 0x130c03);
  put(0x74, 90, 91);
  put(128, 0xfd010024, 92, 90, 90, 0, -2000, 0, 1000, 3000);
  put(180, 0xfd010024, 95, 94, 94, 0, 0, 0, 1000, 3000);
  put(232, 0xfd010028, 91, 93, 90, 0, 0, 0, 0, 200);
  put(312, 0x060e, 93, 92, 90);
  // 三条直线按 next 闭合，尾段必须回到 SHAPE 键。
  put(360, 21, 200, 201, 91, 0, 0, 0, 0, 3000, 0);
  put(400, 23, 201, 202, 91, 0, 0, 3000, 0, 3000, 4000);
  put(440, 22, 202, 91, 91, 0, 0, 3000, 4000, 0, 0);
  return b;
}

test("17.2 同层板框在 +40 取首段，拒绝异层、错宽、断链和非板级形状", () => {
  const b=Buffer.alloc(640);
  const put=(at:number,...v:number[])=>v.forEach((x,i)=>b.writeUInt32LE(x>>>0,at+4*i));
  put(0,0x140400); put(0x74,90,91);
  put(192,0xfd010028,91,90,90); put(232,120);
  // 17.2 每段形状载荷在 +28 起。三个有向边必须归属于同一个 SHAPE。
  const xy=[0,0,900,0,0,900,0,0];
  for (let i=0;i<3;i++) {
    const at=288+64*i;
    put(at,21,120+i,i===2 ? 91 : 121+i,91);
    put(at+28,...xy.slice(i*2,i*2+4));
  }
  assert.deepEqual(read(b).map(p=>p.pts.length),[4]);
  // 模拟完整文件，验证真正的制片入口。闭合板框与同层开放 LINE 必须同时出现在制片路径。
  const full=Buffer.alloc(0x1500);
  b.copy(full,0,0,128);
  b.copy(full,0x1200,192);
  const line=(at:number,...v:number[])=>v.forEach((x,i)=>full.writeUInt32LE(x>>>0,at+i*4));
  line(0x5c,150,151);
  line(0x1400,0xfd010014,151,150,150,0,0,160);
  line(0x1440,21,160,151,151,0,0,0,0,0,900,0);
  const scan=()=>{
    const board={units,segLayout16:false,copperCount:2,nets:[],comps:[],notes:[],fpDefKeys:new Set()} as unknown as AllegroBoard;
    readPours(board,full);
    return board.filmOutlines.map(p=>p.pts.length);
  };
  assert.deepEqual(scan(),[2,4]);
  // 局部 LINE 和另一子类的线不能触发 FD01 的板级补绘。
  line(0x140c,152);
  assert.deepEqual(scan(),[2]);
  line(0x140c,150); line(0x1400,0xea010014);
  assert.deepEqual(scan(),[2]);
  for (const [at,v] of [[192,0xea010028],[200,99],[204,99],[212,1],[232,0],[312,90],[424,99]] as const) {
    const bad=Buffer.from(b);
    bad.writeUInt32LE(v,at);
    assert.equal(read(bad).length,0);
  }
});

test("独立 SHAPE 和 RECT 按板级归属发布，保留负坐标和闭合边", () => {
  const shapes = read(source());
  assert.deepEqual(shapes.map(s=>s.pts.map(p=>[p.xMm,p.yMm])), [
    [[0,0],[3,0],[3,4],[0,0]],
    [[-2,0],[-2,3],[1,3],[1,0],[-2,0]],
  ]);
});

test("错误父键、断链、循环、碰撞、几何不连续和截断均不得发布部分板框", () => {
  for (const [offset,value] of [[140,91],[136,91],[320,0],[316,92],[412,93],
    [444,201],[448,200],[464,2999],[472,1],[380,5],[0,0x140403]] as const) {
    const b = source();
    b.writeUInt32LE(value,offset);
    assert.deepEqual(read(b),[],String(offset));
  }
  // 尾边字节不足时，已经解析的对象不能单独出片。
  assert.deepEqual(read(source().subarray(0,479)),[]);
});

test("板框使用板级符号实例的对角点，不使用定义副本或内缩的禁布框", () => {
  const b = Buffer.alloc(400);
  const put = (at: number, ...values: number[]) => values.forEach((v, i) => b.writeUInt32LE(v >>> 0, at + 4*i));
  put(0, 0x131503);
  // 仅用符号的放置键和实例的反向定义键建立归属。
  put(160, 0x2002b, 70);
  put(196, 71);
  put(208, 0x2d, 71, 70);
  // 定义与放置各有一个矩形，实例的实际坐标才是输出。
  put(272, 0xfd010024, 72, 70, 70, 0, 0, 0, 500, 500);
  put(324, 0xfd010024, 73, 71, 71, 0, -100, -200, 300, 400);
  const read = () => placedBoardRects16(b, units);
  assert.deepEqual(read().map(pts => pts.map(p => [p.xMm, p.yMm])),
    [[[-100,-200],[-100,400],[300,400],[300,-200]].map(pt => pt.map(x => units.rawToMm(x)))]);
  // 先破坏回指，再单独破坏末项，两个反例都必须拒绝该轮廓。
  put(216, 999);
  assert.deepEqual(read(), []);
  put(216, 70);
  put(332, 70);
  assert.deepEqual(read(), []);
});

test("同片的 SHAPE 独立投影后补齐板级 LINE，仅共享轮廓仍生效的层跳过", () => {
  const b = source();
  // 板级 LINE 和 RECT 分属两个哨兵。零宽取本片笔宽，显式宽度不被覆盖。
  b.writeUInt32LE(80,0x5c);
  b.writeUInt32LE(81,0x60);
  [0xfd010014,81,80,80,0,82].forEach((v,i)=>b.writeUInt32LE(v,488+4*i));
  [21,82,83,81,0,0,0,0,1000,0].forEach((v,i)=>b.writeUInt32LE(v,516+4*i));
  [21,83,81,81,0,200,1000,0,1000,1000].forEach((v,i)=>b.writeUInt32LE(v,560+4*i));
  const board = {units,filmOutlineByLayer:[true,false]};
  const films = [0,1].map(copperLayer=>({use:"etch" as const,copperLayer,onBottom:false,widthMm:0.1}));
  const run = () => silkLines16(b,board,128,new Set(),new Map(),films);
  assert.equal(read(b).length,2);
  assert.deepEqual(run().map(g=>[g.layerIndex,g.widthMm]),[[1,0.1],[1,units.rawToMm(200)]]);
  // 破损尾节点不能只出前缀。
  b.writeUInt32LE(84,568);
  assert.deepEqual(run(),[]);
});

test("实例板框采用已解析的独立铜片，复合视图不覆盖本片笔宽或成员",()=>{
  const board={units,comps:[],copperCount:2,plotNegByLayer:[false,false],filmOutlineByLayer:[true,true]};
  const film: CopperFilm={name:"OUTER",width:180,outline:true,negative:false,etchAfterPads:true,
    composite:false,tooling:false,pin:true,via:true};
  const read=(data:Buffer,selection:(CopperFilm|undefined)[]) =>
    silkFilm16(data,128,board,new Map(),selection).outlineFilms.filter(f=>f.use==="etch");
  // 两张片都可有铜成员。此处已经按独立铜片解析完成，不再从原始成员重选笔宽。
  assert.deepEqual(read(source(),[film,{...film,width:220}]).map(f=>[f.copperLayer,f.widthMm]),
    [[0,0.18],[1,0.22]]);
  assert.deepEqual(read(source(),[undefined,{...film,outline:false}]),[]);
  board.filmOutlineByLayer[0]=false;
  assert.deepEqual(read(source(),[film,undefined]),[]);
});
