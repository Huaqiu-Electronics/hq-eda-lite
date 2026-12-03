/**
 * 包围盒规范化与部分列写入约束。
 * 对齐 RTreeRowPO::normalizeBounds / hasValidBounds / shiftBy。
 */
import { RTreeColumn, type RTreeRow } from "./types";

export function createRTreeRow(partial: Partial<RTreeRow> & Pick<RTreeRow, "minx" | "maxx" | "miny" | "maxy">): RTreeRow {
  return {
    id: partial.id ?? 0,
    minx: partial.minx,
    maxx: partial.maxx,
    miny: partial.miny,
    maxy: partial.maxy,
    layer: partial.layer ?? 0,
    net: partial.net ?? 0,
    type: partial.type ?? 0,
    parent: partial.parent ?? 0,
    shapetype: partial.shapetype ?? 0,
  };
}

export function cloneRTreeRow(row: RTreeRow): RTreeRow {
  return { ...row };
}

export function needsAutoId(row: RTreeRow): boolean {
  return Number.isSafeInteger(row.id) && row.id <= 0;
}

export function hasValidId(row: RTreeRow): boolean {
  return Number.isSafeInteger(row.id) && row.id > 0;
}

function fixPair(minValue: number, maxValue: number): [number, number] {
  let min = Number.isFinite(minValue) ? minValue : 0;
  let max = Number.isFinite(maxValue) ? maxValue : 0;
  if (min > max) {
    const swap = min;
    min = max;
    max = swap;
  }
  return [min, max];
}

/** 修正 min/max 颠倒，并将非有限坐标归零。 */
export function normalizeBounds(row: RTreeRow): void {
  [row.minx, row.maxx] = fixPair(row.minx, row.maxx);
  [row.miny, row.maxy] = fixPair(row.miny, row.maxy);
}

export function hasValidBounds(row: RTreeRow): boolean {
  return (
    Number.isFinite(row.minx) &&
    Number.isFinite(row.maxx) &&
    Number.isFinite(row.miny) &&
    Number.isFinite(row.maxy) &&
    row.minx <= row.maxx &&
    row.miny <= row.maxy
  );
}

export function isValidForInsert(row: RTreeRow): boolean {
  return hasValidBounds(row) && (hasValidId(row) || needsAutoId(row));
}

export function isValidForRtree(row: RTreeRow): boolean {
  return hasValidId(row) && hasValidBounds(row);
}

/** 平移包围盒，保留宽高。 */
export function shiftBy(row: RTreeRow, dx: number, dy: number): void {
  normalizeBounds(row);
  row.minx += dx;
  row.maxx += dx;
  row.miny += dy;
  row.maxy += dy;
}

export function containsPoint(row: RTreeRow, x: number, y: number): boolean {
  return x >= row.minx && x <= row.maxx && y >= row.miny && y <= row.maxy;
}

export function intersectsBox(row: RTreeRow, minx: number, maxx: number, miny: number, maxy: number): boolean {
  return row.minx <= maxx && row.maxx >= minx && row.miny <= maxy && row.maxy >= miny;
}

/** 空集合表示全列参与。 */
export function columnIncluded(columns: ReadonlySet<string> | null | undefined, name: string): boolean {
  return !columns || columns.size === 0 || columns.has(name);
}

export function normalizeBoundsForColumns(row: RTreeRow, columns: ReadonlySet<string>): void {
  if (columnIncluded(columns, RTreeColumn.minx) && columnIncluded(columns, RTreeColumn.maxx)) {
    [row.minx, row.maxx] = fixPair(row.minx, row.maxx);
  }
  if (columnIncluded(columns, RTreeColumn.miny) && columnIncluded(columns, RTreeColumn.maxy)) {
    [row.miny, row.maxy] = fixPair(row.miny, row.maxy);
  }
}

export function hasValidBoundsForColumns(row: RTreeRow, columns: ReadonlySet<string>): boolean {
  const axisValid = (minName: string, maxName: string, minValue: number, maxValue: number) => {
    const hasMin = columnIncluded(columns, minName);
    const hasMax = columnIncluded(columns, maxName);
    if (!hasMin && !hasMax) return true;
    if (hasMin && hasMax) return Number.isFinite(minValue) && Number.isFinite(maxValue) && minValue <= maxValue;
    if (hasMin) return Number.isFinite(minValue);
    return Number.isFinite(maxValue);
  };
  return (
    axisValid(RTreeColumn.minx, RTreeColumn.maxx, row.minx, row.maxx) &&
    axisValid(RTreeColumn.miny, RTreeColumn.maxy, row.miny, row.maxy)
  );
}

export function isValidForPartialInsert(row: RTreeRow, columns: ReadonlySet<string>): boolean {
  return hasValidBoundsForColumns(row, columns) && (hasValidId(row) || needsAutoId(row));
}

/**
 * 部分列写入时补齐同轴另一端，满足 SQLite RTree 的 min<=max 约束。
 */
export function expandAxisColumnsForWrite(row: RTreeRow, columns: Set<string>): void {
  const expandAxis = (minName: string, maxName: string, minValue: number, maxValue: number, writeMin: (v: number) => void, writeMax: (v: number) => void) => {
    const hasMin = columns.has(minName);
    const hasMax = columns.has(maxName);
    if (hasMin && !hasMax) {
      writeMax(minValue);
      columns.add(maxName);
    } else if (hasMax && !hasMin) {
      writeMin(maxValue);
      columns.add(minName);
    }
  };
  expandAxis(RTreeColumn.minx, RTreeColumn.maxx, row.minx, row.maxx, (v) => { row.minx = v; }, (v) => { row.maxx = v; });
  expandAxis(RTreeColumn.miny, RTreeColumn.maxy, row.miny, row.maxy, (v) => { row.miny = v; }, (v) => { row.maxy = v; });
}
