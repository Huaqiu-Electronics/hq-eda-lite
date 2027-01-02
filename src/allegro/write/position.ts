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

/**
 * 原板一格正好是一微英寸时，弧的 I/J 按圆心与起点的英寸差取整。
 * 写表仍用绝对纳米坐标。先取最近纳米，仅在反算跨过半格时换用另一相邻纳米。
 * 两个参数均为毫米。非原生起点、其他网格及尺寸不参与这次相对量化。
 */
export function arcCenterDbu(units: AllegroUnits, startMm: number, centerMm: number): number {
  const normal = positionDbu(units, centerMm);
  if (units.boardUnits !== kAlgUnitMils || units.unitsDiv !== 1000) return normal;
  const start = units.mmToRaw(startMm);
  const step = units.rawToMm(1);
  if (startMm !== units.rawToMm(start) && startMm !== start * step) return normal;

  // 原生圆心是浮点数。仅当半格值能精确复现输入的换算结果时才恢复该半格。
  const raw = centerMm * units.unitsDiv / units.unitToMm();
  const half = Math.floor(raw) + 0.5;
  const center = centerMm === units.rawToMm(half) || centerMm === half * step ? half : raw;
  const delta = (center / units.unitsDiv * 0.001 - start / units.unitsDiv * 0.001) * 1e6;
  const lo = Math.floor(delta);
  const word = start + lo + Number(delta - lo > 0.5 || (delta - lo === 0.5 && lo % 2 !== 0));
  // 25.4 纳米的半格边界不能恰好落在整数纳米上。
  const stored = Math.round(normal / 25.4);
  return stored === word ? normal : stored < word ? Math.ceil(centerMm * 1e6) : Math.floor(centerMm * 1e6);
}

/** 0x23 两轴均与放置投影所在板格一致才采用该实例的整数坐标。局部定义保持原值。 */
export function placedPinDbu(units: AllegroUnits, world: {x:number,y:number}, onGrid:boolean,
                             point?: readonly [number,number]) {
  if (!onGrid && point) {
    // 投影恰在半格时两格等距，闭链的整数端点可以指定其中任一格。
    // 其余位置仍按原有符号舍入核验。两轴须同时成立，不放宽为浮点容差。
    const step = units.rawToMm(1);
    const matches = (mm: number, raw: number) =>
      Math.sign(mm) * units.mmToRaw(Math.abs(mm)) === raw || Math.abs(mm / step - raw) === 0.5;
    if (matches(world.x, point[0]) && matches(world.y, point[1]))
      return {x:positionDbu(units,units.rawToMm(point[0]),true), y:positionDbu(units,units.rawToMm(point[1]),true)};
  }
  return {x:positionDbu(units,world.x,onGrid), y:positionDbu(units,world.y,onGrid)};
}
