import { commitAsciiFill } from "../src/altium/asciiPrim";
import { indexFixedCopper } from "../src/export/midLayerAreas";
import { bindInnerContours } from "../src/altium/innerPad";
import { MidLayerCopper } from "../src/export/midLayerCopper";
import assert from "node:assert/strict";
import test from "node:test";
import { emptyAltiumBoard, type AltiumBoard } from "../src/altium/types";
import { emptyText } from "../src/altium/asciiText";
import { parseAsciiProps } from "../src/altium/asciiPrim";
import { bindPolygonNets, expandMultiGraphics, polygonOwner } from "../src/altium/multiLayer";
import { excludedPlanes, importStackRegions } from "../src/altium/stackRegions";
import { expandAltiumSpecialText } from "../src/altium/textUtil";
import { appendCenterDimension, appendCopperDimension } from "../src/altium/copperDimension";
import { diameterPair } from "../src/export/gerbvTraces";
import type { AltiumCfb } from "../src/altium/cfb";

function board() {
  const b = emptyAltiumBoard();
  b.copperCount = 4;
  // 物理第二层是负片，第三层的逻辑索引不连续。
  b.stack.copper = [1,39,6,32].map(altiumIndex => ({
    altiumIndex, isPlane: altiumIndex === 39, netName: "GND",
  })) as AltiumBoard["stack"]["copper"];
  return b;
}

test("only explicit same-layer owners can supply an absent hatch net", () => {
  const b = board();
  const props = new Map([["POLYGON","0"]]);
  assert.equal(polygonOwner(props), 0);
  for (const value of ["","-1","0x1","0z","65535","65536"]) {
    assert.equal(polygonOwner(new Map([["POLYGON",value]])), undefined);
  }
  assert.equal(polygonOwner(props.set("NET","0")), undefined);
  b.polys = [{ altiumLayer: 6, netName: "GND", pts: [{},{},{}] },
    { altiumLayer: 6, netName: "shelved", pts: [] }] as AltiumBoard["polys"];
  b.segs = [0,1,2,3].map(layerIndex => ({layerIndex,polyIndex:0,netName:""})) as AltiumBoard["segs"];
  const arc = {altiumLayer:6,netName:"",polyIndex:0,keepout:false};
  b.arcs = [arc,{...arc,polyIndex:1},{...arc,keepout:true},{...arc,netName:"VCC"}] as AltiumBoard["arcs"];
  bindPolygonNets(b);
  assert.deepEqual(b.segs.map(s => s.netName),["","","GND",""]);
  assert.deepEqual(b.arcs.map(s => s.netName),["GND","","","VCC"]);
  assert.equal(b.polys.length,2);
});

test("two opposite semicircles require exact DBU identities", () => {
  const a = {st:2,rad:5,cw:false,x1:7,y1:6,x2:1,y2:-2,cx:0,cy:5};
  const b = {...a,x1:1,y1:-2,x2:7,y2:6,cx:8,cy:-1};
  assert.deepEqual(diameterPair(a,b),{...a,x2:7,y2:6,cx:4,cy:2});
  for (const change of [{rad:4},{cw:true},{cx:7},{cy:0},{x1:2},{y2:7}]) {
    assert.equal(diameterPair(a,{...b,...change}),undefined);
  }
});

test("未解析的 AD 字段沿用原文空白，不把字段分隔符改成强制换行", () => {
  const label = emptyText();
  for (const source of [".title  .revision", ".title\n.revision", " .title   .rev ", ".title\t.rev"]) {
    label.text = source;
    expandAltiumSpecialText(label, null, "Top Overlay");
    assert.equal(label.text, source);
  }
});

test("layer references are complete words and inserted layer names stay literal", () => {
  const t = emptyText();
  t.text = "Layer: .Layer_name  .LAYER_NAME .layer_name2";
  expandAltiumSpecialText(t,null,"S$1");
  assert.equal(t.text,"Layer: S$1  S$1 .layer_name2");
});

test("multi-layer material keeps voids, excludes planes, outlines and pad-owned regions", () => {
  const b = board();
  const r = {altiumLayer:74,kind:0,polyIndex:-1,holes:[[]],pts:[],netName:"A"};
  b.regions = [r,{...r,boardCutout:true},{...r,padIndex:0},{...r,kind:1},{...r,keepout:true}] as AltiumBoard["regions"];
  b.texts = [{...emptyText(),altiumLayer:74}];
  b.fills = [{altiumLayer:74,keepout:false},{altiumLayer:74,keepout:true}] as AltiumBoard["fills"];
  expandMultiGraphics(b);
  assert.deepEqual(b.regions.map(r=>r.altiumLayer),[1,6,32,74,74,74,74]);
  assert.deepEqual(b.texts.map(r=>r.altiumLayer),[1,6,32]);
  assert.deepEqual(b.fills.map(r=>r.altiumLayer),[1,6,32,74]);
  assert.ok(b.regions.slice(0,3).every(r=>r.holes.length===1 && r.netName==="A"));
});

// 构造带一个孔的普通 BoardRegion。外环和内环的计数均在载荷中。
const id = "{10100000-0000-0000-0000-000000000001}";
function boardRegion() {
  const props = Buffer.from("OBJECTKIND=BoardRegion|LAYERSTACKID="+id+"|KIND=0|ISBOARDCUTOUT=TRUE\0");
  const data = Buffer.alloc(27+props.length+2*(4+3*16));
  data[0]=11;
  data.writeUInt32LE(data.length-5,1);
  data.fill(255,8,14);
  data.writeUInt16LE(1,19);
  data.writeUInt32LE(props.length,23);
  props.copy(data,27);
  let pos=27+props.length;
  for(const points of [[0,0,0,10000,10000,0],[1000,1000,2000,1000,1000,2000]]){
    data.writeUInt32LE(3,pos); pos+=4;
    for(const x of points){data.writeDoubleLE(x,pos);pos+=8;}
  }
  return data;
}

test("explicit stack exclusions alone produce per-plane clearances", () => {
  const b=board(), key="V9_STACK_LAYER5_"+id+"CONTEXT";
  const props=parseAsciiProps("V9_SUBSTACK1_ID="+id+"|V9_STACK_LAYER5_LAYERID=16842753|"+key+"=1");
  const data=boardRegion();
  const cfb=(bytes:Buffer)=>({stream:()=>bytes}) as unknown as AltiumCfb;
  assert.deepEqual(excludedPlanes(b,props).get(id),[39]);
  importStackRegions(b,props,cfb(data.subarray(0,-1)));
  importStackRegions(b,props,[new Map([["LAYERSTACKID",id]])]);
  assert.equal(b.regions.length,0);
  importStackRegions(b,props,cfb(data));
  assert.deepEqual(b.regions.map(r=>[r.altiumLayer,r.boardCutout,r.keepout,r.holes.length]),[[39,false,false,1]]);
  for(const value of ["0","2",""]) assert.equal(excludedPlanes(b,props.set(key,value)).size,0);
});

test("linear dimensions commit both witness lines, both arrows and one label atomically", () => {
  const b=board();
  // 两参考点按相反方向给出，图形应按局部轴排序。坐标和字号用毫米表示。
  const row = new Map(Object.entries({
    DIMENSIONKIND:"1",DIMENSIONLAYER:"TOP",REFERENCES_COUNT:"2",TEXT1MIRROR:"FALSE",
    TEXTPOSITION:"Auto",ARROWPOSITION:"Inside",TEXTFORMAT:"10mil",TEXTDIMENSIONUNIT:"Millimeters",
    TEXTPRECISION:"2",TEXT1ANGLE:"0",ANGLE:"180",FONT:"DEFAULT",TEXT1X:"4mm",TEXT1Y:"-1mm",
    TEXTGAP:"0.1mm",TEXTLINEWIDTH:"0.1mm",TEXTHEIGHT:"1mm",Y1:"-1mm",ARROWSIZE:"0.6mm",
    ARROWLINEWIDTH:"0.2mm",EXTENSIONOFFSET:"0.3mm",EXTENSIONLINEWIDTH:"0.1mm",EXTENSIONPICKGAP:"0.1mm",
    REFERENCE0POINTX:"10mm",REFERENCE0POINTY:"2mm",REFERENCE0OBJECTSTRING:"NoObject",
    REFERENCE1POINTX:"0mm",REFERENCE1POINTY:"0mm",REFERENCE1OBJECTSTRING:"NoObject",
  }));
  // 缺少焊盘索引、未支持的手工外箭头和丢失文字定位时都不能写入。
  assert.equal(appendCopperDimension(b,new Map(row).set("REFERENCE0OBJECTSTRING","Pad")),false);
  assert.equal(appendCopperDimension(b,new Map(row).set("ARROWPOSITION","Outside")),false);
  assert.equal(appendCopperDimension(b,new Map(row).set("TEXT1X","")),false);
  assert.equal(b.lines.length,0);
  assert.equal(appendCopperDimension(b,row),true);
  assert.equal(b.lines.length,8);
  // 引线超过尺寸轴 0.3 mm，文字断点还需计入笔宽和空隙。
  assert.equal(b.lines[0]?.y2Mm,-1.3);
  assert.equal(b.lines[1]?.x2Mm,3.8);
  assert.equal(b.texts[0]?.text,"10.00mm");
  // 构造不同字号的旧式四格锚点与正常三格锚点，分别检查两个方向和尺寸线缺口。
  for (const vertical of [false,true]) {
    for (const cells of [3,4]) {
      const sheet = board(), step = 0.2;
      const props = new Map(row).set("TEXTHEIGHT","1.200388mm");
      const normal = 0.1 + cells * step;
      if (vertical) {
        props.set("TEXT1ANGLE","90").set("ANGLE","90").set("X1","-1mm");
        props.set("TEXT1X",(-1+normal)+"mm").set("TEXT1Y","4mm");
        props.set("REFERENCE0POINTY","10mm").set("REFERENCE1POINTY","0mm");
      } else props.set("TEXT1Y",(-1-normal)+"mm");
      assert.ok(appendCopperDimension(sheet,props));
      const base = cells===4 ? 4.1 : 4;
      const label = sheet.texts[0]!, left = sheet.lines[1]!, right = sheet.lines[5]!;
      assert.ok(Math.abs((vertical ? label.yMm : label.xMm) - base) < 1e-9);
      assert.ok(Math.abs((vertical ? label.xMm : label.yMm) - (vertical ? -0.3 : -1.7)) < 1e-9);
      assert.ok(Math.abs((vertical ? left.y2Mm : left.x2Mm) - (base-0.2)) < 1e-9);
      assert.ok(Math.abs((vertical ? right.y2Mm : right.x2Mm) - (10-base-0.2)) < 1e-9);
    }
  }
  // 短尺寸必须有明确的箭杆长度，未读取完整时不能只生成一半标注。
  const short = new Map(row).set("REFERENCE0POINTX","1mm").set("TEXT1X","-0.5mm");
  const compact = board();
  assert.equal(appendCopperDimension(compact,short), false);
  assert.equal(compact.lines.length, 0);
  assert.ok(appendCopperDimension(compact,short.set("ARROWLENGTH","2mm")));
  // 每侧的顺序为引线、箭杆和两翼。箭杆向外，箭头仍在参考点。
  assert.deepEqual(compact.lines.map(l => l.x2Mm), [0,-2,-0.6,-0.6,1,3,1.6,1.6]);
  assert.equal(compact.texts[0]?.text, "1.00mm");
  const silk = board();
  const ref = new Map(row).set("DIMENSIONLAYER", "TOPOVERLAY").set("ANGLE", "360")
    .set("REFERENCE0OBJECTSTRING","Track").set("REFERENCE0PRIM","8");
  // 不能用未知线宽或顺序相邻的图元填补无效引用。
  assert.equal(appendCopperDimension(silk, ref), false);
  silk.dimensionWidths = new Map([["track8", 0.4]]);
  assert.ok(appendCopperDimension(silk, ref));
  assert.equal(silk.lines.length, 8);
  assert.ok(silk.lines.every(r => r.altiumLayer === 33));
  // 半线宽与拾取间隙叠加，从 2 mm 的参考位置扣除 0.3 mm。
  assert.equal(silk.lines[4]!.y1Mm, 1.7);
  assert.equal(silk.texts[0]!.altiumLayer, 33);
  // 显示单位只改变文字内容。显示后缀取决于格式，不能改变八条线的坐标。
  for (const [unit, format, expected] of [["Centimeters", "10mil", "1.00cm"], ["Mils", "10", "393.70"]]) {
    const other = board();
    other.dimensionWidths = silk.dimensionWidths;
    const converted = new Map(ref).set("TEXTDIMENSIONUNIT", unit!).set("TEXTFORMAT", format!);
    assert.ok(appendCopperDimension(other, converted));
    assert.equal(other.texts[0]!.text, expected);
    assert.deepEqual(other.lines, silk.lines);
  }
  // 无法解释的单位也不能覆盖已导入的正确标注。
  assert.equal(appendCopperDimension(silk, new Map(ref).set("TEXTDIMENSIONUNIT", "unknown")), false);
  assert.equal(silk.lines.length, 8);
  const center = board();
  const mark = new Map(Object.entries({
    DIMENSIONKIND:"7", DIMENSIONLAYER:"TOPOVERLAY", X1:"1052.2441mil", Y1:"944.6063mil",
    HEIGHT:"393.7008mil", LINEWIDTH:"10mil", ANGLE:"4.50000000000000E+0001",
  }));
  // 缺全长或线宽时不能画出半个十字。线性标注入口也不能吞掉中心标注。
  assert.equal(appendCenterDimension(center, new Map(mark).set("HEIGHT","")), false);
  assert.equal(appendCopperDimension(center, mark), false);
  assert.equal(center.lines.length, 0);
  assert.ok(appendCenterDimension(center, mark));
  assert.equal(center.lines.length, 2);
  assert.ok(center.lines.every(line => line.altiumLayer === 33 && line.widthMm === 0.254));
  const arm = 393.7008 * 0.0254 / 2;
  const diag = arm / Math.SQRT2;
  const cx = 1052.2441 * 0.0254, cy = 944.6063 * 0.0254;
  assert.ok(Math.abs(center.lines[0]!.x1Mm - (cx - diag)) < 1e-9);
  assert.ok(Math.abs(center.lines[0]!.y2Mm - (cy + diag)) < 1e-9);
  assert.ok(Math.abs(Math.hypot(center.lines[0]!.x2Mm - center.lines[0]!.x1Mm,
    center.lines[0]!.y2Mm - center.lines[0]!.y1Mm) - 2 * arm) < 1e-9);
  const multi = board();
  // 叠层不连续时按物理信号层复制，不能在层号的空档里生成尺寸线。
  row.set("DIMENSIONLAYER","MULTILAYER").set("REFERENCE0OBJECTSTRING","BoardOutline")
    .set("REFERENCE1OBJECTSTRING","BoardOutline");
  assert.ok(appendCopperDimension(multi,row));
  assert.deepEqual(multi.texts.map(t => t.altiumLayer), [1,6,32]);
  assert.equal(multi.lines.length,24);
  for (const layer of [1,6,32]) {
    // 每层的全部线段独立存在，坐标与原始标注相同。
    const lines = multi.lines.filter(p => p.altiumLayer === layer);
    assert.equal(lines.length,8);
    assert.equal(lines[0]!.y1Mm,-0.1);
  }
});

test("owned copper travels with its physical inner pad, never as a self-connecting island", () => {
  const b = board();
  b.pads.push({ altiumLayer:74, compIndex:-1, xMm:4, yMm:1, angleDeg:0, drillMm:1,
    thruHole:true, netName:"N" } as AltiumBoard["pads"][number]);
  const pts = [[1,0],[0,1],[-1,0],[0,-1]].map(([x,y]) => ({
    xMm:4+x!, yMm:1+y!, cxMm:4, cyMm:1, isArc:true, radiusMm:1, clockwise:false,
  }));
  const r = { altiumLayer:6, polyIndex:-1, kind:0, padIndex:0, pts, holes:[],
    compIndex:-1, netName:"N", keepout:false, boardCutout:false, name:"" };
  for (const group of [[r,r], [{ ...r,holes:[pts] }], [{ ...r,netName:"other" }],
      [{ ...r,altiumLayer:39 }], [{ ...r,padIndex:1 }]]) {
    b.regions = group;
    bindInnerContours(b);
    assert.equal(b.regions.length, group.length);
    assert.equal(b.pads[0]!.innerContours, undefined);
  }
  // 闭合弧附在重复终点上，换到孔心坐标系后不能变成弦。
  b.regions = [{ ...r, pts:[{ ...pts[0]!,isArc:false }, ...pts.slice(1), pts[0]!] }];
  bindInnerContours(b);
  assert.equal(b.regions.length,0);
  const local = b.pads[0]!.innerContours!.get(2)!.points;
  assert.equal(local.length,4);
  assert.ok(local.every(p => p.isArc && !p.cxMm && !p.cyMm));
});

test("inner contour contact uses the arcs rather than the box or drill centre", () => {
  const copper = new MidLayerCopper();
  const p = { x:0, y:0, w:2000, h:2000, angle:0, shape:"custom",
    customSegments:[[1000,0],[0,1000],[-1000,0],[0,-1000]].map(([x,y],seq) => ({
      seq, st:2, x1:x!, y1:y!, x2:-y!, y2:x!, cx:0, cy:0, rad:1000, cw:false,
    })) };
  copper.addRoute(2,"N",{st:1,x1:920,y1:920,x2:1050,y2:1050},100);
  assert.equal(copper.connected(2,"N",p),false);
  copper.addRoute(2,"N",{st:1,x1:500,y1:980,x2:980,y2:500},100);
  assert.equal(copper.connected(2,"N",p),true);
});

test("a component's own unnetted graphic does not supply an external pin connection", () => {
  const copper = new MidLayerCopper();
  const pad = { x:0, y:0, w:10, h:10, angle:0, shape:"circle" };
  const rect = [[-2,-2,2,-2],[2,-2,2,2],[2,2,-2,2],[-2,2,-2,-2]]
    .map(([x1,y1,x2,y2]) => ({ st:1, x1:x1!, y1:y1!, x2:x2!, y2:y2! }));
  copper.addFill(2,rect,[],"component1");
  assert.equal(copper.connected(2,"N",pad,"component1"),false);
  assert.equal(copper.connected(2,"N",pad,"component2"),true);
  assert.equal(copper.connected(2,"N",pad),true);
  copper.addIsland(2,"N",rect,[]);
  assert.equal(copper.connected(2,"N",pad,"component1"),true);
});

test("ASCII fill keeps component zero and never aliases an absent owner", () => {
  const fills: AltiumBoard["fills"] = [];
  for (const owner of ["0","47","","-1","1x"]) {
    assert.ok(commitAsciiFill(new Map([["COMPONENT",owner],["LAYER","MULTILAYER"],
      ["X1","1mil"],["Y1","2mil"],["X2","3mil"],["Y2","4mil"]]), [], fills));
  }
  assert.deepEqual(fills.map(f => f.compIndex),[0,47,-1,-1,-1]);
});

test("graphic copper arcs use their stroke, both halves of a circle, and no disk interior", () => {
  for (const shape of ["3","4"]) {
    const tables = {
      graphic_path:[{ id:"a",layer_id:"2",line_width_mm:"60",source_shape_type:shape }],
      graphic_path_segment:[{ graphic_path_id:"a", segment_type:"2", x1_mm:"1000", y1_mm:"0",
        x2_mm:"-1000", y2_mm:"0", cx_mm:"0", cy_mm:"0", radius_mm:"1000", clockwise:"0" }],
    };
    const copper = new MidLayerCopper();
    const project = { rows:(k:keyof typeof tables) => tables[k] ?? [] };
    indexFixedCopper(project as unknown as Parameters<typeof indexFixedCopper>[0], new Set([2]), copper);
    const p = { x:0, y:0, w:100, h:100, angle:0, shape:"circle" };
    assert.equal(copper.connected(2,"",p),false);
    assert.equal(copper.connected(2,"",{...p,y:1080}),true);
    assert.equal(copper.connected(2,"",{...p,y:-1080}),shape==="4");
    assert.equal(copper.connected(2,"",{...p,y:1081}),false);
  }
});

test("disabled signal and plane slots cannot acquire a polygon through a physical index", async () => {
  const {isAltiumCopperLayer} = await import("../src/altium/layers");
  const stack = board().stack.copper;
  assert.deepEqual([1, 2, 6, 32, 39, 40].map(i => isAltiumCopperLayer(i,stack)),
    [true, false, true, true, true, false]);
  assert.equal(isAltiumCopperLayer(40), true);
});
