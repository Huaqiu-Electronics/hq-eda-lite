import type { KicadBoard } from "../types";
import { kicadPlotParamsToGlobalEntries } from "../pcbPlotParams";
import type { WriteCtx } from "./context";

function wid(mm: number) {
  return "Wid" + String(Number(mm.toPrecision(10)));
}
function rf(mm: number) {
  return "RF-" + String(Number(mm.toPrecision(10)));
}
function viaName(dia: number, drill: number) {
  if (dia > 0 && drill > 0) return `Via${dia}x${drill}`;
  if (dia > 0) return `Via${dia}`;
  if (drill > 0) return `ViaDrill${drill}`;
  return "";
}

const CONDUCTOR_TYPES = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const BOARD_EDGE_COLS = [1, 2, 6, 7, 3, 4, 5, 10];
const BOARD_OUTLINE = 11;

export function writeConstraints(ctx: WriteCtx, src: KicadBoard) {
  const s = src.setup;
  const clearance = s.hasClearance ? s.clearanceMm : 0.2;
  const width = s.hasWidth ? s.traceWidthMm : 0.25;
  const viaDia = s.hasViaDia ? s.viaDiaMm : 0;
  const viaDrill = s.hasViaDrill ? s.viaDrillMm : 0;
  const spaceName = rf(clearance);

  const widths = new Set<number>();
  if (width > 0) widths.add(width);
  for (const w of s.trackWidths) if (w > 0) widths.add(w);
  let ruleId = 1;
  for (const w of [...widths].sort((a, b) => a - b)) {
    const minW =
      s.hasMinTrack && s.minTrackMm > 0 ? Math.min(w, s.minTrackMm) : w;
    ctx.board.table("designrule_track_width").add({
      id: String(ruleId++),
      layer: "",
      widthrulename: wid(w),
      defaultwidth: String(w),
      minwidth: String(minW),
      maxwidth: String(w),
      neckwidth: String(minW),
    });
  }

  if (!ctx.board.table("designrule_space").rows.length) {
    let id = 1;
    const add = (o1: number, o2: number, layer = "") => {
      ctx.board.table("designrule_space").add({
        id: String(id++),
        object1: String(o1),
        object2: String(o2),
        space: String(clearance),
        layer,
        rulename: spaceName,
      });
    };
    for (let i = 0; i < CONDUCTOR_TYPES.length; i++) {
      for (let j = i; j < CONDUCTOR_TYPES.length; j++) {
        add(CONDUCTOR_TYPES[i], CONDUCTOR_TYPES[j]);
      }
    }
    for (let i = 0; i < CONDUCTOR_TYPES.length; i++) {
      for (let j = i; j < CONDUCTOR_TYPES.length; j++) {
        add(CONDUCTOR_TYPES[i], CONDUCTOR_TYPES[j], "1");
      }
    }
    const edge = s.hasEdgeClearance ? s.edgeClearanceMm : 0.5;
    const edgeName = rf(edge);
    for (const col of BOARD_EDGE_COLS) {
      ctx.board.table("designrule_space").add({
        id: String(id++),
        object1: String(BOARD_OUTLINE),
        object2: String(col),
        space: String(edge),
        layer: "",
        rulename: edgeName,
      });
    }
  }

  for (const g of ctx.board.table("global").rows) {
    if (["17", "18", "19", "20", "21"].includes(g.id) || ["17", "18", "19", "20", "21"].includes(g.key)) {
      g.key = g.key || g.id;
      g.value = spaceName;
    }
  }

  for (const row of ctx.board.rows("constraint_net")) {
    row.samenetspace = spaceName;
    row.diffnetspace = spaceName;
    if (width > 0) row.widthrule = wid(width);
  }

  let classes = src.netClasses.slice();
  if (!classes.length && (s.hasClearance || s.hasWidth || s.hasViaDia)) {
    classes = [
      {
        name: "Default",
        hasClearance: true,
        clearanceMm: clearance,
        hasWidth: width > 0,
        traceWidthMm: width,
        hasViaDia: viaDia > 0,
        viaDiaMm: viaDia,
        hasViaDrill: viaDrill > 0,
        viaDrillMm: viaDrill,
        hasDpWidth: false,
        dpWidthMm: 0,
        hasDpGap: false,
        dpGapMm: 0,
        hasDpViaGap: false,
        dpViaGapMm: 0,
        hasMicroDia: false,
        microDiaMm: 0,
        hasMicroDrill: false,
        microDrillMm: 0,
        netNames: [...ctx.nets.idByName.keys()],
      },
    ];
  }

  let classId = 1;
  for (const nc of classes) {
    const memberIds = nc.netNames
      .map((n) => ctx.nets.idByName.get(n.trim()))
      .filter((id): id is number => !!id)
      .sort((a, b) => a - b);
    const cClear = nc.hasClearance ? nc.clearanceMm : clearance;
    const cWidth = nc.hasWidth ? nc.traceWidthMm : width;
    ctx.board.table("constraint_net_class").add({
      id: String(classId),
      name: nc.name || "Default",
      member: memberIds.join(" "),
      samenetspace: rf(cClear),
      diffnetspace: rf(cClear),
      widthrule: cWidth > 0 ? wid(cWidth) : "",
      defaultvia: viaName(
        nc.hasViaDia ? nc.viaDiaMm : viaDia,
        nc.hasViaDrill ? nc.viaDrillMm : viaDrill,
      ),
    });
    for (const id of memberIds) {
      const row = ctx.board
        .rows("constraint_net")
        .find((r) => r.id === String(id));
      if (row) {
        row.netclass = nc.name || "Default";
        row.samenetspace = rf(cClear);
        row.diffnetspace = rf(cClear);
        if (cWidth > 0) row.widthrule = wid(cWidth);
      }
    }
    classId++;
    ctx.stats.classWritten++;
    ctx.stats.netClassBound += memberIds.length;
  }

  // 将 KiCad pcbplotparams 写入 global，导出侧无需再扫 sibling .kicad_pcb。
  writeKicadPlotGlobals(ctx, src);
}

/** global 负 id 追加 kicad.plot.*；同键则覆盖 value。 */
function writeKicadPlotGlobals(ctx: WriteCtx, src: KicadBoard) {
  const entries = kicadPlotParamsToGlobalEntries(src.setup.plotParams);
  const table = ctx.board.table("global");
  let minId = 0;
  for (const r of table.rows) {
    const n = Number(r.id);
    if (Number.isFinite(n) && n < minId) minId = Math.trunc(n);
  }
  for (const { key, value } of entries) {
    const existing = table.rows.find((r) => String(r.key) === key);
    if (existing) {
      existing.value = value;
      continue;
    }
    minId -= 1;
    table.add({ id: String(minId), key, value });
  }
}
