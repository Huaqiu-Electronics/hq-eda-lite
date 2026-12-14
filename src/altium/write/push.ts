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
  {
    const meta = ctx.edit.table("project_meta");
    if (src.sheet.valid) {
      meta.add({ key: "altium_sheet_x_mm", value: String(src.sheet.xMm) });
      meta.add({ key: "altium_sheet_y_mm", value: String(src.sheet.yMm) });
    }
    // Internal Plane 负片开窗：正式 PlaneClearance / PULLBACKDISTANCE。
    // 不写 PlaneConnect Relief/Direct（热焊盘连通模式在导入侧屏蔽）。
    // 板级 All（焊盘默认）与 SCOPE=IsVia（过孔）分字段写入；禁混用单一 gap。
    const planeClr = (() => {
      let byName: (typeof src.rules)[number] | undefined;
      let byAll: (typeof src.rules)[number] | undefined;
      let allPri = Number.POSITIVE_INFINITY;
      for (const rule of src.rules) {
        if (rule.kind.toUpperCase() !== "PLANECLEARANCE" || !rule.enabled) continue;
        if (rule.name.toLowerCase() === "planeclearance") byName = rule;
        // Altium PRIORITY 越小越高；取最高优先的 All 作用域。
        if (rule.scopeAll && rule.priority < allPri) {
          allPri = rule.priority;
          byAll = rule;
        }
      }
      return (byName ?? byAll)?.gapMm ?? 0;
    })();
    const planeClrVia = (() => {
      let best: (typeof src.rules)[number] | undefined;
      let bestPri = Number.POSITIVE_INFINITY;
      for (const rule of src.rules) {
        if (rule.kind.toUpperCase() !== "PLANECLEARANCE" || !rule.enabled) continue;
        const s1 = rule.scope1.trim().toLowerCase();
        // 正式 SCOPE1EXPRESSION=IsVia / 含 IsVia（与 Via 阻焊挑规同口径）。
        if (s1 !== "isvia" && s1 !== "via" && !s1.includes("isvia")) continue;
        if (rule.priority < bestPri) {
          bestPri = rule.priority;
          best = rule;
        }
      }
      return best?.gapMm ?? 0;
    })();
    if (planeClr > 1e-9) {
      meta.add({ key: "altium_plane_clearance_mm", value: String(planeClr) });
    }
    if (planeClrVia > 1e-9) {
      meta.add({
        key: "altium_plane_clearance_via_mm",
        value: String(planeClrVia),
      });
    }
    if (src.planePullbackMm > 1e-9) {
      meta.add({
        key: "altium_plane_pullback_mm",
        value: String(src.planePullbackMm),
      });
    }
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