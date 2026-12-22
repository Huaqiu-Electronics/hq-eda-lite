import { mmToStore } from "../layers.js";
import { kAlgUnitMils, type AllegroUnits } from "../units.js";

/**
 * Quantize board positions once for traces, pin centres and vias. At a true
 * half-nanometre tie choose the odd neighbour. Where the 25.4 nm film grid
 * also ties, the position is 63.5 * (2k+1) nm, so this choice preserves
 * nearest-even rounding on that grid. Never apply the rule to dimensions.
 */
export function positionDbu(units: AllegroUnits, mm: number, onGrid = false): number {
  const normal = mmToStore(mm);
  if (units.boardUnits !== kAlgUnitMils || !units.unitsDiv) return normal;
  const raw = units.mmToRaw(mm);
  const twice = raw * 50800;
  // The source grid is a rational number of nanometres. Reject non-ties exactly.
  if (!Number.isSafeInteger(twice) || twice % units.unitsDiv !== 0) return normal;
  const half = twice / units.unitsDiv;
  if (half % 2 === 0) return normal;
  // Computed positions off the source grid still use the ordinary DBU conversion.
  if (!onGrid && mm !== units.rawToMm(raw) && mm !== half / 2e6 && mm * 2e6 !== half) return normal;
  const base = Math.trunc(half / 2);
  return base % 2 !== 0 ? base : base + Math.sign(half);
}
