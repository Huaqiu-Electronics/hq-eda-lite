import type { BoardEdit } from "../../board/boardEdit.js";
import type { ImportStats } from "../../kicad/types.js";
import type { AllegroBoard } from "../types.js";
import { buildNetMaps, emptyStats, type WriteCtx } from "./context.js";
import { writeNets } from "./nets.js";
import { writePads } from "./pads.js";
import { writeStack } from "./stack.js";
import { writeTraces } from "./traces.js";
import { writeVias } from "./vias.js";
import { writePours } from "./pours.js";
import { writeGfx } from "./gfx.js";

export function pushAllegroToBoard(src: AllegroBoard, edit: BoardEdit): ImportStats {
  const stats = emptyStats();
  const ctx: WriteCtx = {
    edit,
    board: edit,
    src,
    copper: Math.max(2, src.copperCount || 2),
    nets: buildNetMaps(src),
    stats,
  };
  writeStack(ctx);
  writeNets(ctx);
  writePours(ctx);
  writeTraces(ctx);
  writeVias(ctx);
  writePads(ctx);
  writeGfx(ctx);
  stats.notes.push(
    `push: tracks=${stats.trackSegs} vias=${stats.viaWritten} places=${stats.placeWritten} pads=${stats.padWritten} pours=${stats.pourWritten ?? 0} gfx=${src.gfx.length}`,
  );
  stats.notes.push(...src.notes);
  return stats;
}
