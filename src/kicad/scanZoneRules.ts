/** KiCad 叠层、铜区和网络类的源规则解析。所有填充按源层分组后再处理旧版描边。 */
import { atomAt, child, children, head, prop1, type KicadNode } from "./sexp";
import { numReal, readNetId, readNetName, readPts } from "./scanUtil";
import { dbu, expandZoneLayers, mapKicadLayer } from "./layers";
import { readZoneIslands, readZoneThermal } from "./zoneRules";
import { inflateLegacyZoneFills, LEGACY_STROKED_FILL_MAX_VERSION } from "./legacyZoneFill";
import type { KicadBoard, KicadNetClass, KicadZone, KicadZoneFill } from "./types";

/**
 * 从 `(layers …)` 抽出物理序铜名（与 Gerber L 序一致）。
 * 格式：`(N "Name" signal|power|mixed|jumper)` 或旧式 `(N Name signal)`。
 */
export function readCopperLayerNames(layers: KicadNode): string[] {
  const names: string[] = [];
  for (const k of layers.kids.slice(1)) {
    if (!k.isList) continue;
    const a1 = atomAt(k, 1);
    const a2 = atomAt(k, 2);
    const name = /\.Cu/i.test(a1) ? a1 : a2;
    const typ = (/\.Cu/i.test(a1) ? a2 : atomAt(k, 3)).toLowerCase();
    if (!name || !/\.Cu/i.test(name)) continue;
    if (
      typ !== "signal" &&
      typ !== "power" &&
      typ !== "mixed" &&
      typ !== "jumper"
    ) {
      continue;
    }
    names.push(name);
  }
  return names;
}

/** 对应 parseOutlinePoints 的 SHAPE_LINE_CHAIN::Append。每个外环、孔和岛单独建链。 */
function readZonePts(node: KicadNode) {
  const pts = readPts(node);
  let count = 0;
  for (const p of pts) {
    // 仅跳过与上一顶点重合的直线终点。弧参数属于到达边，往返桥会再次经过同一点。
    const prev = pts[count - 1];
    if (!p.isArc && prev && dbu(prev.xMm) === dbu(p.xMm) && dbu(prev.yMm) === dbu(p.yMm))
      continue;
    pts[count++] = p;
  }
  pts.length = count;
  return pts;
}

/** 目标层和填充岛使用同一导体名，在旧版描边外扩之前合并同层别名。 */
export function zoneLayerName(name: string, board: KicadBoard): string {
  const id = mapKicadLayer(name, board.copperCount, board.copperLayerNames);
  if (id === undefined || id >= board.copperCount) return name;
  return board.copperLayerNames[id] ?? name;
}

/** KiCad parseZONE 的 GetFirstLayer 先遍历铜叠层，再按 TechAndUserUIOrder 选择工艺层。 */
function firstZoneLayer(targets: string[], board: KicadBoard): string {
  if (targets.length === 1) return targets[0];
  let first = "";
  let index = board.copperCount;
  for (const name of targets) {
    const id = mapKicadLayer(name, board.copperCount, board.copperLayerNames);
    if (id !== undefined && id < index) {
      index = id;
      first = name;
    }
  }
  if (first) return first;
  // 只需排到最后一个制造层。后面的用户层没有可写的 Gerber 缓存。
  const tech = ["F.Adhes", "B.Adhes", "F.Paste", "B.Paste", "F.SilkS", "B.SilkS", "F.Mask", "B.Mask"];
  return tech.find(name => targets.includes(name)) ?? "";
}

export function parseZone(node: KicadNode, board: KicadBoard): KicadZone {
  const { version } = board;
  const layersNode = child(node, "layers");
  const layers: string[] = [];
  if (layersNode) {
    for (let i = 1; i < layersNode.kids.length; i++) {
      const a = atomAt(layersNode, i);
      if (a) layers.push(a);
    }
  }
  const layer = prop1(node, "layer") || layers[0] || "";
  const keepout = child(node, "keepout");
  let keepoutRules = "";
  if (keepout) {
    const parts: string[] = [];
    for (const k of keepout.kids.slice(1)) {
      if (!k.isList) continue;
      parts.push(`${head(k)}=${atomAt(k, 1)}`);
    }
    keepoutRules = parts.join(";");
  }
  // 翻转坐标仍遍历同一批点，写 BASE 时按原 polygon 的长度还原独立闭环。
  const polygons = children(node, "polygon").map(readZonePts);
  const outline = polygons.flat();
  const source = layers.length ? layers : layer ? [layer] : [];
  const targets = expandZoneLayers(source, board.copperCount);
  const physical = [...new Set(targets.map(name => zoneLayerName(name, board)))];
  const defaultLayer = firstZoneLayer(physical, board);
  let fills: KicadZoneFill[] = [];
  for (const fp of children(node, "filled_polygon")) {
    fills.push({
      layer: zoneLayerName(prop1(fp, "layer") || defaultLayer, board),
      pts: readZonePts(fp),
    });
  }
  // legacy(v5) 描边填充缓存：与 KiCad 读取时一致，实际铜 = 缓存 + min_thickness/2 外扩。
  const strokedNode = child(node, "filled_areas_thickness");
  // 旧文件的显式 no 关闭描边。新文件按版本直接采用实际填充。
  const strokedFill = !(strokedNode && atomAt(strokedNode, 1) === "no") && version <= LEGACY_STROKED_FILL_MAX_VERSION;
  const minThick = Number(prop1(node, "min_thickness") || 0);
  if (strokedFill && !keepout && fills.length) {
    fills = inflateLegacyZoneFills(fills, layer, minThick);
  }
  // 只读取 KiCad 的显式泪滴属性，不根据名称或优先级推断普通铜区。
  const attr = child(node, "attr");
  const drop = attr && child(attr, "teardrop");
  const dropType = drop && prop1(drop, "type");
  const rules: Record<string, unknown> = {};
  // 优先级属于整个 zone，各目标层共享。缺省时保留 Lite 的同级排序。
  const priority = prop1(node, "priority");
  if (priority) {
    const value = Number(priority);
    if (!Number.isSafeInteger(value)) throw new Error("KiCad zone priority 无效");
    rules.priority = value;
  }
  for (const key of [
    "connect_pads",
    "min_thickness",
    "filled_areas_thickness",
    "fill",
    "hatch_thickness",
    "hatch_gap",
    "hatch_orientation",
    "hatch_smoothing_level",
    "hatch_smoothing_value",
    "hatch_border_algorithm",
    "hatch_min_hole_area",
  ]) {
    const c = child(node, key);
    if (c) rules[key] = c.kids.slice(1).map((k) => (k.isList ? head(k) : k.atom));
  }
  // KiCad 旧文件可能保留改名前的网号。铜区、所有岛和条件铜环须用同一个网。
  // 显式空名表示无网，新网仅保留名称，不能借用已分配给别的网的旧编号。
  const explicitName = child(node, "net_name");
  const netName = explicitName ? atomAt(explicitName, 1) : readNetName(node);
  const netId = explicitName
    ? (netName && board.nets.find(net => net.name === netName)?.id) || 0
    : readNetId(node);
  return {
    rules: { ...rules, ...readZoneThermal(node), ...readZoneIslands(node) },
    uuid: (prop1(node, "uuid") || prop1(node, "tstamp")).toLowerCase(),
    netId,
    netName,
    layer: keepout ? layer : physical[0] ?? layer,
    // 禁布区保留其原始层集合。普通铜区同一物理层只能建立一个 BASE。
    layers: keepout ? source : physical,
    isKeepout: !!keepout,
    keepoutRules,
    outline,
    isTeardrop: dropType === "padvia" || dropType === "track_end",
    polygonSizes: polygons.map(points => points.length),
    fills,
  };
}

export function parseNetClass(node: KicadNode): KicadNetClass {
  const nc: KicadNetClass = {
    name: atomAt(node, 1) || prop1(node, "name"),
    hasClearance: false,
    clearanceMm: 0,
    hasWidth: false,
    traceWidthMm: 0,
    hasViaDia: false,
    viaDiaMm: 0,
    hasViaDrill: false,
    viaDrillMm: 0,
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
    netNames: [],
  };
  const set = (key: string, field: keyof KicadNetClass, has: keyof KicadNetClass) => {
    const c = child(node, key);
    if (!c) return;
    const v = numReal(atomAt(c, 1));
    (nc as any)[has] = true;
    (nc as any)[field] = v;
  };
  set("clearance", "clearanceMm", "hasClearance");
  set("trace_width", "traceWidthMm", "hasWidth");
  set("track_width", "traceWidthMm", "hasWidth");
  set("via_dia", "viaDiaMm", "hasViaDia");
  set("via_diameter", "viaDiaMm", "hasViaDia");
  set("via_drill", "viaDrillMm", "hasViaDrill");
  set("diff_pair_width", "dpWidthMm", "hasDpWidth");
  set("diff_pair_gap", "dpGapMm", "hasDpGap");
  set("diff_pair_via_gap", "dpViaGapMm", "hasDpViaGap");
  set("microvia_dia", "microDiaMm", "hasMicroDia");
  // 旧式板内网络类使用 uvia_drill。
  set("uvia_drill", "microDrillMm", "hasMicroDrill");
  set("microvia_drill", "microDrillMm", "hasMicroDrill");
  for (const a of children(node, "add_net")) {
    const name = atomAt(a, 1);
    if (name) nc.netNames.push(name);
  }
  return nc;
}
