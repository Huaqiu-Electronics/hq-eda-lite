/** ASCII Polygon、独立 Region、孔与板框。板框和曲线沿用通用 VX 解析。 */
import { hatchedOverlay, invalidMaskBase, altiumLayerFromName, altiumMinPolygonArea, altiumNeckWidthMm, altiumPourIndex, fillPtsFromVxProps } from "./primScan.js";
import { asciiBool, asciiLenAu, asciiLenMm, asciiLenMmFlash, asciiNetName, noteCopperLayer } from "./asciiFields.js";
import { auToMmRaw, type PropMap } from "./util.js";
import { bindRegionAngles } from "./types.js";
import type { AltiumPad, AltiumPoly, AltiumPt, AltiumRegion, AltiumSheet } from "./types.js";
import { polygonGrid } from "./polygonGrid.js";

export function commitAsciiPolygon(
  props: PropMap,
  netNames: string[],
  polys: AltiumPoly[],
  state: { maxMidIdx: number; hasBottom: boolean },
): boolean {
  // 始终占位：Region POLYGON= 是 Polygon 记录序，跳过会挂错岛（同二进制 Polygons6）。
  const empty: AltiumPoly = {
    name: "",
    netName: "",
    altiumLayer: 1,
    pts: [],
    holes: [],
    islands: [],
  };
  if (asciiBool(props.get("KEEPOUT") ?? "") || asciiBool(props.get("SHELVED") ?? "")) {
    polys.push(empty);
    return false;
  }
  const layer = altiumLayerFromName(props.get("LAYER") ?? "");
  if (layer <= 0) {
    polys.push(empty);
    return false;
  }
  // 只有纯直线、可精确还原 AU 的输入才进入整数折返消减。
  const pts = polygonGrid(props) ?? [];
  // 带圆弧的源顶点仍需按 KIND 和圆心属性解析，不取端点连成弦。
  if (!pts.length) fillPtsFromVxProps(props, asciiLenMm, pts);
  if (pts.length < 3) {
    polys.push(empty);
    return false;
  }
  // 此处仅构造编辑边界。岛和孔由后续 Region 记录按源下标归并。
  const poly: AltiumPoly = {
    invalidMaskBase: invalidMaskBase(props, layer),
    hatchedOverlay: hatchedOverlay(props, layer),
    pourIndex: altiumPourIndex(props),
    neckWidthMm: altiumNeckWidthMm(props, asciiBool(props.get("REMOVENECKS") ?? ""), "mil"),
    minPolygonArea: altiumMinPolygonArea(props, asciiBool(props.get("REMOVEISLANDSBYAREA") ?? "")),
    removeDead: asciiBool(props.get("REMOVEDEAD") ?? ""),
    name: (props.get("NAME") ?? "").trim(),
    netName: asciiNetName(netNames, props.get("NET") ?? ""),
    altiumLayer: layer,
    pts,
    holes: [],
    islands: [],
  };
  noteCopperLayer(layer, state);
  polys.push(poly);
  return true;
}

/** 按本条记录的声明读取，旧记录无计数时由连续键终止。缺失坐标不能补为零。 */
function regionCount(props: PropMap, key: string): number {
  const raw = props.get(key)?.trim();
  if (raw == null) return props.size;
  return /^\+?[0-9]+$/.test(raw) ? Math.min(Number(raw), props.size) : 0;
}

/** 岛主环 MV 和内环 HnV 均使用整数 AU，按同一序号配对 X 和 Y。 */
function regionRing(props: PropMap, prefix: string, countKey: string): AltiumPt[] {
  const count = regionCount(props, countKey);
  const pts: AltiumPt[] = [];
  for (let i = 0; i < count; i++) {
    const x = props.get(`${prefix}X${i}`);
    const y = props.get(`${prefix}Y${i}`);
    if (x == null || y == null) break;
    pts.push({
      xMm: auToMmRaw(Number.parseFloat(x)),
      yMm: auToMmRaw(Number.parseFloat(y)),
      isArc: false,
      cxMm: 0,
      cyMm: 0,
      radiusMm: 0,
      clockwise: false,
    });
  }
  return pts;
}

/** H 编号仅在本岛有效，不能跨岛续接。 */
function fillHolesFromHnVxProps(props: PropMap, holes: AltiumPt[][]): void {
  const count = regionCount(props, "HOLECOUNT");
  for (let h = 0; h < count; h++) {
    if (!props.has(`H${h}VX0`) && !props.has(`HOLE${h}VERTEXCOUNT`)) break;
    const hole = regionRing(props, `H${h}V`, `HOLE${h}VERTEXCOUNT`);
    if (hole.length >= 3) holes.push(hole);
  }
}

/**
 * ShapeBased 的第 i 条弧从 VX[i] 到 VX[i+1]，末段回到 VX[0]。
 * 保留每个显式接缝及其 AU 精度，即便它与上一点只相差一个源单位。
 */
function indexedShapePoints(props: PropMap): AltiumPt[] | undefined {
  if (!asciiBool(props.get("ISSHAPEBASED") ?? "")) return;
  const n = Number(props.get("MAINCONTOURVERTEXCOUNT"));
  if (!Number.isInteger(n) || n < 2 || n > props.size) return;
  const mm = (key: string) => auToMmRaw(asciiLenAu(props.get(key) ?? ""));
  const pts: AltiumPt[] = [];
  for (let i = 0; i < n; ++i) {
    if (!props.has(`VX${i}`) || !props.has(`VY${i}`)) return;
    pts.push({ xMm: mm(`VX${i}`), yMm: mm(`VY${i}`), isArc: false,
      cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false });
  }
  for (let i = 0; i < n; ++i) {
    if (Number(props.get(`KIND${i}`)) !== 1) continue;
    const cxMm = mm(`CX${i}`), cyMm = mm(`CY${i}`), radiusMm = mm(`R${i}`);
    const sa = Number(props.get(`SA${i}`)), ea = Number(props.get(`EA${i}`));
    // 整圆和无角度记录仍由通用 VX 解析器处理。
    if (!(radiusMm > 0) || !Number.isFinite(sa + ea) || (ea - sa) % 360 === 0) return;
    const s = sa * Math.PI / 180, e = ea * Math.PI / 180;
    const a = pts[i]!;
    // 入口向量在 SA→EA 弦方向的投影为正时，入口为 EA，按顺时针遍历。
    const clockwise = (a.xMm - cxMm) * (Math.cos(e) - Math.cos(s)) +
      (a.yMm - cyMm) * (Math.sin(e) - Math.sin(s)) > 0;
    const arrival = pts[(i + 1) % n]!;
    Object.assign(arrival, {isArc: true, clockwise, cxMm, cyMm, radiusMm});
    bindRegionAngles(arrival, sa, ea);
  }
  // 两个顶点也能以弧和弦或两条弧封闭。将末段的到达点显式放在尾部，
  // 保留该点绑定的圆心和起止角，起点本身没有入边。
  if (n === 2) {
    const a = pts[0]!, b = pts[1]!;
    if ((!a.isArc && !b.isArc) || (a.xMm === b.xMm && a.yMm === b.yMm)) return;
    pts.push(a);
    pts[0] = { xMm: a.xMm, yMm: a.yMm, isArc: false,
      cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false };
  }
  // 直线与弧共用相同的原点换算，返回前不量化绝对坐标。
  return pts;
}

export function commitAsciiRegion(
  props: PropMap,
  netNames: string[],
  regions: AltiumRegion[],
  state: { maxMidIdx: number; hasBottom: boolean },
  /** 已提交焊盘可立即确定组件。未解析的引用在焊盘读完后处理。 */
  pads?: AltiumPad[],
): boolean {
  const boardCutout = asciiBool(props.get("ISBOARDCUTOUT") ?? "");
  const keepout = asciiBool(props.get("KEEPOUT") ?? "");
  const v7 = props.get("V7_LAYER") ?? "";
  let altiumLayer = altiumLayerFromName(
    v7.trim() ? v7 : (props.get("LAYER") ?? ""),
  );
  if (altiumLayer <= 0) {
    altiumLayer = altiumLayerFromName(props.get("LAYER") ?? "");
  }
  if (altiumLayer <= 0 && !boardCutout) return false;
  // 与二进制 Regions6 头字段一致：父 Polygon 下标来自 POLYGON=，非 SUBPOLYINDEX。
  let polyIndex = -1;
  const polyTok = (props.get("POLYGON") ?? "").trim();
  if (polyTok && polyTok !== "-1") {
    const pidx = Number.parseInt(polyTok, 10);
    if (Number.isFinite(pidx) && pidx >= 0) polyIndex = pidx;
  }
  const mask = altiumLayer >= 35 && altiumLayer <= 38;
  // 独立实铜与阻焊共用主环和弧索引。原始 AU 留到扣除图纸原点后再量化。
  const copperRegion = altiumLayer >= 1 && altiumLayer <= 32 && polyIndex < 0 &&
    [0, 1].includes(Number(props.get("KIND") ?? 0));
  // 两点轮廓依赖索引中的弧段，普通点列无法表达回到起点的第二条弧。
  const twoEdges = Number(props.get("MAINCONTOURVERTEXCOUNT")) === 2;
  const indexed = twoEdges || boardCutout || (!keepout && (mask || copperRegion));
  const pts = (indexed && indexedShapePoints(props)) || [];
  // 板内开槽与外板框使用相同的 AU 精度，圆心、半径和端点不能单独吸附。
  const regionMm = boardCutout ? asciiLenMmFlash : asciiLenMm;
  if (!pts.length) fillPtsFromVxProps(props, regionMm, pts);
  if (pts.length < 3) {
    for (const pt of regionRing(props, "MV", "MAINCONTOURVERTEXCOUNT")) pts.push(pt);
  }
  if (pts.length < 3) {
    for (let i = 0; props.has(`LOCATION.X${i}`) || props.has(`X${i}`); i++) {
      const xKey = `LOCATION.X${i}`;
      pts.push({
        xMm: regionMm(
          props.has(xKey) ? (props.get(xKey) ?? "") : (props.get(`X${i}`) ?? ""),
        ),
        yMm: regionMm(
          props.get(`LOCATION.Y${i}`) ?? props.get(`Y${i}`) ?? "",
        ),
        isArc: false,
        cxMm: 0,
        cyMm: 0,
        radiusMm: 0,
        clockwise: false,
      });
    }
  }
  if (pts.length < 3) return false;
  const holes: AltiumPt[][] = [];
  // 主环校验通过后才能接收内环，防止孔独立变成实心区域。
  fillHolesFromHnVxProps(props, holes);
  // COMPONENT= 优先；PADINDEX 先记下标（Region 常夹在 Pads 流中，提交时 pads 未齐）。
  let compIndex = -1;
  const compTok = (props.get("COMPONENT") ?? "").trim();
  if (compTok && compTok !== "-1") {
    // 器件索引为零也有效，缺省值与首个器件应当区分。
    const cidx = Number.parseInt(compTok, 10);
    if (Number.isFinite(cidx) && cidx >= 0) compIndex = cidx;
  }
  let padIndex: number | undefined;
  const padTok = (props.get("PADINDEX") ?? "").trim();
  if (padTok && padTok !== "-1") {
    const pidx = Number(padTok);
    // Region 的 PADINDEX 以 1 为首个焊盘，零值不引用任何焊盘。
    if (Number.isSafeInteger(pidx) && pidx > 0) padIndex = pidx - 1;
  }
  if (compIndex < 0 && padIndex != null && pads && padIndex < pads.length) {
    const pci = pads[padIndex]!.compIndex;
    if (pci >= 0) compIndex = pci;
  }
  const maskModeTok = (props.get("SOLDERMASKEXPANSIONMODE") ?? "None")
    .trim()
    .toLowerCase();
  const solderMaskExpMode =
    maskModeTok === "manual" ? 2 : maskModeTok === "rule" ? 1 : 0;
  // 阻焊和锡膏扩展模式独立，不能从一面的显式设置推断另一项。
  const pasteModeTok = (props.get("PASTEMASKEXPANSIONMODE") ?? "")
    .trim()
    .toLowerCase();
  const region: AltiumRegion = {
    name: (props.get("NAME") ?? "").trim(),
    kind: Number.parseInt((props.get("KIND") ?? "0").trim() || "0", 10),
    altiumLayer,
    netName: asciiNetName(netNames, props.get("NET") ?? ""),
    boardCutout,
    keepout,
    polyIndex,
    compIndex,
    padIndex,
    solderMaskExpMode,
    arcResolutionMm: props.has("ARCRESOLUTION")
      ? asciiLenMm(props.get("ARCRESOLUTION") ?? "")
      : 0.0127,
    pts,
    holes,
  };
  if (solderMaskExpMode === 2 && props.has("SOLDERMASKEXPANSION_MANUAL")) {
    region.solderMaskExpMm = asciiLenMm(props.get("SOLDERMASKEXPANSION_MANUAL") ?? "");
  }
  if (pasteModeTok) {
    region.pasteMaskExpMode =
      pasteModeTok === "manual" ? 2 : pasteModeTok === "rule" ? 1 : 0;
    if (region.pasteMaskExpMode === 2 && props.has("PASTEMASKEXPANSION_MANUAL")) {
      region.pasteMaskExpMm = asciiLenMm(props.get("PASTEMASKEXPANSION_MANUAL") ?? "");
    }
  }
  regions.push(region);
  noteCopperLayer(altiumLayer, state);
  return true;
}

/** 按已换算的焊盘下标补齐实铜的网络及器件归属。 */
export function resolveAsciiRegionCompFromPads(
  regions: AltiumRegion[],
  pads: AltiumPad[],
): void {
  if (!regions.length || !pads.length) return;
  for (const r of regions) {
    const pidx = r.padIndex;
    if (pidx == null || pidx < 0 || pidx >= pads.length) continue;
    const pad = pads[pidx]!;
    // ASCII 在焊盘附属铜轮廓上写 None 表示没有独立阻焊，开窗仍取同面的贴片焊盘。
    // 只有 PADINDEX 解析完成后才能区分所属轮廓和独立区域。显式 Rule、Manual 保持优先。
    if (r.kind === 0 && !r.keepout && !r.boardCutout && r.polyIndex < 0 &&
        !pad.thruHole && r.altiumLayer === pad.altiumLayer && (r.altiumLayer === 1 || r.altiumLayer === 32) &&
        r.solderMaskExpMode === 0) delete r.solderMaskExpMode;
    // 显式器件和网络各自优先。附属实铜按父焊盘取网，不按名称或空间位置配对。
    if ((r.compIndex ?? -1) < 0 && pad.compIndex >= 0) r.compIndex = pad.compIndex;
    if (r.kind === 0 && !r.boardCutout && !r.keepout && r.polyIndex < 0 && !r.netName) {
      r.netName = pad.netName;
    }
  }
}

/** Board 属性 KIND/VX/VY 序列 → 板框切割（ASCII 常无外框 Region）。 */
export function boardOutlineFromProps(boardProps: PropMap): AltiumRegion | null {
  // VX 中的起止角和弧向直接进入轮廓。弦化后无法从端点区分两个半圆。
  const pts: AltiumPt[] = [];
  fillPtsFromVxProps(boardProps, (s) => auToMmRaw(asciiLenAu(s)), pts, true);
  if (pts.length < 3) return null;
  return {
    name: "BoardOutline",
    kind: 0,
    altiumLayer: 0,
    netName: "",
    boardOutline: true,
    boardCutout: true,
    keepout: false,
    polyIndex: -1,
    pts,
    holes: [],
  };
}

/** 板框外接矩形包含弧段实际经过的轴向极值。仅端点会把两个半圆误判为线段。 */
export function applyOutlineSize(regions: AltiumRegion[], sheet: AltiumSheet): boolean {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  function include(x: number, y: number): void {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  // 顺时针区间改从终点逆时针遍历，跨零点时仍取原扫角。
  for (const region of regions) {
    if (!region.boardOutline) continue;
    for (const p of region.pts) {
      include(p.xMm, p.yMm);
      if (!p.isArc || !(p.radiusMm > 0) || !p.sweepDeg || p.entryDeg == null) continue;
      const start = p.entryDeg + Math.min(0, p.sweepDeg);
      const covers = (angle: number) =>
        ((angle - start) % 360 + 360) % 360 <= Math.abs(p.sweepDeg!);
      if (covers(0)) include(p.cxMm + p.radiusMm, p.cyMm);
      if (covers(90)) include(p.cxMm, p.cyMm + p.radiusMm);
      if (covers(180)) include(p.cxMm - p.radiusMm, p.cyMm);
      if (covers(270)) include(p.cxMm, p.cyMm - p.radiusMm);
    }
  }
  if (!(maxX - minX > 1e-6 && maxY - minY > 1e-6)) return false;
  // ORIGIN 定义所有制片物件共用的坐标系，和图纸显示范围相互独立。
  if (!sheet.originAu) {
    sheet.xMm = minX;
    sheet.yMm = minY;
  }
  sheet.widthMm = maxX - minX;
  sheet.heightMm = maxY - minY;
  sheet.valid = true;
  return true;
}
