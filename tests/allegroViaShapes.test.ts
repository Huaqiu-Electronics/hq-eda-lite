import test from "node:test";
import assert from "node:assert/strict";
import { writeVias } from "../src/allegro/write/vias";
import { AllegroUnits } from "../src/allegro/units";
import { renderGerbvVias } from "../src/export/gerbvVias";

test("等包络圆、方盘和长圆按层分栈，正片只闪 Regular，偏移不移动钻孔", () => {
  // 五个通孔共用相同外径与内层圆盘。首层源槽形状、方向和偏移不同。
  const rows: Record<string, any[]> = { object_node: [] };
  let key = 1;
  const edit = {
    nextId: () => String(++key),
    table: (n:string) => ({add:(row:object) => (rows[n] ??= []).push(row)}),
    addNode: (object_id:string, parent_node_id?:string) => {
      const id=String(++key);
      rows.object_node.push({id,object_id,parent_node_id});
      return id;
    },
  };
  const vias=[2,5,11,11,5].map((fig,i) => ({
    netName:"", xMm:i*2, yMm:0, sizeMm:1, drillMm:0.25, layerFromIndex:0,layerToIndex:2,
    layerGeometries: [0,1,2].map(layerIndex => ({
      layerIndex, figType:layerIndex ? 2 : fig, sizeXMm:!layerIndex && fig===11 ? 0.7 : 1,
      sizeYMm:1, offsetXMm:i===3 && !layerIndex ? 0.125 : 0, outline:[], clearSizeXMm:1.8,
    })),
  }));
  writeVias({edit,src:{units:new AllegroUnits(3,10000),vias},copper:3,stats:{viaWritten:0}} as unknown as Parameters<typeof writeVias>[0]);
  // 同一方盘重复复用，等轴圆、方盘与两个局部偏移不同的长圆不可合并。
  assert.equal(rows.padstack_def.length,4);
  assert.equal(rows.via[1].padstackdef_id,rows.via[4].padstackdef_id);
  assert.equal(rows.pad_geometry.filter(g=>g.pad_use_type==="1").length,12);
  const plots: unknown[][] = [], drills: number[] = [];
  const context = {
    proj:{rows:(name:string)=>rows[name]??[]},pins:{holes:new Map(),holePlated:new Map()},
    exportProfile:{vendor:"allegro"}, copperOrder:["0","1","2"],
    planeLayerIds:new Set(), altiumNegPlaneIds:new Set(), planeNegLayerIds:new Set(),
    viaSuppressLayerIds:new Set(), dynamicSuppressLayerIds:new Set(), outerCopper:new Set(["0","2"]),
    skipViaInPourHole:()=>false,drillForSpan:()=>({addFlashCircle:(x:number)=>drills.push(x)}),
    ensure:(lid:number)=>({
      addFlashCircle:(...v:number[])=>plots.push([lid,"C",...v]),
      addFlashRect:(...v:number[])=>plots.push([lid,"R",...v]),
      addFlashObround:(...v:number[])=>plots.push([lid,"O",...v]),
    }), tBench:0,
  } as unknown as Parameters<typeof renderGerbvVias>[0];
  renderGerbvVias(context);
  assert.deepEqual(plots.filter(p=>p[0]===0),[
    [0,"C",0,0,1],[0,"R",2,0,1,1],[0,"O",4,0,0.7,1],[0,"O",6.125,0,0.7,1],[0,"R",8,0,1,1],
  ]);
  // AntiPad 不得参与正片图形选择。其余两层保持同心圆盘。
  assert.equal(plots.filter(p=>p[0]!==0 && p[1]==="C").length,10);
  assert.equal(plots.length,15);
  assert.deepEqual(drills,[0,2,4,6,8]);

  // 另一成员的常规盘与原盘完全重合，必须执行两次，但不能多钻一个孔。
  const extra=rows.pad_geometry.find(g=>g.pad_use_type==="1" && g.layer_id==="0");
  const node=rows.object_node.find(n=>n.object_id===extra.id);
  rows.pad_geometry.push({...extra,id:"extra"});
  edit.addNode("extra",node.parent_node_id);
  plots.length=0;
  drills.length=0;
  renderGerbvVias(context);
  assert.equal(plots.filter(p=>p[0]===0 && p[1]==="C").length,2);
  assert.equal(drills.length,5);

  // 只有引脚保留 YES 开关。内层一个实例已无常规盘，其它实例的铜环和全部钻孔仍保留。
  const mid=rows.pad_geometry.findIndex(g=>g.pad_use_type==="1" && g.layer_id==="1");
  assert.ok(mid>=0);
  rows.pad_geometry.splice(mid,1);
  Object.assign(context,{pinSuppressLayerIds:new Set([1]),
    layerHasTraceAt:()=>assert.fail("已解析的空槽不能再用相邻走线补盘")});
  plots.length=0;
  drills.length=0;
  renderGerbvVias(context);
  assert.equal(plots.filter(p=>p[0]===1).length,4);
  assert.equal(drills.length,5);
});
