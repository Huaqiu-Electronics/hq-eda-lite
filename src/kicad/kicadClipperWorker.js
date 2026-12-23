/**
 * KiCad SHAPE_POLY_SET::Inflate 使用的 Clipper2 在独立线程同步服务。
 * 主线程 Atomics.wait，避免把 convert/scan 改成异步。
 */
"use strict";

const { workerData } = require("node:worker_threads");

const HEADER = 8; // Int32 slots
const MAX_COORDS = workerData.maxCoords;
const sab = workerData.sab;
const i32 = new Int32Array(sab);
const coords = new Int32Array(sab, HEADER * 4, MAX_COORDS);

function kiRound(x) {
  return x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
}

function getArcToSegmentCount(radius, errorMax) {
  radius = Math.max(1, radius);
  errorMax = Math.max(1, errorMax);
  const rel = errorMax / radius;
  let arcInc =
    ((180 / Math.PI) * Math.acos(Math.max(-1, Math.min(1, 1 - rel)))) * 2;
  arcInc = Math.min(360 / 8, arcInc);
  return Math.max(kiRound(360 / arcInc), 2);
}

// 与 V5 EngSample::region 一致。每个孔各自按 NonZero 成面，再取全部孔的并。
// 同一位置被两个孔覆盖仍是空白，伸出边界的孔也不能形成新的材料岛。
function baseRegion(m, paths) {
  const rule = m.FillRule.NonZero;
  if (paths.size() === 1) return m.UnionSelf64(paths, rule);
  const holes = new m.Paths64();
  let outer, voids;
  try {
    for (let index = 0; index < paths.size(); index++) {
      const single = new m.Paths64();
      const path = paths.get(index);
      single.push_back(path);
      path.delete();
      const parts = m.UnionSelf64(single, rule);
      single.delete();
      if (index === 0) {
        outer = parts;
        continue;
      }
      for (let j = 0; j < parts.size(); j++) {
        const loop = parts.get(j);
        holes.push_back(loop);
        loop.delete();
      }
      parts.delete();
    }
    voids = m.UnionSelf64(holes, rule);
    return m.Difference64(outer, voids, rule);
  } finally {
    holes.delete();
    voids?.delete();
    outer?.delete();
  }
}

async function main() {
  const factory = require("clipper2-wasm");
  const m = await factory();
  Atomics.store(i32, 1, 1); // ready
  Atomics.notify(i32, 1);

  for (;;) {
    Atomics.wait(i32, 0, 0);
    const cmd = Atomics.load(i32, 0);
    if (cmd === 2) break;
    if (cmd === 3 || cmd === 4 || cmd === 5 || cmd === 6) {
      // 多路径 ROUND 外扩（带孔多边形：外环正向、孔反向），输出全部路径。
      try {
        const nPaths = Atomics.load(i32, 2);
        const amount = Atomics.load(i32, 4);
        const maxError = Atomics.load(i32, 5);
        const paths = new m.Paths64();
        let off = nPaths;
        for (let k = 0; k < nPaths; k++) {
          const n = coords[k];
          const flat = [];
          for (let i = 0; i < n * 2; i++) flat.push(coords[off + i]);
          off += n * 2;
          const path = m.MakePath64(flat);
          paths.push_back(path);
          path.delete();
        }
        const inflate = Math.abs(amount);
        const seg = Math.max(6, getArcToSegmentCount(inflate, maxError));
        const arcTol = inflate * (1 - Math.cos(Math.PI / seg));
        // 对应 Unfracture 和 Fracture 的两次 Simplify。只对同一铜区同一层做并集。
        const input = cmd === 4 ? m.UnionSelf64(paths, m.FillRule.NonZero) : paths;
        // 焊盘的所有原语都是正材料，不能将第二条路径起的原语当作铜区孔。
        let expanded;
        if (cmd === 6) expanded = m.UnionSelf64(paths, m.FillRule.NonZero);
        else if (cmd === 5) expanded = baseRegion(m, paths);
        else expanded = m.InflatePaths64(input, amount, m.JoinType.Round, m.EndType.Polygon, 2.0, arcTol);
        const out = cmd === 4 ? m.UnionSelf64(expanded, m.FillRule.NonZero) : expanded;
        if (cmd === 4) {
          input.delete();
          expanded.delete();
        }
        const lens = [];
        const pts = [];
        for (let p = 0; p < out.size(); p++) {
          const poly = out.get(p);
          const n = poly.size();
          if (n >= 3) {
            lens.push(n);
            for (let i = 0; i < n; i++) {
              const pt = poly.get(i);
              pts.push(Number(pt.x), Number(pt.y));
              pt.delete();
            }
          }
          poly.delete();
        }
        paths.delete();
        out.delete();
        if (lens.length + pts.length > MAX_COORDS) {
          Atomics.store(i32, 6, 1);
          Atomics.store(i32, 3, 0);
        } else {
          for (let i = 0; i < lens.length; i++) coords[i] = lens[i];
          for (let i = 0; i < pts.length; i++) coords[lens.length + i] = pts[i];
          Atomics.store(i32, 3, lens.length);
          Atomics.store(i32, 6, 0);
        }
      } catch (err) {
        Atomics.store(i32, 6, 2);
        Atomics.store(i32, 3, 0);
      }
      Atomics.store(i32, 0, 0);
      Atomics.store(i32, 1, 2);
      Atomics.notify(i32, 1);
      continue;
    }
    if (cmd !== 1) {
      Atomics.store(i32, 0, 0);
      continue;
    }
    try {
      const nIn = Atomics.load(i32, 2);
      const amount = Atomics.load(i32, 4);
      const maxError = Atomics.load(i32, 5);
      const flat = [];
      for (let i = 0; i < nIn * 2; i++) flat.push(coords[i]);
      const path = m.MakePath64(flat);
      const paths = new m.Paths64();
      paths.push_back(path);
      const inflate = Math.abs(amount);
      let arcTol = 0;
      if (inflate > 0) {
        const seg = Math.max(6, getArcToSegmentCount(inflate, maxError));
        const coeff = 1 - Math.cos(Math.PI / seg);
        arcTol = inflate * coeff;
      }
      const out = m.InflatePaths64(
        paths,
        amount,
        m.JoinType.Round,
        m.EndType.Polygon,
        2.0,
        arcTol,
      );
      let best = null;
      let bestA = -1;
      for (let p = 0; p < out.size(); p++) {
        const poly = out.get(p);
        const n = poly.size();
        if (n < 3) {
          poly.delete();
          continue;
        }
        let area = 0;
        const pts = [];
        for (let i = 0; i < n; i++) {
          const pt = poly.get(i);
          pts.push(Number(pt.x), Number(pt.y));
          pt.delete();
        }
        for (let i = 0; i < n; i++) {
          const x1 = pts[i * 2];
          const y1 = pts[i * 2 + 1];
          const x2 = pts[((i + 1) % n) * 2];
          const y2 = pts[((i + 1) % n) * 2 + 1];
          area += x1 * y2 - x2 * y1;
        }
        const absA = Math.abs(area);
        if (absA > bestA) {
          bestA = absA;
          best = pts;
        }
        poly.delete();
      }
      path.delete();
      paths.delete();
      out.delete();
      if (!best || best.length / 2 > MAX_COORDS / 2) {
        Atomics.store(i32, 6, 1);
        Atomics.store(i32, 3, 0);
      } else {
        for (let i = 0; i < best.length; i++) coords[i] = best[i];
        Atomics.store(i32, 3, best.length / 2);
        Atomics.store(i32, 6, 0);
      }
    } catch (err) {
      Atomics.store(i32, 6, 2);
      Atomics.store(i32, 3, 0);
    }
    Atomics.store(i32, 0, 0);
    Atomics.store(i32, 1, 2); // done
    Atomics.notify(i32, 1);
  }
}

main().catch((err) => {
  Atomics.store(i32, 6, 3);
  Atomics.store(i32, 1, 1);
  Atomics.notify(i32, 1);
  throw err;
});
