import type { CopperObstacle, CopperPlan } from "../../board/copper/nativeRun";
import type { CopperContact } from "../../board/copper/planObjects";
import type { CurveSet } from "../../geometry/curveTypes";
import type { CopperPrepared } from "./fillService";

type Track = CopperPlan["tracks"][number];

// 端点只用来定位候选。方向、弧支撑、端帽、闭合状态和两种半径都必须相同。
function sameTrack(a: Track, b: Track) {
  if (a.radius !== b.radius || a.electricalRadius !== b.electricalRadius) return false;
  const p = a.path, q = b.path;
  if (!p || !q) return p === q && a.edge === b.edge;
  return p.halfWidth === q.halfWidth && p.closed === q.closed &&
    p.startCap === q.startCap && p.endCap === q.endCap && p.edges.length === q.edges.length &&
    p.edges.every((e, i) => {
      const f = q.edges[i];
      return e === f || (e.a.x === f.a.x && e.a.y === f.a.y && e.b.x === f.b.x && e.b.y === f.b.y &&
        !!e.center === !!f.center && e.center?.x === f.center?.x && e.center?.y === f.center?.y &&
        e.radius === f.radius && e.clockwise === f.clockwise);
    });
}

/** postMessage 在一次消息中只克隆每个引用一次。共享静态值，保留每个区的顺序和重复项。
 * 主线程完整诊断快照不变。Full 仅在走线接头判定时读取原始投影参数。 */
export function workerSources(layer: CopperPrepared[]) {
  const obstacles = new Map<CurveSet, CopperObstacle>();
  const tracks = new Map<string, Track>();
  const contacts = new Map<CurveSet, { zone: number; item: CopperContact }>();
  const share = layer.length > 1;
  return layer.map((source, zone) => {
    const plan = source.plan;
    const full: CopperContact[] = [];
    for (const c of plan.contacts ?? []) {
      if (c.connection.pattern !== "full") continue;
      if (!share || c.kind === "track" || c.trackPath) { full.push(c); continue; }
      const prev = contacts.get(c.body), a = prev?.item;
      // 同一区内不同对象的身份必须独立，Full 的资格账本按对象引用登记。
      if (a && prev.zone !== zone && a.id === c.id && a.kind === c.kind && a.layer === c.layer &&
          a.net === c.net && a.clearance === c.clearance && a.baseClearance === c.baseClearance &&
          a.center?.x === c.center?.x && a.center?.y === c.center?.y &&
          a.connection.min === c.connection.min && a.connection.max === c.connection.max &&
          a.connection.width === c.connection.width && a.connection.oversize === c.connection.oversize &&
          a.connection.gap === c.connection.gap) {
        prev.zone = zone;
        full.push(a);
      } else {
        const item = { ...c, source: {} };
        contacts.set(c.body, { zone, item });
        full.push(item);
      }
    }
    return { ...source, plan: { ...plan, contacts: full,
      obstacles: !share ? plan.obstacles : plan.obstacles.map(o => {
        const a = obstacles.get(o.curves);
        if (a && a.clearance === o.clearance && a.baseClearance === o.baseClearance &&
            a.mechanical === o.mechanical && a.sampledPad === o.sampledPad && a.priorityId === o.priorityId) return a;
        obstacles.set(o.curves, o);
        return o;
      }),
      tracks: !share ? plan.tracks : plan.tracks.map(t => {
        const key = t.edge.a.x + ":" + t.edge.a.y;
        const a = tracks.get(key);
        if (a && sameTrack(a, t)) return a;
        tracks.set(key, t);
        return t;
      }),
    } };
  });
}
