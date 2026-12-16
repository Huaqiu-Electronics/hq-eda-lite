import type { KicadPt, KicadZone } from "../types";

/** 首个 polygon 为外环，其余为孔洞。切片保留翻转后的点和弧参数。 */
export function zonePolygons(zone: KicadZone): KicadPt[][] {
  const sizes = zone.polygonSizes;
  if (!sizes || sizes.length < 2) return [zone.outline];
  let offset = 0;
  return sizes.map(size => {
    const points = zone.outline.slice(offset, offset + size);
    offset += size;
    return points;
  });
}
