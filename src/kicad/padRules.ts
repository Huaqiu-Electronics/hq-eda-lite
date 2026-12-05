/** Inherit solder_mask_margin board → footprint → pad (+ zone_connect / thermal). */

import fs from "node:fs";
import { child, children, parseKicadSexpr, prop1, atomAt } from "./sexp";
import { numReal } from "./scanUtil";
import type { KicadBoard } from "./types";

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
    const sources = [
      ...children(root, "footprint"),
      ...children(root, "module"),
    ];
    if (sources.length === board.footprints.length) {
      for (let fpIndex = 0; fpIndex < sources.length; fpIndex++) {
        const sourceFp = sources[fpIndex];
        const targetFp = board.footprints[fpIndex];
        const zc = child(sourceFp, "zone_connect");
        if (zc) {
          const v = Number.parseInt(atomAt(zc, 1), 10);
          if (Number.isFinite(v) && v >= -1 && v <= 3) targetFp.zoneConnect = v;
        }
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
          const localZc = child(sourcePad, "zone_connect");
          let localConnect = -1;
          if (localZc) {
            const v = Number.parseInt(atomAt(localZc, 1), 10);
            if (Number.isFinite(v) && v >= -1 && v <= 3) localConnect = v;
          }
          targetPad.zoneConnect =
            localConnect >= 0 ? localConnect : targetFp.zoneConnect;
          const gap = child(sourcePad, "thermal_gap");
          if (gap) {
            const v = numReal(atomAt(gap, 1), Number.NaN);
            if (Number.isFinite(v) && v >= 0) targetPad.thermalGapMm = v;
          }
          const bridge = child(sourcePad, "thermal_bridge_width");
          if (bridge) {
            const v = numReal(atomAt(bridge, 1), Number.NaN);
            if (Number.isFinite(v) && v >= 0) targetPad.thermalWidthMm = v;
          }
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
