import assert from "node:assert/strict";
import test from "node:test";
import { renderGraphicPaths } from "../src/export/gerbvGraphicPaths";
import { writeGfx } from "../src/allegro/write/gfx";
import { drillProjector, readDrillSymbols16 } from "../src/allegro/drillSymbols16";
import { ncGlyphStrokes } from "../src/allegro/ncGlyph";
import { mmToStore } from "../src/allegro/layers";
import { fabricationPages16, type OutlineFilm16 } from "../src/allegro/silkFilm16";
import { rectangle } from "../src/allegro/filmShapes16";
import { NativeIndex } from "../src/allegro/objects";
import type { AllegroBoard } from "../src/allegro/types";
import { AllegroUnits } from "../src/allegro/units";

// 合成孔栈只有一个 VIA 实例。直接指定源坐标，避免受板框、密度或周围对象影响。
function sample(style: number, code: number, dx = 80, dy = 80, edit?: (d: Buffer) => void,
                units = new AllegroUnits(3,1), page?: OutlineFilm16) {
  const d = Buffer.alloc(768);
  const put = (at: number, v: number) => d.writeUInt32LE(v >>> 0, at);
  put(200, 0x10120033);
  put(204, 50);
  put(224, -100);
  put(228, 20);
  put(236, 51);
  put(340, 0x1c);
  put(344, 51);
  put(352, 52);
  put(356, 20);
  put(364, dx);
  put(368, dy);
  // 样式字只回显工具号首字节，其余三字节来自独立的 +68 槽。
  put(380, ((code & 255) << 16) | style);
  put(388, 1 << 16);
  put(408, code);
  edit?.(d);
  const index = new NativeIndex(d, new Map([[52,"stack"]]), 192);
  const b = {units, copperCount:6, vias:[{sourceKey:50,layerFromIndex:0,layerToIndex:1}], pads:[], gfx:[], texts:[]} as unknown as AllegroBoard;
  const circles = readDrillSymbols16(index,b,new Set([7]),0.1,page);
  return { circles, gfx:b.gfx, texts:b.texts };
}

test("单位换算在精确半 DBU 处保持圆标直径与字框的关系", () => {
  const {diameterMm} = sample(2,68,59055,59055,undefined,new AllegroUnits(1,1000)).circles[0]!;
  assert.equal(mmToStore(diameterMm),1499997);
  assert.equal(mmToStore(diameterMm/2),749999);
});

test("普通十字孔标保留奇数直径的半格端点，圆周顶点保留原生比例", () => {
  const units = new AllegroUnits(1,100);
  const cross = sample(4,0,6693,6693,undefined,units);
  const width = units.rawToMm(6693);
  assert.equal(cross.gfx[0]!.pts[0]!.xMm-cross.gfx[0]!.pts[1]!.xMm,width);
  assert.equal(cross.gfx[1]!.pts[0]!.yMm-cross.gfx[1]!.pts[1]!.yMm,width);
  const circle = sample(2,32,6693,6693,undefined,units).gfx[0]!;
  const cx = units.rawToMm(-100);
  assert.ok(Math.abs(circle.pts[1]!.xMm-cx-width/2*Math.cos(Math.PI/18))<1e-12);
});

test("NC 圆标保留独立字框，空格只产生圆，未知样式与冲突不造标", () => {
  assert.equal(sample(2,68).circles[0]?.letter,"D");
  const unequal = sample(2,68,80,60);
  // 圆周固定为 36 笔，字框独立缩放。
  const ring = unequal.gfx[0]!;
  assert.equal(ring.closed,true);
  assert.equal(ring.pts.length,36);
  assert.equal(ring.pts[0]?.xMm,-60);
  assert.equal(ring.pts[9]?.yMm,-20);
  assert.equal(unequal.texts[0]?.heightMm,30);
  assert.equal(sample(2,32).texts.length,0);
  assert.equal(sample(2,32).gfx.length,1);
  for (const x of [sample(99,68),sample(2,0x1f44),
      sample(2,68,80,80,d=>d.writeUInt32LE(0x120033,200)),
      sample(2,68,80,80,d=>d.writeUInt32LE(70,408))])
    assert.deepEqual(x,{circles:[],gfx:[],texts:[]});
});

// 用独立给出的 ASCII 顺序核对孔栈解码，跳过外框后逐笔校验同一对象树。
function checkTool(result: ReturnType<typeof sample>, text: string, cell = 40) {
  const [outline,...parts]=result.gfx;
  assert.equal(result.texts.length,0);
  assert.ok(outline && parts.length);
  assert.ok(parts.every(p=>!p.closed && p.drillGroup===outline.drillGroup));
  assert.deepEqual(parts.map(g=>g.pts.map(p=>[p.xMm-g.drillXMm!,p.yMm-g.drillYMm!])),
    ncGlyphStrokes(text,cell,false));
}

test("孔栈工具号在首个 NUL 截止，空标识仍保留独立孔形", () => {
  // 比较全部图形与标签，确保终止符后的字节不改变单字圆标或八边形。
  assert.deepEqual(sample(2,0x330044),sample(2,68));
  assert.deepEqual(sample(3,0x380051),sample(3,81));
  assert.deepEqual(sample(6,0x5200),sample(6,0));
  assert.equal(sample(6,0x5200).gfx.length,1);
  // 满四字节的标识不要求额外的 NUL，也不能越界读取下一字段。
  assert.deepEqual(sample(2,0x38003251),sample(2,0x3251));
  checkTool(sample(2,0x34333251),"Q234");
});

test("多字符工具号缺回显时，只接受本片图例核实的号码、样式与尺寸", () => {
  // 孔心与图例置于不同坐标，区分实例笔画和独立图例。
  const count = (change?: (d: Buffer) => void) => sample(4,0x3231,80,80,d => {
    const put = (at: number,n: number) => d.writeUInt32LE(n,at);
    put(380,4);
    put(0xbc,63); put(0xc0,62);
    put(540,0x7000c); put(544,62); put(548,63);
    put(560,0x3104); put(564,0x3231);
    put(568,400); put(572,400); put(576,80); put(580,80);
    change?.(d);
  }).gfx.filter(g=>g.drillXMm===-100).length;
  assert.ok(count() > 2);
  // 非零冲突、尺寸差一格、尾字符错误、样式不符、错层与断链均不补图。
  for (const [at,value] of [[380,0x330004],[576,81],[564,0x3331],[560,0x3105],
    [540,0x107000c],[548,62],[560,0x3004]] as const)
    assert.equal(count(d=>d.writeUInt32LE(value,at)),0);
});

test("加号与十字均为两笔，方框闭合，多字节工具号保持顺序", () => {
  for (const x of [sample(0,43),sample(4,0)]) {
    assert.deepEqual(x.gfx.map(g=>g.closed),[false,false]);
    assert.deepEqual(x.gfx.map(g=>g.pts.map(p=>[p.xMm,p.yMm])),
      [[[-60,20],[-140,20]],[[-100,60],[-100,-20]]]);
  }
  const square = sample(5,0x3348);
  assert.equal(square.gfx[0]?.closed,true);
  assert.equal(square.gfx[0]?.pts.length,4);
  checkTool(square,"H3");
  checkTool(sample(2,0x323351),"Q32");
});

test("等轴槽保留完整圆周和工具号，尺寸相差一格仍保留公切线", () => {
  for (const style of [11,12]) {
    const round = sample(style,0x3348,80,80);
    assert.equal(round.gfx[0]?.pts.length,36);
    assert.equal(round.gfx[0]?.closed,true);
    checkTool(round,"H3");
    const slot = sample(style,0,style===11 ? 81 : 80,style===12 ? 81 : 80);
    assert.equal(slot.gfx[0]?.pts.length,38);
  }
});

test("槽端整 30 度与 120 度的半格按源网格统一量化", () => {
  const g = sample(11,0,10,6).gfx[0]!;
  // 半径为 3，公切线半长为 2。30° 的 X 为 3.5，120° 的 Y 为 -1.5。
  assert.equal(g.pts[3]?.xMm,-96);
  assert.equal(g.pts[12]?.yMm,19);
});

test("普通圆钻与物理槽孔共用孔心变换，只有槽孔旋转外形", () => {
  function project(mode: number, style = 11, mirrored = false, offset = false) {
    const d = Buffer.alloc(1024);
    const put = (at:number,v:number) => d.writeUInt32LE(v,at);
    put(256,0x0d); put(260,51); put(272,10); put(280,53);
    put(400,mirrored ? 0x1002d : 0x2d); put(404,52); put(424,90000); put(428,100); put(432,200);
    put(560,0x1c); put(564,53); put(576,40); put(584,80); put(588,40);
    put(600,style); put(604,mode);
    if (offset) { put(592,4); put(596,6); }
    const index = new NativeIndex(d,new Map(),192);
    // 仅隔离孔栈投影，放置键和 PIN 归属由外层扫描提供。
    for (const [kind,key,at] of [[0x0d,51,256],[0x2d,52,400],[0x1c,53,560]] as const)
      index.records.set(kind,new Map([[key,[at]]]));
    const board = { units:new AllegroUnits(3,1), vias:[], gfx:[], texts:[],
      pads:[{drillMm:1,sourcePinKey:51,sourceInstKey:52}] } as unknown as AllegroBoard;
    readDrillSymbols16(index,board,new Set(),0.1);
    const g=board.gfx[0]!;
    return [g.drillXMm,g.drillYMm,g.pts[0]!.xMm,g.pts[0]!.yMm];
  }
  assert.deepEqual(project(0x10000),[100,210,120,230]);
  assert.deepEqual(project(0x10400),[100,210,80,230]);
  // 矩形符号使用源孔型和旋转。局部 XY 偏移先镜像，再随实例旋转。
  assert.deepEqual(project(0x10000,6,false,true),[94,214,134,234]);
  assert.deepEqual(project(0x10800,6,false,true),[94,214,74,254]);
  assert.deepEqual(project(0x10800,6,true,true),[94,186,74,226]);
});

test("实体槽的方向只在孔标投影时取整度，切点独立落格并保留收口边", () => {
  function project(rotation: number, vertical=false, mirror=false) {
    const d = Buffer.alloc(1024);
    const put = (at:number,v:number) => d.writeInt32LE(v,at);
    put(256,0x0d); put(260,51); put(280,53); put(292,720);
    put(400,mirror ? 0x1002d : 0x2d); put(404,52); put(424,rotation);
    put(560,0x1c); put(564,53); put(576,41);
    put(584,vertical ? 41 : 121); put(588,vertical ? 121 : 41);
    put(592,10000); put(600,(65<<16) | (vertical ? 12 : 11)); put(604,0x10400); put(628,65);
    const index = new NativeIndex(d,new Map(),192);
    for (const [kind,key,at] of [[0x0d,51,256],[0x2d,52,400],[0x1c,53,560]] as const)
      index.records.set(kind,new Map([[key,[at]]]));
    const src = {units:new AllegroUnits(3,1),vias:[],gfx:[],texts:[],
      pads:[{drillMm:1,sourcePinKey:51,sourceInstKey:52}]} as unknown as AllegroBoard;
    readDrillSymbols16(index,src,new Set(),0.1);
    const g=src.gfx[0]!;
    // 孔心偏移必须按原始合成角度计算。底面先镜像，再应用实例旋转。
    const a=(rotation+(mirror ? -720 : 720))*Math.PI/180000, u=mirror ? -10000 : 10000;
    assert.deepEqual([g.drillXMm,g.drillYMm],[Math.round(u*Math.cos(a)),Math.round(u*Math.sin(a))]);
    assert.equal(src.texts[0]?.angleDeg,0);
    return g.pts.map(p=>[p.xMm-g.drillXMm!,p.yMm-g.drillYMm!]);
  }
  // 同一合成方向可以来自水平槽、转过直角的竖槽或镜像引脚。
  // 固定引脚局部角为 720 毫度，能区分先量化各个角度与合成后量化。
  const aligned=project(36000);
  assert.equal(aligned.length,38);
  assert.deepEqual(aligned[0],[19,41]);
  assert.deepEqual(project(126000,true),aligned);
  assert.deepEqual(project(37440,false,true),aligned);
  assert.deepEqual(project(-36000,false,true)[0],[45,-7]);
  // 合成 36.230° 后，半圆末点和下一段切线起点在 X 方向相差一格。
  // 另一端应出现反向收口边，不能移动半圆端点来省略这两笔。
  const closed=project(35510);
  assert.equal(closed.length,40);
  assert.deepEqual(closed.slice(18,20),[[44,7],[45,7]]);
  assert.deepEqual(closed.slice(-2),[[-44,-7],[-45,-7]]);
});

test("独立槽形图例按自身毫度方向投影，不随孔栈角度量化", () => {
  const legend=(angle:number) => sample(99,0,0,0,d=>{
    for (const [at,v] of [[188,72],[192,73],[500,0x7000c],[504,73],[508,72],
        [520,0x410b],[524,65],[536,12000],[540,4000],[552,angle]] as const)
      d.writeUInt32LE(v,at);
  }).gfx[0]!;
  const a=36720*Math.PI/180000;
  const p=legend(36720).pts[0]!;
  assert.deepEqual([p.xMm,p.yMm],[Math.round(4000*Math.cos(a)-2000*Math.sin(a)),
    Math.round(4000*Math.sin(a)+2000*Math.cos(a))]);
  assert.notDeepEqual(p,legend(37000).pts[0]);
});

test("板级图例回到哨兵后才能发布，其槽口转角不旋转工具号", () => {
  const legend = (next: number, style = 11) => sample(99,0,0,0,d=>{
    // 首键 73 在 500 字节处，+52 保存千分之一度。
    for (const [at,v] of [[188,72],[192,73],[500,0x7000c],[504,73],[508,next],
        [520,0x4800 | style],[524,0x3348],[536,120],[540,40],[552,90000]] as const)
      d.writeUInt32LE(v,at);
  });
  const closed = legend(72);
  assert.equal(closed.gfx[0]?.pts.length,38);
  assert.equal(closed.gfx[0]?.pts[0]?.xMm,-20);
  assert.equal(closed.gfx[0]?.pts[0]?.yMm,40);
  assert.equal(closed.gfx[0]?.pts[37]?.yMm,-40);
  checkTool(closed,"H3",20);
  const rect = legend(72,6);
  assert.deepEqual(rect.gfx[0]?.pts.map(p => [p.xMm,p.yMm]),[[-20,60],[20,60],[20,-60],[-20,-60]]);
  checkTool(rect,"H3",20);
  assert.deepEqual(legend(73),{circles:[],gfx:[],texts:[]});
  assert.deepEqual(legend(0),{circles:[],gfx:[],texts:[]});
});

test("多张 NCLEGEND 按唯一物理层跨分页，链顺序不影响页码", () => {
  const sheet = (idx: number): OutlineFilm16 => ({use:"dimension",onBottom:false,widthMm:0.1,
    boardLayers:new Set([0xfd01,4,idx*256+7])});
  const names = ["NCLEGEND-3-4","NCLEGEND-1-6","NCLEGEND-1-2","NCLEGEND-1-8","NCLEGEND-5-4"];
  const split = (ids: number[]) => fabricationPages16(ids.map(sheet),names,6);
  const pages = split([0,2,1]);
  assert.deepEqual(pages,split([2,1,0]));
  assert.deepEqual(pages.map(p => [p.fabSheet ?? 0,p.drillSpan]),[[0,[0,5]],[1,[0,1]],[2,[2,3]]]);
  // 未登记、越界、重复层跨、缺少全跨和混合声明都不能拆页。
  for (const ids of [[1,5],[1,3],[1,4],[1,2,2],[2,0]]) assert.deepEqual(split(ids),[]);
  const mixed = {...sheet(0),boardLayers:new Set([7,519])};
  assert.deepEqual(fabricationPages16([mixed,sheet(1)],names,6),[]);
  assert.deepEqual(fabricationPages16([mixed],names,6),[mixed]);
  // VIA 只落在实际层跨页，圆标、笔画和字符必须携带同一个目标页。
  assert.equal(sample(2,65,80,80,undefined,undefined,pages[0]).circles.length,0);
  assert.equal(sample(2,65,80,80,undefined,undefined,pages[1]).circles[0]?.fabSheet,1);
  const square = sample(5,65,80,80,undefined,undefined,pages[1]);
  assert.equal(square.gfx[0]?.fabSheet,1);
  assert.equal(square.texts[0]?.fabSheet,1);
});

test("绘图 RECT 的状态位 0x20 保留对角，板框校验仍独立", () => {
  const data=Buffer.alloc(52);
  const units=new AllegroUnits(3,1);
  data.writeUInt32LE(0x20,16);
  data.writeInt32LE(-10,20);
  data.writeInt32LE(40,32);
  assert.equal(rectangle(data,0,units),undefined);
  const pts=rectangle(data,0,units,true)!;
  assert.deepEqual(pts.map(p=>[p.xMm,p.yMm]),[[-10,0],[-10,40],[0,40],[0,0],[-10,0]].map(
    ([x,y])=>[units.rawToMm(x!),units.rawToMm(y!)]));
  data.writeUInt32LE(0x21,16);
  assert.equal(rectangle(data,0,units,true),undefined);
});

/** 同心对象用正式父节点区分。损坏的组必须保持普通线段和文字的后备绘制。 */
test("独立工具号先定整格原点，再投影笔画，不受孔心符号和页号影响", () => {
  // 奇数字高的底边和顶边不对称。A 的两笔由不同起笔符分隔。
  for (const units of [new AllegroUnits(1,100),new AllegroUnits(3,10000)]) {
    const b={units,gfx:[],texts:[]} as unknown as AllegroBoard;
    const {add}=drillProjector(b,0.15,2);
    for (const x of [-2000,4000]) add(x,71,101,101,65,0);
    assert.equal(b.texts.length,0);
    assert.equal(b.gfx.length,4);
    for (const path of b.gfx) {
      assert.equal(path.fabSheet,2);
      assert.equal(path.closed,false);
      const coords=path.pts.map(p=>[units.mmToRaw(p.xMm-path.drillXMm!),units.mmToRaw(p.yMm-path.drillYMm!)]);
      assert.deepEqual(coords,path.pts.length===3 ? [[-42,-50],[0,51],[43,-50]] : [[27,-15],[-26,-15]]);
    }
    assert.deepEqual(b.gfx.map(g=>g.drillGroup),[1,1,3,3]);
  }
});

test("工具号只在逐字进给时加一格，居中宽度不含间隔，十字从孔心开始", () => {
  // H 左竖笔位于 0.15 字宽。三个字在两种锚点下的笔画间距都为 41 格。
  const firsts = (q: boolean) => ncGlyphStrokes("HHH",40,q).filter((_,i)=>i%3===0);
  assert.deepEqual(firsts(false),[[[-54,-20],[-54,20]],[[-13,-20],[-13,20]],[[28,-20],[28,20]]]);
  assert.deepEqual(firsts(true),[[[6,0],[6,40]],[[47,0],[47,40]],[[88,0],[88,40]]]);
  // 中途缺字时不能重复发布已有笔画。
  const blank=sample(5,0x482048);
  assert.equal(blank.gfx.length,1);
  assert.equal(blank.texts[0]?.text,"H H");
});

test("NC 路径从孔栈到对象树和闪绘完整往返，缺段时不吞文字", () => {
  type Row = Record<string,string>;
  const tables: Record<string,Row[]> = {};
  const rows = (table: string) => tables[table] ??= [];
  const nextId = () => String(++seq);
  let seq = 0;
  const edit = {
    nextId, table: (t: string) => ({ add: (row: Row) => rows(t).push(row) }),
    addNode(object_id: string, parent_node_id = "0") {
      const id = nextId();
      rows("object_node").push({id,object_id,parent_node_id});
      return id;
    },
  };
  const src = { units:new AllegroUnits(3,1), gfx:[], texts:[] } as unknown as AllegroBoard;
  const { add } = drillProjector(src,0.1);
  add(-10,2,8,8,65,4);
  add(-10,2,8,8,0,5);
  add(-10,2,8,8,72,0);
  // 独立的带框单字符保持为子标签。
  add(-10,2,8,8,72,5);
  writeGfx({src,edit,stats:{lineWritten:0}} as unknown as Parameters<typeof writeGfx>[0]);
  assert.equal(rows("graphic_path").length,7);
  assert.equal(rows("graphic_label").length,2);
  assert.ok(rows("graphic_label").every(r => !r.properties_json));
  assert.equal(rows("object_node").filter(r => r.parent_node_id !== "0").length,5);
  function render() {
    const flashes: unknown[][] = [], lines: unknown[][] = [];
    const plottedDrillLabels = new Set<string>();
    const img = { addFlashDrillPaths(...args: unknown[]) { flashes.push(args); return true; },
      addLine(...args: unknown[]) { lines.push(args); } };
    renderGraphicPaths({proj:{rows},ensure:()=>img,isCopperKeepoutPlot:()=>false,
      // NC 符号属于 Allegro 正片图形。缺段回退到普通线段时也需要完整的极性上下文。
      exportProfile:{vendor:"allegro"},planeNegLayerIds:new Set(),altiumNegPlaneIds:new Set(),
      plottedDrillLabels,pins:{owners:new Map()}} as unknown as Parameters<typeof renderGraphicPaths>[0]);
    return { flashes, lines, plottedDrillLabels };
  }
  const result = render();
  assert.equal(result.lines.length,0);
  assert.equal(result.flashes.length,4);
  assert.equal(result.plottedDrillLabels.size,2);
  assert.deepEqual(result.flashes.find(a => (a[4] as Row)?.text === "A"),
    [-10,2,0.1,[[[4,0],[-4,0]],[[0,4],[0,-4]]],{text:"A",x:2,y:0,size:4}]);
  assert.deepEqual(result.flashes.find(a => (a[4] as Row)?.text === "H"),
    [-10,2,0.1,[[[4,4],[4,-4],[-4,-4],[-4,4],[4,4]]],{text:"H",x:0,y:-2,size:4}]);
  // H 的两条竖笔和一条横笔仍在同一个闪绘对象中，不能再叠加字符。
  assert.deepEqual(result.flashes.find(a => (a[3] as unknown[]).length===3),
    [-10,2,0.1,[[[-3,-4],[-3,4]],[[3,4],[3,-4]],[[3,0],[-3,0]]],undefined]);
  rows("graphic_path_segment")[1]!.seq_no="2";
  const broken = render();
  assert.equal(broken.lines.length,2);
  assert.equal(broken.flashes.length,3);
  assert.equal(broken.plottedDrillLabels.size,1);
  assert.ok(!broken.plottedDrillLabels.has(rows("graphic_label")[0]!.id!));
  // 半 DBU 的负端点与 V5 的 llround 一致。只有孔标路径使用该转换。
  const negative = { units:new AllegroUnits(1,10000), gfx:[], texts:[] } as unknown as AllegroBoard;
  drillProjector(negative,0.1).add(0,0,50,50,0,4);
  writeGfx({src:negative,edit,stats:{lineWritten:0}} as unknown as Parameters<typeof writeGfx>[0]);
  const last = rows("graphic_path_segment").pop()!;
  assert.deepEqual([last.y1_mm,last.y2_mm],["64","-64"]);
});
