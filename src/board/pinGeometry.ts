import { storedOutline } from "./padOutline";
import { loadPadGeometryEdges, padContourPoints } from "./padContour";
import type { Row } from "./boardEdit";
import { pinOwners, worldPinAngle } from "./objectViews";
import { conductorLayers, copperSpan, mirroredLayers, normalizeCopperLayerId } from "./layerSpan";

type Project = { rows(name: string): Row[] };

// Standalone padstack XML may have a declaration and comments before the root.
// Keep this linear in the size of the prefix, even for a damaged definition.
export function padstackXmlBody(xml: string) {
  let body = xml.replace(/^\s*<\?xml\b[^?]*\?>/i, "").trimStart();
  while (body.startsWith("<!--")) {
    const end = body.indexOf("-->", 4);
    if (end < 0) break;
    body = body.slice(end + 3).trimStart();
  }
  return body;
}

/** geometry_type：与 kicad/altium write 一致 — 1=rect 2=circle 3=roundrect 4=oval 5=custom */
const GEOM_TYPE_SHAPES: Record<number, string> = {
  1: "rect",
  2: "circle",
  3: "rounded_rectangle",
  4: "oval",
  5: "custom",
};

export function normalizePadShape(
  rawShape: unknown,
  fallbackGeomType?: number,
  defaultShape = "rect",
): string {
  const s = String(rawShape || "")
    .trim()
    .toLowerCase();
  if (!s) {
    // 无 shape_class 时按 geometry_type 回退，与 footprint.normalizeShape 一致。
    return (
      (fallbackGeomType !== undefined
        ? GEOM_TYPE_SHAPES[fallbackGeomType]
        : undefined) || defaultShape
    );
  }
  if (s === "circle" || s === "round") return "circle";
  if (s === "rectangle" || s === "rect") return "rect";
  // KiCad trapezoid 无 delta 时与 rect 同形；旧 V5 曾把 shape_class 留成 trapezoid → G36。
  if (s === "trapezoid") return "rect";
  if (s === "square") return "square";
  if (s === "octagon" || s === "octagonal") return "octagon";
  if (s === "oval" || s === "obround" || s === "oblong") return "oval";
  if (
    s === "roundrect" ||
    s === "rounded_rectangle" ||
    s === "roundedrect" ||
    s === "rounded-rectangle"
  ) {
    // KiCad / lite write：geometry_type=3 + shape_class=roundrect 即真圆角焊盘。
    // 满圆角（r≈min/2）在 toGerbv 铜层仍会收成 Gerber O；勿在此误判为 oval，
    // 否则 jetson 等板 RoundRect→O 角落 XOR 达数十 mm²。
    return "rounded_rectangle";
  }
  return s;
}

// All lengths and world positions are DBU. Only the file format's rotation is in degrees.
export function pinGeometry(project: Project, options: { formalPadsOnly?: boolean } = {}) {
  const owners = pinOwners(project);
  const copperOrder = conductorLayers(project);
  const copperSet = new Set(copperOrder);
  const mirror = mirroredLayers(project);
  const defs = new Map(project.rows("symbol_pin_def").map((r) => [r.id, r]));
  const nodes = project.rows("object_node");
  const objects = new Map(nodes.map((n) => [n.id, n.object_id]));
  const parent = new Map(
    nodes.map((n) => [n.object_id, objects.get(n.parent_node_id)]),
  );
  const outlines = new Map<string, ReturnType<typeof storedOutline>>();
  // FreePoly：只读 pad_geometry_contour(+segment)；禁止 raw_geom_json.pts。
  const { outer: padEdges, holes: padHoles } = loadPadGeometryEdges(project);
  const freePolyByGeom = new Map([...padEdges].map(([id, edges]) => [id, padContourPoints(edges)]));
  const geometries = new Map<string, Row[]>();
  const validLayers = new Set(project.rows("layer").map((r) => String(r.layer_id)));
  // Allegro Placement films (Domain ePlacement* 2004–2006); also accept legacy 2100–2102.
  for (const lid of ["2004", "2005", "2006", "2100", "2101", "2102"]) validLayers.add(lid);
  for (const g of project.rows("pad_geometry")) {
    if (+g.pad_use_type !== 1) continue;
    if (g.layer_id === "-1") continue;
    // 独立 PIN 胶片只存在于工艺槽，不占用电气叠层。
    const film = Number(g.layer_id) === 9100 && g.layer_scope === "SolderPad_Top";
    if (validLayers.size && !validLayers.has(String(g.layer_id)) && !film) continue;
    const stack = parent.get(g.id);
    if (!stack) continue;
    if (!geometries.has(stack)) geometries.set(stack, []);
    geometries.get(stack)!.push(g);
  }
  const padstacks = new Map(project.rows("padstack_def").map((r) => [r.id, r]));
  const holes = new Map<string | undefined, number>();
  const holePlated = new Map<string | undefined, boolean>();
  const slotted = new Set<string>();
  /** padstack → 槽孔宽高（DBU）；无槽则缺省。正式 drill_geometry.slot_*。 */
  const slotSizeByStack = new Map<string, { w: number; h: number; rect: boolean }>();
  for (const r of project.rows("drill_geometry")) {
    const stackId = parent.get(r.id);
    if (!stackId) continue;
    // 槽孔：部分导入曾把 diameter 写成短边；pad≤drill 无铜判断需要覆盖长轴。
    const diam = Number(r.diameter_mm) || 0;
    const slotW = Number(r.slot_width_mm) || 0;
    const slotH = Number(r.slot_height_mm) || 0;
    holes.set(stackId, Math.max(diam, slotW, slotH));
    const stack = padstacks.get(stackId);
    const isSlot = slotW > 0 && slotH > 0;
    const shapeName = String(r.shape_name || "");
    const slotRect = isSlot && /rect|square/i.test(shapeName);
    if (isSlot) {
      slotted.add(stackId);
      slotSizeByStack.set(String(stackId), { w: slotW, h: slotH, rect: slotRect });
    }
    // FPT NonPlated 圆孔曾用 drill_type=2；KiCad 槽孔也写 drill_type=2 表示外形。
    // Altium 槽/方孔的镀层在 padstack_def.drill_type（NPTH=2）；强制 plated
    // 会让 NPTH 槽走 PTH PlaneClearance（AD025/099 金标 O,5.0×2.2）。
    const dt = Number(r.drill_type || stack?.drill_type || 1);
    const stackKey = String(stack?.definition_key || stack?.padstack_name || "");
    const isAltiumStack = stackKey.toLowerCase().startsWith("ad_");
    if (isAltiumStack) {
      holePlated.set(stackId, Number(stack?.drill_type || dt) !== 2);
    } else {
      holePlated.set(stackId, isSlot ? true : dt !== 2);
    }
  }
  return {
    owners,
    holes,
    holePlated,
    projectPin(pin: Row) {
      const owner = owners.get(pin.id);
      const def = defs.get(pin.symbol_pin_def_id);
      const stack = padstacks.get(def?.padstack_def_id || "");
      const isKicad = /^kicad_[\da-f]+$/i.test(stack?.definition_key || stack?.padstack_name || "");
      const stackName = String(stack?.definition_key || stack?.padstack_name || "");
      const isAltium = stackName.toLowerCase().startsWith("ad_");
      const localRot = Number(def?.rotation_deg || 0);
      // KiCad 入库相对角已在 flip 时取反。底面再按 is_mirrored 取反会把非正交
      // oval 左右镜像（0174/0567 HorizOval 端点 X 反号）。Altium/Allegro 仍走 worldPinAngle。
      const angle = isKicad
        ? Number(owner?.angle_deg || 0) + localRot
        : worldPinAngle(owner, localRot);
      const normAngle = Number.isFinite(angle)
        ? ((angle % 360) + 360) % 360
        : 0;
      const rad = (normAngle * Math.PI) / 180;
      // 板级自由焊盘常无 component owner；Allegro 底面 MARK 的 is_mirrored 在 pin_def 上。
      const sign =
        Number(owner?.is_mirrored || def?.is_mirrored) ? -1 : 1;
      // KiCad RotatePoint 在 Y-up 下为正角顺时针：90° → (x,y)->(y,-x)
      const cosA = Math.cos(rad);
      const sinA = Math.sin(rad);
      const x = Number(pin.abs_x_mm),
        y = Number(pin.abs_y_mm);
      const geometry = geometries.get(def?.padstack_def_id || "") || [];
      const pinSpan = new Set(
        copperSpan(copperOrder, pin.layer_from_id, pin.layer_to_id),
      );
      const geomCopper = geometry
        .map((g) => normalizeCopperLayerId(g.layer_id))
        .filter((l) => copperSet.has(l));
      // FPT Padstacks are local to the footprint, including asymmetric through pads.
      // Imported AD/Allegro Begin/End and KiCad board layers are already absolute
      // （含双面金手指：顶/底工艺槽分栈后铜层已是板绝对面，不能再按 is_mirrored 整栈翻转，
      // 否则 CON12 类底面放置会把 TOP 盘镜像到 BOTTOM → 0/36 vs 金标 18/18）。
      const isFpt = /^<Padstack\b/i.test(padstackXmlBody(stack?.raw_definition || ""));
      // A pad can be on the opposite side of its footprint. Compare the
      // current pin span with the stored copper, never the footprint side alone.
      const movedSide = pinSpan.size === 1 && geomCopper.length > 0 &&
        geomCopper.every(l => !pinSpan.has(l) && pinSpan.has(mirror.get(l) ?? l));
      const shouldMirrorLayer = isFpt ? sign < 0 : movedSide;
      // The drill stays at the pin origin. Offsets belong to each flash.
      const holeX = x, holeY = y;
      const pads = geometry.map((g) => {
        // mirror 表键是 normalize 后的铜层 id（空串→"0"）；Allegro Begin 常写空 layer_id。
        const layerKey = normalizeCopperLayerId(g.layer_id);
        const layer =
          (shouldMirrorLayer ? mirror.get(layerKey) : undefined) ?? g.layer_id;
        // Altium hole_offset 在焊盘局部坐标，金标按焊盘角 CCW 旋转，底面器件不再翻 X
        // （AD058 J30 金标铜 = LOCATION+rot(offset)）。KiCad 仍 CW；FPT 局部 CCW。
        // Allegro 与 FreePoly 轮廓同一变换：sign*ox 旋转，oy 不预乘 sign。
        // padstack 名不一定带 allegro_ 前缀，以 figure_name=allegro_fig_N 为准。
        const isAllegro = /^allegro_fig_\d+$/.test(String(g.figure_name || "").trim());
        const ox = (Number(g.offset_x_mm) || 0) * (isKicad ? (movedSide ? -1 : 1) : isAltium ? 1 : sign);
        const oy = Number(g.offset_y_mm) || 0;
        const sin = isFpt || isAltium || isAllegro ? sinA : -sinA;
        const cx = x + ox * cosA - oy * sin;
        const cy = y + ox * sin + oy * cosA;
        const padAngle = angle + sign * (Number(g.rotation_deg) || 0);
        const theta = (padAngle * Math.PI) / 180;
        const syntheticPaste = g.figure_name === "synthetic_paste";
        const ring = freePolyByGeom.get(String(g.id));
        if (!outlines.has(g.id)) {
          // An Allegro FIG with no contour must never fall back to an embedded drawing.
          const legacy = !ring && !isAllegro && !syntheticPaste;
          outlines.set(g.id, legacy ? storedOutline(g, project) : ring);
        }
        const outline = outlines.get(g.id)?.map((pt) => ({
          x: cx + sign * pt.x * Math.cos(theta) - pt.y * Math.sin(theta),
          y: cy + sign * pt.x * Math.sin(theta) + pt.y * Math.cos(theta),
        }));
        // FreePoly：只消费 pad_geometry_contour_segment（局部 DBU）；导入已做
        // anchor∪prims（阻焊含 ROUND 外扩），故 customMerged=true，勿再叠锚区。
        // 禁止读 raw_geom_json.pts（等于用旁路 JSON 冒充段表）。
        let customPts: { x: number; y: number }[] | undefined;
        let customAnchor: "rect" | "circle" | undefined;
        let customMerged = false;
        if (!isFpt && ring && ring.length >= 3) {
          customPts = ring.map((p) => ({ x: p.x, y: p.y }));
          customMerged = true;
        }
        return {
          layer,
          isFpt,
          isAltium,
          x: cx,
          y: cy,
          outline,
          w: Number(g.width_mm) || Number(g.diameter_mm) || 0,
          h: Number(g.height_mm) || Number(g.diameter_mm) || 0,
          angle: padAngle,
          /** 板级逆时针角（度）。KiCad 入库时已反向，保留原 angle 供旧接口使用。 */
          worldAngle: isKicad && !isFpt ? -padAngle : padAngle,
          /** 底面封装 is_mirrored；FreePoly AM 旋转补偿用（100 XTAL）。 */
          mirrored: sign < 0,
          /** symbol_pin_def 相对角；与 mirrored 一起决定 FreePoly +180。 */
          localRotDeg: Number(def?.rotation_deg || 0),
          shape: normalizePadShape(g.shape_class, Number(g.geometry_type)),
          /** Allegro 源槽图元码；figure_name=`allegro_fig_N`。 */
          sourceFig: (() => {
            const m = /^allegro_fig_(\d+)$/.exec(String(g.figure_name || "").trim());
            return m ? Number(m[1]) : 0;
          })(),
          radius: Number(g.corner_radius_mm) || 0,
          customPts,
          customSegments: customPts ? padEdges.get(g.id) : undefined,
          customHoleSegments: padHoles.get(g.id),
          customAnchor,
          customMerged,
          syntheticPaste,
        };
      });
      // Allegro 缺槽即无盘，旧工程的引脚附件也不能补画铜盘。
      if (!pads.length && !options.formalPadsOnly) {
        // Allegro null padstacks omit pad_geometry. Do NOT invent a 0.5 mm flash
        // (`Number(0)||0.5` used to XOR ~7 mm² on sample 02 TOP vs Cadence gold).
        // Altium `_h1`：XSIZE/YSIZE=0，只出钻孔+阻焊；raw_pin 里的 drill 尺寸不能回填成铜 flash
        //（AD042 MH0 金标 F.Cu 无 D03，误闪 R1.7/R1.2 → ~4.7 mm²）。
        const holeOnlyAltium = isAltium && /_h1(?:_|$)/.test(stackName);
        // KiCad 导入对每个铜层都写显式 pad_geometry；无铜层（如仅 Dwgs.User 的 NPTH）即无铜，
        // 不能用 raw_pin_obj 的 width/height 回填成铜盘（0711 Alps 开孔 4×~6 mm²）。
        const holeOnlyKicad = isKicad;
        let raw: { widthMm?: number; heightMm?: number; shape?: string } = {};
        try {
          raw = JSON.parse(def?.raw_pin_obj || "{}") || {};
        } catch {}
        const wMm = Number(raw.widthMm);
        const hMm = Number(raw.heightMm) || wMm;
        if (
          !holeOnlyAltium &&
          !holeOnlyKicad &&
          Number.isFinite(wMm) &&
          wMm > 0 &&
          Number.isFinite(hMm) &&
          hMm > 0
        ) {
          pads.push({
            layer: pin.layer_from_id,
            isFpt,
            isAltium,
            x,
            y,
            w: wMm * 1e6,
            h: hMm * 1e6,
            angle,
            worldAngle: isKicad && !isFpt ? -angle : angle,
            mirrored: sign < 0,
            localRotDeg: Number(def?.rotation_deg || 0),
            shape: normalizePadShape(raw.shape),
            sourceFig: 0,
            radius: 0,
            outline: undefined,
            customMerged: false,
            customPts: undefined,
            customSegments: undefined,
            customHoleSegments: undefined,
            customAnchor: undefined,
            syntheticPaste: false,
          });
        }
      }
      const mech =
        Number(def?.is_mechanical) === 1 || Number(pin.is_mechanical) === 1;
      const stackKey = String(def?.padstack_def_id || "");
      const slotWH = slotSizeByStack.get(stackKey);
      return {
        pads,
        owner,
        def,
        hole: holes.get(def?.padstack_def_id) || 0,
        slot: slotted.has(def?.padstack_def_id || ""),
        /** 槽孔宽高（DBU）；无槽为 undefined。平面开窗用 slot+2×PlaneClearance（AD009 金标 O）。 */
        slotW: slotWH?.w,
        slotH: slotWH?.h,
        slotRect: !!slotWH?.rect,
        hasFormalPads: geometry.length > 0,
        isKicad,
        holeX,
        holeY,
        // 钻孔随引脚旋转，不继承单层铜盘的独立旋转。无铜层图元的槽也需要此角度。
        // hole_rotation_deg 是相对焊盘的钻孔角，默认零。重命名焊盘栈不应改变槽轴。
        drillAngle: (() => {
          const holeRot = Number(stack?.hole_rotation_deg) || 0;
          const a = normAngle + holeRot;
          return Number.isFinite(a) ? ((a % 360) + 360) % 360 : 0;
        })(),
        // NPTH/机械孔优先；否则 padstack 级（FPT NonPlated 圆孔）。
        plated: mech ? false : (holePlated.get(def?.padstack_def_id) ?? true),
      };
    },
  };
}
