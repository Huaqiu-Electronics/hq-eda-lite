import { EngineeringMaterial } from "../../geometry/engineeringMaterial";
import { ClipRegionBool } from "../../geometry/clipRegionBool";
import type { CurvePoint, CurveSet } from "../../geometry/curveTypes";
import type { CopperContact } from "./planObjects";

/** V5 PilotContact 的单次命令资格账本；拒绝集合只增不减，不让新热桥证明 Full。 */
export class FullContact {
  readonly denied: CopperContact[] = [];
  rounds = 0;
  scanned = 0;
  private readonly active = new Set<CopperContact>();
  private readonly base: CurveSet;
  private readonly material = new EngineeringMaterial();
  constructor(private readonly objects: CopperContact[], base: CurveSet, private readonly clip: ClipRegionBool) {
    this.base = clip.run("union", base);
  }

  /** Full与热桥共享整数点状态，保留原查询接口。 */
  state(material: CurveSet, point: CurvePoint): number { return this.material.state(material, point); }

  /** 圆心到整段的精确距离，二倍坐标允许半 DBU 半径，不以内接折线猜圆盘接触。 */
  private circleTouches(material: CurveSet, center: CurvePoint, radius: number): boolean {
    const r = BigInt(radius * 2), px = BigInt(center.x) * 2n, py = BigInt(center.y) * 2n;
    for (const edge of this.material.edges(material, { minX: center.x - radius, minY: center.y - radius,
      maxX: center.x + radius, maxY: center.y + radius })) {
      const ax = BigInt(edge.a.x) * 2n, ay = BigInt(edge.a.y) * 2n;
      const dx = BigInt(edge.b.x) * 2n - ax, dy = BigInt(edge.b.y) * 2n - ay;
      const x = px - ax, y = py - ay, length = dx * dx + dy * dy, dot = x * dx + y * dy;
      if (dot <= 0n || !length) { if (x * x + y * y <= r * r) return true; }
      else if (dot >= length) { if ((x - dx) ** 2n + (y - dy) ** 2n <= r * r) return true; }
      else if ((x * dy - y * dx) ** 2n <= r * r * length) return true;
    }
    return false;
  }

  private touches(object: CopperContact, material: CurveSet, gap: number): boolean {
    const ring = object.body.length === 1 && !object.body[0].holes.length ? object.body[0].outer : [];
    const first = ring[0];
    const circle = first?.center && ring.every(edge => edge.center?.x === first.center!.x &&
      edge.center?.y === first.center!.y && edge.radius === first.radius);
    if (circle) return this.circleTouches(material, first.center!, first.radius + gap);
    return this.clip.run("intersection", this.clip.offset(object.body, gap), material).length > 0;
  }

  /** 返回本轮新增拒绝对象；所有对象消费同一版本普通铜，下一版本重新扫描未拒绝来源。 */
  scan(material: CurveSet): CopperContact[] {
    const added: CopperContact[] = [];
    for (const object of this.objects) {
      if (object.connection.pattern !== "full" || this.active.has(object) || object.baseClearance === undefined) continue;
      const gap = object.baseClearance;
      if (!Number.isSafeInteger(gap) || gap < 0 || gap > object.clearance) throw new Error("copper.full_gap_range");
      this.scanned++;
      if (object.kind === "track") {
        if (!object.clearance || this.clip.run("intersection", object.body, material).length) continue;
      } else {
        if (!object.center) throw new Error("copper.full_origin_missing");
        if (this.state(material, object.center) >= 0) continue;
        if (this.state(this.base, object.center) >= 0 && !this.touches(object, material, gap)) continue;
      }
      this.active.add(object);
      // V5 失连走线造型和空隙各消费一次附加值，焊盘/过孔使用完整造型间距。
      const denied = object.kind === "track" ? { ...object, clearance: object.clearance * 2 - gap } : object;
      this.denied.push(denied); added.push(denied);
    }
    if (added.length) this.rounds++;
    return added;
  }
}
