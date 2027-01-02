import assert from "node:assert/strict";
import test from "node:test";
import { linkBases16 } from "../src/allegro/baseLinks16.js";
import { resolveFilmFrames } from "../src/allegro/filmFrames.js";
import { emptyPt, type AllegroBoard, type AllegroGfx, type AllegroPoly } from "../src/allegro/types.js";
import { AllegroUnits } from "../src/allegro/units.js";

const units=new AllegroUnits(3,1000);

/** 两岛共享一个 BASE，第二个岛在属性链之后才回到所属表。 */
function read(changes:number[][]) {
  const data=Buffer.alloc(2048);
  function put(at:number,...values:number[]) {
    values.forEach((v,i)=>data.writeUInt32LE(v,at+4*i));
  }
  put(0,0x131504);
  put(256,0x150028,81);
  put(288,101,0,0,0,82);
  put(328,0xc002c,82,81,0,0,83);
  put(368,0x37,83,82,0,100,3,0,71,11,12);
  put(816,0x60028,11);
  put(816+48,91);
  put(896,0x60228,12);
  put(896+48,92);
  put(1200,0x26,91,11,82,0);
  put(1220,0x26,92,93,212,0);
  put(1240,0x26,93,12,82,0);
  [[0,0,120,0],[120,0,120,100],[120,100,0,100],[0,100,0,0]].forEach((v,i)=>
    put(980+40*i,21,101+i,i===3?81:102+i,81,0,0,...v));
  for (const change of changes) put(change[0]!,...change.slice(1));
  const pours:AllegroPoly[]=[11,12].map(sourceKey=>({sourceKey,netName:"N",layerIndex:0,pts:[],holes:[[]]}));
  linkBases16(data,256,{units,pours,copperCount:2,nets:[{key:71,name:"N"}]});
  return pours;
}

test("16.x 裁孔身份要求逐岛 0x26 回链与 TABLE 全组相等，编辑边界仍可由正向表恢复",()=>{
  assert.deepEqual(read([]).map(p=>p.sourceBaseKey),[81,81]);
  // 断链、错表、循环、回到另一岛、目标放在新版偏移、未列入数组的第三岛。
  for (const bad of [[[944,0]],[[1252,18]],[[1248,92]],[[1248,11]],[[1252,0,82]],
    [[1300,0x60028,13],[1348,94],[1380,0x26,94,13,82,0]]]) {
    const result=read(bad);
    assert.ok(result.every(p=>p.sourceOuter?.length===5 && p.sourceBaseKey===undefined));
    assert.ok(result.every(p=>p.holes.length===1));
  }
});

const pt=(xMm:number,yMm:number)=>({...emptyPt(),xMm,yMm});
const box=(l:number,b:number,r:number,t:number)=>[pt(l,b),pt(l,t),pt(r,t),pt(r,b)];
function film(x:number,y:number,negative=false,clockwise=false) {
  const frame:AllegroGfx={layerIndex:0,use:"etch",filled:true,filmMember16:true,
    pts:box(0,-8,20,8),holes:[box(1,-6,19,6)]};
  const disk:AllegroGfx={...frame,holes:[],pts:[{...pt(x+5,y),isArc:true,cxMm:x,cyMm:y,radiusMm:5,clockwise}]};
  const board={units,gfx:[frame,disk],pours:[],plotNegByLayer:[negative]} as unknown as AllegroBoard;
  resolveFilmFrames(board);
  return board.gfx.at(-1)!.pts;
}

test("正片实填圆只在原生框边分弧，保留内外断点、扫向与半径",()=>{
  for (const clockwise of [true,false]) {
    const ring=film(-3,0,false,clockwise);
    assert.deepEqual(ring.map(p=>[p.xMm,p.yMm]),clockwise ?
      [[0,4],[1,3],[1,-3],[0,-4]] : [[0,-4],[1,-3],[1,3],[0,4]]);
    assert.ok(ring.every(p=>p.isArc && p.radiusMm===5 && p.clockwise===clockwise));
  }
  // 只穿外壁、相切、只交延长线以及负片均保留单弧整周。
  for (const ring of [film(-4.5,0),film(-5,0),film(-3,20),film(-3,0,true)]) assert.equal(ring.length,1);
});
