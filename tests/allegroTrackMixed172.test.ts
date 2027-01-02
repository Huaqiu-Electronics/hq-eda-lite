import assert from "node:assert/strict";
import test from "node:test";
import { scanSegments17 } from "../src/allegro/trackScan17.js";
import { AllegroUnits } from "../src/allegro/units.js";

test("带状态的竖段只有在两端 ARC 和所属 TRACK 连续闭链时发布一次", () => {
  const data=Buffer.alloc(1024);
  const put=(at:number,...words:number[])=>words.forEach((v,i)=>data.writeUInt32LE(v>>>0,at+i*4));
  put(0,0x140400);
  put(100,4,71,72,72,81);
  put(200,0x60005,81,71,71);
  put(256,90);
  // 存放次序为末弧、直段、首弧。两条弧同半径，方向及状态位独立。
  put(320,0x40000001,92,81,81,0,0,100,300,500,400,600);
  put(432,0x40000017,91,92,81,0,0,100,300,200,300,500);
  put(540,0x201,90,91,81,0,0,100,200,100,300,200);
  function circle(at:number,x:number,y:number) {
    for (const [i,v] of [x,y,100].entries()) {
      const buf=Buffer.alloc(8);
      buf.writeDoubleLE(v);
      put(at+44+i*8,buf.readUInt32LE(4),buf.readUInt32LE());
    }
  }
  circle(320,400,500);
  circle(540,200,200);
  const box={xMin:0,xMax:1000,yMin:0,yMax:1000,coreXMin:0,coreXMax:1000,coreYMin:0,coreYMax:1000,fromPlace:true};
  const read=()=>scanSegments17(data,new Map([[81,0]]),new Map(),box,
    {widthOff:20,xyOff:24},new AllegroUnits(3,1000)).map(g=>g.sourceKey);
  assert.deepEqual(read(),[91]);
  // 改父键、断尾、成环、弧退化、错误状态或端点错位均不允许跨空缺连接。
  for (const [offset,value] of [[332,82],[328,0],[328,90],[380,0],[320,0x80000001],[468,501],[256,91],[0,0x140500]] as const) {
    const before=Buffer.from(data);
    put(offset,value);
    assert.deepEqual(read(),[],String(offset));
    before.copy(data);
  }
  data.copy(data,700,320,404);
  assert.deepEqual(read(),[]);
});

test("17.2 只在唯一分支的非空完整路径上排除同父游离段", () => {
  const data = Buffer.alloc(1024);
  const put = (at:number, ...words:number[]) => words.forEach((v,i) => data.writeUInt32LE(v,at+4*i));
  put(0,0x140400);
  put(100,4,71,72,72,81);
  put(200,0x60005,81,71,71);
  put(256,90);
  // 末段先于首段出现，中间的同父候选几何连续却没有被后继链引用。
  put(320,0x15,91,81,81,0,0,100,200,100,300,100);
  put(440,0x15,92,91,81,0,0,100,100,100,200,100);
  put(560,0x15,90,91,81,0,0,100,100,100,200,100);
  const box={xMin:0,xMax:1000,yMin:0,yMax:1000,coreXMin:0,coreXMax:1000,coreYMin:0,coreYMax:1000,fromPlace:true};
  const read=()=>scanSegments17(data,new Map([[81,0]]),new Map(),box,
    {widthOff:20,xyOff:24},new AllegroUnits(3,1000)).map(g=>g.sourceKey);
  assert.deepEqual(read(),[90,91]);
  // 置于放置范围之外时，完整首链仍保留，指向中间段的游离候选仍被排除。
  const outside = {...box,xMax:50,coreXMax:50};
  const checked = () => scanSegments17(data,new Map([[81,0]]),new Map(),outside,
    {widthOff:20,xyOff:24},new AllegroUnits(3,1000)).map(g=>g.sourceKey);
  assert.deepEqual(checked(),[90,91]);
  // 只声明尾段为首键，另有同父记录指向它。不能让这个后缀单独越过范围校验。
  put(256,91);
  assert.deepEqual(checked(),[]);
  // 首键改指相同几何的另一条记录时，结果只随源键改变。
  put(256,92);
  assert.deepEqual(read(),[92,91]);
  put(256,90);
  for (const [at,val] of [[100,0],[256,81],[328,0],[328,90],[568,99],[348,201]] as const) {
    const copy=Buffer.from(data);
    put(at,val);
    assert.deepEqual(read(),[91,92,90]);
    copy.copy(data);
  }
});
