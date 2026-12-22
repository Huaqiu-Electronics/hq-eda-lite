import { asciiLenAu } from "./asciiFields.js";
import { LayerType, mmToStore } from "./layers.js";
import { altiumPlotMmFromAu, type PropMap } from "./util.js";
import { TableId, type WriteCtx } from "./write/context.js";
import type { AltiumBoard } from "./types.js";

/** 只存在于扫描阶段。实际连接槽按 Altium 的 Plane 编号索引，不能按栈顺序取位。 */
export interface PlaneContact {
  slots: number;
  style: "direct" | "relief" | "noconnect";
  clearance: number;
  expansion: number;
  air: number;
  width: number;
  entries: number;
}

/** Pad 与 Via 的 CCS 至 CPL 布局相同，偏移分别从 67 和 31 起算。 */
export function binaryContact(b: Buffer, at: 31 | 67): PlaneContact | undefined {
  if (b.length < at + 30) return;
  const style = b[at] === 2 ? "direct" : b[at] === 1 ? "relief" : undefined;
  const len = (i: number) => altiumPlotMmFromAu(b.readInt32LE(at + i));
  // 无网孔只有隔离间隙时也能确定反焊盘。缺失样式不能用于任何有网孔。
  if (!style) return clearanceOnly(len(15));
  return { style, slots: b.readUInt16LE(at + 27), clearance: len(15),
    expansion: len(11), air: len(7), width: len(1), entries: b.readUInt16LE(at + 5) };
}

function clearanceOnly(clearance: number): PlaneContact | undefined {
  if (!(clearance > 0)) return;
  return { style: "noconnect", slots: -1, clearance, expansion: 0, air: 0, width: 0, entries: 0 };
}

/** 不能将缺省掩码解释为显式零；尺寸来自源对象已经求值的连接属性。 */
export function asciiContact(props: PropMap): PlaneContact | undefined {
  const clearance = altiumPlotMmFromAu(asciiLenAu(props.get("CPC") ?? ""));
  const style = props.get("CCS")?.trim().toLowerCase();
  if (style !== "direct" && style !== "relief" && style !== "noconnect") return clearanceOnly(clearance);
  const raw = props.get("CPL")?.trim();
  if (!raw || !/^\d+$/.test(raw) || Number(raw) > 65535 || !props.has("CPC")) return clearanceOnly(clearance);
  const len = (k: string) => altiumPlotMmFromAu(asciiLenAu(props.get(k) ?? ""));
  return { style, slots: Number(raw), clearance,
    expansion: len("CPR"), air: len("CAG"), width: len("CCW"), entries: ["CPR", "CAG", "CCW"].every(k => props.get(k)?.trim()) ? Number(props.get("CEN")) : 0 };
}

export interface PlaneOpening {
  layer: number;
  diameter: number;
  inner: number;
  gap: number;
}

/** 返回圆孔所在实际物理层上的开窗，尺寸均为 DBU。空反焊盘表示该层直接相连。 */
export function planeOpenings(board: AltiumBoard, contact: PlaneContact | undefined,
  net: string, drill: number, first: number, last: number): PlaneOpening[] {
  if (!contact || (contact.slots < 0 && net.trim()) || !(drill > 0) || !(contact.clearance > 0)) return [];
  const out: PlaneOpening[] = [];
  for (const [i, cu] of board.stack.copper.entries()) {
    const layer = LayerType.Conductor1 + i, bit = cu.altiumIndex - 39;
    if (!cu.isPlane || bit < 0 || bit >= 16 || layer < first || layer > last) continue;
    const connected = !!net.trim() && (contact.slots & (1 << bit)) !== 0;
    if (!connected || contact.style === "noconnect") {
      out.push({layer, diameter: mmToStore(drill + 2 * contact.clearance), inner: 0, gap: 0});
    } else if (contact.style === "direct") {
      out.push({layer, diameter: 0, inner: 0, gap: 0});
    } else {
      // 只发布能由四段闭合的四辐热隔离。奇数直径不能无损表示整数 DBU 半径。
      const inner = mmToStore(drill + 2 * contact.expansion);
      const diameter = inner + 2 * mmToStore(contact.air);
      const gap = mmToStore(contact.width);
      if (contact.entries !== 4 || contact.expansion < 0 || inner % 2 || gap % 2 || gap <= 0 || diameter <= inner ||
          inner <= 0 || 2 * gap * gap >= inner * inner) return [];
      out.push({layer, diameter, inner, gap});
    }
  }
  return out;
}

/** 仅用于导入缓存区分同外径、不同平面开窗的栈。导出只查正式几何。 */
export function openingKey(rows: PlaneOpening[]): string {
  return rows.map(r => `_p${r.layer}-${r.diameter}-${r.inner}-${r.gap}`).join("");
}

export function writeOpenings(ctx: WriteCtx, parent: string, first: number, rows: PlaneOpening[]) {
  for (const r of rows) {
    const id = ctx.edit.nextId("pad_geometry", TableId.PadGeometry);
    const d = String(r.diameter);
    ctx.edit.table("pad_geometry").add({
      id, layer_scope: "Inner_" + (r.layer - first), layer_id: String(r.layer),
      pad_use_type: r.inner ? "4" : "3", geometry_type: r.inner ? "5" : "2",
      shape_class: r.inner ? "custom" : "circle", width_mm: d, height_mm: d,
      diameter_mm: r.inner ? "0" : d, rotation_deg: r.inner ? "45" : "0",
    });
    ctx.edit.addNode(id, parent);
    if (!r.inner) continue;
    // 各瓣均为独立外环，按外圆逆时针、内圆顺时针闭合，不跨瓣连接。
    const w = r.gap / 2, ro = r.diameter / 2, ri = r.inner / 2;
    const x = (radius: number) => Math.round(Math.sqrt(radius * radius - w * w));
    let pts: [number, number][] = [[x(ro),w],[w,x(ro)],[w,x(ri)],[x(ri),w]];
    for (let q = 0; q < 4; q++) {
      const cid = ctx.edit.nextId("pad_geometry_contour", TableId.PadGeometryContour);
      ctx.edit.table("pad_geometry_contour").add({
        id: cid, pad_geometry_id: id, contour_type: "1", seq_no: String(q),
      });
      for (let k = 0; k < 4; k++) {
        const a = pts[k]!, b = pts[(k+1)%4]!;
        ctx.edit.table("pad_geometry_contour_segment").add({
          id: ctx.edit.nextId("pad_geometry_contour_segment", TableId.PadGeometryContourSegment),
          contour_id: cid, seq_no: String(k), segment_type: k % 2 ? "1" : "2",
          x1: String(a[0]), y1: String(a[1]), x2: String(b[0]), y2: String(b[1]),
          cx: "0", cy: "0", radius: String(k === 0 ? ro : k === 2 ? ri : 0),
          clockwise: k === 2 ? "1" : "0",
        });
      }
      pts = pts.map(([x,y]) => [-y,x]);
    }
  }
}
