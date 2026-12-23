import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { emptyAltiumBoard } from "../src/altium/types";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { projectToGerberFiles } from "../src/export/toGerbv";

// 构造两个部分交叠的成品岛。只改变网络和编辑框，保持实际轮廓不变。
function film(net: string, sameBase: boolean, reversed = false, nested = false) {
  const src = emptyAltiumBoard();
  src.copperCount = 2;
  function square(x: number, y: number, w: number) {
    const points = [[x,y],[x+w,y],[x+w,y+w],[x,y+w]].map(([a,b]) => ({
      xMm: a!, yMm: b!, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
    }));
    return reversed ? points.reverse() : points;
  }
  for (const [i,netName] of (nested ? ["A",net,"A"] : ["A",net]).entries()) {
    const pts = i === 2 ? square(1.75,1.75,0.5) : square(1+i*2,1+i,4);
    const hole = square(1.5,1.5,1);
    src.polys.push({name: "P"+i, netName, altiumLayer: 1, pts: sameBase ? square(0,0,9) : pts,
      holes: [], islands: [{name: "", altiumLayer: 1, netName, polyIndex: i, kind: 0,
        boardCutout: false, keepout: false, pts, holes: i ? [] : [hole]}]});
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src,edit);
  const saved = new BoardEdit(edit.serialize());
  const project = {path:"",kind:"hqpcbx",rows:(name:string)=>saved.rows(name),
    tableNames:()=>[],stepBlob:()=>null};
  const before = saved.serialize();
  const copper = projectToGerberFiles(project,{vendor:"altium"}).files.find(f=>f.name==="CopperTop.GTL");
  assert.equal(saved.serialize(),before);
  assert.equal(saved.rows("copper_pour_geometry").filter(g=>g.geom_role==="ACTUAL").length,nested ? 3 : 2);
  return copper!.data.toString();
}

test("Gerber combines same-net finished material independently of the editor box", () => {
  const merged = film("A",false);
  assert.equal(film("A",true),merged);
  // 左下角孔未被另一岛覆盖，清除光圈必须保留。
  assert.match(merged,/%LPC\*%/);
  const other = film("B",true);
  assert.equal(film("B",false),other);
  assert.equal((other.match(/G36\*/g) ?? []).length,(merged.match(/G36\*/g) ?? []).length+1);
});

// 从最终 Gerber 读取各次曝光的有向面积，覆盖序列化和坐标变换。
function exposures(data: string) {
  let dark = true;
  const out: [boolean, number][] = [];
  for (const match of data.matchAll(/%LP([DC])\*%|G36\*([\s\S]*?)G37\*/g)) {
    if (match[1]) {
      dark = match[1] === "D";
      continue;
    }
    const pts = [...match[2]!.matchAll(/X(-?\d+)Y(-?\d+)D0[12]\*/g)]
      .map(m => ({x: Number(m[1]), y: Number(m[2])}));
    assert.ok(pts.length >= 3);
    const area = pts.reduce((sum, p, i) => {
      const q = pts[(i + 1) % pts.length]!;
      return sum + p.x * q.y - p.y * q.x;
    }, 0) / 2e12;
    out.push([dark, area]);
  }
  return out;
}

test("AD merged copper winds clockwise with counterclockwise holes and clockwise nested islands", () => {
  for (const reverse of [false, true]) {
    // 两个 4×4 岛重叠 2×3，孔和孔内独立实铜各保持一次曝光。
    assert.deepEqual(exposures(film("A",false,reverse,true)),
      [[true,-26], [false,1], [true,-0.25]]);
  }
});
