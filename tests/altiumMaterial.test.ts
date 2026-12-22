import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { emptyAltiumBoard } from "../src/altium/types";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { projectToGerberFiles } from "../src/export/toGerbv";

// 构造两个部分交叠的成品岛。只改变网络和编辑框，保持实际轮廓不变。
function film(net: string, sameBase: boolean) {
  const src = emptyAltiumBoard();
  src.copperCount = 2;
  function square(x: number, y: number, w: number) {
    return [[x,y],[x+w,y],[x+w,y+w],[x,y+w]].map(([a,b]) => ({
      xMm: a!, yMm: b!, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
    }));
  }
  for (const [i,netName] of ["A",net].entries()) {
    const pts = square(1+i*2,1+i,4);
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
  assert.equal(saved.rows("copper_pour_geometry").filter(g=>g.geom_role==="ACTUAL").length,2);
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
