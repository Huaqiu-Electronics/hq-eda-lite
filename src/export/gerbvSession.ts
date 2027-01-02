import { cellInt, type ProjectTables } from "../../orm";
import { loadGerbvNative, type GerbvImage } from "./gerbvNative";
import type { GeomSampleOpts } from "./geomSample";
import { parseAltiumPlaneRules, type PlaneRuleRow } from "./altiumPlaneScope";
import type { GerberExportOptions } from "./gerberExportProfile";
import { plotOriginFromKicadParams, resolveExportWithKicadPlot } from "./kicadGerberParams";
import { MM_TO_DBU, projectLooksLikeKicad, benchMark } from "./gerbvCommon";
import { pointInRing, pointInOrOnRing } from "./gerbvShapeGeometry";

/** 初始化一次导出的胶片配置、图层和绘图对象。 */
export function createGerbvSession(proj: ProjectTables, opts?: GerberExportOptions) {
  let tBench = process.hrtime.bigint();
  const gerbv = loadGerbvNative();
  // 厂商套（默认 kicad）+ 工程内 pcbplotparams（精度/aux/min_width/subtractmask…）。
  const { profile: exportProfile, plot: kicadPlot } = resolveExportWithKicadPlot(
    proj,
    opts,
  );
  // arcMaxSegLen：profile 为 mm；geomSample 与 DBU 坐标同单位 → ×1e6。
  const sampleOpts: GeomSampleOpts = {
    arcSteps: exportProfile.sample.arcSteps,
    circleSegments: exportProfile.sample.circleSegments,
    roundRectArcSteps: exportProfile.sample.roundRectArcSteps,
    arcMaxSegLenMm:
      exportProfile.sample.arcMaxSegLenMm > 0
        ? exportProfile.sample.arcMaxSegLenMm * MM_TO_DBU
        : 0,
  };
  const meta = new Map<
    number,
    { conductor: boolean; group: string; name: string; alias: string }
  >();
  for (const row of proj.rows("layer")) {
    const lid = cellInt(row, "layer_id");
    const name = String(row.logical_layer_name || row.cad_layer_name || "L" + lid);
    meta.set(lid, {
      conductor: cellInt(row, "is_conductor") !== 0,
      group: String(row.layer_group || ""),
      name,
      alias: name,
    });
  }
  // layer_stack.layer_name = 用户 alias（Top/L2…）；system_id 对齐 logical/cad 名
  for (const row of proj.rows("layer_stack")) {
    const sysId = String(row.system_id || "").trim();
    const alias = String(row.layer_name || "").trim();
    if (!sysId || !alias) continue;
    for (const m of meta.values()) {
      if (m.name === sysId || m.name.replace(/\s+/g, "") === sysId.replace(/\s+/g, "")) {
        m.alias = alias;
      }
    }
  }
  // Allegro plane films: dark pour → clear antipad (VOID/flash) → dark PIN/VIA
  // island. Pour runs first; pad/via dark flashes must still paint on planes.
  // KiCad power 层虽可标 Plane，Gerber 仍是正片铜+全量焊盘 flash（非 Cadence 按网过滤）。
  // 011 V5：In4/In6 function=Plane → 仅 pour 同网留 D03，其余焊盘全丢 → sig≈90。
  // plane 过滤改由 exportProfile.planePadNetFilter 控制（默认 KiCad=关）。
  const fromKicad =
    exportProfile.vendor === "kicad" || projectLooksLikeKicad(proj);
  const fromAltiumVendor = exportProfile.vendor === "altium";
  const planeLayerIds = new Set<number>();
  /**
   * Altium Internal Plane：金标为 Negative 开窗（板边 pullback + hole+2×PlaneClearance）。
   * PlaneConnect=Direct + 同网：免开窗；Relief 仍开窗（热焊盘走正式 RELIEF*，非成面/多岛启发）。
   * 禁 raw_geom / fill_options；禁点含多岛分组与热焊盘连通模式差别启发。
   */
  const altiumNegPlaneIds = new Set<number>();
  /** phys copper index → plane net name（仅单网；跳过 No/Multiple Nets）。 */
  const altiumPlaneNetByPhys = new Map<number, string>();
  const altiumPlaneNetByLid = new Map<number, string>();
  /** 平面层 Polygon/Fill 正式 NET 集合（分割面或单网 stale 纠正）。 */
  const altiumPlaneIslandNetsByPhys = new Map<number, Set<string>>();
  const altiumPlaneIslandNetsByLid = new Map<number, Set<string>>();
  /** 分割平面岛（copper_pour 正式轮廓+NET）。导出按点含判定 Direct 同网。 */
  type AltiumSplitIsland = {
    net: string;
    xs: number[];
    ys: number[];
    holes: { xs: number[]; ys: number[] }[];
  };
  const altiumSplitIslandsByLid = new Map<number, AltiumSplitIsland[]>();
  /** 平面对象网匹配：
   * - 有分割岛轮廓：点含某岛且岛 NET=objNet（AD082/019/013 分割平面）。
   * - 无分割岛时，有 PLANE{n}NETNAME 单网：精确匹配。
   * - 再否则平面层 Polygon/Fill NET 集合：objNet∈集合（AD057）。
   * - 否则不同网。 */
  const isAltiumPlaneSameNet = (
    lid: number,
    objNet: string,
    xMm?: number,
    yMm?: number,
  ): boolean => {
    const islands = altiumSplitIslandsByLid.get(lid);
    if (islands && islands.length > 0 && xMm != null && yMm != null) {
      // 嵌套分割岛：取面积最小的含点岛（正式 Polygon 轮廓），勿用外岛网。
      let best: AltiumSplitIsland | null = null;
      let bestArea = Infinity;
      for (const isl of islands) {
        if (!pointInOrOnRing(xMm, yMm, isl.xs, isl.ys)) continue;
        let inHole = false;
        for (const h of isl.holes) {
          if (pointInRing(xMm, yMm, h.xs, h.ys)) {
            inHole = true;
            break;
          }
        }
        if (inHole) continue;
        let area = 0;
        for (let i = 0, j = isl.xs.length - 1; i < isl.xs.length; j = i++) {
          area += isl.xs[j]! * isl.ys[i]! - isl.xs[i]! * isl.ys[j]!;
        }
        area = Math.abs(area) * 0.5;
        if (area < bestArea) {
          bestArea = area;
          best = isl;
        }
      }
      if (best) return best.net === objNet;
      // 岛外仍可能有源 PLANE 单网底色；只在源明确给出单网时回退。
      // No/Multiple Nets 不猜背景网，继续按异网开窗（AD082）。
      if (!altiumPlaneNetByLid.has(lid)) return false;
    }
    const planeNet = altiumPlaneNetByLid.get(lid);
    if (planeNet) return objNet === planeNet;
    const inets = altiumPlaneIslandNetsByLid.get(lid);
    if (inets && inets.size > 0) return inets.has(objNet);
    return false;
  };
  let altiumPlaneConnectPadDirect = false;
  let altiumPlaneConnectViaDirect = false;
  /** PlaneConnect 风格（pad/via 分流）：direct|relief|noconnect；缺省 relief。 */
  let altiumPlaneConnectPadStyle = "relief";
  let altiumPlaneConnectViaStyle = "relief";
  /** Relief 热焊盘几何（正式 RELIEFAIRGAP / RELIEFCONDUCTORWIDTH / RELIEFENTRIES / RELIEFEXPANSION；pad/via 分流）。 */
  let altiumPlaneReliefPadAirgapMm = 0;
  let altiumPlaneReliefPadConductorMm = 0;
  let altiumPlaneReliefPadExpansionMm = 0;
  /** Scoped 平面规则（PLANECONNECT/PLANECLEARANCE 全量，PRIORITY 升序）；空 = 无。 */
  let altiumPlaneRules: PlaneRuleRow[] = [];
  let altiumPlaneReliefPadEntries = 4;
  let altiumPlaneReliefViaAirgapMm = 0;
  let altiumPlaneReliefViaConductorMm = 0;
  let altiumPlaneReliefViaExpansionMm = 0;
  let altiumPlaneReliefViaEntries = 4;
  let altiumPlaneClearanceMm = 0;
  /** Via 专用 PlaneClearance（SCOPE=IsVia）；缺省回退板级 all。 */
  let altiumPlaneClearanceViaMm = 0;
  let altiumPlanePullbackMm = 0;
  let gridNm = 0, gridX = NaN, gridY = NaN;
  for (const row of proj.rows("project_meta")) {
    // 相对网格不会平移图纸。两个坐标显式存在才允许启用。
    if (row.key === "gerber_grid_nm") gridNm = Number(row.value);
    if (row.key === "altium_sheet_x_mm" && row.value?.trim()) gridX = Number(row.value);
    if (row.key === "altium_sheet_y_mm" && row.value?.trim()) gridY = Number(row.value);
    if (row.key === "altium_plane_clearance_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneClearanceMm = v;
    }
    if (row.key === "altium_plane_clearance_via_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneClearanceViaMm = v;
    }
    if (row.key === "altium_plane_pullback_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlanePullbackMm = v;
    }
    if (row.key === "altium_plane_connect_style") {
      const s = String(row.value || "").trim().toLowerCase();
      if (s === "direct" || s === "relief" || s.includes("noconnect")) {
        altiumPlaneConnectPadStyle = s.includes("noconnect") ? "noconnect" : s;
        altiumPlaneConnectViaStyle = altiumPlaneConnectPadStyle;
        altiumPlaneConnectPadDirect = s === "direct";
        altiumPlaneConnectViaDirect = s === "direct";
      }
    }
    if (row.key === "altium_plane_connect_pad_style") {
      const s = String(row.value || "").trim().toLowerCase();
      altiumPlaneConnectPadStyle = s.includes("noconnect") ? "noconnect" : s;
      altiumPlaneConnectPadDirect = s === "direct";
    }
    if (row.key === "altium_plane_connect_via_style") {
      const s = String(row.value || "").trim().toLowerCase();
      altiumPlaneConnectViaStyle = s.includes("noconnect") ? "noconnect" : s;
      altiumPlaneConnectViaDirect = s === "direct";
    }
    if (row.key === "altium_plane_relief_pad_airgap_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefPadAirgapMm = v;
    }
    if (row.key === "altium_plane_relief_pad_conductor_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefPadConductorMm = v;
    }
    if (row.key === "altium_plane_relief_pad_entries") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v >= 1) altiumPlaneReliefPadEntries = Math.round(v);
    }
    if (row.key === "altium_plane_relief_pad_expansion_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefPadExpansionMm = v;
    }
    if (row.key === "altium_plane_relief_via_airgap_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefViaAirgapMm = v;
    }
    if (row.key === "altium_plane_relief_via_conductor_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefViaConductorMm = v;
    }
    if (row.key === "altium_plane_relief_via_entries") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v >= 1) altiumPlaneReliefViaEntries = Math.round(v);
    }
    if (row.key === "altium_plane_relief_via_expansion_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefViaExpansionMm = v;
    }
    if (row.key === "altium_plane_nets") {
      // "physIdx=NetName;..."
      for (const part of String(row.value || "").split(";")) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        const phys = Number(part.slice(0, eq));
        const net = part.slice(eq + 1).trim();
        if (Number.isFinite(phys) && net) altiumPlaneNetByPhys.set(phys, net);
      }
    }
    if (row.key === "altium_plane_island_nets") {
      // 分割平面岛网："physIdx=net1,net2;..."（来自平面 Polygon/Fill 的正式 NET）。
      for (const part of String(row.value || "").split(";")) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        const phys = Number(part.slice(0, eq));
        const nets = part
          .slice(eq + 1)
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        if (Number.isFinite(phys) && nets.length > 0) {
          altiumPlaneIslandNetsByPhys.set(phys, new Set(nets));
        }
      }
    }
    if (row.key === "altium_plane_rules") {
      // Scoped 平面规则全量（JSON；导入侧按正式 SCOPE1EXPRESSION/PRIORITY 写入）。
      altiumPlaneRules = parseAltiumPlaneRules(String(row.value || ""));
    }
  }
  const netNameById = new Map<string, string>();
  /** net_id / net_name → NetClass 名列表（正式 constraint_net.netclass + constraint_net_class）。 */
  const netClassNamesByNetId = new Map<string, string[]>();
  const netClassNamesByNetName = new Map<string, string[]>();
  for (const nrow of proj.rows("constraint_net")) {
    const id = String(nrow.id ?? "");
    const name = String(nrow.netname ?? nrow.net_name ?? nrow.name ?? "").trim();
    if (id && name) netNameById.set(id, name);
    const cls = String(nrow.netclass ?? "").trim();
    if (cls) {
      if (id) {
        const arr = netClassNamesByNetId.get(id) ?? [];
        if (!arr.includes(cls)) arr.push(cls);
        netClassNamesByNetId.set(id, arr);
      }
      if (name) {
        const arr = netClassNamesByNetName.get(name) ?? [];
        if (!arr.includes(cls)) arr.push(cls);
        netClassNamesByNetName.set(name, arr);
      }
    }
  }
  for (const crow of proj.rows("constraint_net_class")) {
    const cname = String(crow.name ?? "").trim();
    if (!cname) continue;
    for (const mid of String(crow.member ?? "").split(/\s+/)) {
      if (!mid) continue;
      const arr = netClassNamesByNetId.get(mid) ?? [];
      if (!arr.includes(cname)) arr.push(cname);
      netClassNamesByNetId.set(mid, arr);
      const nname = netNameById.get(mid);
      if (nname) {
        const arr2 = netClassNamesByNetName.get(nname) ?? [];
        if (!arr2.includes(cname)) arr2.push(cname);
        netClassNamesByNetName.set(nname, arr2);
      }
    }
  }
  const planeNetClasses = (netIdStr: string): string[] => {
    const id = String(netIdStr || "");
    const byId = netClassNamesByNetId.get(id);
    if (byId && byId.length) return byId;
    const nname = netNameById.get(id) || "";
    return netClassNamesByNetName.get(nname) ?? [];
  };
  /** Cadence Suppress unconnected internal pads → layer_stack.via_suppressed. */
  const viaSuppressLayerIds = new Set<number>();
  /** photoplot Suppress unconnected internal pads YES → layer_stack.pin_suppressed=1。 */
  const pinSuppressLayerIds = new Set<number>();
  /** photoplot Suppress DYNAMIC → layer_stack.pin_suppressed=2。 */
  const dynamicSuppressLayerIds = new Set<number>();
  /** Plot negative → layer_stack.plot_negative（导入写入；导出不读 audit/）。 */
  const planeNegLayerIds = new Set<number>();
  /** 金标胶片 ETCH 在 PIN/VIA 之后：Clear 后再铺无孔碎岛。 */
  const etchAfterPadsLayerIds = new Set<number>();
  const filmOutlineLayerIds = new Set<number>();
  // 缺省工程仍在闪盘之前描边，只执行工程中显式保存的后置阶段。
  const outlineAfterPadsLayerIds = new Set<number>();
  const filmUndefZeroLayerIds = new Set<number>();
  const copperLids = [...meta.entries()]
    .filter(([, m]) => m.conductor)
    .sort((a, b) => a[0] - b[0])
    .map(([lid]) => lid);
  let cuStack = 0;
  /** 出片日志声明 OUTPUT-UNITS MM 的 Allegro 工程。 */
  let metricFilm = false;
  let inchCoordDigits = 0;
  for (const row of proj.rows("layer_stack")) {
    const typ = String(row.layer_type || "").toLowerCase();
    const func = String(row.function_name || "").toLowerCase();
    // Copper stack rows: signal/plane (lite) or Conductor + Signal/Plane (V5).
    const isCopperRow =
      typ === "signal" ||
      typ === "plane" ||
      typ === "conductor" ||
      func === "signal" ||
      func === "plane";
    if (!isCopperRow) continue;
    const alias = String(row.layer_name || "").trim();
    const physIdx = cuStack;
    const lid = copperLids[cuStack++];
    if (lid == null) break;
    if (alias) {
      const m = meta.get(lid);
      if (m) m.alias = alias;
    }
    const isPlaneRow = typ === "plane" || func === "plane";
    // plane 焊盘网过滤：只认 stack 的 plane 类型/功能，禁止层名 gnd|pwr 启发式
    //（ETCH 已把 L3_SIG1 等写成 signal；名启发会把正片 signal+pour 误当 plane）。
    if (exportProfile.planePadNetFilter && isPlaneRow) {
      planeLayerIds.add(lid);
    }
    if (fromAltiumVendor && isPlaneRow) {
      altiumNegPlaneIds.add(lid);
      const pnet = altiumPlaneNetByPhys.get(physIdx);
      if (pnet) altiumPlaneNetByLid.set(lid, pnet);
      const inets = altiumPlaneIslandNetsByPhys.get(physIdx);
      if (inets) altiumPlaneIslandNetsByLid.set(lid, inets);
    }
    if (Number(row.via_suppressed) === 1) {
      viaSuppressLayerIds.add(lid);
    }
    if (Number(row.pin_suppressed) === 1) {
      pinSuppressLayerIds.add(lid);
    }
    if (Number(row.pin_suppressed) === 2) {
      dynamicSuppressLayerIds.add(lid);
    }
    // Allegro 负片极性只认 FILM Plot negative，不依赖 ETCH 平面类型。
    if (Number(row.plot_negative) === 1 &&
        (exportProfile.vendor === "allegro" || planeLayerIds.has(lid) || isPlaneRow)) {
      planeNegLayerIds.add(lid);
      if (isPlaneRow) planeLayerIds.add(lid);
    }
    const fpc = String(row.fpc_layer || "");
    if (fpc.split(/\s+/).includes("etch_after_pads")) {
      etchAfterPadsLayerIds.add(lid);
    }
    if (fpc.split(/\s+/).includes("film_outline")) {
      filmOutlineLayerIds.add(lid);
      if (planeNegLayerIds.has(lid) && fpc.split(/\s+/).includes("outline_after_pads"))
        outlineAfterPadsLayerIds.add(lid);
    }
    if (fpc.split(/\s+/).includes("film_undef_zero")) {
      filmUndefZeroLayerIds.add(lid);
    }
    if (fpc.split(/\s+/).includes("film_metric")) metricFilm = true;
    for (const token of fpc.split(/\s+/)) {
      const digits = /^film_inch_digits_([1-5])$/.exec(token);
      if (digits) inchCoordDigits = Number(digits[1]);
    }
  }
  /** Direct + 同网：不写负片开窗（pad/via 分流；Relief=全开）。同网判定见 isAltiumPlaneSameNet。 */
  const skipAltiumPlaneClearance = (
    lid: number,
    netIdStr: string,
    kind: "pad" | "via",
  ): boolean => {
    if (kind === "pad" ? !altiumPlaneConnectPadDirect : !altiumPlaneConnectViaDirect) {
      return false;
    }
    const objNet = netNameById.get(String(netIdStr || "")) || "";
    return objNet.length > 0 && isAltiumPlaneSameNet(lid, objNet);
  };
  /**
   * 负片平面上某对象的连通模式（按正式 PlaneConnect 风格 + 网匹配）：
   *   "skip"    = 同网 Direct：免开窗（实心铜连通）
   *   "thermal" = 同网 Relief：发 4-spoke 热焊盘清铜
   *   "antipad" = 异网 / NoConnect / 无网：整圆（异形）清铜
   * 同网判定：分割岛点含正式 NET，否则 PLANE 单网 / 岛网集合。
   */
  const planeConnectMode = (
    lid: number,
    netIdStr: string,
    kind: "pad" | "via",
    styleOverride?: string,
    xMm?: number,
    yMm?: number,
  ): "skip" | "thermal" | "antipad" => {
    const style = (
      styleOverride != null && styleOverride.trim()
        ? styleOverride.trim().toLowerCase()
        : kind === "pad"
          ? altiumPlaneConnectPadStyle
          : altiumPlaneConnectViaStyle
    );
    const objNet = netNameById.get(String(netIdStr || "")) || "";
    const sameNet = objNet.length > 0 && isAltiumPlaneSameNet(lid, objNet, xMm, yMm);
    if (!sameNet) return "antipad";
    if (style === "direct") return "skip";
    if (style === "noconnect") return "antipad";
    return "thermal"; // relief（缺省）
  };
  /**
   * 负片平面热焊盘清铜：金标 `%AMTHDn*` + Gerber primitive 7（rot 45°）。
   * 正式 OD=hole+2×(RELIEFEXPANSION+RELIEFAIRGAP)（AD079/013/009/074/062）；
   * ID=OD−2×air；宏 Gap 参数=RELIEFCONDUCTORWIDTH。禁 Gap≡Width 启发式、
   * 禁 max(盘,antipad)/hole+2×PlaneClearance hub、禁 FreePoly 弦近似。
   */
  const emitPlaneThermal = (
    img: GerbvImage,
    cx: number,
    cy: number,
    padDiam: number,
    airgapMm: number,
    spokeWidthMm: number,
    _entries: number,
  ): void => {
    const thermal = (img as unknown as { addFlashThermal?: Function })
      .addFlashThermal;
    const air = Math.max(airgapMm, 1e-4);
    const gap = Math.max(spokeWidthMm > 1e-9 ? spokeWidthMm : air, 1e-4);
    const outerDiam = padDiam;
    const innerDiam = outerDiam - 2 * air;
    // Altium 负片平面金标把开窗/热焊盘画成 Dark（无 LPC）。比对器忽略
    // FilePolarity，LPC 热焊盘在空画布上会被擦成无墨（AD019 InP THOVALD）。
    if (!(innerDiam > 1e-9) || !(outerDiam > innerDiam)) {
      img.addFlashCircle(cx, cy, outerDiam, false);
      return;
    }
    if (typeof thermal === "function") {
      (thermal as Function).call(
        img,
        cx,
        cy,
        outerDiam,
        innerDiam,
        gap,
        45,
        false,
      );
      return;
    }
    // 无 THD API：退化为外径整圆 antipad。
    img.addFlashCircle(cx, cy, outerDiam, false);
  };
  /**
   * 椭圆/槽孔 Plane thermal：金标 %AMTHOVALD*（js-gerbv addFlashThermalOval）。
   * 槽孔：hub=slot+2×PlaneClearance（金标 So；AD013 1.6002）；非槽椭圆：hub=铜盘 pw/ph。
   * js-gerbv 内 Si=So−2×RELIEFAIRGAP（勿再对外扩 air）。
   */
  const emitPlaneThermalOval = (
    img: GerbvImage,
    cx: number,
    cy: number,
    hubW: number,
    hubH: number,
    airgapMm: number,
    spokeWidthMm: number,
    angleDeg: number,
  ): void => {
    const thermalOval = (img as unknown as { addFlashThermalOval?: Function })
      .addFlashThermalOval;
    const air = Math.max(airgapMm, 1e-4);
    const gap = Math.max(spokeWidthMm > 1e-9 ? spokeWidthMm : air, 1e-4);
    if (typeof thermalOval === "function" && hubW > 1e-9 && hubH > 1e-9) {
      (thermalOval as Function).call(
        img,
        cx,
        cy,
        hubW,
        hubH,
        air,
        gap,
        angleDeg,
        false,
      );
      return;
    }
    // 无 THOVALD API：退化为外接圆 THD。
    emitPlaneThermal(
      img,
      cx,
      cy,
      Math.max(hubW, hubH),
      air,
      gap,
      4,
    );
  };
  /**
   * 负片平面异形开窗。正交走 Gerber O/R（90° 互换宽高）；非正交椭圆走 %AMOVALD*。
   * 槽孔角 = 引脚角 + HOLEROTATION（AD019 金标 O,1.5×4 竖槽）。
   */
  const emitPlaneClearFlash = (
    img: GerbvImage,
    cx: number,
    cy: number,
    widthMm: number,
    heightMm: number,
    angleDeg: number,
    asOval: boolean,
  ): void => {
    if (!(widthMm > 1e-9) || !(heightMm > 1e-9)) return;
    if (asOval && Math.abs(widthMm - heightMm) <= 0.05) {
      img.addFlashCircle(cx, cy, 0.5 * (widthMm + heightMm));
      return;
    }
    const ang = ((angleDeg % 360) + 360) % 360;
    const angMod = ang % 180;
    const ortho = angMod < 1 || Math.abs(angMod - 90) < 1;
    let cw = widthMm;
    let ch = heightMm;
    if (ortho && Math.abs(angMod - 90) < 1) {
      cw = heightMm;
      ch = widthMm;
    }
    if (ortho) {
      if (asOval) {
        const flashObround = (img as unknown as { addFlashObround?: Function })
          .addFlashObround;
        if (typeof flashObround === "function") {
          flashObround.call(img, cx, cy, cw, ch);
          return;
        }
      }
      img.addFlashRect?.(cx, cy, cw, ch);
      return;
    }
    if (asOval) {
      const flashHorizOval = (img as unknown as { addFlashHorizOval?: Function })
        .addFlashHorizOval;
      if (typeof flashHorizOval === "function") {
        const alongY = heightMm + 1e-9 >= widthMm;
        const stroke = alongY ? widthMm : heightMm;
        const half = Math.abs(heightMm - widthMm) / 2;
        const majorDeg = alongY ? ang + 90 : ang;
        const mrad = (majorDeg * Math.PI) / 180;
        const ex = half * Math.cos(mrad);
        const ey = half * Math.sin(mrad);
        flashHorizOval.call(
          img,
          cx,
          cy,
          stroke,
          -ex,
          -ey,
          ex,
          ey,
          { altiumOval: true },
        );
        return;
      }
    }
    const flashRotRect = (img as unknown as { addFlashRotRect?: Function })
      .addFlashRotRect;
    if (typeof flashRotRect === "function") {
      flashRotRect.call(img, cx, cy, widthMm, heightMm, ang, {
        altiumRotRect: true,
      });
      return;
    }
    img.addFlashRect?.(cx, cy, cw, ch);
  };
  const planeClrForVia =
    altiumPlaneClearanceViaMm > 1e-9
      ? altiumPlaneClearanceViaMm
      : altiumPlaneClearanceMm;
  const planeClrForPad = altiumPlaneClearanceMm;

  const plotOrigin = plotOriginFromKicadParams(kicadPlot);
  // 整圆半弧拆分来自 Gerber 参数集 image.splitFullCircles（kicad=true / altium=false）。
  const splitFullCircles = !!exportProfile.image.splitFullCircles;
  const imageOpts = {
    ...(fromAltiumVendor && [254, 2540, 25400].includes(gridNm) && Number.isFinite(gridX) && Number.isFinite(gridY)
      ? { plotGridNm: gridNm, plotGridOriginX: gridX, plotGridOriginY: gridY } : {}),
    unit: exportProfile.image.unit,
    // gerberprecision / svgprecision 已叠进 exportProfile.image.precision
    precision: exportProfile.image.precision,
    originX: plotOrigin.originX,
    originY: plotOrigin.originY,
    splitFullCircles,
    // Allegro 套 image.inchApertureQuantize；KiCad/Altium 为 false。毫米出片保留毫米网格。
    inchApertureQuantize: !!exportProfile.image.inchApertureQuantize && !metricFilm,
    ...(inchCoordDigits ? { inchCoordDigits } : {}),
    // FreePoly 顶点 snap：GerberExportProfile.sample.freePolySnapMm
    freePolySnapMm: exportProfile.sample.freePolySnapMm,
  };
  if (plotOrigin.originX || plotOrigin.originY) {
    console.error(
      `[gerber] plot origin useaux X=${plotOrigin.originX} Y=${plotOrigin.originY}`,
    );
  }

  const images = new Map<number, GerbvImage>();
  const ensure = (lid: number): GerbvImage => {
    let img = images.get(lid);
    if (!img) {
      img = gerbv.createImage(imageOpts);
      images.set(lid, img);
    }
    return img!;
  };

  tBench = benchMark("meta/layers", tBench);

  return {
    planeLayerIds,
    planeNegLayerIds,
    viaSuppressLayerIds,
    fromKicad,
    tBench,
    copperLids,
    altiumNegPlaneIds,
    netNameById,
    altiumSplitIslandsByLid,
    sampleOpts,
    exportProfile,
    plottedDrillLabels: new Set<string>(),
    pinSuppressLayerIds,
    etchAfterPadsLayerIds,
    ensure,
    kicadPlot,
    filmOutlineLayerIds,
    outlineAfterPadsLayerIds,
    filmUndefZeroLayerIds,
    gerbv,
    imageOpts,
    planeNetClasses,
    altiumPlaneRules,
    planeConnectMode,
    planeClrForPad,
    altiumPlaneReliefPadAirgapMm,
    altiumPlaneReliefPadConductorMm,
    altiumPlaneReliefPadEntries,
    altiumPlaneReliefPadExpansionMm,
    emitPlaneThermal,
    emitPlaneThermalOval,
    emitPlaneClearFlash,
    dynamicSuppressLayerIds,
    planeClrForVia,
    altiumPlaneReliefViaAirgapMm,
    altiumPlaneReliefViaConductorMm,
    altiumPlaneReliefViaEntries,
    altiumPlaneReliefViaExpansionMm,
    fromAltiumVendor,
    altiumPlanePullbackMm,
    splitFullCircles,
    meta,
    images,
    proj,
  };
}

export type GerbvSession = ReturnType<typeof createGerbvSession>;
