import type { GerbvImage } from "./gerbvNative";
import type { GerbvSession } from "./gerbvSession";
import type { PinPadGeom } from "./gerbvPadState";
import { ellipsePoly, kicadMaskCirclePoly, kicadMaskOvalPoly, kicadMaskRoundRectPoly,
  roundRectPoly, type Polyline } from "./geomSample";
import { mergeCustomPadOutline } from "../kicad/customPadUnion";
import { MM_TO_DBU, dbuMm, MASK_LAYER_TOP, MASK_LAYER_BOTTOM, PASTE_LAYER_TOP } from "./gerbvCommon";
import { fillPolyPoints, fillRotatedPolyCcw } from "./gerbvShapeGeometry";

type NmPt = { X: number; Y: number };

/** 同一导出会话复用光圈。阻焊的局部轮廓转换到板坐标后交由图层统一处理。 */
export function createGerbvPadFlash(context: GerbvSession, maskHalfNm: number, maskMaxErrDbu: number,
  pushMaskOpening: (layer: number, exact: NmPt[], inflated?: NmPt[]) => void) {
  const { exportProfile, fromKicad } = context;
  const polyToNmRing = (
    poly: Polyline,
    ox: number,
    oy: number,
    cosA: number,
    sinA: number,
  ): NmPt[] =>
    poly.xs.map((v, i) => ({
      X: Math.round(ox + v * cosA - poly.ys[i]! * sinA),
      Y: Math.round(oy + poly.xs[i]! * sinA + poly.ys[i]! * cosA),
    }));
  const orthogFlash = (angleDeg: number): { flash: boolean; swap: boolean } => {
    const a = ((angleDeg % 180) + 180) % 180;
    if (a < 0.05 || a > 179.95) return { flash: true, swap: false };
    if (Math.abs(a - 90) < 0.05) return { flash: true, swap: true };
    return { flash: false, swap: false };
  };
  /** 正交 AMRoundRect 残余角：swap 后 90°→180、270°→0（054 BU/J502）。
   *  未 swap 的 180° 与 0° 同轮廓；金标 AD009 B Mask 写 Rotation=0，
   *  比较器对 AM 180° 相对金标 0° 偏 1px。 */
  const orthogRoundRectRotDeg = (
    angleDeg: number,
    swapped: boolean,
  ): number => {
    const a = ((angleDeg % 360) + 360) % 360;
    if (swapped) return Math.abs(a - 90) < 0.05 ? 180 : 0;
    return 0;
  };
  /** Altium ROUNDEDRECTD 光圈按 (W,H,R) 去重；旋转 0°≡180° 视为同一光圈，
   *  AM Rotation 取该光圈首次使用的焊盘角（AD016 金标 63 个 Pad ROTATION=0 的
   *  2.55×2.5 圆角矩形与 180° 同用 D23 Rotation=180）。 */
  const altiumRoundRectFirstRot = new WeakMap<object, Map<string, number>>();
  const altiumRoundRectRot = (
    img: object,
    w: number,
    h: number,
    r: number,
    rotDeg: number,
  ): number => {
    if (Math.abs(rotDeg) > 0.05 && Math.abs(rotDeg - 180) > 0.05) return rotDeg;
    let m = altiumRoundRectFirstRot.get(img);
    if (!m) {
      m = new Map();
      altiumRoundRectFirstRot.set(img, m);
    }
    const key = `${w}|${h}|${r}`;
    const first = m.get(key);
    if (first !== undefined) return first;
    m.set(key, rotDeg < 90 ? 0 : 180);
    return rotDeg < 90 ? 0 : 180;
  };
  const flashPadOntoImage = (
    img: GerbvImage,
    p: PinPadGeom,
    clear: boolean,
    copperRoundRect: PinPadGeom | undefined,
    maskAsPolyFlag: boolean,
  ) => {
    const normAngle = Number.isFinite(p.angle)
      ? ((p.angle % 360) + 360) % 360
      : 0;
    const rad = (normAngle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    // KiCad 正角在 HQ Y-up 为顺时针（同 oval rotPt / AM rotGerber=-θ）。
    // polyToNmRing 与 fillRotatedPolyCcw 是 CCW 矩阵，须用 -sin 才能对齐铜层 RotRect
    //（0193 SOP 315°：误用 +sin → 瘦斜条 area5.8，金标胖带 area22.9）。
    const cosPad = cos;
    const sinPad = -sin;
    // FreePoly（pad_geometry_contour）必须走 AMFreePoly；勿被 outline→G36 抢先。
    const customPts = (
      p as { customPts?: { x: number; y: number }[] }
    ).customPts;
    const customAnchor = (
      p as { customAnchor?: "rect" | "circle"; customMerged?: boolean }
    ).customAnchor;
    const customMerged = Boolean(
      (p as { customMerged?: boolean }).customMerged,
    );
    // KiCad min_width>0：阻焊开窗先收集，稍后统一 inflate/union/deflate 合并。
    const lidEarly = Number(p.layer);
    if (
      maskAsPolyFlag &&
      !clear &&
      !customPts &&
      !(p as { outline?: unknown }).outline &&
      (lidEarly === MASK_LAYER_TOP || lidEarly === MASK_LAYER_BOTTOM)
    ) {
      const isCircle = p.shape === "circle" || p.shape === "round";
      const isOv = ["oval", "obround", "oblong"].includes(p.shape);
      const isRR =
        p.shape === "roundrect" || p.shape === "rounded_rectangle";
      const isR =
        p.shape === "rect" || p.shape === "rectangle" || p.shape === "square";
      const hw = p.w / 2;
      const hh = (p.h || p.w) / 2;
      const half = maskHalfNm;
      // 旋转用 cosPad/sinPad（CW）；90° swap 场景由角度本身涵盖。
      if (isCircle) {
        const exact = polyToNmRing(
          kicadMaskCirclePoly(0, 0, hw, maskMaxErrDbu),
          p.x,
          p.y,
          cosPad,
          sinPad,
        );
        const inflated =
          half > 0
            ? polyToNmRing(
                kicadMaskCirclePoly(0, 0, hw + half, maskMaxErrDbu),
                p.x,
                p.y,
                cosPad,
                sinPad,
              )
            : exact;
        pushMaskOpening(lidEarly, exact, inflated);
        return;
      }
      let poly: Polyline | null = null;
      let inflatedPoly: Polyline | null = null;
      if (isOv) {
        if (Math.abs(p.w - (p.h || p.w)) < 0.5) {
          const exact = polyToNmRing(
            kicadMaskCirclePoly(0, 0, hw, maskMaxErrDbu),
            p.x,
            p.y,
            cosPad,
            sinPad,
          );
          const inflated =
            half > 0
              ? polyToNmRing(
                  kicadMaskCirclePoly(0, 0, hw + half, maskMaxErrDbu),
                  p.x,
                  p.y,
                  cosPad,
                  sinPad,
                )
              : exact;
          pushMaskOpening(lidEarly, exact, inflated);
          return;
        }
        // 腰圆：δ/2 起笔半圆（同 circle），勿 CornerList 满圆角（002 JST tip）。
        poly = kicadMaskOvalPoly(-hw, -hh, p.w, p.h || p.w, maskMaxErrDbu);
        if (half > 0) {
          inflatedPoly = kicadMaskOvalPoly(
            -hw - half,
            -hh - half,
            p.w + 2 * half,
            (p.h || p.w) + 2 * half,
            maskMaxErrDbu,
          );
        }
      } else if (isRR) {
        const rr = Math.min(
          Number(p.radius) || 0,
          Math.min(p.w, p.h || p.w) / 2,
        );
        // 满圆角 RR（≈正圆）：走 circle 弦化，避免 CornerList+Square 把圆撑成 n~136。
        if (
          Math.abs(p.w - (p.h || p.w)) < 0.5 &&
          rr >= Math.min(p.w, p.h || p.w) / 2 - 0.5
        ) {
          const exact = polyToNmRing(
            kicadMaskCirclePoly(0, 0, hw, maskMaxErrDbu),
            p.x,
            p.y,
            cosPad,
            sinPad,
          );
          const inflated =
            half > 0
              ? polyToNmRing(
                  kicadMaskCirclePoly(0, 0, hw + half, maskMaxErrDbu),
                  p.x,
                  p.y,
                  cosPad,
                  sinPad,
                )
              : exact;
          pushMaskOpening(lidEarly, exact, inflated);
          return;
        }
        poly = kicadMaskRoundRectPoly(
          -hw,
          -hh,
          p.w,
          p.h || p.w,
          rr,
          maskMaxErrDbu,
        );
        if (half > 0) {
          inflatedPoly = kicadMaskRoundRectPoly(
            -hw - half,
            -hh - half,
            p.w + 2 * half,
            (p.h || p.w) + 2 * half,
            rr + half,
            maskMaxErrDbu,
          );
        }
      } else if (isR) {
        poly = roundRectPoly(-hw, -hh, p.w, p.h || p.w, 0);
        // 直角矩形：Transform 后走 jtRound 单岛外扩。
      }
      if (poly && poly.xs.length >= 3) {
        const exact = polyToNmRing(poly, p.x, p.y, cosPad, sinPad);
        const inflated =
          inflatedPoly && inflatedPoly.xs.length >= 3
            ? polyToNmRing(inflatedPoly, p.x, p.y, cosPad, sinPad)
            : undefined;
        pushMaskOpening(lidEarly, exact, inflated);
        return;
      }
    }
    if (customPts && customPts.length >= 3) {
      let useMerged = customMerged;
      let mergedPts = customPts;
      if (!useMerged) {
        const outline = mergeCustomPadOutline(
          customAnchor || "rect",
          p.w / MM_TO_DBU,
          p.h / MM_TO_DBU,
          [
            customPts.map((q) => ({
              x: q.x / MM_TO_DBU,
              y: q.y / MM_TO_DBU,
            })),
          ],
          0,
        );
        if (outline.length >= 3) {
          useMerged = true;
          mergedPts = outline.map((q) => ({
            x: q.x * MM_TO_DBU,
            y: q.y * MM_TO_DBU,
          }));
        }
      }
      if (useMerged) {
        // Allegro 顶面 tech FreePoly：正局部 Y 质心须 CCW 烘焙后锚 0°（SOT89 U2203）；
        // 负 Y 质心勿 bake（SOTFL U1500）。bake 后再按烘焙 AABB 中心做 X 镜像，
        // 否则 270° 厚端落右侧，金标 MACRO 厚端在左（PMT/SMT/TOP 同带双 blob）。
        const lidNow = Number(p.layer);
        const orthogRot =
          Math.abs(((normAngle % 180) + 180) % 180 - 90) < 0.05;
        const localCyMean =
          mergedPts.length > 0
            ? mergedPts.reduce((s, q) => s + q.y, 0) / mergedPts.length
            : 0;
        // 仅钢网/阻焊 tech 层 bake。顶铜（lid 0）金标 MACRO 是未镜像局部轮廓：
        // 全板复测 bake→不 bake：21 0.470→0、46 0.325→0、29 41.9→23.7、42 0.188→0.010，
        // 12/14/28/33/41 同降，43/44/45/47 持平；无一板变差。
        const allegroBake =
          exportProfile.vendor === "allegro" &&
          orthogRot &&
          customMerged &&
          localCyMean > 0 &&
          (lidNow === PASTE_LAYER_TOP ||
            lidNow === MASK_LAYER_TOP ||
            lidNow === 2004 ||
            lidNow === 2006);
        const bakeReflectMm = (pts: { x: number; y: number }[]) => {
          const baked = pts.map((q) => ({
            x: q.x * cos - q.y * sin,
            y: q.x * sin + q.y * cos,
          }));
          let minX = Infinity;
          let maxX = -Infinity;
          for (const q of baked) {
            minX = Math.min(minX, q.x);
            maxX = Math.max(maxX, q.x);
          }
          if (!(maxX > minX) || !Number.isFinite(minX)) return baked;
          const cx = 0.5 * (minX + maxX);
          return baked.map((q) => ({ x: 2 * cx - q.x, y: q.y }));
        };
        // min_width>0 时阻焊开窗必须进 G36 合并。AMFreePoly 比较器整块不落墨
        // （002 U15 热焊盘约 7.8 mm²）。须与 paste bake 同路径，勿在 bake 前用 -angle 早退。
        const maskLid = Number(p.layer);
        if (
          maskAsPolyFlag &&
          !clear &&
          (maskLid === MASK_LAYER_TOP || maskLid === MASK_LAYER_BOTTOM)
        ) {
          if (allegroBake) {
            const baked = bakeReflectMm(
              mergedPts.map((q) => ({
                x: q.x / MM_TO_DBU,
                y: q.y / MM_TO_DBU,
              })),
            );
            pushMaskOpening(
              maskLid,
              baked.map((q) => ({
                X: Math.round(p.x + q.x * MM_TO_DBU),
                Y: Math.round(p.y + q.y * MM_TO_DBU),
              })),
            );
          } else {
            // custom 旋转与 FreePoly 的 rot=-angle 一致（异于普通 pad 的 +angle）。
            pushMaskOpening(
              maskLid,
              mergedPts.map((q) => ({
                X: Math.round(p.x + q.x * cos + q.y * sin),
                Y: Math.round(p.y - q.x * sin + q.y * cos),
              })),
            );
          }
          return;
        }
        const flashFreePoly = (
          img as unknown as { addFlashFreePoly?: Function }
        ).addFlashFreePoly;
        // FreePoly snap 以 createImage({ freePolySnapMm }) 为准（见 sample.freePolySnapMm）；
        // 此处再 snap 一次与 Image 网格同幂，便于 G36 fallback 路径也对齐。
        const snapMm = exportProfile.sample.freePolySnapMm;
        const snapCoord = (v: number) =>
          snapMm > 0 ? Math.round(v / snapMm) * snapMm : v;
        const ptsMm = mergedPts.map((q) => ({
          x: snapCoord(q.x / MM_TO_DBU),
          y: snapCoord(q.y / MM_TO_DBU),
        }));
        // Gerber Y 翻转后旋转取反；归一到 KiCad 风格 [0,360)
        // （-270→90、-90→270）。负角在比较器 AM 光栅化会偏 1px（048 MMCX）。
        let rotDeg = ((-normAngle % 360) + 360) % 360;
        if (Math.abs(rotDeg - 360) < 1e-9) rotDeg = 0;
        // 底面镜像且焊盘相对角非 0°/180°：Pcbnew FreePoly AM 再 +180
        //（100 XTAL-5/6：Lite 270/180 vs 金标 90/0；SOT-89 相对角 0 勿加）。
        // KiCad 底面角已不再二次取反（0174 oval），此处再 +180 会把 0708
        // FreePoly 从金标 90/180 拧成 270/0。
        const padMirrored = Boolean(
          (p as { mirrored?: boolean }).mirrored,
        );
        const localRot = Number(
          (p as { localRotDeg?: number }).localRotDeg || 0,
        );
        if (padMirrored && !fromKicad) {
          const localMod = ((localRot % 180) + 180) % 180;
          if (localMod > 0.05 && localMod < 179.95) {
            rotDeg = (rotDeg + 180) % 360;
          }
        }
        let flashPts = ptsMm;
        if (allegroBake) {
          flashPts = bakeReflectMm(ptsMm);
          rotDeg = 0;
        } else if (exportProfile.vendor === "allegro" && padMirrored) {
          // 底面金标 MACRO = 局部轮廓先 X 镜像，再绕 pin 转 +world。
          // 30 底面 0° 圆端在 −X；06 MACRO21 同样是局部 +X 圆端镜像后的 −X。
          const mirroredPts = ptsMm.map((q) => ({ x: -q.x, y: q.y }));
          const bakeDeg = ((normAngle % 360) + 360) % 360;
          if (bakeDeg > 0.05 && bakeDeg < 359.95) {
            const rad = (bakeDeg * Math.PI) / 180;
            const c = Math.cos(rad);
            const s = Math.sin(rad);
            flashPts = mirroredPts.map((q) => ({
              x: q.x * c - q.y * s,
              y: q.x * s + q.y * c,
            }));
          } else {
            flashPts = mirroredPts;
          }
          rotDeg = 0;
        } else if (
          exportProfile.vendor === "allegro" &&
          Math.abs(rotDeg) > 0.05
        ) {
          // 顶面未镜像：金标 MACRO 顶点 = 局部轮廓绕 pin 旋转 +world。
          // 30 U13 四向与金标 MACRO 一致；局部坐标已与 Artwork 同向。
          const bakeDeg = ((normAngle % 360) + 360) % 360;
          const rad = (bakeDeg * Math.PI) / 180;
          const c = Math.cos(rad);
          const s = Math.sin(rad);
          flashPts = ptsMm.map((q) => ({
            x: q.x * c - q.y * s,
            y: q.x * s + q.y * c,
          }));
          rotDeg = 0;
        }
        // Allegro 钢网：具名多闪 syntheticPaste 仍 G36（比对器丢偏置 AM）；
        // 普通 FIG22 膏改烘焙 0° FreePoly（对齐金标 MACRO；整层 G36 曾 PMT 针脚边环）。
        // 阻焊勿跟进 G36（曾使 SMT 3.63→4.06 / SMB 0.27→0.35）。
        const techAsG36 =
          exportProfile.vendor === "allegro" &&
          Boolean((p as { syntheticPaste?: boolean }).syntheticPaste);
        if (
          typeof flashFreePoly === "function" &&
          flashPts.length >= 3 &&
          !techAsG36
        ) {
          flashFreePoly.call(img, dbuMm(p.x), dbuMm(p.y), flashPts, rotDeg, clear);
          return;
        }
        if (!clear) {
          if (allegroBake) {
            const xs = flashPts.map((q) => p.x + q.x * MM_TO_DBU);
            const ys = flashPts.map((q) => p.y + q.y * MM_TO_DBU);
            fillPolyPoints(img, xs, ys);
          } else {
            const allegroCcw = exportProfile.vendor === "allegro" && !padMirrored;
            const xs = mergedPts.map((q) =>
              allegroCcw ? p.x + q.x * cos - q.y * sin : p.x + q.x * cos + q.y * sin,
            );
            const ys = mergedPts.map((q) =>
              allegroCcw ? p.y + q.x * sin + q.y * cos : p.y - q.x * sin + q.y * cos,
            );
            fillPolyPoints(img, xs, ys);
          }
        }
        return;
      }
      const anchor = customAnchor || "rect";
      if (anchor === "circle" && Math.abs(p.w - p.h) < 1e-6) {
        img.addFlashCircle(dbuMm(p.x), dbuMm(p.y), dbuMm(p.w), clear);
      } else if (anchor === "circle") {
        if (!clear) {
          const poly = ellipsePoly(0, 0, p.w / 2, p.h / 2);
          const axs = poly.xs.map((v, i) => p.x + v * cos + poly.ys[i] * sin);
          const ays = poly.ys.map((v, i) => p.y - poly.xs[i] * sin + v * cos);
          fillPolyPoints(img, axs, ays);
        }
      } else {
        const { flash, swap } = orthogFlash(normAngle);
        const flashRect = (img as unknown as { addFlashRect?: Function })
          .addFlashRect;
        if (flash && typeof flashRect === "function") {
          const fw = swap ? p.h : p.w;
          const fh = swap ? p.w : p.h;
          flashRect.call(img, dbuMm(p.x), dbuMm(p.y), dbuMm(fw), dbuMm(fh), clear);
        } else if (!clear) {
          const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, 0);
          const axs = poly.xs.map((v, i) => p.x + v * cos + poly.ys[i] * sin);
          const ays = poly.ys.map((v, i) => p.y - poly.xs[i] * sin + v * cos);
          fillPolyPoints(img, axs, ays);
        }
      }
      if (!clear) {
        const xs = customPts.map((q) => p.x + q.x * cos + q.y * sin);
        const ys = customPts.map((q) => p.y - q.x * sin + q.y * cos);
        fillPolyPoints(img, xs, ys);
      }
      return;
    }
    // ShapeSymbol / polygon：无 FreePoly 段表时仍用 outline→G36。
    if (p.outline) {
      if (!clear) {
        const closed = [...p.outline, p.outline[0]];
        fillPolyPoints(
          img,
          closed.map((pt) => pt.x),
          closed.map((pt) => pt.y),
        );
      }
      return;
    }
    if (p.shape === "circle" || p.shape === "round") {
      // KiCad FlashPadCircle 只用 GetSize().x，旧板 size 两轴不等仍是圆。
      img.addFlashCircle(dbuMm(p.x), dbuMm(p.y), dbuMm(p.w), clear);
      return;
    }
    // Altium SHAPE=OCTAGONAL：金标 AM octagon，切角 = 半宽/半高的一半（AD089 1.5748 → 0.3937）。
    if (p.shape === "octagon" || p.shape === "octagonal") {
      const hw = dbuMm(p.w) / 2;
      const hh = dbuMm(p.h || p.w) / 2;
      const ptsMm = [
        { x: -hw / 2, y: -hh },
        { x: hw / 2, y: -hh },
        { x: hw, y: -hh / 2 },
        { x: hw, y: hh / 2 },
        { x: hw / 2, y: hh },
        { x: -hw / 2, y: hh },
        { x: -hw, y: hh / 2 },
        { x: -hw, y: -hh / 2 },
      ];
      const flashFreePoly = (
        img as unknown as { addFlashFreePoly?: Function }
      ).addFlashFreePoly;
      let rotDeg = ((-normAngle % 360) + 360) % 360;
      if (Math.abs(rotDeg - 360) < 1e-9) rotDeg = 0;
      if (typeof flashFreePoly === "function") {
        flashFreePoly.call(img, dbuMm(p.x), dbuMm(p.y), ptsMm, rotDeg, clear);
        return;
      }
      if (!clear) {
        const rad = (normAngle * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        fillPolyPoints(
          img,
          ptsMm.map((q) => p.x + q.x * MM_TO_DBU * cos + q.y * MM_TO_DBU * sin),
          ptsMm.map((q) => p.y - q.x * MM_TO_DBU * sin + q.y * MM_TO_DBU * cos),
        );
      }
      return;
    }
    let isOval = ["oval", "obround", "oblong"].includes(p.shape);
    const isRect =
      p.shape === "rect" || p.shape === "rectangle" || p.shape === "square";
    const isRoundRect =
      p.shape === "roundrect" || p.shape === "rounded_rectangle";
    const lid = Number(p.layer);
    const isMaskLayer = lid === 1000 || lid === 1001;
    // KiCad 对满圆角 roundrect（含 Paste/Cu）写 AMRoundRect（hy≈0），不用 Gerber O。
    // 曾把非 Mask 满圆角收成 O，023 TC2030 六个 0.783² pad 各多出 ~0.49 mm²。
    const { flash, swap } = orthogFlash(normAngle);
    const flashRect = (img as unknown as { addFlashRect?: Function })
      .addFlashRect;
    const flashObround = (img as unknown as { addFlashObround?: Function })
      .addFlashObround;
    const flashHorizOval = (img as unknown as { addFlashHorizOval?: Function })
      .addFlashHorizOval;
    const flashRoundRect = (img as unknown as { addFlashRoundRect?: Function })
      .addFlashRoundRect;
    const flashRotRect = (img as unknown as { addFlashRotRect?: Function })
      .addFlashRotRect;
    if (
      flash &&
      (isRect || isOval || isRoundRect) &&
      typeof flashRect === "function"
    ) {
      const fw = swap ? p.h : p.w;
      const fh = swap ? p.w : p.h;
      // 真 oval：KiCad 阻焊用 Gerber O；勿收成 hy≈0 RoundRect（hackrf F Mask ~0.34）。
      // 满圆角 roundrect 仍走 AMRoundRect（与 Pcbnew 一致）。
      if (isOval && typeof flashObround === "function") {
        flashObround.call(img, dbuMm(p.x), dbuMm(p.y), dbuMm(fw), dbuMm(fh), clear);
      } else if (
        isRoundRect &&
        maskAsPolyFlag &&
        isMaskLayer &&
        !clear &&
        Number(p.radius) > 0
      ) {
        // KiCad 在 solder_mask_min_width>0 时把阻焊开窗画成 G36 圆角多边形。
        // 大号 AMRoundRect 在比较器里整块不落墨（001 F Mask 约 1400 mm²）。
        let rr = Number(p.radius);
        if (copperRoundRect && copperRoundRect !== p) {
          const m =
            0.5 *
            (Math.min(p.w, p.h) -
              Math.min(copperRoundRect.w, copperRoundRect.h));
          if (m > 500) rr = Number(copperRoundRect.radius) + m;
        }
        const radCap = Math.min(rr, Math.min(fw, fh) / 2);
        const poly = roundRectPoly(-fw / 2, -fh / 2, fw, fh, radCap);
        fillRotatedPolyCcw(img, p.x, p.y, poly, cosPad, sinPad);
      } else if (isRoundRect && typeof flashRoundRect === "function") {
        // KiCad 负 paste margin 可将圆角收到 0，仍写 AMRoundRect（r=0），
        // 勿降级成 R（053 VQFN 热垫 4×1.48² ≈8.88 mm²）。
        // 正交 RoundRect：90°/270° 用 swap 消化横竖；残余角序 90→180、270→0
        //（054 BU norm=270 / J502 norm=90，对调则角碎边 ~0.12 mm²）。
        let rr = Math.max(0, Number(p.radius) || 0);
        if (
          !clear &&
          isMaskLayer &&
          copperRoundRect &&
          copperRoundRect !== p
        ) {
          const m =
            0.5 *
            (Math.min(p.w, p.h) -
              Math.min(copperRoundRect.w, copperRoundRect.h));
          if (m > 500) {
            rr = Number(copperRoundRect.radius) + m;
          }
        }
        flashRoundRect.call(
          img,
          dbuMm(p.x),
          dbuMm(p.y),
          dbuMm(fw),
          dbuMm(fh),
          dbuMm(rr),
          {
            // 残余角只对阻焊（054 rect+margin）成立；铜/锡膏 roundrect 仍 rot0。
            rotationDeg: isMaskLayer
              ? orthogRoundRectRotDeg(normAngle, swap)
              : exportProfile.vendor === "altium" && !swap
                ? altiumRoundRectRot(
                    img,
                    fw,
                    fh,
                    rr,
                    ((normAngle % 360) + 360) % 360,
                  )
                : 0,
            ...(exportProfile.vendor === "altium"
              ? { altiumRoundRect: true }
              : {}),
          },
          clear,
        );
      } else if (isRect) {
        flashRect.call(img, dbuMm(p.x), dbuMm(p.y), dbuMm(fw), dbuMm(fh), clear);
      } else if (!clear) {
        const radius = Math.min(p.w, p.h) / 2;
        const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, radius);
        fillRotatedPolyCcw(img, p.x, p.y, poly, cos, sin);
      }
      return;
    }
    // FPT coordinates use the same CCW convention as the editor. KiCad
    // macros below use the board importer's clockwise convention.
    if (p.isFpt && !clear && (isRect || isOval || isRoundRect)) {
      const radius = isOval ? Math.min(p.w, p.h) / 2 : isRoundRect ? p.radius : 0;
      const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, radius);
      fillRotatedPolyCcw(img, p.x, p.y, poly, cos, sin);
      return;
    }
    // 非正交：矩形→AMRotRect；圆角矩形→AMRoundRect（角点预旋转）
    // 与 FreePoly 相同：AM 旋转写入 [0,360)，避免比较器对负角偏 1px。
    let rotGerber = ((-normAngle % 360) + 360) % 360;
    if (Math.abs(rotGerber - 360) < 1e-9) rotGerber = 0;
    if (isRoundRect && maskAsPolyFlag && isMaskLayer && !clear && Number(p.radius) > 0) {
      // 与正交阻焊相同：G36，避免大号 AMRoundRect 被比较器丢掉。
      const radCap = Math.min(Number(p.radius), Math.min(p.w, p.h) / 2);
      const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, radCap);
      fillRotatedPolyCcw(img, p.x, p.y, poly, cosPad, sinPad);
      return;
    }
    if (isRoundRect && typeof flashRoundRect === "function") {
      // Altium ROUNDEDRECTD：AM Rotation=焊盘角（与 ROTATEDRECTD / AMPARAMS 一致）；
      // KiCad RoundRect 仍用 Y 翻转 -angle。
      const rotRound =
        exportProfile.vendor === "altium"
          ? (((normAngle % 360) + 360) % 360 || 0)
          : rotGerber;
      flashRoundRect.call(
        img,
        dbuMm(p.x),
        dbuMm(p.y),
        dbuMm(p.w),
        dbuMm(p.h),
        dbuMm(Math.max(0, Number(p.radius) || 0)),
        {
          rotationDeg: rotRound === 360 ? 0 : rotRound,
          ...(exportProfile.vendor === "altium"
            ? { altiumRoundRect: true }
            : {}),
        },
        clear,
      );
      return;
    }
    if (isRect && typeof flashRotRect === "function") {
      if (exportProfile.vendor === "altium") {
        // Altium ROTATEDRECTD：AMPARAMS Rotation=焊盘角（CCW，AD046 315°）；
        // 勿用 KiCad Y 翻转的 -angle（曾把 315→45，角点与金标正交错位）。
        const rotAlt = ((normAngle % 360) + 360) % 360;
        flashRotRect.call(
          img,
          dbuMm(p.x),
          dbuMm(p.y),
          dbuMm(p.w),
          dbuMm(p.h),
          rotAlt === 360 ? 0 : rotAlt,
          { altiumRotRect: true },
          clear,
        );
      } else {
        // Allegro 金标 MACRO primitive 21 旋转=焊盘世界角（CCW）。
        // 14 J11 315° 金标 135°（矩形 180° 同形）；KiCad Y 翻转的 -angle 会写成 45°。
        const rotAllegro =
          exportProfile.vendor === "allegro"
            ? ((normAngle % 360) + 360) % 360
            : rotGerber;
        flashRotRect.call(
          img,
          dbuMm(p.x),
          dbuMm(p.y),
          dbuMm(p.w),
          dbuMm(p.h),
          rotAllegro === 360 ? 0 : rotAllegro,
          clear,
        );
      }
      return;
    }
    // 非正交长圆：KiCad %AMHorizOval；Altium 金标 %AMOVALD*（21+两端圆）。
    // 正交仍走上面的 Gerber O。Allegro isFpt 已在前面返回，不进这里。
    if (isOval && typeof flashHorizOval === "function") {
      const ow = p.w;
      const oh = p.h || p.w;
      const alongY = oh + 1e-9 >= ow;
      const stroke = alongY ? ow : oh;
      const half = Math.abs(oh - ow) / 2;
      if (exportProfile.vendor === "altium") {
        // Altium OVALD：primitive 21 旋转用数学角（Y 向上），长轴=焊盘角+90°
        //（瘦高盘 h>w；AD039 金标 45°→135°、135°→225°）。勿用 KiCad Y 翻转 rotPt。
        const majorDeg = alongY ? normAngle + 90 : normAngle;
        const mrad = (majorDeg * Math.PI) / 180;
        const ex = half * Math.cos(mrad);
        const ey = half * Math.sin(mrad);
        flashHorizOval.call(
          img,
          dbuMm(p.x),
          dbuMm(p.y),
          dbuMm(stroke),
          dbuMm(-ex),
          dbuMm(-ey),
          dbuMm(ex),
          dbuMm(ey),
          { altiumOval: true },
          clear,
        );
      } else {
        // 与 fillRotatedPolyCcw 相同：KiCad 正角在本坐标（Y 已翻转）下为顺时针。
        const rotPt = (lx: number, ly: number): [number, number] => [
          lx * cos + ly * sin,
          -lx * sin + ly * cos,
        ];
        const a = alongY ? rotPt(0, -half) : rotPt(-half, 0);
        const b = alongY ? rotPt(0, half) : rotPt(half, 0);
        flashHorizOval.call(
          img,
          dbuMm(p.x),
          dbuMm(p.y),
          dbuMm(stroke),
          dbuMm(a[0]),
          dbuMm(a[1]),
          dbuMm(b[0]),
          dbuMm(b[1]),
          clear,
        );
      }
      return;
    }
    if (!clear) {
      const radius = p.radius;
      const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, radius);
      fillRotatedPolyCcw(img, p.x, p.y, poly, cos, sin);
    }
  };
  return flashPadOntoImage;
}
