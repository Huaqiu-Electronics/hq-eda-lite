import type { BoardEdit } from "../../board/boardEdit.js";
import type { ImportStats } from "../../kicad/types.js";
import type { AltiumBoard } from "../types.js";
import { buildNetMaps, emptyStats, WriteCtx } from "./context.js";
import { writeCopper } from "./copper.js";
import {
  writeBodies,
  writeBoardOutline,
  writeComponentCopperOpenings,
  writeGraphics,
  writeKeepoutAreas,
  writeSoldermaskEdgeOpenings,
} from "./graphics.js";
import { writeModels } from "./models.js";
import { writePads } from "./pads.js";
import { writeNetClasses, writePairs } from "./pairs.js";
import { writeNets } from "./nets.js";
import { writeRules } from "./rules.js";
import { noteView, writeStack } from "./stack.js";
import { writeTraces } from "./traces.js";
import { writeVias } from "./vias.js";
import { writeComponents } from "./components.js";
import { writeFonts } from "./fonts.js";

export function pushAltiumToBoard(
  src: AltiumBoard,
  edit: BoardEdit,
): ImportStats {
  const nets = buildNetMaps(src);
  const stats = emptyStats();
  const ctx: WriteCtx = {
    edit,
    board: edit,
    src,
    copper: Math.max(2, src.copperCount || 2),
    nets,
    stats,
    compNodeByIndex: new Map(),
    compIdByIndex: new Map(),
    parentByRef: new Map(),
    fontIdByKey: new Map(),
  };

  writeStack(ctx);
  // 供 toGerbv 对阻焊/锡膏闪点做 f32 trunc（铜层用裸坐标，见 scan xMmMask）。
  if (src.sheet.valid) {
    const meta = ctx.edit.table("project_meta");
    meta.add({ key: "altium_sheet_x_mm", value: String(src.sheet.xMm) });
    meta.add({ key: "altium_sheet_y_mm", value: String(src.sheet.yMm) });
  }
  stats.notes.push(noteView(src));
  writeFonts(ctx, src);
  writeNets(ctx);
  writeTraces(ctx, src);
  writeVias(ctx, src);
  writeComponents(ctx, src);
  writePads(ctx, src);
  writeGraphics(ctx, src);
  writeBoardOutline(ctx, src);
  writeKeepoutAreas(ctx, src);
  writeSoldermaskEdgeOpenings(ctx, src);
  writeComponentCopperOpenings(ctx, src);
  writeBodies(ctx, src);
  writeCopper(ctx);
  writeRules(ctx, src);
  writeNetClasses(ctx, src);
  writePairs(ctx, src);
  writeModels(ctx, src);

  stats.notes.push(
    `push: tracks=${stats.trackSegs} vias=${stats.viaWritten} places=${stats.placeWritten} pads=${stats.padWritten} pours=${stats.pourWritten} pairs=${stats.pairWritten || 0}`,
  );
  stats.notes.push(...src.notes.slice(0, 5));
  return stats;
}