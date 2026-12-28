/** 显式双 BRD 制片模式。两份源文件都必须经过完整的原生扫描和引用核验。 */
import fs from "node:fs";
import path from "node:path";
import { loadAllegroBoard } from "./scan.js";
import { AllegroImportError, type AllegroBoard, type AllegroSeg } from "./types.js";

// 回执只输送来源和摘要，所有几何都从两份 BRD 的正式对象链取得。
export function loadPair172(primary: string, receipt: string): AllegroBoard {
  const info = JSON.parse(fs.readFileSync(receipt, "utf8"));
  const plate = info.compat172;
  const status = info.archive_status;
  if (info.mode !== "paired-172" || !/^[0-9a-f]{64}$/.test(info.source) ||
      plate?.source !== info.source || !Array.isArray(status) || status.length !== 3 ||
      !/^17[.]2/.test(status[0]) || JSON.stringify(status) !== JSON.stringify(plate.status)) {
    throw new AllegroImportError("双 BRD 来源或更新状态不一致。");
  }
  const board = loadAllegroBoard(primary, { layout: 0x160100, digest: info.input });
  const other = path.join(path.dirname(receipt), "compat172", "plot-ready.brd");
  const artwork = loadAllegroBoard(other, { layout: 0x140400, digest: plate.input });
  combineArtwork172(board, artwork, status[2]);
  return board;
}

function inventory(board: AllegroBoard) {
  const groups = new Map<number,string>();
  const islands = new Set<number>();
  for (const p of board.pours) {
    if (!p.sourceBaseKey) continue;
    if (!p.sourceKey || !p.netName || !p.sourceOuter?.length || !p.sourceHoles || islands.has(p.sourceKey)) {
      throw new AllegroImportError("动态铜岛缺失来源或重键。");
    }
    // 组内永久 VOID 可以重排，弧方向、边序和孔的重数均须完全一致。
    const holes = p.sourceHoles.map(h => JSON.stringify(h)).sort();
    const key = JSON.stringify([p.layerIndex,p.netName,p.sourceOuter,holes]);
    if (groups.has(p.sourceBaseKey) && groups.get(p.sourceBaseKey) !== key) {
      throw new AllegroImportError("同一 BOUNDARY 的铜岛引用了不同编辑边界。");
    }
    groups.set(p.sourceBaseKey,key);
    islands.add(p.sourceKey);
  }
  const bridge = (s: AllegroSeg) => !!s.thermalIsland && islands.has(s.thermalIsland);
  // 比较固定对象的重数，升版后源键和底面局部基准可以变化。
  const fixed = [
    ...board.comps.map(c => ["C",c.refdes,c.packageName,c.xMm,c.yMm,c.onBottom]),
    ...board.pads.map(p => ["P",p.refdes,p.number,p.netName,p.xMm,p.yMm,p.sizeXMm,p.sizeYMm,p.drillMm,p.figType]),
    ...board.vias.map(v => ["V",v.netName,v.xMm,v.yMm,v.sizeMm,v.drillMm,v.layerFromIndex,v.layerToIndex]),
    ...board.segs.filter(s => !bridge(s)).map(s => ["T",s.netName,s.layerIndex,s.widthMm,s.x1Mm,s.y1Mm,
      s.x2Mm,s.y2Mm,s.isArc,s.cxMm,s.cyMm,s.radiusMm,s.clockwise]),
  ].map(v => JSON.stringify(v)).sort();
  const design = JSON.stringify([board.units.boardUnits,board.units.unitsDiv,board.layerNames,board.layerTypes,fixed]);
  return { bases: [...groups.values()].sort(), design, islands, bridge };
}

/** 只在全部校验成功后替换动态组，保留主板固定铜、普通走线及非铜对象。 */
export function combineArtwork172(board: AllegroBoard, plate: AllegroBoard, count: number): void {
  const a = inventory(board), b = inventory(plate);
  if (!(count > 0) || a.bases.length !== count || JSON.stringify(a.bases) !== JSON.stringify(b.bases)) {
    throw new AllegroImportError("双 BRD 动态边界或永久孔不一致。");
  }
  if (a.design !== b.design) throw new AllegroImportError("双 BRD 固定布线、放置、层叠或单位不一致。");
  const kept = board.pours.filter(p => !p.sourceBaseKey);
  const fixed = board.segs.filter(s => !a.bridge(s));
  const incoming = plate.segs.filter(b.bridge);
  const paths = new Set(fixed.map(s => s.sourcePathKey));
  const segments = new Set(fixed.map(s => s.sourceKey));
  // 不允许两个源键域中的碰撞把无关走线拼成同一路径。
  if (kept.some(p => p.sourceKey && b.islands.has(p.sourceKey)) ||
      incoming.some(s => paths.has(s.sourcePathKey) || segments.has(s.sourceKey))) {
    throw new AllegroImportError("双 BRD 铜岛或走线键冲突。");
  }
  board.pours = kept.concat(plate.pours.filter(p => p.sourceBaseKey));
  board.segs = fixed.concat(incoming);
  board.notes.push(`17.2 artwork: groups=${count} islands=${b.islands.size} bridges=${incoming.length} fixed=${fixed.length}`);
}
