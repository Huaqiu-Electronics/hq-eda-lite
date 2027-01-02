import test from "node:test";
import { V5_LAYER_TYPE } from "../src/board/v5Layers";
import assert from "node:assert/strict";
import { createGerbvPadState } from "../src/export/gerbvPadState";
import { renderGerbvVias } from "../src/export/gerbvVias";
import { createGerbvPadFlash } from "../src/export/gerbvPadFlash";

test("DYNAMIC via requires an incident segment node or actual same-net island copper", () => {
  // The intermediate node is not a start or end of the parent route.
  const rows: Record<string, object[]> = {
    trace_path: [{ id: "p", net_id: "7", layer_id: "2", x1_mm: "0", y1_mm: "0", x2_mm: "3000000", y2_mm: "0" }],
    trace_segment: [
      { id: "a", layer_id: "2", x1_mm: "0", y1_mm: "0", x2_mm: "1000000", y2_mm: "0" },
      { id: "b", layer_id: "2", x1_mm: "1000000", y1_mm: "0", x2_mm: "3000000", y2_mm: "0" },
    ],
    object_node: [
      { id: "1", object_id: "p" },
      { id: "2", object_id: "a", parent_node_id: "1" },
      { id: "3", object_id: "b", parent_node_id: "1" },
    ],
  };
  const context = {
    proj: { rows: (table: string) => rows[table] ?? [] },
    exportProfile: { vendor: "allegro" }, kicadPlot: {},
    dynamicSuppressLayerIds: new Set([1, 2]),
    netIdPresent: (net: string) => Boolean(net && net !== "0"),
    viaOnIslandCopper: (layer: number, x: number, y: number, net: string) =>
      layer === 2 && x === 4 && y === 0 && net === "7",
  } as unknown as Parameters<typeof createGerbvPadState>[0];
  const { viaSuppressConnected: connected } = createGerbvPadState(context);
  assert.ok(connected(2, "2", 1, 0, "7", 0.2));
  assert.ok(connected(2, "2", 4, 0, "7", 0.2));
  // A passing segment, a different layer and a different net are not connections.
  assert.ok(!connected(2, "2", 2, 0.008, "7", 0.2));
  assert.ok(!connected(2, "2", 1, 0.000001, "7", 0.2));
  assert.ok(!connected(2, "2", 1, 0, "9", 0.2));
  assert.ok(!connected(1, "1", 1, 0, "7", 0.2));
});

test("Allegro angled oval uses the CCW world angle on either major axis", () => {
  const flash = createGerbvPadFlash({ exportProfile: { vendor: "allegro" } } as
    Parameters<typeof createGerbvPadFlash>[0], 0, 0, () => {});
  const calls: number[][] = [];
  const img = { addFlashHorizOval: (...args: number[]) => calls.push(args) } as
    unknown as Parameters<typeof flash>[0];
  for (const [w,h] of [[1100000,600000],[600000,1100000]]) {
    flash(img, { layer: 0, x: 0, y: 0, w, h, shape: "oval", angle: 135 } as
      Parameters<typeof flash>[1], false, undefined, false);
  }
  // Projecting the local horizontal and vertical axes gives opposite slopes.
  const axis = 0.25 / Math.sqrt(2);
  assert.equal(calls.length, 2);
  for (const [i, args] of calls.entries()) {
    assert.equal(args[2], 0.6);
    assert.ok(Math.abs(args[3]! - axis) < 1e-12);
    assert.ok(Math.abs(args[4]! - (i ? axis : -axis)) < 1e-12);
    assert.equal(args[5], -args[3]!);
    assert.equal(args[6], -args[4]!);
  }
});

test("Allegro 旋转长圆以居中矩形加两端圆闪盘，保留原始轴长和清除极性", () => {
  const flash = createGerbvPadFlash({ exportProfile: { vendor: "allegro" } } as
    Parameters<typeof createGerbvPadFlash>[0], 0, 0, () => {});
  const calls: unknown[][] = [];
  const img = { addFlashHorizOval: (...args: unknown[]) => calls.push(args) } as
    unknown as Parameters<typeof flash>[0];
  // 同一封装上的横向盘和竖向盘分别沿 45°、135°，矩形长 1.778 mm。
  for (const clear of [false, true]) {
    const [w,h] = clear ? [254000,2032000] : [2032000,254000];
    flash(img, { layer:0, x:1250000, y:-2500000, w, h, shape:"oval", angle:45 } as
      Parameters<typeof flash>[1], clear, undefined, false);
  }
  assert.equal(calls.length,2);
  for (const [i,call] of calls.entries()) {
    assert.deepEqual(call.slice(0,3),[1.25,-2.5,0.254]);
    assert.deepEqual(call.slice(7),[{altiumOval:true},i===1]);
    const [x,y,u,v] = call.slice(3,7) as [number,number,number,number];
    assert.equal(x,-u);
    assert.equal(y,-v);
    assert.ok(Math.abs(Math.hypot(u-x,v-y)-1.778)<1e-12);
    assert.equal(Math.sign(u),i ? -1 : 1);
    assert.ok(v>0);
  }
});

test("静态 YES 不用附近走线补回空普通槽，有盘内层和孔跨端点照常闪", () => {
  const rows: Record<string, object[]> = {
    // 四层通孔的第一个内层无普通槽，第二个内层持有普通槽。
    via: [{ id:"v", net_id:"7", padstackdef_id:"p", layer_from_id:"0", layer_to_id:"3" }],
    object_node: [{id:"p0",object_id:"p"}, ...[0,2,3].map(i=>({
      id:"g"+i, object_id:"s"+i, parent_node_id:"p0",
    }))],
    pad_geometry: [0,2,3].map(i=>({
      id:"s"+i, pad_use_type:"1", layer_id:String(i), diameter_mm:"600000",
    })),
  };
  const flashed: number[] = [], drilled: number[] = [];
  const context = {
    proj:{rows:(table:string)=>rows[table]??[]}, pins:{holes:new Map(),holePlated:new Map()},
    exportProfile:{vendor:"allegro"}, copperOrder:["0","1","2","3"],
    planeLayerIds:new Set(), altiumNegPlaneIds:new Set(), planeNegLayerIds:new Set(),
    viaSuppressLayerIds:new Set([1,2]), dynamicSuppressLayerIds:new Set(), outerCopper:new Set(["0","3"]),
    netIdPresent:()=>true, viaSuppressConnected:()=>true, skipViaInPourHole:()=>false,
    // 空层不应调用距离检查。其余三层和钻孔必须分别绘制。
    layerHasTraceAt:()=>assert.fail("已移除的普通槽不能再次按外径推断连接"),
    ensure:(lid:number)=>({addFlashCircle:()=>flashed.push(lid)}),
    drillForSpan:()=>({addFlashCircle:()=>drilled.push(1)}), tBench:0,
  } as unknown as Parameters<typeof renderGerbvVias>[0];
  renderGerbvVias(context);
  assert.deepEqual(flashed,[0,2,3]);
  assert.equal(drilled.length,1);

  // 过孔中心在原点，直径 600000 nm。矩形下边距中心多 1 nm，三个正片均不闪。
  const frame=(y:number)=>{
    rows.area_figure=[{id:"a",layer_id:String(V5_LAYER_TYPE.PlotOutline),usage_raw:"ALLEGRO_PHOTOPLOT_OUTLINE"}];
    rows.area_figure_contour=[{id:"c",area_figure_id:"a",contour_type:"1"}];
    const points=[[-1,y],[1,y],[1,500000],[-1,500000]];
    rows.area_figure_segment=points.map(([x1,y1],i)=>({
      contour_id:"c",segment_type:"1",seq_no:String(i),x1:String(x1),y1:String(y1),
      x2:String(points[(i+1)%4]![0]),y2:String(points[(i+1)%4]![1]),
    }));
    flashed.length=0;
    renderGerbvVias(context);
  };
  frame(300001);
  assert.deepEqual(flashed,[]);
  frame(300000);
  assert.deepEqual(flashed,[0,2,3]);
  frame(299999);
  assert.deepEqual(flashed,[0,2,3]);
  // 断开的制造框不能参与选择，所有情况下钻孔都保留。
  frame(300001);
  rows.area_figure_segment!.pop();
  renderGerbvVias(context);
  assert.deepEqual(flashed,[0,2,3]);
  assert.equal(drilled.length,6);
});

test("Allegro 长圆只有精确正交才使用 O 光圈，非正交的毫度角保留两端偏移", () => {
  const flash = createGerbvPadFlash({ exportProfile: { vendor: "allegro" } } as
    Parameters<typeof createGerbvPadFlash>[0], 0, 0, () => {});
  const straight: number[][] = [], rotated: number[][] = [];
  const img = {
    addFlashRect: () => assert.fail("unexpected rectangle"),
    addFlashObround: (...args:number[]) => straight.push(args),
    addFlashHorizOval: (...args:number[]) => rotated.push(args),
  } as unknown as Parameters<typeof flash>[0];
  for (const angle of [0,90,180,270,-0.008,90.001,179.992,359.992]) {
    flash(img, { layer:0,x:0,y:0,w:1778000,h:889000,shape:"oval",angle } as
      Parameters<typeof flash>[1], false, undefined, false);
  }
  assert.deepEqual(straight.map(a=>a.slice(2,4)),[[1.778,0.889],[0.889,1.778],[1.778,0.889],[0.889,1.778]]);
  assert.equal(rotated.length,4);
  for (const [i,deg] of [-0.008,90.001,179.992,359.992].entries()) {
    const a = rotated[i]!, rad = deg*Math.PI/180;
    assert.ok(Math.abs(a[5]! - 0.4445*Math.cos(rad)) < 1e-12);
    assert.ok(Math.abs(a[6]! - 0.4445*Math.sin(rad)) < 1e-12);
  }
});
