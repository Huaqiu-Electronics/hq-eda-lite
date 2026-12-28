import { mmToStore } from "../layers.js";
import { kAlgUnitMils, type AllegroUnits } from "../units.js";

/** 原生焊盘轮廓使用 BoardUnits::mmToStore 的 llround 语义。
 * 局部坐标可能为负，半 DBU 时按绝对值进位。这里不做板坐标的网格转换。
 */
export function padContourDbu(mm: number): number {
  const magnitude = mmToStore(Math.abs(mm));
  return mm < 0 && magnitude ? -magnitude : magnitude;
}

/**
 * 在源网格上选择可逆的整数纳米坐标，避免先舍入到 nm 再换算到微英寸时跨过半格。
 * 仅处理位置。半径、线宽和非网格变换结果仍直接换算。
 */
export function positionDbu(units: AllegroUnits, mm: number, onGrid = false): number {
  const normal = mmToStore(mm);
  const div = units.unitsDiv;
  if (units.boardUnits !== kAlgUnitMils || !div) return normal;
  const raw = units.mmToRaw(mm);
  const twice = raw * 50800;
  if (!Number.isSafeInteger(twice)) return normal;
  const nm = twice / (2 * div);
  // 源点可能按整坐标或按单个 DBU 的比例换算，均要求严格相等。
  if (!onGrid && mm !== units.rawToMm(raw) && mm !== raw * units.rawToMm(1)
      && mm !== nm / 1e6 && mm * 1e6 !== nm) return normal;
  // 用整数判定半微英寸。保持制片的 mil → inch → 六位坐标字运算顺序，正好等距取偶。
  const words = raw * 2000;
  if (words % div === 0 && Math.abs((words / div) % 2) === 1) {
    const word = raw / div * 0.001 * 1e6;
    const lo = Math.floor(word);
    const up = word - lo > 0.5 || (word - lo === 0.5 && lo % 2 !== 0);
    const dbu = up ? Math.ceil(nm) : Math.floor(nm);
    if (units.mmToRaw(dbu / 1e6) === raw) return dbu;
  }
  // 其他半纳米位置沿用奇数邻点。
  if (twice % div !== 0 || (twice / div) % 2 === 0) return normal;
  const base = Math.trunc(nm);
  return base % 2 !== 0 ? base : base + Math.sign(nm);
}
