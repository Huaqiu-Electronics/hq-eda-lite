import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { emptyAltiumBoard, type AltiumStackCu } from "../src/altium/types";
import { asciiContact, binaryContact, planeOpenings } from "../src/altium/planeContact";
import { buildNetMaps, emptyStats } from "../src/altium/write/context";
import { writeVias } from "../src/altium/write/vias";
import { thermalRegions } from "../src/export/gerbvThermal";
import { createGerbvPadFlash } from "../src/export/gerbvPadFlash";
import type { ProjectTables } from "../orm";

const fields = { CCS: "Relief", CPL: "512", CCW: "5mil", CAG: "10mil",
  CEN: "4", CPC: "8mil", CPR: "5mil" };
const contact = asciiContact(new Map(Object.entries(fields)))!;

function board() {
  const src = emptyAltiumBoard();
  // PLANE10 前置于 PLANE1，层位和物理序不同。高字节不能被截断。
  src.stack.copper = [1,48,39,32].map(altiumIndex =>
    ({altiumIndex, isPlane: altiumIndex >= 39} as AltiumStackCu));
  return src;
}

test("Pads6, Vias6 and ASCII preserve explicit plane slots and finished dimensions", () => {
  for (const at of [31,67] as const) {
    const b = Buffer.alloc(at + 30);
    b[at] = 1;
    b.writeUInt16LE(512, at + 27);
    b.writeUInt16LE(4, at + 5);
    for (const [offset, mil] of [[1,5],[7,10],[11,5],[15,8]] as const) b.writeInt32LE(mil*10000, at+offset);
    assert.deepEqual(binaryContact(b,at),contact);
    assert.equal(binaryContact(b.subarray(0,at+28),at),undefined);
  }
  const src = board();
  assert.deepEqual(planeOpenings(src,contact,"GND",0.2,1,1),
    [{layer:1,diameter:962000,inner:454000,gap:127000}]);
  const missing = asciiContact(new Map(Object.entries({...fields,CPL:""})));
  assert.deepEqual(planeOpenings(src,missing,"GND",0.2,0,3),[]);
  assert.deepEqual(planeOpenings(src,{...contact, entries:2},"GND",0.2,0,3),[]);
  assert.deepEqual(planeOpenings(src,{...contact, slots:0},"GND",0.2,0,3).map(r=>r.diameter),[606400,606400]);
});

test("same drill, different plane geometry survives serialization without source attributes", () => {
  const src = board();
  for (const [netName, style, slots] of [["", "direct", 512], ["GND", "direct", 512],
    ["GND", "direct", 0], ["GND","relief",512], ["GND","relief",512]] as const) {
    src.vias.push({ xMm: 1 + src.vias.length, yMm: 1, drillMm: 0.2, sizeMm: 0.5,
      netName, planeContact: {...contact,style,slots}, startAltiumLayer: 1, endAltiumLayer: 32,
      tentTop: false, tentBot: false, solderExpMm: 0, solderFromRule: false });
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  writeVias({src, edit, board: edit, copper: 4, nets: buildNetMaps(src), stats: emptyStats(),
    compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map()}, src);
  const saved = new BoardEdit(edit.serialize());
  const vias = saved.rows("via");
  assert.ok(vias.every(v=>!v.custom_attr_raw));
  const ids = vias.map(v=>v.padstackdef_id);
  assert.equal(new Set(ids).size,3);
  assert.equal(ids[0],ids[2]);
  assert.equal(ids[3],ids[4]);
  assert.equal(saved.rows("pad_geometry_contour").length,4);
  assert.equal(saved.rows("pad_geometry_contour_segment").length,16);
  const render = thermalRegions(saved as unknown as ProjectTables);
  const calls: unknown[][] = [];
  const img = { addFlashCircle: (...args: unknown[])=>calls.push(args),
    addFlashThermal: (...args: unknown[])=>calls.push(args) } as unknown as Parameters<typeof render>[0];
  for (const id of ids.slice(0,4)) assert.ok(render(img,id!,1,1000000,2000000,0,false,true));
  assert.deepEqual(calls,[[1,2,0.6064,false],[1,2,0.6064,false],[1,2,0.962,0.454,0.127,45,false]]);
});

test("octagonal apertures cut equal distances on both axes before rotation", () => {
  const render = createGerbvPadFlash({ exportProfile: {vendor:"altium"} } as never,0,0,()=>{});
  for (const [w,h] of [[3000000,2500000],[2500000,3000000],[2500000,2500000]] as const) {
    let result: {x:number;y:number}[] = [];
    const img = {addFlashFreePoly: (_x:number,_y:number,pts:typeof result)=>{result=pts;}};
    render(img as never,{w,h,x:0,y:0,shape:"octagon",angle:90,layer:"1"} as never,false,undefined,false);
    assert.equal(result.length,8);
    for (let i=1;i<8;i+=2) {
      const a = result[i]!, b = result[(i+1)%8]!;
      assert.equal(Math.abs(a.x-b.x),0.625);
      assert.equal(Math.abs(a.y-b.y),0.625);
    }
  }
});
