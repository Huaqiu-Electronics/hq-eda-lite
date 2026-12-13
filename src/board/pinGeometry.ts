import { storedOutline } from "./padOutline";
import { loadPadGeometryOuterRings } from "./padContour";
import type { Row } from "./boardEdit";
import { pinOwners, worldPinAngle } from "./objectViews";
import { conductorLayers, copperSpan, mirroredLayers, normalizeCopperLayerId } from "./layerSpan";

type Project = { rows(name: string): Row[] };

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
  if (s === "square") return "square";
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
export function pinGeometry(project: Project) {
  const owners = pinOwners(project);
  const copperOrder = conductorLayers(project);
  const copperSet = new Set(copperOrder);
  const topCopper = copperOrder[0] || "0";
  const mirror = mirroredLayers(project);
  const defs = new Map(project.rows("symbol_pin_def").map((r) => [r.id, r]));
  const nodes = project.rows("object_node");
  const objects = new Map(nodes.map((n) => [n.id, n.object_id]));
  const parent = new Map(
    nodes.map((n) => [n.object_id, objects.get(n.parent_node_id)]),
  );
  const outlines = new Map<string, ReturnType<typeof storedOutline>>();
  // FreePoly：只读 pad_geometry_contour(+segment)；禁止 raw_geom_json.pts。
  const freePolyByGeom = loadPadGeometryOuterRings(project);
  const geometries = new Map<string, Row[]>();
  const validLayers = new Set(project.rows("layer").map((r) => String(r.layer_id)));
  // Allegro Placement films (Domain ePlacement* 2004–2006); also accept legacy 2100–2102.
  for (const lid of ["2004", "2005", "2006", "2100", "2101", "2102"]) validLayers.add(lid);
  for (const g of project.rows("pad_geometry")) {
    if (+g.pad_use_type !== 1) continue;
    if (g.layer_id === "-1") continue;
    if (validLayers.size && !validLayers.has(String(g.layer_id))) continue;
    const stack = parent.get(g.id);
    if (!stack) continue;
    if (!geometries.has(stack)) geometries.set(stack, []);
    geometries.get(stack)!.push(g);
  }
  const padstacks = new Map(project.rows("padstack_def").map((r) => [r.id, r]));
  const holes = new Map<string | undefined, number>();
  const holePlated = new Map<string | undefined, boolean>();
  const slotted = new Set<string>();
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
    if (isSlot) slotted.add(stackId);
    // FPT NonPlated 圆孔曾用 drill_type=2；KiCad 槽孔也写 drill_type=2 表示外形。
    // 有槽尺寸时勿把 PTH 槽当成非镀；NPTH 靠 pin/def is_mechanical。
    const dt = Number(r.drill_type || stack?.drill_type || 1);
    holePlated.set(stackId, isSlot ? true : dt !== 2);
  }
  return {
    owners,
    holes,
    holePlated,
    projectPin(pin: Row) {
      const owner = owners.get(pin.id);
      const def = defs.get(pin.symbol_pin_def_id);
      const angle = worldPinAngle(owner, Number(def?.rotation_deg || 0));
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
      const botCopper = copperOrder[copperOrder.length - 1] || topCopper;
      const alreadyBottomSmd =
        sign < 0 &&
        geomCopper.length > 0 &&
        !geomCopper.includes(topCopper) &&
        geomCopper.every((l) => pinSpan.has(l));
      const stack = padstacks.get(def?.padstack_def_id || "");
      const isKicad = /^kicad_[\da-f]+$/i.test(stack?.definition_key || stack?.padstack_name || "");
      const isAltium = /^ad_/i.test(
        String(stack?.definition_key || stack?.padstack_name || ""),
      );
      // KiCad board pad layers are already absolute. Stencil-only and mask-only
      // pads have no copper geometry from which to detect an already-flipped pad.
      const absoluteNonCopper = !geomCopper.length && isKicad;
      // Allegro/AD 通孔 padstack 的 Begin/End 是板级绝对 TOP/BOTTOM，底面器件
      // 不得再镜像，否则会把 End 翻到 TOP、Begin 翻到 BOTTOM。
      const thruAbsolute =
        geomCopper.includes(topCopper) && geomCopper.includes(botCopper);
      // Altium SMD padstack 已按 altiumLayer 写成绝对 Top/Bottom（含骑跨金手指）；
      // 底面器件 is_mirrored 不得再把 Top 盘翻到底（AD024 PCIe straddle）。
      const altiumAbsoluteSmd = isAltium && geomCopper.length > 0;
      // KiCad serializes each pad geometry with absolute board layers even when
      // its footprint is on B.Cu. Mirroring those layers again collapses paired
      // front/back pads onto the bottom side.
      const shouldMirrorLayer =
        sign < 0 &&
        !isKicad &&
        !alreadyBottomSmd &&
        !altiumAbsoluteSmd &&
        !absoluteNonCopper &&
        !thruAbsolute;
      // KiCad pad.at → pin.abs（孔位）；铜/阻焊 flash = abs + CW_Rotate(drill.offset)
      //（与 Pcbnew Gerber 一致，TO-92 等偏孔焊盘）。offset 在导入时已随板级 Y
      // 翻转改写；底面封装的 is_mirrored 不得再对 offset_x 取反，否则会双倍反号
      //（077 RF1：KiCad 242.804 vs 误镜像 243.554，Δ=2×0.375）。
      let holeOffX = 0;
      let holeOffY = 0;
      for (const g of geometry) {
        const ox = Number(g.offset_x_mm) || 0;
        const oy = Number(g.offset_y_mm) || 0;
        if (ox || oy) {
          holeOffX = isKicad ? ox : sign * ox;
          holeOffY = oy;
          break;
        }
      }
      // KiCad RotatePoint：正角顺时针。
      const holeX = x + holeOffX * cosA + holeOffY * sinA;
      const holeY = y - holeOffX * sinA + holeOffY * cosA;
      const pads = geometry.map((g) => {
        // mirror 表键是 normalize 后的铜层 id（空串→"0"）；Allegro Begin 常写空 layer_id。
        const layerKey = normalizeCopperLayerId(g.layer_id);
        const layer =
          (shouldMirrorLayer ? mirror.get(layerKey) : undefined) ?? g.layer_id;
        const cx = holeX;
        const cy = holeY;
        const padAngle = angle + sign * (Number(g.rotation_deg) || 0);
        const theta = (padAngle * Math.PI) / 180;
        if (!outlines.has(g.id)) outlines.set(g.id, storedOutline(g, project));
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
        let syntheticPaste = false;
        const ring = freePolyByGeom.get(String(g.id));
        if (ring && ring.length >= 3) {
          customPts = ring.map((p) => ({ x: p.x, y: p.y }));
          customMerged = true;
        }
        try {
          const raw = JSON.parse(String(g.raw_geom_json || "{}")) as {
            syntheticPaste?: boolean;
          };
          if (raw?.syntheticPaste) syntheticPaste = true;
        } catch {
          /* ignore */
        }
        return {
          layer,
          x: cx,
          y: cy,
          outline,
          w: Number(g.width_mm) || Number(g.diameter_mm) || 0,
          h: Number(g.height_mm) || Number(g.diameter_mm) || 0,
          angle: padAngle,
          /** 底面封装 is_mirrored；FreePoly AM 旋转补偿用（100 XTAL）。 */
          mirrored: sign < 0,
          /** symbol_pin_def 相对角；与 mirrored 一起决定 FreePoly +180。 */
          localRotDeg: Number(def?.rotation_deg || 0),
          shape: normalizePadShape(g.shape_class, Number(g.geometry_type)),
          radius: Number(g.corner_radius_mm) || 0,
          customPts,
          customAnchor,
          customMerged,
          syntheticPaste,
        };
      });
      if (!pads.length) {
        // Allegro null padstacks omit pad_geometry. Do NOT invent a 0.5 mm flash
        // (`Number(0)||0.5` used to XOR ~7 mm² on sample 02 TOP vs Cadence gold).
        let raw: { widthMm?: number; heightMm?: number; shape?: string } = {};
        try {
          raw = JSON.parse(def?.raw_pin_obj || "{}") || {};
        } catch {}
        const wMm = Number(raw.widthMm);
        const hMm = Number(raw.heightMm) || wMm;
        if (Number.isFinite(wMm) && wMm > 0 && Number.isFinite(hMm) && hMm > 0) {
          pads.push({
            layer: pin.layer_from_id,
            x,
            y,
            w: wMm * 1e6,
            h: hMm * 1e6,
            angle,
            mirrored: sign < 0,
            localRotDeg: Number(def?.rotation_deg || 0),
            shape: normalizePadShape(raw.shape),
            radius: 0,
            outline: undefined,
            customMerged: false,
            customPts: undefined,
            customAnchor: undefined,
            syntheticPaste: false,
          });
        }
      }
      const mech =
        Number(def?.is_mechanical) === 1 || Number(pin.is_mechanical) === 1;
      return {
        pads,
        owner,
        def,
        hole: holes.get(def?.padstack_def_id) || 0,
        slot: slotted.has(def?.padstack_def_id || ""),
        isKicad,
        holeX,
        holeY,
        // NPTH/机械孔优先；否则 padstack 级（FPT NonPlated 圆孔）。
        plated: mech ? false : (holePlated.get(def?.padstack_def_id) ?? true),
      };
    },
  };
}
