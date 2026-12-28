import { dbu, type BoardEdit } from "./boardEdit";
import { TBL } from "../kicad/write/ids";

// 只在调用方指定的铜层生成焊盘，保留 KiCad 移除未使用内层铜环的语义。
function scopesForPads(
  fromId: number,
  toId: number,
  padLayers: number[],
): { scope: string; layer: number }[] {
  const out: { scope: string; layer: number }[] = [];
  for (const lid of padLayers) {
    if (lid === fromId) out.push({ scope: "Begin", layer: lid });
    else if (lid === toId && toId !== fromId)
      out.push({ scope: "End", layer: lid });
    else out.push({ scope: `Inner_${lid - fromId}`, layer: lid });
  }
  return out;
}

/** 在当前 BoardEdit 事务中生成圆孔定义及子节点，尺寸为 mm，名称查重由调用方负责。 */
export function createRoundViaStack(
  board: BoardEdit, key: string, sizeMm: number, drillMm: number,
  from: number, to: number, padLayers: number[],
): string {
  const stackId = board.nextId("padstack_def", TBL.PadstackDef);
  board.table("padstack_def").add({
    id: stackId,
    padstack_name: key,
    definition_key: key,
    unit_name: "mm",
    object_type: "2",
    drill_type: drillMm > 0 ? "1" : "0",
    layer_from_id: String(from),
    layer_to_id: String(to),
  });
  const stackNode = board.addNode(stackId);
  const dia = dbu(sizeMm);
  for (const s of scopesForPads(from, to, padLayers)) {
    const gid = board.nextId("pad_geometry", TBL.PadGeometry);
    board.table("pad_geometry").add({
      id: gid,
      layer_scope: s.scope,
      layer_id: String(s.layer),
      pad_use_type: "1",
      geometry_type: "2",
      width_mm: String(dia),
      height_mm: String(dia),
      diameter_mm: String(dia),
    });
    board.addNode(gid, stackNode);
  }
  // 无钻孔的旧数据不额外生成零直径钻孔记录。
  if (drillMm > 0) {
    const did = board.nextId("drill_geometry", TBL.DrillGeometry);
    board.table("drill_geometry").add({
      id: did,
      drill_name: key,
      drill_type: "1",
      diameter_mm: String(dbu(drillMm)),
    });
    board.addNode(did, stackNode);
  }
  return stackId;
}
