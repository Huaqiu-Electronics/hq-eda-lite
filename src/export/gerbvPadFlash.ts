import type { GerbvImage } from "./gerbvNative";
import type { GerbvSession } from "./gerbvSession";
import type { PinPadGeom } from "./gerbvPadState";
import { ellipsePoly, kicadMaskCirclePoly, kicadMaskOvalPoly, kicadMaskRoundRectPoly,
  roundRectPoly, type Polyline } from "./geomSample";
import { kiRound, kicadFreePolyPlotLocalMm } from "../kicad/kicadGerberPlot";
import { mergeCustomPadOutline } from "../kicad/customPadUnion";
import { MM_TO_DBU, dbuMm, MASK_LAYER_TOP, MASK_LAYER_BOTTOM } from "./gerbvCommon";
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
  // KiCad EDA_ANGLE::IsCardinal 只认精确 0/90/180/270。180.0000128 仍走 RotRect。
  const isExactCardinal = (angleDeg: number): boolean => {
    let test = angleDeg;
    while (test < 0) test += 90;
    while (test >= 90) test -= 90;
    return test === 0;
  };
  const isExactCardinal90 = (angleDeg: number): boolean => {
    let test = Math.abs(angleDeg);
    while (test >= 180) test -= 180;
    return test === 90;
  };
  const orthogFlash = (angleDeg: number): { flash: boolean; swap: boolean } => {
    // Allegro 的 PIN 会保留毫度级非正交角，普通 R/O 光圈不能表示该旋转。
    if (fromKicad || exportProfile.vendor === "allegro") {
      if (!isExactCardinal(angleDeg)) return { flash: false, swap: false };
      return { flash: true, swap: isExactCardinal90(angleDeg) };
    }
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
    if (fromKicad) {
      if (swapped) return isExactCardinal90(a) && Math.abs(a - 90) < Math.abs(a - 270) ? 180 : 0;
      return 0;
    }
    if (swapped) return Math.abs(a - 90) < 0.05 ? 180 : 0;
    return 0;
  };
  // AD 同一板的上下层共用光圈定义。按源引脚顺序首次出现的角度建宏，
  // 半圈只交换对角，四分之一圈则保留独立的轴向。映射的生命周期限于本次导出。
  const altiumRoundRectFirstRot = new Map<string, number>();
  const altiumRoundRectRot = (w: number, h: number, r: number, rotDeg: number): number => {
    const key = `${w}|${h}|${r}|${rotDeg % 180}`;
    const first = altiumRoundRectFirstRot.get(key);
    if (first !== undefined) return first;
    altiumRoundRectFirstRot.set(key, rotDeg);
    return rotDeg;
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
      // PAD::TransformShapeToPolygon 先求板上形心。圆及整数半轴相等的
      // 椭圆直接在板坐标采样，只有长短轴不同的椭圆需要旋转两端的圆心。
      const circularOval = isOv && (fromKicad
        ? Math.trunc(hw) === Math.trunc(hh)
        : Math.abs(p.w - (p.h || p.w)) < 0.5);
      if (isCircle || circularOval) {
        const radius = fromKicad ? Math.trunc(hw) : hw;
        const circle = (extra: number) => polyToNmRing(
          kicadMaskCirclePoly(0, 0, radius + extra, maskMaxErrDbu),
          p.x,
          p.y,
          fromKicad ? 1 : cosPad,
          fromKicad ? 0 : sinPad,
        );
        const exact = circle(0);
        pushMaskOpening(lidEarly, exact, half > 0 ? circle(half) : exact);
        return;
      }
      let poly: Polyline | null = null;
      let inflatedPoly: Polyline | null = null;
      if (isOv) {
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
        // 满圆角方焊盘仍是 ROUNDRECT：KiCad 走 TransformRoundChamferedRectToPolygon，
        // 不是 TransformCircleToPolygon。本地 CLI 孤立 0.5 焊盘合并后 n=65、bbox=0.5。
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
        // Allegro 的各层轮廓都以 pin 为原点，先按安装面镜像局部 X，再旋转到板坐标。
        // 光圈、合并阻焊与区域填充共享此变换，偏心图形的原点也保持不变。
        const allegro = exportProfile.vendor === "allegro";
        const padMirrored = Boolean((p as { mirrored?: boolean }).mirrored);
        const toBoardOffset = (point: { x: number; y: number }) => {
          const x = allegro && padMirrored ? -point.x : point.x;
          const y = point.y;
          const s = allegro ? sin : -sin;
          return { x: x * cos - y * s, y: x * s + y * cos };
        };
        const maskLid = Number(p.layer);
        if (
          maskAsPolyFlag &&
          !clear &&
          (maskLid === MASK_LAYER_TOP || maskLid === MASK_LAYER_BOTTOM)
        ) {
          pushMaskOpening(
            maskLid,
            mergedPts.map((q) => {
              const d = toBoardOffset(q);
              return { X: Math.round(p.x + d.x), Y: Math.round(p.y + d.y) };
            }),
          );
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
        const localRot = Number(
          (p as { localRotDeg?: number }).localRotDeg || 0,
        );
        if (!allegro && padMirrored && !fromKicad) {
          const localMod = ((localRot % 180) + 180) % 180;
          if (localMod > 0.05 && localMod < 179.95) {
            rotDeg = (rotDeg + 180) % 360;
          }
        }
        // 顶点已映射到板坐标轴，光圈宏不再重复旋转。
        // KiCad 自定义盘 AM 顶点来自 Rotate(+θ) 再 Rotate(−θ) 的整数 nm 往返。
        const flashPts = allegro
          ? ptsMm.map(toBoardOffset)
          : fromKicad
            ? kicadFreePolyPlotLocalMm(ptsMm, rotDeg)
            : ptsMm;
        if (allegro) rotDeg = 0;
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
          const offsets = mergedPts.map(toBoardOffset);
          fillPolyPoints(img, offsets.map((q) => p.x + q.x), offsets.map((q) => p.y + q.y));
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
    // 等轴正八边形的局部首顶点在 22.5°。关于局部 Y 轴镜像后顶点集合不变。
    if (exportProfile.vendor === "allegro" && p.shape === "octagon" && p.w > 0 && p.w === p.h) {
      if (!img.addFlashRegularPolygon) throw new Error("js-gerbv 缺少正多边形光圈支持");
      const diameter = dbuMm(p.w) / Math.cos(Math.PI / 8);
      img.addFlashRegularPolygon(dbuMm(p.x), dbuMm(p.y), diameter, 8, (normAngle + 22.5) % 45, clear);
      return;
    }
    // 八边形的四条斜边为 45°，两个轴使用同一切角长度，旋转前在局部坐标构造。
    if (p.shape === "octagon" || p.shape === "octagonal") {
      const hw = dbuMm(p.w) / 2;
      const hh = dbuMm(p.h || p.w) / 2;
      const cut = Math.min(hw, hh) / 2;
      const ptsMm = [
        { x: -hw + cut, y: -hh },
        { x: hw - cut, y: -hh },
        { x: hw, y: -hh + cut },
        { x: hw, y: hh - cut },
        { x: hw - cut, y: hh },
        { x: -hw + cut, y: hh },
        { x: -hw, y: hh - cut },
        { x: -hw, y: -hh + cut },
      ];
      const flashFreePoly = (
        img as unknown as { addFlashFreePoly?: Function }
      ).addFlashFreePoly;
      // AD 的焊盘角是板坐标逆时针角。先旋转八个局部顶点，再由出片网格量化。
      // KiCad 等路径仍把局部轮廓与顺时针角交给共享宏。
      const altium = exportProfile.vendor === "altium";
      const c = normAngle % 90 === 0 ? Math.round(cos) : cos;
      const s = (altium ? 1 : -1) * (normAngle % 90 === 0 ? Math.round(sin) : sin);
      const rotated = () => ptsMm.map(q => ({x: q.x*c - q.y*s, y: q.x*s + q.y*c}));
      if (typeof flashFreePoly === "function") {
        const angle = altium ? 0 : (360 - normAngle) % 360;
        flashFreePoly.call(img, dbuMm(p.x), dbuMm(p.y), altium ? rotated() : ptsMm, angle, clear);
        return;
      }
      if (!clear) {
        const points = rotated();
        fillPolyPoints(
          img,
          points.map(q => p.x + q.x * MM_TO_DBU),
          points.map(q => p.y + q.y * MM_TO_DBU),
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
      // 阻焊按开窗后的板轴尺寸出图，铜和锡膏使用焊盘局部尺寸与板角。
      const localAxes = isRoundRect && exportProfile.vendor === "altium" && !isMaskLayer;
      const fw = swap && !localAxes ? p.h : p.w;
      const fh = swap && !localAxes ? p.w : p.h;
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
            rotationDeg: isMaskLayer
              ? orthogRoundRectRotDeg(normAngle, swap)
              : localAxes ? altiumRoundRectRot(fw, fh, rr, normAngle) : 0,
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
    // Cadence 与 Altium 的非正交长圆均由居中矩形和两个端圆组成。
    // 正交仍走上面的 Gerber O。非正交长圆按焊盘世界角旋转长轴。
    if (isOval && typeof flashHorizOval === "function") {
      const ow = p.w;
      const oh = p.h || p.w;
      const alongY = oh + 1e-9 >= ow;
      const stroke = alongY ? ow : oh;
      const half = Math.abs(oh - ow) / 2;
      if (exportProfile.vendor === "altium" || exportProfile.vendor === "allegro") {
        // js-gerbv 的 altiumOval 选择宏原语 21 + 1 + 1。长轴按世界角逆时针旋转，
        // 以未量化的半轴传入两个端圆，避免从已取整的端点重新计算矩形长边。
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
      } else if (fromKicad) {
        // GERBER_PLOTTER::FlashPadOval 先归一化源角度。竖长盘交换轴后只减一次 180°。
        // AM_ROTATED_OVAL 从长轴正端开始，奇数 IU 的轴差在旋转前做整数除法。
        let angle = (360 - normAngle) % 360;
        if (ow < oh) {
          angle += 90;
          if (angle > 180) angle -= 180;
        }
        const length = Math.trunc(Math.abs(kiRound(ow) - kiRound(oh)) / 2);
        const axis = angle * Math.PI / 180;
        // RotatePoint 输出在转换到 Gerber 时翻转 Y。两个端点分别是正、负半轴。
        const x = dbuMm(kiRound(length * Math.cos(axis)));
        const y = dbuMm(kiRound(length * Math.sin(axis)));
        flashHorizOval.call(img, dbuMm(p.x), dbuMm(p.y), dbuMm(stroke), x, y, -x, -y, clear);
      } else {
        // 其余坐标系的局部旋转保持原有 Y 轴方向。
        const axisSin = -sin;
        const rotPt = (lx: number, ly: number): [number, number] => [
          lx * cos - ly * axisSin,
          lx * axisSin + ly * cos,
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
