import type { BoardEdit } from "../../board/boardEdit.js";
import type { ImportStats } from "../../kicad/types.js";
import type { AltiumBoard } from "../types.js";
import { buildNetMaps, emptyStats, WriteCtx } from "./context.js";
import { writeCopper } from "./copper.js";
import {
  writeBodies,
  writeBoardOutline,
  writeGraphics,
} from "./graphics.js";
import {
  writeKeepoutAreas,
  writeComponentCopperOpenings,
} from "./graphicAreas.js";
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
  source: AltiumBoard,
  edit: BoardEdit,
): ImportStats {
  // 器件背面的孤立 Polygon Cutout 不产生阻焊开窗，也不能遮挡焊盘开窗。
  // 只依据 Region 类型、Polygon 引用和器件层面；保留同面及板级阻焊区域。
  const regions = source.regions.filter((region) => {
    const layer = region.altiumLayer;
    if (region.kind !== 1 || region.polyIndex >= 0 || region.keepout || region.boardCutout ||
      (layer !== 37 && layer !== 38)) return true;
    const owner = source.comps[region.compIndex ?? -1];
    return !owner || owner.onBottom === (layer === 38);
  });
  const src = regions.length === source.regions.length ? source : { ...source, regions };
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
    fontIdByKey: new Map(),
  };

  const gridNm = writeStack(ctx);
  // 记录设计原点。各层不再按焊盘外形重新量化中心。
  {
    const meta = ctx.edit.table("project_meta");
    if (src.sheet.valid) {
      // X45 毫米坐标不能唯一反解为 AU。只保留源文件同时声明的两个原点分量。
      if (src.sheet.originAu) {
        meta.add({ key: "altium_origin_x_au", value: String(src.sheet.originAu.x) });
        meta.add({ key: "altium_origin_y_au", value: String(src.sheet.originAu.y) });
      }
      meta.add({ key: "altium_sheet_x_mm", value: String(src.sheet.xMm) });
      meta.add({ key: "altium_sheet_y_mm", value: String(src.sheet.yMm) });
    }
    // Internal Plane 负片开窗：正式 PlaneClearance / PULLBACKDISTANCE / PLANE{n}NETNAME。
    // PlaneConnect：仅记录 style；Relief 热焊盘宏仍屏蔽（一律圆开窗）；Direct+单网同网免开窗。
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
    // Scoped 平面规则全量（PLANECONNECT/PLANECLEARANCE，ENABLED=TRUE，按 PRIORITY 升序）。
    // 导出侧对每个焊盘/过孔按顺序求值 SCOPE1EXPRESSION（Altium 查询语法子集），
    // 首条命中即用其 clearance/connect + Relief 几何（PAD./VIA. 分流）；
    // 无命中回退既有板级字段。正式规则字段，禁启发。
    {
      const list = src.rules
        .filter(
          (r) =>
            r.enabled &&
            (r.kind.toUpperCase() === "PLANECLEARANCE" ||
              r.kind.toUpperCase() === "PLANECONNECT"),
        )
        .sort((a, b) => a.priority - b.priority)
        .map((r) => ({
          k: r.kind.toUpperCase() === "PLANECONNECT" ? "con" : "clr",
          n: r.name,
          p: r.priority,
          s: r.scope1,
          g: r.gapMm > 1e-9 ? r.gapMm : 0,
          st: (r.style || "").trim(),
          sp: (r.stylePad || "").trim(),
          sv: (r.styleVia || "").trim(),
          pga: r.padReliefAirgapMm ?? 0,
          pcw: r.padReliefConductorMm ?? 0,
          pen: r.padReliefEntries ?? 0,
          pex: r.padReliefExpansionMm ?? 0,
          vga: r.viaReliefAirgapMm ?? 0,
          vcw: r.viaReliefConductorMm ?? 0,
          ven: r.viaReliefEntries ?? 0,
          vex: r.viaReliefExpansionMm ?? 0,
        }));
      if (list.length > 0) {
        // 表达式为 Altium 查询语法（or/and、单引号串），无 `|`；JSON 可安全入 meta。
        meta.add({ key: "altium_plane_rules", value: JSON.stringify(list) });
      }
    }
    if (src.planePullbackMm > 1e-9) {
      meta.add({
        key: "altium_plane_pullback_mm",
        value: String(src.planePullbackMm),
      });
    }
    // PlaneConnect：仅 All/All（PRIORITY 越小越高）；Relief 热焊盘宏仍屏蔽。
    {
      let best: (typeof src.rules)[number] | undefined;
      let bestPri = Number.POSITIVE_INFINITY;
      for (const rule of src.rules) {
        if (rule.kind.toUpperCase() !== "PLANECONNECT" || !rule.enabled) continue;
        if (!rule.scopeAll) continue;
        if (rule.priority < bestPri) {
          bestPri = rule.priority;
          best = rule;
        }
      }
      if (best) {
        const style = (best.style ?? "").trim();
        const padSt = (best.stylePad || style).trim();
        const viaSt = (best.styleVia || style).trim();
        if (style) meta.add({ key: "altium_plane_connect_style", value: style });
        if (padSt) meta.add({ key: "altium_plane_connect_pad_style", value: padSt });
        if (viaSt) meta.add({ key: "altium_plane_connect_via_style", value: viaSt });
        // Relief 热焊盘几何：RELIEFAIRGAP / RELIEFCONDUCTORWIDTH / RELIEFENTRIES。
        // PAD./VIA. 分流（AD013/074 All 规则各存 pad/via 参数）；缺省回退通用值。
        // 导出侧 toGerbv 据此对同网焊盘/过孔发 4-spoke 清铜。
        const padAir = best.padReliefAirgapMm ?? best.gapMm;
        const padCond = best.padReliefConductorMm ?? best.widthMm;
        const padEnt = best.padReliefEntries ?? best.minWidthMm;
        const padExp = best.padReliefExpansionMm ?? 0;
        const viaAir = best.viaReliefAirgapMm ?? best.gapMm;
        const viaCond = best.viaReliefConductorMm ?? best.widthMm;
        const viaEnt = best.viaReliefEntries ?? best.minWidthMm;
        const viaExp = best.viaReliefExpansionMm ?? 0;
        if (padAir > 1e-9) {
          meta.add({ key: "altium_plane_relief_pad_airgap_mm", value: String(padAir) });
        }
        if (padCond > 1e-9) {
          meta.add({ key: "altium_plane_relief_pad_conductor_mm", value: String(padCond) });
        }
        if (padEnt > 0) {
          meta.add({ key: "altium_plane_relief_pad_entries", value: String(Math.round(padEnt)) });
        }
        if (padExp > 1e-9) {
          meta.add({
            key: "altium_plane_relief_pad_expansion_mm",
            value: String(padExp),
          });
        }
        if (viaAir > 1e-9) {
          meta.add({ key: "altium_plane_relief_via_airgap_mm", value: String(viaAir) });
        }
        if (viaCond > 1e-9) {
          meta.add({ key: "altium_plane_relief_via_conductor_mm", value: String(viaCond) });
        }
        if (viaEnt > 0) {
          meta.add({ key: "altium_plane_relief_via_entries", value: String(Math.round(viaEnt)) });
        }
        if (viaExp > 1e-9) {
          meta.add({
            key: "altium_plane_relief_via_expansion_mm",
            value: String(viaExp),
          });
        }
      }
      // 正式 SCOPE1EXPRESSION=IsVia 的 PlaneConnect 覆盖 via 风格（AD058）。
      let viaBest: (typeof src.rules)[number] | undefined;
      let viaPri = Number.POSITIVE_INFINITY;
      for (const rule of src.rules) {
        if (rule.kind.toUpperCase() !== "PLANECONNECT" || !rule.enabled) continue;
        if (rule.scope1.trim().toLowerCase() !== "isvia") continue;
        if (rule.priority < viaPri) {
          viaPri = rule.priority;
          viaBest = rule;
        }
      }
      const viaScoped = (viaBest?.style || viaBest?.styleVia || "").trim();
      if (viaScoped) {
        meta.add({ key: "altium_plane_connect_via_style", value: viaScoped });
      }
    }
    // 物理铜序 → 单网名；跳过 (No Net)/(Multiple Nets)。
    {
      const parts: string[] = [];
      for (let i = 0; i < src.stack.copper.length; i++) {
        const cu = src.stack.copper[i]!;
        if (!cu.isPlane) continue;
        const net = (cu.netName ?? "").trim();
        if (!net) continue;
        const up = net.toUpperCase();
        if (up === "(NO NET)" || up === "(MULTIPLE NETS)" || up === "NO NET") {
          continue;
        }
        parts.push(`${i}=${net}`);
      }
      if (parts.length > 0) {
        meta.add({ key: "altium_plane_nets", value: parts.join(";") });
      }
    }
    // 物理铜序 → Altium PLANE 槽号（n=altiumIndex−38）。CPL bit = 槽号−1，
    // 勿用物理平面出现序（AD009 IP2 实为 PLANE3）。
    {
      const parts: string[] = [];
      for (let i = 0; i < src.stack.copper.length; i++) {
        const cu = src.stack.copper[i]!;
        if (!cu.isPlane) continue;
        const slot = cu.altiumIndex - 38;
        if (slot >= 1 && slot <= 16) parts.push(`${i}=${slot}`);
      }
      if (parts.length > 0) {
        meta.add({ key: "altium_plane_slots", value: parts.join(";") });
      }
    }
    // 分割平面岛网：平面层 Polygon/Fill 的正式 NET。值格式
    // `physIdx=net1,net2;physIdx=...`（网名逗号分隔）；供导出侧同网判定
    //（NET 数>1→集合成员；Direct 免开窗）。禁点含多岛；非 (No Net) 一律整圆。
    {
      const parts: string[] = [];
      for (let i = 0; i < src.stack.copper.length; i++) {
        const cu = src.stack.copper[i]!;
        if (!cu.isPlane) continue;
        const nets = new Set<string>();
        for (const poly of src.polys) {
          if (poly.altiumLayer !== cu.altiumIndex) continue;
          for (const island of poly.islands) {
            const nm = (island.netName || poly.netName || "").trim();
            if (nm) nets.add(nm);
          }
          const nm = (poly.netName || "").trim();
          if (nm && poly.islands.length === 0) nets.add(nm);
        }
        for (const fill of src.fills) {
          if (fill.altiumLayer !== cu.altiumIndex) continue;
          const nm = (fill.netName || "").trim();
          if (nm) nets.add(nm);
        }
        if (nets.size === 0) continue;
        parts.push(`${i}=${[...nets].join(",")}`);
      }
      if (parts.length > 0) {
        meta.add({ key: "altium_plane_island_nets", value: parts.join(";") });
      }
    }
  }
  stats.notes.push(noteView(src));
  writeFonts(ctx, src);
  writeNets(ctx);
  writeTraces(ctx, src);
  writeVias(ctx, src, gridNm);
  writeComponents(ctx, src);
  writePads(ctx, src);
  writeGraphics(ctx, src);
  writeBoardOutline(ctx, src);
  writeKeepoutAreas(ctx, src);
  writeComponentCopperOpenings(ctx, src);
  writeBodies(ctx, src);
  writeCopper(ctx);
  writeNetClasses(ctx, src);
  writePairs(ctx, src);
  writeRules(ctx, src);
  writeModels(ctx, src);

  stats.notes.push(
    `push: tracks=${stats.trackSegs} vias=${stats.viaWritten} places=${stats.placeWritten} pads=${stats.padWritten} pours=${stats.pourWritten} pairs=${stats.pairWritten || 0}`,
  );
  stats.notes.push(...src.notes.slice(0, 5));
  return stats;
}