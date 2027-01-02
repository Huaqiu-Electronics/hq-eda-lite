import { pinGeometry } from "../src/board/pinGeometry";
import { commitAsciiPad, commitAsciiVia } from "../src/altium/asciiPrim";
import { parseVias } from "../src/altium/scan";
import { parseAltiumPads } from "../src/altium/primScan";
import { pushAltiumToBoard } from "../src/altium/write/push";
import type { AltiumPad } from "../src/altium/types";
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

test("Vias6 separates the open face override from the length-prefixed hole-edge field", () => {
  const read = (length: number, block: number, flags: number, mode = 1, edge = 1) => {
    const raw = Buffer.alloc(length + 5);
    raw[0] = 3;
    raw.writeUInt32LE(length, 1);
    const t = raw.subarray(5);
    t[1] = flags;
    t.writeInt32LE(220000, 21);
    t.writeInt32LE(100000, 25);
    t.writeInt32LE(20000, 54);
    t[66] = mode;
    if (length > 258) {
      t.writeUInt32LE(block, 254);
      t[258] = edge;
    }
    const dst = emptyAltiumBoard();
    parseVias(raw, [], dst.vias, [], 2);
    return dst.vias[0]!;
  };
  assert.equal(read(209, 0, 0x08).locked, true);
  assert.equal(read(209, 0, 0x0c).locked, false);
  // 老记录保留 CSEV=Rule。仅单面盖油时另一面由 CSE 指定。
  for (const flags of [0x20, 0x40]) {
    const via = read(209, 0, flags);
    assert.equal(via.solderFromRule, false);
    assert.equal(via.solderExpMm, 0.0508);
  }
  assert.equal(read(209, 0, 0).solderFromRule, true);
  assert.equal(read(209, 0, 0x60).solderFromRule, true);
  assert.equal(read(209, 0, 0, 2).solderFromRule, false);
  // 以块长为界，允许完整字段之后还有其它扩展。
  for (const block of [33, 41, 42, 45]) {
    assert.ok(read(258 + block, block, 0).solderFromHoleEdge);
    assert.ok(!read(257 + block, block, 0).solderFromHoleEdge);
  }
  assert.ok(read(321, 42, 0).solderFromHoleEdge);
  assert.ok(!read(308, 0x80000400, 0).solderFromHoleEdge);
  assert.ok(!read(321, 42, 0, 1, 2).solderFromHoleEdge);
});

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

test("odd slot diameter and span are halved in AU only on connected relief layers", () => {
  // Pads6 的 CCS 从字节 67 开始，孔径在主记录，独立 X 尺寸由扩展段给出。
  const raw = Buffer.alloc(97);
  raw[67] = 1;
  raw.writeUInt16LE(512,94);
  raw.writeUInt16LE(4,72);
  // 端圆半跨距和孔半径同时有半 AU 余数，两种输入应分别截去余数。
  for (const [at,value] of [[45,393701],[68,100000],[74,100000],[78,200000],[82,80000]] as const)
    raw.writeInt32LE(value,at);
  const ascii = asciiContact(new Map(Object.entries({...fields,CCW:"10mil",CPR:"20mil",
    HOLETYPE:"2",HOLEWIDTH:"118.1102mil",HOLESIZE:"39.3701mil"})))!;
  assert.deepEqual(binaryContact(raw,67,1181102),ascii);
  // 二进制缺扩展宽度时，不能从焊盘包围盒补出长轴。
  const legacy = binaryContact(raw,67)!;
  assert.equal(legacy.slot,undefined);
  // 旧调用只给出已量化的毫米值，必须维持原四瓣栈的整数尺寸。
  assert.deepEqual(planeOpenings(board(),legacy,"GND",1,1,1,3),
    [{layer:1,diameter:2524000,inner:2016000,gap:254000,span:2000000}]);
  // 同一孔栈跨两个内电层，只有掩码选中的 PLANE10 使用热隔离。
  // 未连接的 PLANE1 按成品孔径与 CPC 生成反焊盘，不能沿用热槽截半的中心。
  const rows = planeOpenings(board(),ascii,"GND",1,0,3,3);
  assert.deepEqual(rows,[
    {layer:1,diameter:2523998,inner:2015998,gap:254000,span:1999996},
    {layer:2,diameter:1406400,inner:0,gap:0,span:2000000,rect:false},
  ]);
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

test("APAD6 reads only the fixed shape and width, including narrow and long slots", () => {
  // 其余内层尺寸可能也含有连续的 00 02 字节，不能通过扫描解释为槽孔。
  for (const [shape, width, expected] of [[0,0,0],[2,100100,0.25425],[2,22000000,55.88],[1,0,0.254]] as const) {
    const body = Buffer.alloc(126), ext = Buffer.alloc(651);
    body[0] = 74;
    body.writeInt32LE(100000,45);
    for (const i of [21,25,29,33,37,41]) body.writeInt32LE(400000,i);
    ext[255] = 2;
    ext.writeInt32LE(200000,256);
    ext[262] = shape;
    ext.writeInt32LE(width,263);
    const payload = [Buffer.from([2])];
    for (const block of [Buffer.alloc(0),Buffer.alloc(0),Buffer.alloc(0),Buffer.alloc(0),body,ext]) {
      const len = Buffer.alloc(4);
      len.writeUInt32LE(block.length);
      payload.push(len,block);
    }
    const pads: AltiumPad[] = [];
    parseAltiumPads(Buffer.concat(payload),[],pads,null);
    assert.equal(pads.length,1);
    assert.equal(pads[0]!.slotLenMm,expected);
    assert.equal(pads[0]!.slotRect,shape===1);
  }
});

test("slotted plane contacts use formal contours and retain the drill axis after reload", () => {
  const src = board();
  src.copperCount = 4;
  // 相同 X/Y 包围盒下，直连、隔离、矩形反焊盘和长圆热槽都必须独立分栈。
  for (const [style,type,x,y] of [["Relief",2,0.85,0.65],["Relief",2,0.65,0.85],
      ["Direct",2,0.85,0.65],["NoConnect",2,0.85,0.65],["NoConnect",1,0.85,0.65]] as const) {
    const props = new Map(Object.entries({
      X: (100 * src.pads.length) + "mil", Y: "0mil", LAYER: "MULTILAYER", NET: "0",
      XSIZE: "70mil", YSIZE: "70mil", HOLESIZE: y+"mm", HOLEWIDTH: x+"mm",
      HOLETYPE: String(type), PLATED: "TRUE", CCS: style, CPL: "512", CPC: "8mil",
      CPR: "20mil", CAG: "10mil", CEN: "4", CCW: "10mil",
    }));
    assert.ok(commitAsciiPad(props, ["GND"], src.pads, {maxMidIdx: 0, hasBottom: false}));
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const cells = saved.rows("pad_geometry").filter(g=>g.layer_scope==="Inner_1" && ["3","4"].includes(g.pad_use_type));
  assert.equal(cells.length,5);
  const thermal = cells.filter(g=>g.pad_use_type==="4");
  assert.equal(thermal.length,2);
  const nodes = saved.rows("object_node");
  const stackFor = (id: string) => nodes.find(n=>n.id===nodes.find(n=>n.object_id===id)?.parent_node_id)!.object_id!;
  const calls: unknown[][] = [];
  const render = thermalRegions(saved as unknown as ProjectTables);
  const img = { addFlashThermalOval: (...args: unknown[])=>calls.push(args),
    addFlashObround: (...args: unknown[])=>calls.push(args), addFlashRect: (...args: unknown[])=>calls.push(args) };
  for (const g of cells) assert.equal(render(img as never,stackFor(g.id!),1,1e6,2e6,90,false,true),true);
  // 0.65 mm 为 255906 AU。外半径 427953 AU 落在 1087001 DBU，不能提前截成五位毫米。
  assert.deepEqual(calls,[[1,2,2.174002,2.374002,0.254,0.254,90,false],[1,2,2.174002,2.374002,0.254,0.254,180,false],
    [1,2,1.0564,1.2564,false],[1,2,1.0564,1.2564]]);
  // 负片上的旋转长圆使用单次闪光，端点为局部偏移，不能作为两次孔心定位。
  const oval = cells.find(g=>g.shape_class==="oval")!;
  const rotated = {addFlashHorizOval: (...args: unknown[])=>calls.push(args)};
  assert.ok(render(rotated as never,stackFor(oval.id!),1,1e6,2e6,45,false,true));
  const [x,y,d,x1,y1,x2,y2,options] = calls.at(-1)!;
  assert.deepEqual([x,y,d,options],[1,2,1.0564,{altiumOval:true}]);
  assert.equal(x1,-Number(x2));
  assert.equal(y1,-Number(y2));
  assert.equal(Math.round(Math.hypot(Number(x2), Number(y2))*1e6),100000);
  // 编辑某条弧的圆心一个 DBU 后，禁止继续使用旧宏。没有区域后端时明确返回失败。
  const rings = saved.rows("pad_geometry_contour").filter(c=>c.pad_geometry_id===thermal[0]!.id);
  const edges = saved.rows("pad_geometry_contour_segment");
  assert.deepEqual(rings.map(c=>edges.filter(e=>e.contour_id===c.id).length),[4,8,4,8]);
  const edge = edges.find(e=>e.contour_id===rings[1]!.id && e.segment_type==="2")!;
  edge.cx = String(Number(edge.cx || 0)+1);
  const changed = thermalRegions(saved as unknown as ProjectTables);
  assert.equal(changed(img as never,stackFor(thermal[0]!.id!),1,0,0,0,false,true),false);
});

test("ROUND pads one manufacturing grid apart retain separate apertures in either order", () => {
  // 同一 Y 尺寸。X 仅差一个 X45 单位，较短者必须保留长圆，栈身份不能被小数格式化合并。
  for (const widths of [["2mm","1.99999mm"],["1.99999mm","2mm"]]) {
    const src = emptyAltiumBoard();
    src.copperCount = 2;
    src.stack.copper = [1,32].map(altiumIndex=>({altiumIndex,name:String(altiumIndex),isPlane:false}));
    for (const width of widths) {
      const attrs = new Map(Object.entries({
        X: (100 * src.pads.length)+"mil", Y:"0mil", LAYER:"MULTILAYER", SHAPE:"ROUND",
        XSIZE:width, YSIZE:"2mm", HOLESIZE:"1mm", PLATED:"TRUE",
      }));
      assert.ok(commitAsciiPad(attrs,[],src.pads,{maxMidIdx:0,hasBottom:false}));
    }
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src,edit);
    const saved = new BoardEdit(edit.serialize());
    const top = saved.rows("pad_geometry").filter(g=>g.layer_scope==="Begin");
    assert.deepEqual(top.map(g=>[g.shape_class,+g.width_mm!,+g.height_mm!]).sort(),
      [["circle",2000000,2000000],["oval",1999990,2000000]]);
  }
});

test("slot rotation follows the stored drill axis even after a stack rename", () => {
  const src = board();
  src.copperCount = 4;
  const attrs = new Map(Object.entries({
    X:"2mm", Y:"5mm", LAYER:"MULTILAYER", NET:"0", XSIZE:"3mm", YSIZE:"3mm",
    HOLETYPE:"2", HOLEWIDTH:"2.4mm", HOLESIZE:"1.6mm", PLATED:"TRUE",
    ROTATION:"90", HOLEROTATION:"315", CCS:"NoConnect", CPC:"8mil", CPL:"0",
  }));
  assert.ok(commitAsciiPad(attrs, ["GND"], src.pads, {maxMidIdx:0,hasBottom:false}));
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const [pin] = saved.rows("component_pin");
  const stack = saved.rows("padstack_def").find(r => Number(r.hole_rotation_deg) === 315)!;
  assert.ok(pin && stack);
  // 改名不能改变正式开窗。修改局部角时应当只叠加一次引脚角。
  for (const [name,local,expected] of [["renamed",315,45],["renamed",225,315]] as const) {
    stack.definition_key = stack.padstack_name = name;
    stack.hole_rotation_deg = String(local);
    const projection = pinGeometry(saved, {formalPadsOnly:true}).projectPin(pin);
    assert.equal(projection.drillAngle, expected);
    const calls: number[][] = [];
    const image = {addFlashHorizOval: (...args: number[]) => calls.push(args)};
    const render = thermalRegions(saved as unknown as ProjectTables);
    assert.ok(render(image as never,stack.id!,1,projection.holeX,projection.holeY,
      projection.drillAngle,false,true));
    assert.equal(calls.length,1);
    const [, , d, x1, y1, x2, y2] = calls[0]!;
    assert.equal(d,2.0064);
    assert.equal(x1,-x2!);
    assert.equal(y1,-y2!);
    assert.ok(x2! > 0);
    assert.equal(Math.sign(y2!),expected === 45 ? 1 : -1);
  }
});

test("Vias6 reads a complete signed CSB only when CUSE is set", () => {
  const read = (enabled: number, value: number, length = 291) => {
    const raw = Buffer.alloc(296);
    raw[0] = 3;
    raw.writeUInt32LE(length, 1);
    const t = raw.subarray(5);
    t[1] = 0x20;
    t.writeInt32LE(275591, 21);
    t.writeInt32LE(118110, 25);
    t[29] = 1;
    t[30] = 32;
    t[66] = 1;
    t[241] = enabled;
    t.writeInt32LE(value, 242);
    t.writeUInt32LE(33, 254);
    t[258] = 1;
    const src = emptyAltiumBoard();
    parseVias(raw.subarray(0, length + 5), [], src.vias, [], 2);
    return src.vias[0]!;
  };
  // 单面盖油和缓存的手动孔边标志都不应改变 CSEV=Rule。
  const via = read(1, 59055);
  assert.equal(via.solderFromRule, true);
  assert.ok(Math.abs(via.solderExpBotMm! - 0.15) < 1e-5);
  assert.equal(read(1, 0).solderExpBotMm, 0);
  assert.equal(read(1, -10000).solderExpBotMm, -0.0254);
  assert.equal(read(0, 59055).solderExpBotMm, undefined);
  assert.equal(read(1, 59055, 245).solderExpBotMm, undefined);
});

test("separate bottom mask openings survive padstack reuse and project reload", () => {
  const src = emptyAltiumBoard();
  for (const [i, CSB] of ["0mil", "2mil", "-20mil", "2mil"].entries()) {
    commitAsciiVia(new Map(Object.entries({
      X: String(i * 100) + "mil", Y: "50mil", DIAMETER: "40mil", HOLESIZE: "20mil",
      CSEV: "2", CSE: "4mil", CUSE: "TRUE", CSB, TENTINGTOP: "TRUE",
      TENTINGBOTTOM: i === 3 ? "TRUE" : "FALSE",
    })), [], src.vias);
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const cells = saved.rows("pad_geometry");
  assert.equal(cells.filter(r => r.layer_scope === "Solder_Top").length, 0);
  // 内缩到零与显式盖油均不产生开窗，前两个同孔径的过孔应分别保存。
  assert.deepEqual(cells.filter(r => r.layer_scope === "Solder_Bottom")
    .map(r => Number(r.diameter_mm)).sort((a,b) => a-b), [1016000, 1117600]);
});

test("via PADMODE uses logical slots before writing the physical stack", () => {
  const diameters = (mode: string, mid: string, layers = [1, 5, 2, 4, 3, 32]) => {
    const src = emptyAltiumBoard();
    src.copperCount = layers.length;
    src.stack.copper = layers.map(altiumIndex => ({ altiumIndex,
      isPlane: altiumIndex >= 39 } as AltiumStackCu));
    const props = new Map(Object.entries({
      X: "50mil", Y: "20mil", STARTLAYER: "TOP", ENDLAYER: "BOTTOM",
      DIAMETER: "30mil", HOLESIZE: "10mil", TOPLAYERSIZE: "32mil",
      PADMODE: mode, MIDLAYER1SIZE: mid, BOTTOMLAYERSIZE: "34mil",
    }));
    if (mode === "2") props.set("MIDLAYER4SIZE", "16mil");
    commitAsciiVia(props, [], src.vias);
    const edit = new BoardEdit(buildEmptyHqpcbx(layers.length));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    return saved.rows("pad_geometry").filter(g => g.pad_use_type === "1")
      .map(g => Number(g.diameter_mm) / 25400);
  };
  // 简单模式不读缓存。三段式的显式零只保留孔径，所有内信号层共用一个槽。
  assert.deepEqual(diameters("0", "0mil"), [30,30,30,30,30,30]);
  assert.deepEqual(diameters("1", "0mil"), [32,10,10,10,10,34]);
  assert.deepEqual(diameters("1", "18mil"), [32,18,18,18,18,34]);
  // 独立模式的缺省槽继承 DIAMETER。交换层序与插入电源层不能移动源槽。
  assert.deepEqual(diameters("2", "0mil"), [32,16,10,30,30,34]);
  assert.deepEqual(diameters("1", "18mil", [1,39,5,32]), [32,30,18,34]);
});

test("outer via mask follows the physical land, with independent bottom and hole offsets", () => {
  for (const hole of [false, true]) {
    const src = emptyAltiumBoard();
    const props = new Map(Object.entries({
      X: "30mil", Y: "40mil", STARTLAYER: "TOP", ENDLAYER: "BOTTOM",
      DIAMETER: "40mil", PADMODE: "1", TOPLAYERSIZE: "31mil", BOTTOMLAYERSIZE: "33mil",
      HOLESIZE: "12mil", CSEV: "2", CSE: "1mil", CUSE: "TRUE", CSB: "2mil",
      SOLDERMASKEXPANSIONFROMHOLEEDGE: String(hole),
    }));
    commitAsciiVia(props, [], src.vias);
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    // 孔边模式取钻孔直径。铜边模式用两面独立槽径，均保留底面 CSB。
    const mask = saved.rows("pad_geometry").filter(r => r.pad_use_type === "2");
    assert.deepEqual(mask.map(r => Number(r.diameter_mm) / 25400), hole ? [14, 16] : [33, 37]);
  }
});

test("REMOVEDPADS removes the land but keeps the drill, plane and explicit mask expansion", () => {
  const src = emptyAltiumBoard();
  src.copperCount = 5;
  src.stack.copper = [1, 5, 39, 2, 32].map(altiumIndex =>
    ({ altiumIndex, isPlane: altiumIndex === 39 } as AltiumStackCu));
  const props = new Map(Object.entries({
    X: "10mil", Y: "20mil", STARTLAYER: "TOP", ENDLAYER: "BOTTOM",
    DIAMETER: "30mil", HOLESIZE: "10mil", CSEV: "2", CSE: "1mil",
    REMOVEDPADS: "SerializeLayerHash.Version=2,ClassName=CustomLayerHash,16777217=1,16777221=1,16842751=1,16842753=1,",
  }));
  commitAsciiVia(props, [], src.vias);
  const edit = new BoardEdit(buildEmptyHqpcbx(5));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const g = saved.rows("pad_geometry");
  // 删除 Top、Mid4 和 Bottom。负片层和重新排序的 Mid1 仍在。
  assert.deepEqual(g.filter(x => x.pad_use_type === "1").map(x => Number(x.layer_id)), [2, 3]);
  // 两面没有铜环，仍各保留两倍单边外扩的开窗，不能套用未去盘的公称直径。
  assert.deepEqual(g.filter(x => x.pad_use_type === "2").map(x => Number(x.diameter_mm)), [50800, 50800]);
  assert.equal(saved.rows("drill_geometry").length, 1);
  assert.equal(saved.rows("padstack_def").some(x => x.padstack_name.includes("_um")), false);
});

test("coincident through pad and via retain both source stacks after reload", () => {
  const src = emptyAltiumBoard();
  const shared = { X:"20mil", Y:"50mil", HOLESIZE:"10mil", LAYER:"MULTILAYER" };
  assert.ok(commitAsciiPad(new Map(Object.entries({ ...shared, NAME:"P", SHAPE:"ROUND",
    XSIZE:"25mil", YSIZE:"25mil", PLATED:"TRUE" })), [], src.pads, { maxMidIdx:0, hasBottom:false }));
  assert.ok(commitAsciiVia(new Map(Object.entries({ ...shared, DIAMETER:"30mil" })), [], src.vias));
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  // 两个独立对象的铜径相差 5 mil，不能以相同的孔径和位置抹去其中一个。
  assert.equal(saved.rows("via").length, 1);
  const stack = saved.rows("via")[0]!.padstackdef_id;
  const nodes = saved.rows("object_node");
  const stackFor = (id: string) => nodes.find(n => n.id === nodes.find(n => n.object_id === id)?.parent_node_id)?.object_id;
  assert.ok(saved.rows("pad_geometry").some(r => stackFor(r.id!) === stack && +r.diameter_mm === 762000));
  assert.ok(saved.rows("pad_geometry").some(r => stackFor(r.id!) !== stack &&
    (+r.diameter_mm === 635000 || +r.width_mm === 635000)));
});

test("single-side tenting never reopens an aperture closed by manual expansion", () => {
  const src = board();
  src.rules.push({name:"mask", kind:"SOLDERMASKEXPANSION", style:"", scope1:"All", scope2:"All",
    priority:1, enabled:true, scopeAll:true, gapMm:0.1, widthMm:0, minWidthMm:0, maxWidthMm:0, drillMm:0});
  for (const tentTop of [false, true]) {
    for (const solderExpMm of [-1, -0.25, 0]) {
      src.vias.push({xMm: 1 + src.vias.length, yMm: 2, drillMm: 0.2, sizeMm: 0.5, netName:"",
        tentTop, tentBot:!tentTop, solderExpMm, solderFromRule:false});
    }
  }
  // 顶面关闭时仍应接受独立底面指定的有效开窗。
  src.vias.push({xMm:8, yMm:2, drillMm:0.2, sizeMm:0.5, netName:"",
    tentTop:true, tentBot:false, solderExpMm:-1, solderExpBotMm:0.05, solderFromRule:false});
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  writeVias({src, edit, board:edit, copper:4, nets:buildNetMaps(src), stats:emptyStats(),
    compNodeByIndex:new Map(), compIdByIndex:new Map(), fontIdByKey:new Map()}, src);
  const saved = new BoardEdit(edit.serialize());
  const widths = (layer: string) => saved.rows("pad_geometry").filter(r => r.layer_scope === layer)
    .map(r => Number(r.width_mm)).sort((a,b) => a-b);
  assert.deepEqual(widths("Solder_Top"), [500000]);
  assert.deepEqual(widths("Solder_Bottom"), [500000,600000]);
});

test("a land on a negative physical layer supplies its own local aperture without clearance", () => {
  const src = board();
  src.copperCount = 4;
  for (const [i, layer] of ["PLANE1", "PLANE10", "TOP"].entries()) {
    const row = new Map(Object.entries({LAYER:layer, NAME:String(i), X:i * 200 + "mil", Y:"0mil",
      SHAPE:"RECTANGLE", XSIZE:"120mil", YSIZE:"80mil", HOLESIZE:"0mil", CPC:"20mil", ROTATION:"90"}));
    assert.ok(commitAsciiPad(row, [], src.pads, {maxMidIdx:0, hasBottom:false}));
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  // 层序与 PLANE 编号相反，普通信号层不产生反焊盘。
  const windows = saved.rows("pad_geometry").filter(r => Number(r.pad_use_type) === 3);
  assert.deepEqual(windows.map(r => r.layer_scope).sort(), ["Inner_1","Inner_2"]);
  for (const row of windows) {
    assert.equal(row.shape_class, "rect");
    assert.deepEqual([Number(row.width_mm), Number(row.height_mm)], [3048000,2032000]);
  }
});

test("via masks require a complete positive predicate and honor All priority", () => {
  const src = board();
  const add = (scope1: string, gapMm: number) => src.rules.push({
    kind:"SOLDERMASKEXPANSION", name:"mask", style:"", scope1, scope2:"All", priority:src.rules.length + 1,
    enabled:true, scopeAll:scope1 === "All", gapMm, widthMm:0, minWidthMm:0, maxWidthMm:0, drillMm:0,
  });
  add("not IsVia", 1);
  add("IsVia And Unknown()", 2);
  add("IsVia AND InNet('A''B')", 0.1);
  add("IsVia And Not(Locked)", -1);
  add("All", 0);
  add("IsVia", 3);
  // 同一公称盘径，未锁定者关闭，锁定者使用全板规则，指定网络独立外扩。
  for (const [i, locked] of ["FALSE", "TRUE", "FALSE"].entries()) {
    assert.ok(commitAsciiVia(new Map(Object.entries({X:i+"mm", Y:"1mm", LOCKED:locked,
      DIAMETER:"0.5mm", HOLESIZE:"0.2mm", CSEV:"1", CSE:"0mil"})), [], src.vias));
    assert.equal(src.vias[i]!.locked, i === 1);
  }
  src.vias[2]!.netName = "A'B";
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  writeVias({src, edit, board:edit, copper:4, nets:buildNetMaps(src), stats:emptyStats(),
    compNodeByIndex:new Map(), compIdByIndex:new Map(), fontIdByKey:new Map()}, src);
  const saved = new BoardEdit(edit.serialize());
  for (const layer of ["Solder_Top", "Solder_Bottom"]) {
    const widths = saved.rows("pad_geometry").filter(r => r.layer_scope === layer).map(r => Number(r.width_mm));
    assert.deepEqual(widths.sort((a,b) => a-b), [500000,700000]);
  }
});

test("Altium rotates unequal octagon axes CCW before plotting and preserves clear polarity", () => {
  for (const vendor of ["altium", "kicad"]) {
    const render = createGerbvPadFlash({exportProfile:{vendor},fromKicad:vendor==="kicad"} as never,0,0,()=>{});
    let flashed = false;
    const img = {addFlashFreePoly: (x:number, y:number, pts:{x:number;y:number}[], angle:number, clear:boolean) => {
      assert.deepEqual([x,y,clear],[2,3,true]);
      // 局部首点为 (-1.5, -1)。旋转方向由两轴的投影共同验证。
      const first = pts[0]!;
      if (vendor === "altium") {
        assert.equal(angle,0);
        assert.ok(Math.abs(first.x + 0.25*Math.SQRT2) < 1e-12);
        assert.ok(Math.abs(first.y + 1.25*Math.SQRT2) < 1e-12);
      } else {
        assert.equal(angle,315);
        assert.deepEqual(first,{x:-1.5,y:-1});
      }
      flashed = true;
    }};
    render(img as never,{w:4000000,h:2000000,x:2000000,y:3000000,angle:45,shape:"octagon",
      layer:"1"} as never,true,undefined,false);
    assert.ok(flashed);
  }
});
