import type { CurveSet } from "../../geometry/curveTypes";
import { ClipRegionBool } from "../../geometry/clipRegionBool";
import { EngineeringCover } from "../../geometry/engineeringCover";

/** ROUTE 用途独立于普通铜/BASE；整片凸圆帽足迹须通过精确三角扇覆盖。 */
export class CopperRouteLimits {
  private readonly domain: CurveSet | undefined;
  private readonly cover = new EngineeringCover();

  constructor(clip: ClipRegionBool, limits?: { routeOut: CurveSet; routeIn?: CurveSet }) {
    if (!limits || (!limits.routeOut.length && !limits.routeIn?.length)) return;
    // Lite 的有效 DBU 坐标域；独立于当前 BASE，且不发布为铜。
    const bound = 0x7fffffff;
    const points = [{ x: -bound, y: -bound }, { x: bound, y: -bound },
      { x: bound, y: bound }, { x: -bound, y: bound }];
    const universe: CurveSet = [{ outer: points.map((a, i) => ({ a, b: points[(i + 1) % 4] })), holes: [] }];
    const allowed = limits.routeIn?.length ? clip.offset(clip.run("union", limits.routeIn), -clip.constructionGuard) : universe;
    this.domain = clip.run("difference", allowed,
      clip.offset(clip.run("union", limits.routeOut), clip.constructionGuard));
  }

  allows(footprint: CurveSet): boolean {
    if (!this.domain) return true;
    if (footprint.length !== 1 || footprint[0].holes.length) throw new Error("copper.route_footprint");
    const points = footprint[0].outer.map(edge => edge.a);
    if (points.length < 3) return false;
    let pieces = 0;
    for (let i = 1; i + 1 < points.length; i++) {
      const [a, b, c] = [points[0], points[i], points[i + 1]];
      const cross = (BigInt(b.x) - BigInt(a.x)) * (BigInt(c.y) - BigInt(a.y)) -
        (BigInt(b.y) - BigInt(a.y)) * (BigInt(c.x) - BigInt(a.x));
      if (!cross) continue;
      pieces++;
      if (!this.cover.covers([{ outer: [{ a, b }, { a: b, b: c }, { a: c, b: a }], holes: [] }], this.domain)) return false;
    }
    return pieces > 0;
  }
}
