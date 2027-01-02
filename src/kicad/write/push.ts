import type { BoardEdit } from "../../board/boardEdit";
import type { ImportStats, KicadBoard } from "../types";
import { buildNetMaps, emptyStats, WriteCtx } from "./context";
import { writeNets } from "./nets";
import { writeConstraints } from "./constraints";
import { writeDiffPairs } from "./pairs";
import { writeStack } from "./stack";
import { writeTraces } from "./traces";
import { writeVias } from "./vias";
import { writeModels } from "./models";
import { writeComponents } from "./components";
import { writeGraphicsLines, writeGraphicsExtras } from "./graphics";
import { writeAreas } from "./areas";
import { writeCopper } from "./copper";

/** 写入翻转后的毫米坐标。先建立板内网络及焊盘身份，再关联各层铜岛。
 * 编辑用途保留重铺规则。制造用途只依赖同一份源填充的实际轮廓。
 */
export function pushKicadToBoard(src: KicadBoard, edit: BoardEdit, purpose: "edit" | "gerber" = "edit"): ImportStats {
  const nets = buildNetMaps(src);
  const stats = emptyStats();
  const ctx: WriteCtx = {
    edit,
    board: edit,
    src,
    copper: Math.max(2, src.copperCount || 2),
    copperNames: src.copperLayerNames ?? [],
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
  writeComponents(ctx, src, purpose);
  // 仅编辑工程需要 STEP 实体，制片导入不读取外部模型。
  if (purpose === "edit") writeModels(ctx, src);
  writeGraphicsLines(ctx);
  writeGraphicsExtras(ctx);
  writeAreas(ctx, src, purpose);
  // 两种用途都写 BASE 和 ACTUAL，不能按焊盘连通方式替换已保存的铜岛。
  writeCopper(ctx, purpose);

  stats.notes.push(
    `push: tracks=${stats.trackSegs} vias=${stats.viaWritten} places=${stats.placeWritten} pads=${stats.padWritten} pairs=${stats.pairWritten || 0}`,
  );
  return stats;
}
