import type { KicadBoard } from "../types";
import { kicadPlotParamsToGlobalEntries } from "../pcbPlotParams";
import type { WriteCtx } from "./context";

function wid(mm: number) {
  return "Wid" + String(Number(mm.toPrecision(10)));
}
/** 网络绑定和矩阵必须使用相同的毫米值格式化方式，避免浮点尾数生成悬空引用。 */
function rf(mm: number) {
  return "RF-" + String(Number(mm.toPrecision(10)));
}
function viaName(dia: number, drill: number) {
  if (dia > 0 && drill > 0) return `Via${dia}x${drill}`;
  if (dia > 0) return `Via${dia}`;
  if (drill > 0) return `ViaDrill${drill}`;
  return "";
}

// 顺序对应 DesignRuleObjectType 的导体编号，板框与机械孔单独生成。
const CONDUCTOR_TYPES = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const BOARD_EDGE_COLS = [1, 2, 6, 7, 3, 4, 5, 10];
const BOARD_OUTLINE = 11;

export function writeConstraints(ctx: WriteCtx, src: KicadBoard) {
  const s = src.setup;
  // Default 网类提供未单独分配的网络间距，旧文件仍可回退到 setup。
  const defaultClass = src.netClasses.find(nc => nc.name === "Default" && nc.hasClearance);
  const clearance = defaultClass?.clearanceMm ?? (s.hasClearance ? s.clearanceMm : 0.2);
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
    // 网类引用的每个 RF 规则都要有可查询的导体矩阵；相同间距只生成一次。
    const spaces = new Map([[spaceName, clearance]]);
    for (const nc of src.netClasses) {
      if (nc.hasClearance) spaces.set(rf(nc.clearanceMm), nc.clearanceMm);
    }
    for (const [name, mm] of spaces) {
      if (!Number.isFinite(mm) || mm < 0 || mm > 2147.483647) throw new Error("KiCad 网类间距无效");
      // 同一规则覆盖每个实际导电层，每对对象只写上三角单元格。
      for (let layer = 0; layer < ctx.copper; layer++) {
        for (const [i, a] of CONDUCTOR_TYPES.entries()) {
          for (const b of CONDUCTOR_TYPES.slice(i)) {
            ctx.board.table("designrule_space").add({
              id: String(id++), object1: String(a), object2: String(b),
              space: String(mm), layer: String(layer), rulename: name,
            });
          }
        }
      }
    }
    // 保留兼容的板边保护值，导入报告明确说明其来源，不能用铜区间距推断板边。
    const edge = s.hasEdgeClearance ? s.edgeClearanceMm : 0.5;
    if (!s.hasEdgeClearance) ctx.stats.notes.push("KiCad 未指定板边间距，沿用 Lite 默认 0.5 mm，请核对工程规则");
    if (!Number.isFinite(edge) || edge < 0 || edge > 2147.483647) throw new Error("KiCad 板边间距无效");
    // 板边与异网间距即使数值相同也分开命名，避免修改 RF 矩阵时混入板边项。
    const edgeName = "EdgeClr" + String(Number(edge.toPrecision(10)));
    // 按 V5 的导电层编号保存板框规则，底层和内层可独立覆盖顶层。
    for (let layer = 0; layer < ctx.copper; layer++) for (const col of BOARD_EDGE_COLS) {
      ctx.board.table("designrule_space").add({
        id: String(id++),
        object1: String(BOARD_OUTLINE),
        object2: String(col),
        space: String(edge),
        layer: String(layer),
        rulename: edgeName,
      });
    }
  }

  // 五个间距默认项保存规则名，重铺时再按当前导体层解析单元格。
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
    // 源文件可只配置线宽或过孔。此时继续引用已写入的缺省间距。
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
  const { title, date, revision, company, comments } = src.sheet;
  // 原生标题栏保留变量引用，出片时由 KiCad 求值。
  if (title || date || revision || company || comments.length) {
    entries.push({ key: "kicad.text.title_block", value: JSON.stringify({ title, date, revision, company, comments }) });
  }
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
