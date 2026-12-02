import type { BoardEdit } from "../../board/boardEdit";
import type { ImportStats, KicadBoard } from "../types";
import { buildNetMaps, emptyStats, WriteCtx } from "./context";
import { writeNets } from "./nets";
import { writeConstraints } from "./constraints";
import { writeDiffPairs } from "./pairs";
import { writeStack } from "./stack";
import { writeTraces } from "./traces";
import { writeVias } from "./vias";
import { writeComponents } from "./components";
import { writeModels } from "./models";
import { writeGraphicsLines, writeGraphicsExtras } from "./graphics";
import { writeAreas } from "./areas";
import { writeCopper } from "./copper";

export function pushKicadToBoard(src: KicadBoard, edit: BoardEdit): ImportStats {
  const nets = buildNetMaps(src);
  const stats = emptyStats();
  const ctx: WriteCtx = {
    edit,
    board: edit,
    src,
    copper: Math.max(2, src.copperCount || 2),
    nets,
    stats,
    parentByRef: new Map(),
    compByRef: new Map(),
  };

  writeNets(ctx);
  writeConstraints(ctx, src);
  writeDiffPairs(ctx, src);
  writeStack(ctx);
  writeTraces(ctx, src);
  writeVias(ctx, src);
  writeComponents(ctx, src);
  writeModels(ctx, src);
  writeGraphicsLines(ctx);
  writeGraphicsExtras(ctx);
  writeAreas(ctx, src);
  writeCopper(ctx);

  stats.notes.push(
    `push: tracks=${stats.trackSegs} vias=${stats.viaWritten} places=${stats.placeWritten} pads=${stats.padWritten} pairs=${stats.pairWritten || 0}`,
  );
  return stats;
}
