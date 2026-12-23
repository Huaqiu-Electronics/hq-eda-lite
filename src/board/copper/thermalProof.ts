import type { CurveSet } from "../../geometry/curveTypes";
import type { ClipRegionBool } from "../../geometry/clipRegionBool";
import { EngineeringCover } from "../../geometry/engineeringCover";
import { ThermalShape } from "./thermalShape";
import type { CopperThermal } from "./thermalGeometry";

/** 只在生成前普通铜上找整宽接入窗。投影提出候选，整数几何验证完整矩形。 */
export class ThermalProof {
  private readonly cover = new EngineeringCover();
  private readonly shape: ThermalShape;
  constructor(clip: ClipRegionBool) { this.shape = new ThermalShape(clip); }

  *windows(pad: CopperThermal, angle: number, grown: CurveSet, ordinary: CurveSet) {
    const c = Math.cos(angle), s = Math.sin(angle), half = pad.width / 2;
    // 每条边裁至桥带的两条侧线之间，保留端点和穿过侧线的交点。
    const project = (regions: CurveSet, emit: (distance: number) => void) => {
      for (const region of regions) for (const ring of [region.outer, ...region.holes]) for (const { a, b } of ring) {
        const x = a.x - pad.center.x, y = a.y - pad.center.y;
        const dx = b.x - a.x, dy = b.y - a.y;
        const along = x * c + y * s, side = y * c - x * s, delta = dy * c - dx * s;
        if (Math.abs(side) <= half) emit(along);
        if (!delta) continue;
        for (const edge of [-half, half]) {
          const t = (edge - side) / delta;
          if (t > 0 && t < 1) emit(along + t * (dx * c + dy * s));
        }
      }
    };
    let exit = 0;
    project(grown, distance => { exit = Math.max(exit, distance); });
    if (!exit) return;
    const limit = exit + pad.width / 4, cuts = [exit, limit];
    project(ordinary, distance => { if (distance > exit && distance < limit) cuts.push(distance); });
    cuts.sort((a, b) => a - b);
    for (let i = 1; i < cuts.length; i++) {
      const depth = cuts[i] - cuts[i - 1];
      if (depth <= 1) continue;
      const start = cuts[i - 1] + depth / 2, end = cuts[i] - depth / 4;
      const landing = this.shape.rectangle(pad, angle, start, end, pad.width);
      if (ordinary.some(island => this.cover.covers(landing, [island]))) yield { end, landing };
    }
  }
}
