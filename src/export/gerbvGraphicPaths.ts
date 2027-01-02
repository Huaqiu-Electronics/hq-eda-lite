import { cellInt, cellNum } from "../../orm";
import { isUnplacedOwned } from "../board/objectViews";
import type { GerbvImage } from "./gerbvNative";
import { circlePoly, type SegInput } from "./geomSample";
import {
  MM_TO_DBU,
  dbuMm,
  mm,
  MASK_LAYER_TOP,
  MASK_LAYER_BOTTOM,
  defaultGraphicStrokeMm,
  SILK_LAYER_TOP,
} from "./gerbvCommon";
import { segFromRow, strokeSegs, strokePoly, plotRectOrderSegs } from "./gerbvShapeGeometry";
import type { GerbvSession } from "./gerbvSession";
import type { GerbvCopperState } from "./gerbvCopperPours";
import type { GerbvPadState } from "./gerbvPadState";

export const PATH_SHAPE_CIRCLE = 4;

export type GraphicPathRenderOpts = {
  skipLayers?: ReadonlySet<number>;
  onlyLayers?: ReadonlySet<number>;
  skipDrillSymbols?: boolean;
};

/** 统一绘制 graphic_path 与 line_figure，返回区域去重和负片描边所需的信息。 */
export function renderGraphicPaths(
  context: GerbvSession & GerbvCopperState & GerbvPadState,
  opts?: GraphicPathRenderOpts,
) {
  const skipLayers = opts?.skipLayers;
  const onlyLayers = opts?.onlyLayers;
  const allowStrokeLayer = (lid: number) =>
    (!onlyLayers || onlyLayers.has(lid)) && !skipLayers?.has(lid);
  const {
    proj,
    ensure,
    sampleOpts,
    isCopperKeepoutPlot,
    splitFullCircles,
    pins,
    maskAsPoly,
    pushMaskStrokeCircle,
    pushMaskStrokeSegs,
    planeNegLayerIds,
    altiumNegPlaneIds,
    exportProfile,
  } = context;
  const allegroNeg = (lid: number) =>
    exportProfile.vendor === "allegro" && planeNegLayerIds.has(lid) && !altiumNegPlaneIds.has(lid);
  // —— graphic_path：填充圆/多边形走 area_figure；此处一律描边（含闭合轮廓）——
  // source_shape_type=4 圆：按 diameter=min(w,h) parametric 两段半圆弧输出。
  // Altium（usage_raw 含 altium）：origin 是包围盒左下角，圆心 = origin + diam/2
  // （AD001 丝印圆 arc.cx/cy 与此一致；误用 origin 当圆心会整圈偏 -r，如 +5V 旁圆环）。
  // 勿把线宽抬到 ≥0.05：KiCad 填充 fp_poly 常带 width≈0.002 的“描边”，
  // 抬高后会在 area_figure 外包一圈假墨（jetson logo/OSHW F.Mask XOR）。
  const nc = "allegro_drill_stroke";
  const pathMeta = new Map<
    string,
    {
      layer: number;
      width: number;
      shape: number;
      ox: number;
      oy: number;
      diam: number;
      closed: boolean;
      profileStroke: boolean;
      usage: string;
    }
  >();
  for (const row of proj.rows("graphic_path")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    const wStore = cellNum(row, "width_mm");
    const hStore = cellNum(row, "height_mm");
    const diamStore =
      wStore > 0 && hStore > 0
        ? Math.min(wStore, hStore)
        : Math.max(wStore, hStore);
    const layer = cellInt(row, "layer_id");
    const rawW = mm(cellNum(row, "line_width_mm", 100000));
    const shape = cellInt(row, "source_shape_type");
    const usage = String(row.usage_raw || "").toLowerCase();
    // Allegro ROUTE_KEEPOUT 常挂在导体 layer_id 上；ETCH 验收不能画成正铜。
    if (isCopperKeepoutPlot(layer, usage)) continue;
    let ox = cellNum(row, "origin_x_mm");
    let oy = cellNum(row, "origin_y_mm");
    // Altium Arc/Circle：Texts/Tracks 同源，origin=bbox 左下，非圆心。
    if (shape === PATH_SHAPE_CIRCLE && diamStore > 0 && usage.includes("altium")) {
      ox += diamStore / 2;
      oy += diamStore / 2;
    }
    pathMeta.set(id, {
      layer,
      // Altium 正式表里的零线宽就是零孔径，不能套用缺省笔宽。
      width: usage===nc ? rawW : usage.includes("altium") ? Math.max(0, rawW) : defaultGraphicStrokeMm(layer, rawW),
      shape,
      ox,
      oy,
      diam: mm(diamStore),
      closed: cellInt(row, "is_closed") !== 0,
      profileStroke: layer === 3000 && (usage === "edge.cuts" || usage === "board_geometry"),
      usage,
    });
  }
  const pathSegs = new Map<string, (SegInput & { seq: number })[]>();
  for (const row of proj.rows("graphic_path_segment")) {
    const pid = String(row.graphic_path_id || "").trim();
    if (!pid || pid === "0") continue;
    if (!pathSegs.has(pid)) pathSegs.set(pid, []);
    const seg = segFromRow(
      row,
      "x1_mm",
      "y1_mm",
      "x2_mm",
      "y2_mm",
      "cx_mm",
      "cy_mm",
      "radius_mm"
    );
    pathSegs.get(pid)!.push({ ...seg, seq: cellInt(row, "seq_no") });
  }
  const strokeCirclePath = (
    img: GerbvImage,
    ox: number,
    oy: number,
    diamMm: number,
    widthMm: number,
    /** 正式路径已给定笔宽与中心线时保留两者，即使内孔被笔宽完全覆盖。 */
    preserveStroke = false,
  ) => {
    if (!(diamMm > 0)) return;
    const wIn = preserveStroke || context.fromKicad ? widthMm : Math.max(0.01, widthMm);
    // ox/oy 为 store DBU；diam/width 为 mm（与 pathMeta 一致）。
    const rGeomMm = diamMm * 0.5;
    // 只有按区域生成的实心圆需要从外径构造半圆笔画。
    // 描边圆与实心圆的外沿可能相同，中心线半径和光圈仍是不同的出片参数。
    let rPathMm = rGeomMm;
    let wMm = wIn;
    if (wIn + 1e-9 >= 2 * rGeomMm && !preserveStroke) {
      const outerMm = rGeomMm + wIn * 0.5;
      rPathMm = outerMm * 0.5;
      wMm = outerMm;
    }
    const rDbu = rPathMm * MM_TO_DBU;
    // splitFullCircles（Gerber 参数）：两段 180°；否则单段 360°（Altium G03）。
    const addArc = (img as unknown as { addArc?: Function }).addArc;
    if (typeof addArc === "function" && rDbu > 1e-3) {
      const xR = ox + rDbu;
      const xL = ox - rDbu;
      if (splitFullCircles) {
        addArc.call(
          img,
          dbuMm(ox),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          dbuMm(xL),
          dbuMm(oy),
          wMm,
          true,
        );
        addArc.call(
          img,
          dbuMm(ox),
          dbuMm(oy),
          dbuMm(xL),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          wMm,
          true,
        );
      } else {
        addArc.call(
          img,
          dbuMm(ox),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          wMm,
          false,
        );
      }
      return;
    }
    const poly = circlePoly(ox, oy, rDbu, sampleOpts.circleSegments);
    strokePoly(img, poly.xs, poly.ys, widthMm, preserveStroke || context.fromKicad);
  };
  // 以正式父子关系确定孔标，不能按邻近位置、孔径或图层文字推测工具号。
  const drillNodes = new Map<string,string>();
  const drillLabels = new Map<string,string>();
  if (!opts?.skipDrillSymbols && [...pathMeta.values()].some(p => p.usage === "allegro_drill_symbol")) {
    const nodes = proj.rows("object_node");
    for (const row of nodes) {
      const id = String(row.object_id);
      if (pathMeta.get(id)?.usage === "allegro_drill_symbol") drillNodes.set(String(row.id),id);
    }
    for (const row of nodes) {
      const id = drillNodes.get(String(row.parent_node_id));
      if (id) drillLabels.set(id,drillLabels.has(id) ? "" : String(row.object_id));
    }
  }
  const labels = new Map(proj.rows("graphic_label").map(r => [String(r.id),r]));
  function plotDrill(pid: string, img: GerbvImage, layer: number, x: number, y: number, d: number, w: number) {
    const label = labels.get(drillLabels.get(pid) ?? "");
    if (!label || !img.addFlashDrillSymbol || label.text?.length !== 1) return false;
    // 若用户编辑了文字的位置、旋转或字形，仍按两个普通图元分别绘制。
    if (cellInt(label,"layer_id") !== layer || cellNum(label,"origin_x_mm") !== x ||
        cellNum(label,"origin_y_mm") !== y || cellNum(label,"rotation_deg") || cellInt(label,"is_mirrored") ||
        label.stroke_font !== "allegro" || label.text_align !== "center" || label.text_baseline !== "center" ||
        mm(cellNum(label,"stroke_width_mm")) !== w ||
        // 字框边长是入库直径的一半。直径为奇数 nm 时，先还原整数 DBU 再取半，
        // 避免 d*1e6 的浮点误差把 510552.5 收成 510552（29 孔标 S）。
        ["font_size_mm","text_width_mm","text_height_mm"].some(k =>
          cellNum(label,k) !== Math.round(Math.round(d * MM_TO_DBU) / 2))) return false;
    let grid = 0;
    try { grid = Number(JSON.parse(label.properties_json || "{}").strokeGridMm); } catch { return false; }
    if (!img.addFlashDrillSymbol(dbuMm(x),dbuMm(y),d,w,label.text,grid)) return false;
    context.plottedDrillLabels.add(String(label.id));
    return true;
  }
  // NC 字体的方形单元和对齐方式由标签的正式字段给出。
  function toolSize(row: Record<string,string>, baseline: string) {
    const size = cellNum(row,"text_height_mm");
    if (!row.text || !(size > 0) || cellNum(row,"rotation_deg") || cellInt(row,"is_mirrored") ||
        cellInt(row,"is_inverted") || cellInt(row,"is_bold") || cellInt(row,"is_italic") ||
        row.stroke_font !== "allegro" || row.text_align !== "center" || row.text_baseline !== baseline ||
        cellNum(row,"font_size_mm") !== size || cellNum(row,"text_width_mm") !== size*row.text.length) return 0;
    return mm(size);
  }
  // 无边框的工具号直接使用孔心和居中字框，不创建空路径或虚构父对象。
  for (const [id,row] of labels) {
    if (opts?.skipDrillSymbols) break;
    if (row.font_family !== "Allegro NC" || isUnplacedOwned(pins.owners,id)) continue;
    const size = toolSize(row,"center"), width = mm(cellNum(row,"stroke_width_mm"));
    if (!size || !(width > 0)) continue;
    const img = ensure(cellInt(row,"layer_id"));
    if (img.addFlashDrillPaths?.(mm(cellNum(row,"origin_x_mm")),mm(cellNum(row,"origin_y_mm")),width,
        [],{text:row.text,x:0,y:-size/2,size})) context.plottedDrillLabels.add(id);
  }
  // 只处理导入器显式声明的孔标树。同心、相交或同层的其他图元均独立绘制。
  const grouped = new Set<string>();
  if (!opts?.skipDrillSymbols && [...pathMeta.values()].some(m => m.usage === nc)) {
    const rows = proj.rows("object_node");
    const roots = new Map<string,string>();
    const children = new Map<string,string[]>();
    for (const row of rows) {
      const id = String(row.object_id);
      if (pathMeta.get(id)?.usage !== nc) continue;
      if (!row.parent_node_id || row.parent_node_id === "0") roots.set(String(row.id),id);
    }
    for (const row of rows) {
      const root = roots.get(String(row.parent_node_id));
      if (!root) continue;
      if (!children.has(root)) children.set(root,[]);
      children.get(root)!.push(String(row.object_id));
    }
    for (const root of roots.values()) flashGroup(root,children.get(root) ?? []);
  }

  // 先完整验证，再一次性标记已画对象。编辑后不满足条件时仍走普通图元流程。
  function flashGroup(root: string, children: string[]) {
    const m = pathMeta.get(root)!;
    if (!(m.width >= 0)) return;
    const paths: number[][][] = [];
    let labelId: string | undefined;
    let label: { text: string; x: number; y: number; size: number } | undefined;
    for (const id of [root,...children]) {
      if (isUnplacedOwned(pins.owners,id)) return;
      const row = labels.get(id);
      if (row) {
        const size = toolSize(row,"baseline");
        if (labelId || !size || cellInt(row,"layer_id") !== m.layer ||
            mm(cellNum(row,"stroke_width_mm")) !== m.width) return;
        labelId = id;
        label = { text: row.text, size, x: mm(cellNum(row,"origin_x_mm")-m.ox),
          y: mm(cellNum(row,"origin_y_mm")-m.oy) };
        continue;
      }
      const p = pathMeta.get(id), segs = pathSegs.get(id);
      if (!p || p.usage !== nc || p.shape !== 3 || p.layer !== m.layer || p.width !== m.width ||
          p.ox !== m.ox || p.oy !== m.oy || !segs?.length) return;
      segs.sort((a,b) => a.seq-b.seq);
      const first = segs[0]!;
      let x = first.x1, y = first.y1;
      const points = [[mm(x-m.ox),mm(y-m.oy)]];
      for (const seg of segs) {
        if (seg.st !== 1 || seg.seq !== points.length-1 || seg.x1 !== x || seg.y1 !== y) return;
        x = seg.x2;
        y = seg.y2;
        points.push([mm(x-m.ox),mm(y-m.oy)]);
      }
      if (p.closed && (x !== first.x1 || y !== first.y1)) return;
      paths.push(points);
    }
    if (!ensure(m.layer).addFlashDrillPaths?.(mm(m.ox),mm(m.oy),m.width,paths,label)) return;
    grouped.add(root);
    for (const id of children) grouped.add(id);
    if (labelId) context.plottedDrillLabels.add(labelId);
  }
  let hasProfileStrokes = false;
  for (const [pid, m] of pathMeta) {
    if (!allowStrokeLayer(m.layer)) continue;
    if (grouped.has(pid) || isUnplacedOwned(pins.owners, pid)) continue;
    // 失去完整对象树的零宽 NC 图元不能回退成有宽度的铜线。
    if (m.usage===nc && !(m.width>0)) continue;
    // KiCad 填充 poly 仍描边（常见 width=0.01）；跳过会在 Mask logo 等处留下
    // 1px file1_only 细缝。仅跳过真正零宽占位。勿把缺省线宽抬到 ≥0.05。
    // Altium 整圆的显式零宽是零孔径走刀。V5 标记闭合，Lite 用圆形类型表示闭合。
    const altiumCircle = m.shape === PATH_SHAPE_CIRCLE && m.usage === "altium_arc" && m.diam > 0;
    if (m.closed && !altiumCircle && !(m.width > 1e-9)) continue;
    // BOARD_GEOMETRY 的 graphic_path 已经给出中心线及正式笔宽，圆与折线须使用同一支笔。
    const boardStroke = m.usage === "board_geometry";
    if (m.shape === PATH_SHAPE_CIRCLE && m.diam > 0) {
      if (m.usage === "allegro_drill_symbol" && plotDrill(pid,ensure(m.layer),m.layer,m.ox,m.oy,m.diam,m.width)) continue;
      if (
        maskAsPoly &&
        (m.layer === MASK_LAYER_TOP || m.layer === MASK_LAYER_BOTTOM)
      ) {
        // PlotSolderMaskLayer：未填充圆走 TransformShapeToPolygon 后并入 min_width。
        pushMaskStrokeCircle(m.layer, m.ox, m.oy, m.diam, m.width);
      } else {
        strokeCirclePath(
          ensure(m.layer),
          m.ox,
          m.oy,
          m.diam,
          m.width,
          // KiCad 制造导入已将填充圆分入 area_figure。此处是 graphic_path
          // 的显式描边圆，G02 沿原半径走刀，圆光圈使用原笔宽。
          boardStroke || exportProfile.vendor === "kicad" || m.usage.includes("altium"),
        );
      }
      hasProfileStrokes ||= m.profileStroke;
      continue;
    }
    const segs = pathSegs.get(pid);
    if (!segs || !segs.length) continue;
    segs.sort((a, b) => a.seq - b.seq);
    // 线宽来自正式路径，不能按验收光栅分辨率扩大细线。
    const strokeW = m.width;
    // 底阻焊闭合 AA 矩形描边：PlotRect 角序（V5；054）。顶阻焊勿改。
    const strokeSegList =
      m.closed && m.layer === 1001 ? plotRectOrderSegs(segs) : segs;
    if (
      maskAsPoly &&
      (m.layer === MASK_LAYER_TOP || m.layer === MASK_LAYER_BOTTOM)
    ) {
      pushMaskStrokeSegs(m.layer, strokeSegList, strokeW, m.closed);
    } else {
      // 层上已声明的板图、装配定位描边不能被通用绘图最小笔宽放大。
      strokeSegs(ensure(m.layer), strokeSegList, strokeW, sampleOpts,
        boardStroke || context.fromKicad || m.usage === "allegro_placement" || m.usage.includes("altium"),
        allegroNeg(m.layer));
    }
    hasProfileStrokes ||= m.profileStroke;
  }

  // —— line_figure（同 graphic_path：描边）——
  const lineMeta = new Map<string, { layer: number; width: number }>();
  for (const row of proj.rows("line_figure")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    const layer = cellInt(row, "layer_id");
    const rawW = mm(cellNum(row, "line_width_mm", 100000));
    lineMeta.set(id, {
      layer,
      width: defaultGraphicStrokeMm(layer, rawW),
    });
  }
  const lineSegs = new Map<string, (SegInput & { seq: number })[]>();
  for (const row of proj.rows("line_figure_segment")) {
    const fid = String(row.line_figure_id || "").trim();
    if (!fid || fid === "0") continue;
    if (!lineSegs.has(fid)) lineSegs.set(fid, []);
    const seg = segFromRow(
      row,
      "x1_mm",
      "y1_mm",
      "x2_mm",
      "y2_mm",
      "cx_mm",
      "cy_mm",
      "radius_mm"
    );
    lineSegs.get(fid)!.push({ ...seg, seq: cellInt(row, "seq_no") });
  }
  for (const [fid, segs] of lineSegs) {
    if (isUnplacedOwned(pins.owners, fid)) continue;
    const m = lineMeta.get(fid) || {
      layer: SILK_LAYER_TOP,
      width: 0.12,
    };
    if (!allowStrokeLayer(m.layer)) continue;
    if (!segs.length) continue;
    segs.sort((a, b) => a.seq - b.seq);
    if (
      maskAsPoly &&
      (m.layer === MASK_LAYER_TOP || m.layer === MASK_LAYER_BOTTOM)
    ) {
      pushMaskStrokeSegs(m.layer, segs, m.width, false);
    } else {
      strokeSegs(ensure(m.layer), segs, m.width, sampleOpts, context.fromKicad, allegroNeg(m.layer));
    }
  }

  return { pathMeta, strokeCirclePath, hasProfileStrokes };
}
