import { slotReliefRings } from "../board/slotRelief.js";
import { asciiLenAu } from "./asciiFields.js";
import { LayerType, mmToStore } from "./layers.js";
import { altiumPlotMmFromAu, type PropMap } from "./util.js";
import { TableId, type WriteCtx } from "./write/context.js";
import type { AltiumBoard } from "./types.js";

/** 只存在于扫描阶段。实际连接槽按 Altium 的 Plane 编号索引，不能按栈顺序取位。 */
export interface PlaneContact {
  /** 圆形过孔的完整反焊盘直径，整数 DBU。与热隔离槽互相独立。 */
  viaClearDiameter?: number;
  slots: number;
  style: "direct" | "relief" | "noconnect";
  clearance: number;
  expansion: number;
  air: number;
  width: number;
  entries: number;
  /** 仅扫描期间保留的长圆热槽半尺寸，单位 DBU，半跨距的符号决定轴向。 */
  slot?: { span: number; outer: number; inner: number; spoke: number };
}

/** 先在整数 AU 内取半，再用 1 AU = 127/50 DBU 计算端圆和半辐宽。 */
function slotRelief(x: number, y: number, expansion: number, air: number, width: number) {
  if (!(x > 0 && y > 0 && x !== y && expansion >= 0 && air > 0 && width >= 2)) return;
  const dbu = (n: number) => Math.floor((n * 127 + 25) / 50);
  const inner = Math.floor(Math.min(x, y) / 2) + expansion;
  return {
    span: Math.sign(x - y) * dbu(Math.floor(Math.abs(x - y) / 2)),
    outer: dbu(inner + air), inner: dbu(inner), spoke: dbu(Math.floor(width / 2)),
  };
}

/** Pad 与 Via 的 CCS 至 CPL 布局相同，偏移分别从 67 和 31 起算。 */
export function binaryContact(b: Buffer, at: 31 | 67, slotAu = 0): PlaneContact | undefined {
  if (b.length < at + 30) return;
  const style = b[at] === 2 ? "direct" : b[at] === 1 ? "relief" : undefined;
  const len = (i: number) => altiumPlotMmFromAu(b.readInt32LE(at + i));
  // 无网孔只有隔离间隙时也能确定反焊盘。缺失样式不能用于任何有网孔。
  if (!style) return clearanceOnly(len(15));
  // 仅 APAD6 的长圆孔可带独立 X 轴，过孔及其它孔不读取该字段。
  const entries = b.readUInt16LE(at + 5);
  const slot = at === 67 && style === "relief" && entries === 4 && slotAu > 0
    ? slotRelief(slotAu, b.readInt32LE(45), b.readInt32LE(at+11), b.readInt32LE(at+7), b.readInt32LE(at+1))
    : undefined;
  return { style, slots: b.readUInt16LE(at + 27), clearance: len(15),
    expansion: len(11), air: len(7), width: len(1), entries, ...(slot ? {slot} : {}) };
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
  const au = (k: string) => asciiLenAu(props.get(k) ?? "");
  const len = (k: string) => altiumPlotMmFromAu(au(k));
  const entries = ["CPR", "CAG", "CCW"].every(k => props.get(k)?.trim()) ? Number(props.get("CEN")) : 0;
  // 长圆和矩形槽不能共用辐条模型。孔形、气隙和辐宽均从本焊盘取值。
  const slot = style === "relief" && entries === 4 && Number(props.get("HOLETYPE")) === 2
    ? slotRelief(au("HOLEWIDTH"), au("HOLESIZE"), au("CPR"), au("CAG"), au("CCW")) : undefined;
  return { style, slots: Number(raw), clearance,
    expansion: len("CPR"), air: len("CAG"), width: len("CCW"), entries, ...(slot ? {slot} : {}) };
}

export interface PlaneOpening {
  layer: number;
  diameter: number;
  inner: number;
  gap: number;
  /** 槽的局部 X 与 Y 跨度差，保留符号。圆的两轴相等。 */
  span?: number;
  rect?: boolean;
}

/** 返回钻孔所在实际物理层上的开窗，尺寸均为 DBU。空反焊盘表示该层直接相连。 */
export function planeOpenings(board: AltiumBoard, contact: PlaneContact | undefined,
  net: string, drill: number, first: number, last: number,
  slot = 0, rect = false): PlaneOpening[] {
  if (!contact || (contact.slots < 0 && net.trim()) || !(drill > 0) || !(contact.clearance > 0)) return [];
  const out: PlaneOpening[] = [];
  const span = slot > 0 ? mmToStore(slot) - mmToStore(drill) : 0;
  // 两轴分别按工程精度入库。避空由孔边外扩，热槽半径取短轴。
  const short = mmToStore(drill) + Math.min(span, 0);
  for (const [i, cu] of board.stack.copper.entries()) {
    const layer = LayerType.Conductor1 + i, bit = cu.altiumIndex - 39;
    if (!cu.isPlane || bit < 0 || bit >= 16 || layer < first || layer > last) continue;
    const connected = !!net.trim() && (contact.slots & (1 << bit)) !== 0;
    if (!connected || contact.style === "noconnect" || (rect && contact.style === "relief")) {
      const shape = slot > 0 ? { span, rect } : {};
      out.push({layer, diameter: contact.viaClearDiameter ?? short + 2 * mmToStore(contact.clearance), inner: 0, gap: 0, ...shape});
    } else if (contact.style === "direct") {
      out.push({layer, diameter: 0, inner: 0, gap: 0});
    } else {
      // 只发布能由四段闭合的四辐热隔离。奇数直径不能无损表示整数 DBU 半径。
      const relief = !rect && slot > 0 && contact.slot?.span ? contact.slot : undefined;
      const inner = relief ? 2 * relief.inner : short + 2 * mmToStore(contact.expansion);
      const diameter = relief ? 2 * relief.outer : inner + 2 * mmToStore(contact.air);
      const gap = relief ? 2 * relief.spoke : mmToStore(contact.width);
      const centers = relief ? 2 * relief.span : span;
      if (contact.entries !== 4 || contact.expansion < 0 || centers % 2 || inner % 2 || gap % 2 || gap <= 0 || diameter <= inner ||
          inner <= 0 || 2 * gap * gap >= inner * inner) return [];
      out.push({layer, diameter, inner, gap, ...(centers ? {span: centers} : {})});
    }
  }
  return out;
}

/** 仅用于导入缓存区分同外径、不同平面开窗的栈。导出只查正式几何。 */
export function openingKey(rows: PlaneOpening[]): string {
  return rows.map(r => `_p${r.layer}-${r.diameter}-${r.inner}-${r.gap}-${r.span ?? 0}-${Number(!!r.rect)}`).join("");
}

export function writeOpenings(ctx: WriteCtx, parent: string, first: number, rows: PlaneOpening[]) {
  for (const r of rows) {
    const id = ctx.edit.nextId("pad_geometry", TableId.PadGeometry);
    const span = r.span ?? 0;
    const shape = r.inner ? "custom" : r.rect ? "rect" : span ? "oval" : "circle";
    const type = r.inner ? 5 : r.rect ? 1 : span ? 4 : 2;
    ctx.edit.table("pad_geometry").add({
      id, layer_scope: "Inner_" + (r.layer - first), layer_id: String(r.layer),
      pad_use_type: r.inner ? "4" : "3", geometry_type: String(type), shape_class: shape,
      width_mm: String(r.diameter + Math.max(0, span)), height_mm: String(r.diameter - Math.min(0, span)),
      diameter_mm: type === 2 ? String(r.diameter) : "0", rotation_deg: r.inner && !span ? "45" : "0",
    });
    ctx.edit.addNode(id, parent);
    if (!r.inner) continue;
    if (span) {
      writeSlotRelief(ctx, id, r, span);
      continue;
    }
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

/** 沿槽轴切分热隔离环。两个端瓣各四段，两个侧瓣各八段，全部为独立外环。 */
function writeSlotRelief(ctx: WriteCtx, id: string, row: PlaneOpening, span: number) {
  const rings = slotReliefRings(span, row.diameter / 2, row.inner / 2, row.gap / 2);
  for (const [q, ring] of rings.entries()) {
    const cid = ctx.edit.nextId("pad_geometry_contour", TableId.PadGeometryContour);
    ctx.edit.table("pad_geometry_contour").add({
      id: cid, pad_geometry_id: id, contour_type: "1", seq_no: String(q),
    });
    // 每条边保留局部圆心和扫向，导出可逐段校验或直接绘制。
    for (const [i, e] of ring.entries()) {
      ctx.edit.table("pad_geometry_contour_segment").add({
        id: ctx.edit.nextId("pad_geometry_contour_segment", TableId.PadGeometryContourSegment),
        contour_id: cid, seq_no: String(i), segment_type: String(e.st),
        x1: String(e.x1), y1: String(e.y1), x2: String(e.x2), y2: String(e.y2),
        cx: String(e.cx), cy: String(e.cy), radius: String(e.rad), clockwise: e.cw ? "1" : "0",
      });
    }
  }
}
