import Clipper from "../../kicadToVenus/vendor/clipper.cjs";

export type CopperPoint = { X: number; Y: number };
export type CopperIsland = { outer: CopperPoint[]; holes: CopperPoint[][] };
export type CopperTrack = {
  start: CopperPoint;
  end: CopperPoint;
  widthDbu: number;
  clearanceDbu: number;
};
export type CopperPad = {
  center: CopperPoint;
  widthDbu: number;
  heightDbu: number;
  angleDeg: number;
  shape: "circle" | "rect";
  clearanceDbu: number;
};

type PolygonNode = {
  Contour(): CopperPoint[];
  Childs(): PolygonNode[];
};

const ARC_TOLERANCE_DBU = 250;
const MAX_COORDINATE_DBU = 0x7fffffff;

function validPoint({ X, Y }: CopperPoint) {
  return [X, Y].every(value => Number.isInteger(value) && Math.abs(value) <= MAX_COORDINATE_DBU);
}

function orientedRing(ring: CopperPoint[], outer: boolean) {
  if (ring.length < 3 || !ring.every(validPoint) || Clipper.Clipper.Area(ring) === 0)
    throw new Error("BASE 铜区轮廓无效");
  return Clipper.Clipper.Orientation(ring) === outer ? ring : [...ring].reverse();
}

function trackKeepout(track: CopperTrack, extra = 0): CopperPoint[][] {
  const { start, end, widthDbu, clearanceDbu } = track;
  if (!validPoint(start) || !validPoint(end) ||
      !Number.isSafeInteger(widthDbu) || widthDbu <= 0 ||
      !Number.isSafeInteger(clearanceDbu) || clearanceDbu < 0 ||
      (start.X === end.X && start.Y === end.Y))
    throw new Error("铺铜走线障碍的坐标、线宽或间距无效");

  // 用弓高和整数舍入余量补偿圆端帽的折线近似。
  const radius = Math.ceil(widthDbu / 2) + clearanceDbu + ARC_TOLERANCE_DBU + 2 + extra;
  if ([start.X, start.Y, end.X, end.Y].some(value => Math.abs(value) + radius > MAX_COORDINATE_DBU))
    throw new Error("铺铜走线避让范围超出坐标上限");
  const offset = new Clipper.ClipperOffset(2, ARC_TOLERANCE_DBU);
  offset.AddPath([start, end], Clipper.JoinType.jtRound, Clipper.EndType.etOpenRound);
  const paths: CopperPoint[][] = [];
  offset.Execute(paths, radius);
  if (!paths.length) throw new Error("走线避让区构造失败");
  return paths;
}

function islandPaths(islands: CopperIsland[]): CopperPoint[][] {
  return islands.flatMap(({ outer, holes }) => [
    orientedRing(outer, true), ...holes.map(hole => orientedRing(hole, false)),
  ]);
}

function booleanPaths(subject: CopperPoint[][], clip: CopperPoint[][], operation: number): CopperIsland[] {
  if (!subject.length || (operation === Clipper.ClipType.ctIntersection && !clip.length)) return [];
  const engine = new Clipper.Clipper(Clipper.Clipper.ioStrictlySimple);
  engine.AddPaths(subject, Clipper.PolyType.ptSubject, true);
  engine.AddPaths(clip, Clipper.PolyType.ptClip, true);
  const tree = new Clipper.PolyTree();
  if (!engine.Execute(operation, tree, Clipper.PolyFillType.pftNonZero, Clipper.PolyFillType.pftNonZero))
    throw new Error("实心铺铜布尔运算失败");
  const islands: CopperIsland[] = [];
  collectIslands(tree, islands);
  return islands;
}

function offsetClosed(paths: CopperPoint[][], delta: number, tolerance = 1): CopperPoint[][] {
  if (!paths.length || delta === 0) return paths;
  const offset = new Clipper.ClipperOffset(2, tolerance);
  offset.AddPaths(paths, Clipper.JoinType.jtRound, Clipper.EndType.etClosedPolygon);
  const result: CopperPoint[][] = [];
  offset.Execute(result, delta);
  if (result.some(path => !path.every(validPoint))) throw new Error("铺铜偏移超出坐标上限");
  return result;
}

function padKeepout(pad: CopperPad, extra: number): CopperPoint[][] {
  const { center, widthDbu, heightDbu, clearanceDbu, angleDeg, shape } = pad;
  if (!validPoint(center) || !Number.isFinite(angleDeg) ||
      ![widthDbu, heightDbu].every(value => Number.isFinite(value) && value > 0) ||
      !Number.isSafeInteger(clearanceDbu) || clearanceDbu < 0)
    throw new Error("铺铜焊盘尺寸或间距无效");
  const margin = clearanceDbu + extra + ARC_TOLERANCE_DBU + 2;
  if (shape === "circle") {
    if (widthDbu !== heightDbu) throw new Error("圆形焊盘的宽高不一致");
    const radius = widthDbu / 2 + margin;
    if ([center.X, center.Y].some(value => Math.abs(value) + radius > MAX_COORDINATE_DBU))
      throw new Error("焊盘避让范围超出坐标上限");
    const count = Math.max(24, Math.ceil(Math.PI / Math.acos(1 - Math.min(1, ARC_TOLERANCE_DBU / radius))));
    return [Array.from({ length: count }, (_, index) => {
      const angle = index * 2 * Math.PI / count;
      return { X: Math.round(center.X + radius * Math.cos(angle)), Y: Math.round(center.Y + radius * Math.sin(angle)) };
    })];
  }
  const radians = angleDeg * Math.PI / 180;
  const c = Math.cos(radians);
  const s = Math.sin(radians);
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => {
    const x = sx * widthDbu / 2;
    const y = sy * heightDbu / 2;
    return { X: Math.round(center.X + x * c + y * s), Y: Math.round(center.Y - x * s + y * c) };
  });
  return offsetClosed([orientedRing(corners, true)], margin, ARC_TOLERANCE_DBU);
}

function collectIslands(parent: PolygonNode, result: CopperIsland[]) {
  for (const outer of parent.Childs()) {
    const holes = outer.Childs();
    result.push({ outer: outer.Contour(), holes: holes.map(hole => hole.Contour()) });
    for (const hole of holes) collectIslands(hole, result);
  }
}

/** 在整数 DBU 上计算实心铜面与直线走线避让区的差集，保留多个岛和孔。 */
export function subtractTrackKeepouts(base: CopperIsland[], tracks: CopperTrack[]): CopperIsland[] {
  if (!base.length) throw new Error("铜区缺少 BASE 轮廓");
  return booleanPaths(islandPaths(base), tracks.flatMap(track => trackKeepout(track)), Clipper.ClipType.ctDifference);
}

/** 裁板、避让并执行最小铜宽开运算，再按原始允许域与间距检查最终铜面。 */
export function calculateSolidCopper(input: {
  base: CopperIsland[];
  board: CopperIsland[];
  keepouts: CopperIsland[];
  tracks: CopperTrack[];
  pads: CopperPad[];
  minWidthDbu: number;
}): CopperIsland[] {
  const { base, board, keepouts, tracks, pads, minWidthDbu } = input;
  if (!base.length || !board.length) throw new Error("实心铺铜需要完整的 BASE 和板框");
  if (!Number.isSafeInteger(minWidthDbu) || minWidthDbu < 0 || minWidthDbu > MAX_COORDINATE_DBU)
    throw new Error("最小铜宽无效");
  const intersection = Clipper.ClipType.ctIntersection;
  const difference = Clipper.ClipType.ctDifference;
  const domain = islandPaths(booleanPaths(islandPaths(base), islandPaths(board), intersection));
  if (!domain.length) throw new Error("板框裁剪移除了整个 BASE");

  const keepout = islandPaths(booleanPaths(islandPaths(keepouts), [], Clipper.ClipType.ctUnion));
  const blocked = (extra: number) => [
    ...offsetClosed(keepout, extra), ...tracks.flatMap(track => trackKeepout(track, extra)),
    ...pads.flatMap(pad => padKeepout(pad, extra)),
  ];
  const radius = Math.ceil(minWidthDbu / 2);
  // 构造用额外整数余量，避免多轮布尔运算在共边处舍入越界。
  const constructionGuard = 4;
  const guardedObstacles = blocked(constructionGuard);
  const openedObstacles = radius ? blocked(radius + constructionGuard) : guardedObstacles;
  const build = (boundary: CopperPoint[][]) => {
    const safe = booleanPaths(boundary, guardedObstacles, difference);
    if (!radius) return safe;
    const eroded = islandPaths(booleanPaths(offsetClosed(boundary, -radius), openedObstacles, difference));
    return booleanPaths(offsetClosed(eroded, radius), islandPaths(safe), intersection);
  };
  let material = build(domain);
  // 斜边裁剪交点会舍入到整数网格。失败时收紧构造边界，终检仍用原边界。
  if (booleanPaths(islandPaths(material), domain, difference).length) {
    const retry = build(offsetClosed(domain, -constructionGuard));
    if (!retry.length || booleanPaths(islandPaths(retry), domain, difference).length)
      throw new Error("实心铺铜结果超出板域");
    material = retry;
  }
  if (booleanPaths(islandPaths(material), blocked(0), intersection).length)
    throw new Error("实心铺铜结果违反避让间距");
  return material;
}
