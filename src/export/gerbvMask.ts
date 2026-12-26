import { cellInt, cellNum } from "../../orm";
import { isUnplacedOwned } from "../board/objectViews";
import { fractureIsland } from "../kicad/fractureRing";
import { MASK_LAYER_TOP, MASK_LAYER_BOTTOM, mm } from "./gerbvCommon";
import type { GerbvCopperState } from "./gerbvCopperPours";
import type { GerbvPadState } from "./gerbvPadState";
import type { GerbvSession } from "./gerbvSession";
import { fillRegionWithHoles } from "./gerbvShapeGeometry";
import { maskTextIslands } from "./maskTextPoly";

/** 区域收集完成后执行原有的阻焊文字和最小阻焊桥处理。 */
export function finishMaskOpenings(context: GerbvSession & GerbvCopperState & GerbvPadState) {
  const { proj, pins, ensure, maskAsPoly, fromKicad, maskHalfNm, maskMaxErrDbu,
          pushMaskPaths, maskOpenings, mergeMaskOpenings } = context;
  // 笔画字在 min_width 合并前收成开窗。孔径描边不进入 GenerateLayerPoly。
  if (maskAsPoly && fromKicad) {
    for (const row of proj.rows("graphic_label")) {
      const lid = cellInt(row, "layer_id");
      if (lid !== MASK_LAYER_TOP && lid !== MASK_LAYER_BOTTOM) continue;
      const text = String(row.text || "");
      if (!text || isUnplacedOwned(pins.owners, String(row.id || "").trim())) continue;
      let props: Record<string, unknown> | null = null;
      try {
        props = JSON.parse(String(row.properties_json || "{}"));
      } catch {}
      // 缓存字形已作为正式面进入本层，不能再按标签重画一次。
      if (props?.kicadRenderCache === true) continue;
      const fontType = String(row.font_type || "").toLowerCase();
      if (fontType.includes("true") || cellInt(row, "is_use_ttfonts")) continue;
      if (cellInt(row, "is_inverted") || cellInt(row, "is_inverted_rect")) continue;
      const heightMm = Math.max(mm(cellNum(row, "font_size_mm")), mm(cellNum(row, "text_height_mm")));
      const sizeMm = heightMm > 0 ? heightMm : 0.4;
      let strokeMm = mm(cellNum(row, "stroke_width_mm"));
      let charWidthMm = Number(props?.charWidthMm) > 0 ? Number(props?.charWidthMm) : sizeMm;
      if (!(strokeMm > 0) && Number(props?.thicknessMm) > 0) strokeMm = Number(props?.thicknessMm);
      if (!(strokeMm > 0)) strokeMm = sizeMm * 0.12;
      const maxPen = 0.25 * Math.min(Math.abs(sizeMm), Math.abs(charWidthMm));
      if (maxPen > 0 && strokeMm > maxPen) strokeMm = maxPen;
      const alignRaw = String(row.text_align || "left").toLowerCase();
      const align: "left" | "center" | "right" =
        alignRaw === "center" || alignRaw === "middle" ? "center" : alignRaw === "right" ? "right" : "left";
      const baseline = String(row.text_baseline || row.origin_type || "").toLowerCase();
      let valign: "baseline" | "bottom" | "center" | "top" = "baseline";
      if (baseline.includes("top")) valign = "top";
      else if (baseline.includes("bottom")) valign = "bottom";
      else if (baseline.includes("center") || baseline.includes("middle")) valign = "center";
      let angle = ((Number(row.rotation_deg) || 0) % 360 + 360) % 360;
      const mirrored = cellInt(row, "is_mirrored") !== 0 || props?.kicadMirror === true;
      if (props?.kicadMirror === true && cellInt(row, "is_mirrored") === 0) {
        angle = ((angle - 180) % 360 + 360) % 360;
      }
      const islands = maskTextIslands(
        mm(cellNum(row, "origin_x_mm")),
        mm(cellNum(row, "origin_y_mm")),
        text,
        {
          height: sizeMm,
          charWidth: charWidthMm,
          strokeWidth: strokeMm,
          align,
          valign,
          angle,
          italic: cellInt(row, "is_italic") !== 0,
          mirrorX: mirrored,
          layout: "kicad",
        },
        maskHalfNm,
        maskMaxErrDbu,
      );
      const toNm = (p: { x: number; y: number }) => ({
        X: Math.round(p.x * 1e6),
        Y: Math.round(p.y * 1e6),
      });
      const orient = (ring: { X: number; Y: number }[], ccw: boolean) => {
        let area = 0;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          area += ring[j]!.X * ring[i]!.Y - ring[i]!.X * ring[j]!.Y;
        }
        if ((ccw && area < 0) || (!ccw && area > 0)) return ring.slice().reverse();
        return ring;
      };
      const pathsOf = (island: { outer: { x: number; y: number }[]; holes: { x: number; y: number }[][] }) => [
        orient(island.outer.map(toNm), true),
        ...island.holes.map((hole) => orient(hole.map(toNm), false)),
      ];
      const count = Math.max(islands.exact.length, islands.inflated.length);
      for (let i = 0; i < count; i++) {
        const exact = islands.exact[i];
        const inflated = islands.inflated[i] ?? exact;
        if (!exact || exact.outer.length < 3) continue;
        pushMaskPaths(lid, pathsOf(exact), inflated ? pathsOf(inflated) : undefined);
      }
    }
  }

  // 最小阻焊桥布尔运算已经确定每个岛及其直接孔。KiCad 在出图前
  // 按岛连接这些孔，同层的其他开窗不能被全局清除极性覆盖。
  if (maskAsPoly && maskOpenings.size) {
    for (const [maskLid, openings] of maskOpenings) {
      const merged = mergeMaskOpenings(openings);
      const img = ensure(maskLid);
      for (const poly of merged) {
        if (poly.outer.length < 3) continue;
        // 合并后仅在各自外环内切孔，避免清除与本开窗无关的图形。
        if (fromKicad && poly.holes.length) {
          // Fracture 在 Y 向下的整数网格运行。恢复原绕向后再排序、求交。
          const source = (ring: typeof poly.outer) => ring.map(({ X, Y }) => ({ x: X, y: -Y })).reverse();
          const ring = fractureIsland(source(poly.outer), poly.holes.map(source));
          if (!ring) throw new Error("KiCad 阻焊开窗的孔无法连接到所属外环");
          fillRegionWithHoles(img, { xs: ring.map(p => p.x), ys: ring.map(p => -p.y) }, [], false);
          continue;
        }
        const line = (path: typeof poly.outer) => ({ xs: path.map(p => p.X), ys: path.map(p => p.Y) });
        fillRegionWithHoles(img, line(poly.outer), poly.holes.map(line), false);
      }
    }
  }
}
