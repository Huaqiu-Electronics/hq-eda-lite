import assert from "node:assert/strict";
import test from "node:test";
import { readPours } from "../src/allegro/polyScan.js";
import { AllegroUnits } from "../src/allegro/units.js";
import type { AllegroBoard } from "../src/allegro/types.js";

/** 原生 17.x 记录。外形与孔都通过父键及 next 哨兵闭合。 */
function scan({layer=0, slot=24, duplicate=false, flags=2, offset=0, parent=111, size=20000, gap=0}={}) {
  const data = Buffer.alloc(2048);
  const put = (at:number, value:number) => data.writeUInt32LE(value,at);
  function square(at:number, owner:number, first:number, lo:number, hi:number) {
    const coords = [lo,lo,hi,lo,hi,hi,lo,hi,lo,lo];
    for (let i=0;i<4;++i,at+=48) {
      put(at,i%2 ? 0x17 : 0x15);
      put(at+4,first+i);
      put(at+8,i===3 ? owner : first+i+1);
      put(at+12,owner);
      coords.slice(2*i,2*i+4).forEach((v,j)=>put(at+28+j*4,v));
    }
  }
  function shape(at:number, first:number, flag:number) {
    put(at,0x060028 | flag<<8);
    put(at+4,111);
    put(at+36,222);
    put(at+40,first);
  }
  shape(256,300,0);
  square(512,111,300,10000,10000+size);
  // 最后一个原始端点偏离首点，必须拒绝近闭合轮廓。
  put(512+3*48+36,10000+gap);
  // 17.2 固定使用 +24。错误槽也故意指向真实段，防止解析器试读其他偏移。
  put(768,0x060034 | layer<<24);
  put(772,222);
  put(776,111);
  put(780,parent);
  put(768+slot,400);
  square(832,222,400,12000,15000);
  if (duplicate) {
    // 大面积重键对象不能抢走小岛的开窗。
    shape(1100+offset,500,flags);
    square(1240,111,500,9000,40000);
  }
  const board = {units:new AllegroUnits(3,1000),segLayout16:false,copperCount:2,
    nets:[],comps:[],notes:[],fpDefKeys:new Set()} as unknown as AllegroBoard;
  return readPours(board,data);
}

test("按原生闭合关系保留小铜岛，拒绝零面积及近闭合轮廓",()=>{
  assert.equal(scan({size:61,parent:112}).length,1);
  assert.equal(scan({size:0,parent:112}).length,0);
  assert.equal(scan({gap:1}).length,0);
});

test("17.x VOID 要求同层父键和版本指定的首段槽",()=>{
  assert.deepEqual(scan().map(p=>p.holes.length),[1]);
  for (const fault of [{layer:1},{slot:20},{parent:112}])
    assert.deepEqual(scan(fault).map(p=>p.holes.length),[0]);
});

test("同键 ETCH 隔离冲突，未对齐和非 SHAPE 标志不能冒充源记录",()=>{
  assert.equal(scan({duplicate:true}).length,0);
  for (const fault of [{offset:1},{flags:0x83}])
    assert.deepEqual(scan({duplicate:true,...fault}).map(p=>p.holes.length),[1]);
});
