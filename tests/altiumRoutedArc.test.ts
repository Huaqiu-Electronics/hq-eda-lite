import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { emptyAltiumBoard, type AltiumArc, type AltiumPad } from "../src/altium/types";
import { buildNetMaps, emptyStats } from "../src/altium/write/context";
import { writeGraphics } from "../src/altium/write/graphics";
import { commitAsciiRegion, resolveAsciiRegionCompFromPads } from "../src/altium/asciiRegion";
import { altiumTraceArc } from "../src/export/gerbvTraces";

// 走线、图形、附属铜通过序列化后的正式表区分，网络身份不依赖区域位置。
test("network copper arcs keep their physical layer and a full turn is one two-segment path", () => {
  const src = emptyAltiumBoard();
  const arc: AltiumArc = {
    altiumLayer: 32, startDeg: 330, endDeg: 30, cxMm: 2, cyMm: 3, radiusMm: 1,
    widthMm: 0.025, netName: "N", fullCircle: false, keepout: false,
  };
  // 相同几何分别作为导线、无网图形、丝印和禁布，不允许凭相交关系合并。
  src.arcs.push(arc, { ...arc, fullCircle: true, startDeg: 0, endDeg: 360 },
    { ...arc, netName: "" }, { ...arc, altiumLayer: 33 }, { ...arc, keepout: true });
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  writeGraphics({ src, edit, board: edit, copper: 4, nets: buildNetMaps(src), stats: emptyStats(),
    compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map() }, src);
  const saved = new BoardEdit(edit.serialize());
  const paths = saved.rows("trace_path"), arcs = saved.rows("trace_segment");
  assert.deepEqual(paths.map(p => [p.layer_id, p.net_id, p.segment_count]), [["3","1","1"],["3","1","2"]]);
  // 无网铜弧、顶丝印和带网的禁布弧各自保留。禁布弧只进约束层，不增加走线路径。
  assert.deepEqual(saved.rows("graphic_path").map(p => +p.layer_id), [3, 1004, 5000]);
  for (const r of [...arcs, ...paths, ...saved.rows("graphic_path")]) assert.ok(!r.raw_geom_json);
  assert.deepEqual(arcs.map(s => [+s.seq_no,+s.cx_mm,+s.cy_mm]), [
    [0,3000000,3000000],[0,2000000,4000000],[1,2000000,2000000],
  ]);
  assert.equal(arcs[1]!.x2_mm, arcs[2]!.x1_mm);
  assert.equal(arcs[2]!.x2_mm, arcs[1]!.x1_mm);
  assert.ok(arcs.every(r => +r.radius_mm === 1000000 && +r.width_mm === 25000));
  const nodes = new Map(saved.rows("object_node").map(n => [n.object_id,n]));
  for (const [i,seg] of arcs.entries()) {
    assert.equal(nodes.get(seg.id)?.parent_node_id, nodes.get(paths[i ? 1 : 0]!.id)?.id);
  }
});

test("signed midpoint and radius distinguish minor, major and DBU-flat arcs", () => {
  // 120° 弧的中点到两个端点的距离恰好等于半径，依然不能把它当作圆心。
  const arc = {st: 2, x1: -Math.sqrt(3), y1: 1, x2: Math.sqrt(3), y2: 1,
    cx: 0, cy: 0, rad: 2, cw: false};
  assert.equal(altiumTraceArc(arc).cy, 2);
  assert.equal(altiumTraceArc({...arc, cy: -2}).cy, 0);
  assert.equal(altiumTraceArc({...arc, cy: 2, cw: true}).cy, 0);
  // 短弧中点和端点取整后同在一条直线上，半径与扫向仍足以还原有向法线。
  assert.equal(altiumTraceArc({...arc, x1: 0, x2: 100, cx: 50, cy: 1, rad: 100000}).cy, 100001);
});

test("one-based pad references transfer component and net independently", () => {
  const src = emptyAltiumBoard();
  const pads = [{compIndex:0, netName:"A"},{compIndex:2, netName:"B"}] as AltiumPad[];
  for (const idx of ["1","2","0","3","1"]) {
    const props = new Map([["LAYER","TOP"],["KIND","0"],["PADINDEX",idx],["ISSHAPEBASED","TRUE"],
      ["MAINCONTOURVERTEXCOUNT","3"],["VX0","0mil"],["VY0","0mil"],["VX1","10mil"],
      ["VY1","0mil"],["VX2","0mil"],["VY2","10mil"]]);
    if (src.regions.length === 4) {
      props.set("COMPONENT","4");
      props.set("NET","0");
    }
    assert.ok(commitAsciiRegion(props, ["explicit"], src.regions, {maxMidIdx:0,hasBottom:false}, pads.slice(0,1)));
  }
  resolveAsciiRegionCompFromPads(src.regions,pads);
  assert.deepEqual(src.regions.map(r => [r.compIndex,r.netName]),
    [[0,"A"],[2,"B"],[-1,""],[-1,""],[4,"explicit"]]);
});
