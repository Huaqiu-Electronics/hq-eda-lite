import type { CurvePoint, CurveSet } from "../../geometry/curveTypes";
import { ClipRegionBool } from "../../geometry/clipRegionBool";
import { EngineeringCover } from "../../geometry/engineeringCover";
import { EngineeringMaterial } from "../../geometry/engineeringMaterial";
import { ThermalShape } from "./thermalShape";
import type { CopperThermal } from "./thermalGeometry";

/** 名义端点和接入窗分开证明；搜索只在固定圆帽内提案，不改变桥的物理线长。 */
export class ThermalProof {
  private readonly read = new EngineeringMaterial();
  private readonly cover = new EngineeringCover();
  private readonly shape: ThermalShape;
  constructor(private readonly clip: ClipRegionBool) { this.shape = new ThermalShape(clip); }

  /** PilotTip 的最近整段分数距离及径向退让判定；不舍入最近点。 */
  tipAllows(origin: CurvePoint, tip: CurvePoint, width: number, ordinary: CurveSet): boolean {
    if (this.read.state(ordinary, tip) < 0) return false;
    let best: { numerator: bigint; denominator: bigint } | undefined, outward = false;
    const sx = BigInt(tip.x) - BigInt(origin.x), sy = BigInt(tip.y) - BigInt(origin.y), axis = sx * sx + sy * sy;
    if (!axis) return false;
    for (const region of ordinary) for (const ring of [region.outer, ...region.holes]) for (const { a, b } of ring) {
      const dx = BigInt(b.x) - BigInt(a.x), dy = BigInt(b.y) - BigInt(a.y);
      const tx = BigInt(tip.x) - BigInt(a.x), ty = BigInt(tip.y) - BigInt(a.y);
      const length = dx * dx + dy * dy, dot = tx * dx + ty * dy;
      let numerator: bigint, denominator: bigint, retreat: bigint;
      if (!length || dot <= 0n || dot >= length) {
        const p = length && dot >= length ? b : a;
        const px = BigInt(p.x) - BigInt(origin.x), py = BigInt(p.y) - BigInt(origin.y);
        const ex = BigInt(tip.x) - BigInt(p.x), ey = BigInt(tip.y) - BigInt(p.y);
        numerator = ex * ex + ey * ey; denominator = 1n; retreat = axis - px * px - py * py;
      } else {
        const cross = dx * ty - dy * tx;
        const px = (BigInt(a.x) - BigInt(origin.x)) * length + dx * dot;
        const py = (BigInt(a.y) - BigInt(origin.y)) * length + dy * dot;
        numerator = cross * cross; denominator = length; retreat = axis * length * length - px * px - py * py;
      }
      if (4n * numerator >= BigInt(width) ** 2n * denominator) continue;
      if (!best || numerator * best.denominator < best.numerator * denominator) {
        best = { numerator, denominator }; outward = retreat < 0n;
      } else if (numerator * best.denominator === best.numerator * denominator) outward ||= retreat < 0n;
    }
    return !best || !outward;
  }

  /** 原圆帽内的完整边链事件只提出搜索窗，最终接受均经精确覆盖证明。 */
  joint(pad: CopperThermal, angle: number, end: number, band: CurveSet, footprint: CurveSet,
    ordinary: CurveSet, material: CurveSet, minWidth: number, bandWidth: number): CurveSet | undefined {
    const depth = 2 * this.clip.curveError + 8, limit = Math.ceil(pad.width / 2);
    const c = Math.cos(angle), s = Math.sin(angle);
    const strip = this.shape.rectangle(pad, angle, end - depth, end + limit, bandWidth);
    const copper = this.clip.run("intersection", strip, ordinary);
    const events = new Set<number>([0, limit]);
    for (const region of copper) for (const edge of region.outer) {
      const extra = Math.ceil((edge.a.x - pad.center.x) * c + (edge.a.y - pad.center.y) * s - end + depth) + 8;
      if (extra > 0 && extra < limit) events.add(extra);
    }
    const width = minWidth > 0 ? Math.min(minWidth, bandWidth) : bandWidth;
    for (const extra of [...events].sort((a, b) => a - b)) {
      const last = end + extra, wide = this.shape.rectangle(pad, angle, last - depth, last, bandWidth);
      const local = this.clip.run("intersection", this.clip.run("intersection", wide, ordinary), footprint);
      const centers = new Set<number>([0, -(bandWidth - width) / 2, (bandWidth - width) / 2]);
      for (const region of local) for (const edge of region.outer) {
        const side = -(edge.a.x - pad.center.x) * s + (edge.a.y - pad.center.y) * c;
        for (const center of [side - width / 2, side + width / 2])
          if (Math.abs(center) <= (bandWidth - width) / 2) centers.add(center);
      }
      const sorted = [...centers].sort((a, b) => a - b);
      for (let i = 1; i < sorted.length; i++) centers.add((sorted[i - 1] + sorted[i]) / 2);
      for (const side of centers) {
        const landing = this.shape.rectangle(pad, angle, last - depth, last, width, side);
        const link = this.shape.rectangle(pad, angle, end - depth, last, width, side);
        const overlap = this.shape.rectangle(pad, angle, end - depth, end, width, side);
        if (this.cover.covers(landing, wide) && this.cover.covers(landing, ordinary) &&
            this.cover.covers(landing, footprint) && this.cover.covers(overlap, band) &&
            this.cover.covers(link, footprint) && this.cover.covers(link, material)) return link;
      }
    }
    return undefined;
  }
}
