import { performance } from "node:perf_hooks";
import { EngineeringMaterial } from "../../geometry/engineeringMaterial";
import { LocalMaterial } from "../../geometry/localMaterial";
import { MaterialChanges } from "../../geometry/materialChanges";
import { ContactScopes } from "./contactScopes";
import { ClipRegionBool } from "../../geometry/clipRegionBool";
import type { CurvePoint, CurveSet } from "../../geometry/curveTypes";
import type { CopperContact } from "./planObjects";

function trackEnds(object: CopperContact): CurvePoint[] {
  const edges = object.trackPath?.edges;
  return edges?.length ? [edges[0].a, edges.at(-1)!.b] : ["1", "2"].map(suffix => ({
    x: Number(object.source[`x${suffix}_mm`]), y: Number(object.source[`y${suffix}_mm`]),
  }));
}

/** V5 PilotContact 的单次命令资格账本；拒绝集合只增不减，不让新热桥证明 Full。 */
export class FullContact {
  readonly denied: CopperContact[] = [];
  rounds = 0;
  scanned = 0;
  /** 不重叠的资格谓词计时，单位毫秒；次数用于区分单次成本与重复扫描。 */
  readonly timing: Record<string, number> = {};
  readonly calls: Record<string, number> = {};
  private measure<T>(name: string, run: () => T): T {
    const start = performance.now();
    try { return run(); } finally {
      this.timing[name] = (this.timing[name] ?? 0) + performance.now() - start;
      this.calls[name] = (this.calls[name] ?? 0) + 1;
    }
  }
  private readonly active = new Set<CopperContact>();
  private readonly base: CurveSet;
  private readonly material = new EngineeringMaterial();
  private readonly local = new LocalMaterial();
  private readonly changes = new MaterialChanges();
  private readonly scopes: ContactScopes;
  /** 同网走线仅在两个真实铜形都严格包含原始中心线端点时提前证明正面积接触。 */
  private trackProof(object: CopperContact, material: CurveSet, blockers?: CurveSet): boolean {
    for (const point of trackEnds(object)) {
      if (![point.x, point.y].every(Number.isSafeInteger)) continue;
      // 边界点、孔内点及未命中只能进入完整求交，不能直接判为失连。
      if (this.material.state(material, point) === 1 && this.material.state(object.body, point) === 1 &&
          (!blockers || this.material.state(blockers, point) < 0)) return true;
    }
    return false;
  }
  // 用与求交相同的整数折线确定查询范围。闭框无铜边且框角在铜外时，
  // 整个范围绕数为零。相切、跨界、孔洞边缘仍由原布尔引擎判定。
  private trackOutside(object: CopperContact, material: CurveSet): boolean {
    const body = this.clip.contactPolygon(object.body);
    const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const region of body) for (const { a } of region.outer) {
      box.minX = Math.min(box.minX, a.x); box.maxX = Math.max(box.maxX, a.x);
      box.minY = Math.min(box.minY, a.y); box.maxY = Math.max(box.maxY, a.y);
    }
    return !body.length || (!this.material.edges(material, box).length &&
      this.material.state(material, { x: box.minX, y: box.minY }) < 0);
  }
  private readonly objects: CopperContact[];
  private readonly joints = new Map<CopperContact, CopperContact[]>();
  constructor(objects: CopperContact[], base: CurveSet, private readonly clip: ClipRegionBool,
    ignoreExternalFull = false, altiumCutouts?: CurveSet) {
    this.base = clip.run("union", base);
    // KiCad 已填充小区只消费真正进入 BASE 的 Full 对象；区外同网焊盘不能以 clearance 反向吃掉整个小区。
    this.objects = ignoreExternalFull ? objects.filter(object => object.connection.pattern !== "full" ||
      clip.run("intersection", object.body, this.base).length > 0) : objects;
    this.scopes = new ContactScopes(this.objects);
    if (altiumCutouts?.length && this.objects.some(o => o.kind === "track")) {
      const holes = clip.run("intersection", this.base, altiumCutouts);
      if (holes.length) this.indexJoints(holes);
    }
  }

  // AD 挖空只裁铜皮，不切断穿过挖空边缘的连续走线。仅接受两段等宽直线的
  // 真实公共端点；分叉、跨网、不同层或浮点近似相接均不据此证明连接。
  private indexJoints(holes: CurveSet) {
    const ends = new Map<string, CopperContact[]>();
    for (const o of this.objects) {
      if (o.kind !== "track" || o.net <= 0 || o.connection.pattern !== "full") continue;
      for (const { x, y } of trackEnds(o)) {
        if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || this.material.state(holes, { x, y }) !== 1) continue;
        const key = `${o.layer}:${o.net}:${x}:${y}`;
        const list = ends.get(key) ?? [];
        list.push(o);
        ends.set(key, list);
      }
    }
    for (const list of ends.values()) {
      if (list.length !== 2) continue;
      const [a, b] = list;
      if (a === b || (a.segmentIds?.length ?? 1) !== 1 || (b.segmentIds?.length ?? 1) !== 1 ||
          Number(a.source.segment_type) !== 1 || Number(b.source.segment_type) !== 1 ||
          !(Number(a.source.width_dbu) > 0) || Number(a.source.width_dbu) !== Number(b.source.width_dbu)) continue;
      this.joints.set(a, [...(this.joints.get(a) ?? []), b]);
      this.joints.set(b, [...(this.joints.get(b) ?? []), a]);
    }
  }

  /** Full与热桥共享整数点状态，保留原查询接口。 */
  state(material: CurveSet, point: CurvePoint): number {
    return this.measure("point_state_ms", () => this.material.state(material, point));
  }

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

  // 同一铜区内本体不变，级联失连只改变待相交的铜面。
  private readonly envelopes = new WeakMap<CopperContact, { gap: number; curves: CurveSet }>();

  private touches(object: CopperContact, material: CurveSet, gap: number): boolean {
    const ring = object.body.length === 1 && !object.body[0].holes.length ? object.body[0].outer : [];
    const first = ring[0];
    const circle = first?.center && ring.every(edge => edge.center?.x === first.center!.x &&
      edge.center?.y === first.center!.y && edge.radius === first.radius);
    if (circle) return this.measure("circle_touch_ms", () => this.circleTouches(material, first.center!, first.radius + gap));
    const cached = this.envelopes.get(object);
    let envelope: CurveSet;
    if (cached?.gap === gap) {
      envelope = cached.curves;
      this.calls.envelope_hits = (this.calls.envelope_hits ?? 0) + 1;
    } else {
      envelope = this.measure("envelope_offset_ms", () => this.clip.offset(object.body, gap));
      this.envelopes.set(object, { gap, curves: envelope });
    }
    return this.measure("envelope_intersection_ms", () => this.clip.run("intersection", envelope, this.local.forIntersection(material, envelope)).length > 0);
  }

  /** 圆心已严格在铜外。若覆盖圆心和完整本体的闭框内没有材料边界，
   * 则框内绕数恒为零。任何候选边（包括相切）仍走原来的整数求交。 */
  private separated(material: CurveSet, object: CopperContact): boolean {
    const { x, y } = object.center!;
    const box = { minX: x, maxX: x, minY: y, maxY: y };
    for (const region of object.body) for (const edge of region.outer) {
      const r = edge.center ? edge.radius! : 0;
      const p = edge.center ?? edge.a;
      box.minX = Math.min(box.minX, edge.a.x, edge.b.x, p.x - r);
      box.maxX = Math.max(box.maxX, edge.a.x, edge.b.x, p.x + r);
      box.minY = Math.min(box.minY, edge.a.y, edge.b.y, p.y - r);
      box.maxY = Math.max(box.maxY, edge.a.y, edge.b.y, p.y + r);
    }
    if (!this.material.edges(material, box).length) return true;
    // 同心圆盘的方框四角可能有铜。用包含所有采样点和端点的外接圆
    // 再排除一次，保留 2 DBU 的采样和端点取整余量。
    const ring = object.body.length === 1 ? object.body[0].outer : [];
    const radius = ring[0]?.radius;
    if (!radius || !Number.isSafeInteger(radius * 2) || !ring.every(edge =>
      edge.center?.x === x && edge.center.y === y && edge.radius === radius &&
      Math.hypot(edge.a.x - x, edge.a.y - y) <= radius + 1 &&
      Math.hypot(edge.b.x - x, edge.b.y - y) <= radius + 1)) return false;
    return !this.circleTouches(material, object.center!, radius + 2);
  }

  private readonly proofs = new WeakMap<CopperContact, { body: CurveSet; point?: CurvePoint }>();

  /** 正面积证据只取自两份材料的严格内部。保留整数余量，边界和细缝交给原布尔运算。
   * 上轮命中点只作为候选；每次都用本轮普通铜重新验证。 */
  private overlapProof(object: CopperContact, material: CurveSet, independent = false) {
    let entry = this.proofs.get(object);
    if (!entry) {
      entry = { body: this.clip.contactPolygon(object.body) };
      this.proofs.set(object, entry);
    }
    // 长斜边的包围盒会覆盖许多远离实际边界的点。预筛按整数点到线段的
    // 精确距离排除边界，6 DBU 圆覆盖原来的 ±4 DBU 方框。独立审核保持原判据。
    const inside = (set: CurveSet, p: CurvePoint) =>
      this.material.state(set, p) === 1 && (independent ? !this.material.edges(set, {
        minX: p.x - 4, maxX: p.x + 4, minY: p.y - 4, maxY: p.y + 4,
      }).length : !this.circleTouches(set, p, 6));
    if (!independent && entry.point && inside(material, entry.point)) return true;
    const center = object.center!;
    // 浅交叠可能只落在外缘。第二轮仅增加证明点，未命中仍须做完整求交。
    for (const inset of independent ? [16] : [16, 256]) for (const { outer } of entry.body) {
      const step = Math.max(1, Math.ceil(outer.length / (inset === 16 ? 16 : 64)));
      for (let i = 0; i < outer.length; i += step) {
        const a = outer[i].a;
        const p = { x: Math.round(((inset - 1) * a.x + center.x) / inset),
          y: Math.round(((inset - 1) * a.y + center.y) / inset) };
        if (inside(entry.body, p) && inside(material, p)) {
          entry.point = p;
          return true;
        }
      }
    }
    return false;
  }

  private previousTracksOnly = false;

  externalPads() {
    return this.objects.filter(o => o.connection.pattern === "full" && o.center && this.state(this.base, o.center) < 0);
  }

  /** 仅提前拒绝本体离恢复域足够远、且安全铜皮深入间距内的圆过孔。
   * 任一失连候选落在两侧的舍入余量内时整批推迟，避免拆散同一轮失连。 */
  interiorVias(pending: Set<CopperContact>, restored: CurveSet, copper: CurveSet) {
    const confirmed = new Set<CopperContact>(), margin = this.clip.constructionGuard;
    for (const via of pending) {
      const center = via.center, gap = via.baseClearance!;
      const ring = via.body.length === 1 && !via.body[0].holes.length ? via.body[0].outer : [];
      const radius = ring[0]?.radius;
      if (via.kind !== "via" || !center || ring.length !== 2 || !(radius > margin) || !Number.isSafeInteger(radius * 2) ||
          !Number.isSafeInteger(gap) || gap <= 2 * margin || gap > via.clearance ||
          !ring.every(e => e.center?.x === center.x && e.center.y === center.y && e.radius === radius))
        return;
      if (this.state(copper, center) >= 0 || this.circleTouches(copper, center, radius - margin)) continue;
      if (!this.circleTouches(restored, center, radius + gap + margin) && this.state(restored, center) < 0) continue;
      if (this.state(restored, center) >= 0 || this.circleTouches(restored, center, radius + margin) ||
          !this.circleTouches(copper, center, radius + gap - margin)) return;
      confirmed.add(via);
    }
    return confirmed;
  }

  // 内缩域中已有接触证据的对象暂缓到完整审核。预筛只决定检查范围，不能授予最终连接。
  candidates(eroded: CurveSet, blockers: CurveSet, tracksOnly: boolean) {
    const pending = new Set<CopperContact>();
    for (const o of this.objects) {
      if (o.connection.pattern !== "full" || this.active.has(o) || o.baseClearance === undefined) continue;
      if (o.kind === "track") {
        if (!o.clearance || this.trackProof(o, eroded, blockers)) continue;
      } else if (tracksOnly || (o.center && this.material.state(eroded, o.center) === 1 &&
          this.material.state(blockers, o.center) < 0)) continue;
      pending.add(o);
    }
    this.calls.envelope_candidates = (this.calls.envelope_candidates ?? 0) + pending.size;
    return pending;
  }

  private deny(object: CopperContact, gap: number) {
    this.active.add(object);
    // V5 失连走线造型和空隙各消费一次附加值，焊盘/过孔使用完整造型间距。
    const denied = object.kind === "track" ? { ...object, clearance: object.clearance * 2 - gap } : object;
    this.denied.push(denied);
    return denied;
  }

  /** 只提前处理有完整覆盖证明的候选。挖空中的接续段必须在真实铜面上检查相邻段。 */
  rejectCoveredTracks(pending: Set<CopperContact>, covered: (track: CopperContact) => boolean) {
    const added: CopperContact[] = [];
    for (const track of pending) {
      if (track.kind !== "track" || track.connection.pattern !== "full" || !track.clearance ||
          this.active.has(track) || this.joints.has(track)) continue;
      const gap = track.baseClearance;
      if (gap === undefined || !Number.isSafeInteger(gap) || gap < 0 || gap > track.clearance) continue;
      this.scanned++;
      if (covered(track)) added.push(this.deny(track, gap));
    }
    if (added.length) {
      this.rounds++;
      this.calls.covered_tracks = added.length;
    }
    return added;
  }

  /** 比较完整材料变化后复查依赖对象；audit 强制全量，用于最终发布门禁和对照验证。 */
  scan(material: CurveSet, audit: boolean | "probe" = false, tracksOnly = false,
    prefilter?: { externalOnly?: boolean; candidates?: Set<CopperContact>; gapMaterial?: (object: CopperContact) => CurveSet }): CopperContact[] {
    // 强制全量复核不依赖变化快照，也不替换增量扫描的材料版本。
    const pending = audit || prefilter?.candidates ? undefined : this.measure("change_query_ms", () => {
      const changed = this.changes.update(material);
      return changed === undefined ? undefined : this.scopes.query(changed);
    });
    const includePads = this.previousTracksOnly && !tracksOnly;
    if (!audit) this.previousTracksOnly = tracksOnly;
    const intersect = this.clip.localIntersection();
    const added: CopperContact[] = [];
    for (const [index, object] of this.objects.entries()) {
      if (!audit && prefilter?.candidates && !prefilter.candidates.has(object)) continue;
      if (tracksOnly && object.kind !== "track") continue;
      if (pending && !pending.has(index) && !(includePads && object.kind !== "track")) continue;
      if (object.connection.pattern !== "full" || this.active.has(object) || object.baseClearance === undefined) continue;
      const gap = object.baseClearance;
      if (!Number.isSafeInteger(gap) || gap < 0 || gap > object.clearance) throw new Error("copper.full_gap_range");
      this.scanned++;
      if (object.kind === "track") {
        if (!object.clearance) continue;
        if (this.measure("track_proof_ms", () => this.trackProof(object, material))) {
          this.calls.track_proof_hits = (this.calls.track_proof_hits ?? 0) + 1;
          continue;
        }
        if (this.trackOutside(object, material)) {
          this.calls.track_outside = (this.calls.track_outside ?? 0) + 1;
        } else {
          const nearby = this.measure("track_local_query_ms", () => this.local.forIntersection(material, object.body));
          if (this.measure("track_intersection_ms", () => intersect(object.body, nearby).length)) continue;
        }
        // 邻段必须本轮直接接触铜皮，不能让两条失连段互相证明。最终全量审核再次确认。
        if (this.joints.get(object)?.some(peer => !this.active.has(peer) && this.trackProof(peer, material))) {
          this.calls.joined_tracks = (this.calls.joined_tracks ?? 0) + 1;
          continue;
        }
      } else {
        if (!object.center) throw new Error("copper.full_origin_missing");
        if (!audit && prefilter?.externalOnly && this.state(this.base, object.center) >= 0) continue;
        if (this.state(material, object.center) >= 0) continue;
        // 铜区边界允许穿过 Full 焊盘：圆心可以在 BASE 外，只要焊盘本体与普通铜有正面积接触。
        // 只接受真实本体交集；clearance 包络相切仍进入后续失连处理。
        if (!this.separated(material, object)) {
          // 大铜区审核重新检查双边严格内点，不沿用资格阶段的命中点；无证据仍完整求交。
          if ((!audit || material.length >= 64) &&
              this.measure("overlap_proof_ms", () => this.overlapProof(object, material, !!audit))) {
            this.calls.overlap_hits = (this.calls.overlap_hits ?? 0) + 1;
            continue;
          }
          const nearby = this.measure("body_local_query_ms", () => this.local.forIntersection(material, object.body));
          if (this.measure("body_intersection_ms", () => intersect(object.body, nearby).length > 0)) continue;
        } else this.calls.separated = (this.calls.separated ?? 0) + 1;
        if (this.state(this.base, object.center) >= 0) {
          if (!this.touches(object, material, gap)) continue;
          // 预筛上界可证明本体失连，却不能证明间距范围内存在实际铜。
          if (!audit && prefilter?.gapMaterial && !this.touches(object, prefilter.gapMaterial(object), gap)) continue;
        }
      }
      // 候选发布失败只返回首个失连对象，不改变拒绝集合和增量材料快照。
      if (audit === "probe") return [object];
      added.push(this.deny(object, gap));
    }
    if (added.length) this.rounds++;
    return added;
  }
}
