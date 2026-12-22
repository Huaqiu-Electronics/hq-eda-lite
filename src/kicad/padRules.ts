/** Inherit solder_mask_margin board → footprint → pad (+ zone_connect / thermal). */

import fs from "node:fs";
import { child, children, parseKicadSexpr, prop1, atomAt, head, type KicadNode } from "./sexp";
import { numReal } from "./scanUtil";
import type { KicadBoard } from "./types";

/** 同 V5 一样，只有缺省和 -1 表示继承。拒绝被 parseInt 截断的非法模式。 */
function connection(node: KicadNode): number {
  const field = child(node, "zone_connect");
  if (!field) return -1;
  const raw = atomAt(field, 1);
  const value = Number(raw);
  if (field.kids.length !== 2 || !/^[+-]?\d+$/.test(raw) || value < -1 || value > 3)
    throw new Error("KiCad zone_connect 无效：" + raw);
  return value;
}

/** parsePAD 把新旧宽度键读到同一参数，最后一次声明生效。 */
function thermalLength(node: KicadNode, key: "thermal_gap" | "thermal_bridge_width") {
  for (let i = node.kids.length - 1; i > 0; i--) {
    const field = node.kids[i];
    if (!field.isList) continue;
    const name = head(field);
    if (name !== key && !(key === "thermal_bridge_width" && name === "thermal_width")) continue;
    const raw = atomAt(field, 1), value = Number(raw);
    if (field.kids.length !== 2 || !raw.trim() || !Number.isFinite(value) || value < 0)
      throw new Error("KiCad pad " + name + " 无效");
    return value;
  }
  return -1;
}

export function applyPadRules(board: KicadBoard, kicadPath?: string): void {
  // Board-level default from setup.
  const boardMargin = board.setup.hasSolderMaskMargin
    ? board.setup.solderMaskMarginMm
    : undefined;
  const boardPasteMargin = board.setup.hasSolderPasteMargin
    ? board.setup.solderPasteMarginMm : undefined;
  const boardPasteRatio = board.setup.hasSolderPasteRatio
    ? board.setup.solderPasteRatio : undefined;

  if (kicadPath) {
    const text = fs.readFileSync(kicadPath, "utf8");
    const root = parseKicadSexpr(text);
    // 同时兼容 footprint 和旧版 module，仅在源节点能逐一对应时合并局部规则。
    const sources = [
      ...children(root, "footprint"),
      ...children(root, "module"),
    ];
    if (sources.length === board.footprints.length) {
      for (let fpIndex = 0; fpIndex < sources.length; fpIndex++) {
        const sourceFp = sources[fpIndex];
        const targetFp = board.footprints[fpIndex];
        targetFp.zoneConnect = connection(sourceFp);
        // 先合并板级与封装级阻焊，再用焊盘上的局部设置覆盖。
        const fpMask = child(sourceFp, "solder_mask_margin");
        if (fpMask) {
          const parsed = numReal(atomAt(fpMask, 1), Number.NaN);
          if (Number.isFinite(parsed)) {
            targetFp.hasSolderMaskMargin = true;
            targetFp.solderMaskMarginMm = parsed;
          }
        } else if (boardMargin !== undefined) {
          targetFp.hasSolderMaskMargin = true;
          targetFp.solderMaskMarginMm = boardMargin;
        }
        const fpPasteMargin = child(sourceFp, "solder_paste_margin");
        const fpPasteRatio =
          child(sourceFp, "solder_paste_margin_ratio") || child(sourceFp, "solder_paste_ratio");
        if (fpPasteMargin) {
          targetFp.hasSolderPasteMargin = true;
          targetFp.solderPasteMarginMm = numReal(atomAt(fpPasteMargin, 1));
        } else if (boardPasteMargin !== undefined) {
          targetFp.hasSolderPasteMargin = true;
          targetFp.solderPasteMarginMm = boardPasteMargin;
        }
        if (fpPasteRatio) {
          targetFp.hasSolderPasteRatio = true;
          targetFp.solderPasteRatio = numReal(atomAt(fpPasteRatio, 1));
        } else if (boardPasteRatio !== undefined) {
          targetFp.hasSolderPasteRatio = true;
          targetFp.solderPasteRatio = boardPasteRatio;
        }
        const sourcePads = children(sourceFp, "pad");
        if (sourcePads.length !== targetFp.pads.length) continue;
        for (let padIndex = 0; padIndex < sourcePads.length; padIndex++) {
          const sourcePad = sourcePads[padIndex];
          const targetPad = targetFp.pads[padIndex];
          // -1 表示继承封装，0 则显式禁止连接。
          const localConnect = connection(sourcePad);
          targetPad.zoneConnect =
            localConnect >= 0 ? localConnect : targetFp.zoneConnect;
          // 热桥角是焊盘局部角度，与封装旋转分开，显式 0° 不能被默认值覆盖。
          // 保留实际角度，重铺时逐焊盘解析，铜区汇总仅提供兼容缺省值。
          const angle = child(sourcePad, "thermal_bridge_angle");
          if (angle) {
            const raw = atomAt(angle, 1);
            if (angle.kids.length !== 2 || !raw.trim() || !Number.isFinite(Number(raw)))
              throw new Error("KiCad pad thermal_bridge_angle 无效");
            targetPad.thermalBridgeAngle = Number(raw);
          }
          targetPad.thermalGapMm = thermalLength(sourcePad, "thermal_gap");
          targetPad.thermalWidthMm = thermalLength(sourcePad, "thermal_bridge_width");
          const padMask = child(sourcePad, "solder_mask_margin");
          if (padMask) {
            const parsed = numReal(atomAt(padMask, 1), Number.NaN);
            if (Number.isFinite(parsed)) {
              targetPad.hasSolderMaskMargin = true;
              targetPad.solderMaskMarginMm = parsed;
            }
          } else if (targetFp.hasSolderMaskMargin) {
            targetPad.hasSolderMaskMargin = true;
            targetPad.solderMaskMarginMm = targetFp.solderMaskMarginMm;
          }
          // 钢网尺寸同时受绝对收缩量和比例控制，两个参数独立继承。
          const padPasteMargin = child(sourcePad, "solder_paste_margin");
          const padPasteRatio =
            child(sourcePad, "solder_paste_margin_ratio") || child(sourcePad, "solder_paste_ratio");
          if (padPasteMargin) {
            targetPad.hasSolderPasteMargin = true;
            targetPad.solderPasteMarginMm = numReal(atomAt(padPasteMargin, 1));
          } else if (targetFp.hasSolderPasteMargin) {
            targetPad.hasSolderPasteMargin = true;
            targetPad.solderPasteMarginMm = targetFp.solderPasteMarginMm;
          }
          if (padPasteRatio) {
            targetPad.hasSolderPasteRatio = true;
            targetPad.solderPasteRatio = numReal(atomAt(padPasteRatio, 1));
          } else if (targetFp.hasSolderPasteRatio) {
            targetPad.hasSolderPasteRatio = true;
            targetPad.solderPasteRatio = targetFp.solderPasteRatio;
          }
        }
      }
      return;
    }
  }

  // Fallback without re-parse: inherit board → fp → pad already on DTO.
  for (const fp of board.footprints) {
    if (!fp.hasSolderMaskMargin && boardMargin !== undefined) {
      fp.hasSolderMaskMargin = true;
      fp.solderMaskMarginMm = boardMargin;
    }
    if (!fp.hasSolderPasteMargin && boardPasteMargin !== undefined) {
      fp.hasSolderPasteMargin = true;
      fp.solderPasteMarginMm = boardPasteMargin;
    }
    if (!fp.hasSolderPasteRatio && boardPasteRatio !== undefined) {
      fp.hasSolderPasteRatio = true;
      fp.solderPasteRatio = boardPasteRatio;
    }
    for (const pad of fp.pads) {
      if (!pad.hasSolderMaskMargin && fp.hasSolderMaskMargin) {
        pad.hasSolderMaskMargin = true;
        pad.solderMaskMarginMm = fp.solderMaskMarginMm;
      }
      if (!pad.hasSolderPasteMargin && fp.hasSolderPasteMargin) {
        pad.hasSolderPasteMargin = true;
        pad.solderPasteMarginMm = fp.solderPasteMarginMm;
      }
      if (!pad.hasSolderPasteRatio && fp.hasSolderPasteRatio) {
        pad.hasSolderPasteRatio = true;
        pad.solderPasteRatio = fp.solderPasteRatio;
      }
      if (pad.zoneConnect < 0 && fp.zoneConnect >= 0) {
        pad.zoneConnect = fp.zoneConnect;
      }
    }
  }
}
