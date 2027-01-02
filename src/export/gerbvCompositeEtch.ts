import { cellInt } from "../../orm";
import type { GerbvSession } from "./gerbvSession";
import type { SegInput } from "./geomSample";
import { segFromRow, fillRegionWithHoleSegs } from "./gerbvShapeGeometry";
import { allegroRectHole, canFlashHole, emitPlaneHoleFlash } from "./gerbvPourApertures";

/** 与装配、阻焊相同的用途分类。几何、极性和顺序分别取自正式段、轮廓类型和序号。 */
export function isCompositeEtch(ctx:GerbvSession,row:Record<string,string>) {
  return ctx.exportProfile.vendor==="allegro" && row.usage_raw==="ALLEGRO_COMPOSITE_ETCH";
}

/** 普通铺铜清孔之后、后续暗岛和导体之前。只按导入确定的环序写出，不重建岛孔关系。 */
export function renderCompositeEtch(ctx:GerbvSession) {
  const {proj,ensure}=ctx;
  type Loop={seq:number,kind:number,edges:(SegInput & {seq:number})[]};
  const groups=new Map<string,{lid:number,loops:Loop[]}>();
  for (const row of proj.rows("area_figure")) {
    if (!isCompositeEtch(ctx,row)) continue;
    const lid=cellInt(row,"layer_id");
    if (!ctx.copperLids.includes(lid) || ctx.planeNegLayerIds.has(lid) || !cellInt(row,"is_filled"))
      throw new Error("复合曝光面必须属于正片铜层");
    groups.set(String(row.id),{lid,loops:[]});
  }
  if (!groups.size) return;
  // 关系表的物理行序不稳定，通过对象键归属，最后只按两个层次的 seq_no 排序。
  const loops=new Map<string,Loop>();
  for (const row of proj.rows("area_figure_contour")) {
    const group=groups.get(String(row.area_figure_id));
    if (!group) continue;
    const loop:Loop={seq:cellInt(row,"seq_no"),kind:cellInt(row,"contour_type"),edges:[]};
    loops.set(String(row.id),loop);
    group.loops.push(loop);
  }
  for (const row of proj.rows("area_figure_segment")) {
    const loop=loops.get(String(row.contour_id));
    if (!loop) continue;
    const edge=segFromRow(row,"x1","y1","x2","y2","cx","cy","radius");
    loop.edges.push({...edge,seq:cellInt(row,"seq_no")});
  }
  for (const group of groups.values()) {
    const img=ensure(group.lid);
    group.loops.sort((a,b)=>a.seq-b.seq);
    if (!group.loops.length) throw new Error("复合曝光面缺少轮廓");
    for (const [i,c] of group.loops.entries()) {
      const edges=c.edges.sort((a,b)=>a.seq-b.seq);
      // 只有已发布的完整矩形链可用作此批曝光，损坏的工程不能静默补边或跳过清除。
      const rect=allegroRectHole(edges);
      if (i!==c.seq || !rect || edges.some((e,j)=>e.seq!==j) || (c.kind!==1 && c.kind!==2))
        throw new Error("复合曝光面轮廓或序号无效");
      if (c.kind===1) fillRegionWithHoleSegs(img,edges,[],false);
      else {
        if (!canFlashHole(img,rect)) throw new Error("当前后端不支持矩形清除");
        emitPlaneHoleFlash(img,rect,true);
      }
    }
  }
}
