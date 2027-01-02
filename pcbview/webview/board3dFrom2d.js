/**
 * Board3D From2D — 对齐 PCB_V5 Board3DFrom2D / rnBoard 思路。
 * 用已加载的 2D scene（与主画布同源）在前端抬 Z，切 3D 零等待后端 /board3d。
 * STEP 位姿来自 components；网格仍走 occt + step API。
 * 丝印文字：对齐 V5 addRnTexts / Board3DSilkText（数据源 scene.texts；前端用贴图平面，非 tip 图集）。
 */
import { triangulateWithHoles } from './rnEarcut.js'
import { tipBaselineCy, textVisibleByView } from './textAlign.js'

// 铜皮显示厚度：略加厚，避免 3D 里走线/焊盘像纸片（对齐 V5 displayCuThick 思路）
const CU_DISP_MIN = 0.12
const CU_DISP_MAX = 0.22
const CU_THICK = 0.05
const CLEAR = 0.02
const BIAS_TRACE = 0.028 // 略抬高，减少与基板 z-fight
const BIAS_PAD = 0.032
const BIAS_POUR = 0.012
const BOT_GAP = 0.04
const SILK_H = 0.06
const THIN = 0.06 // 保证侧壁，走线更易辨认
/** 走线显示宽度下限（mm）；过细线在俯视 3D 几乎看不见 */
const TRACE_W_MIN = 0.12
const PAD_CIRCLE_SEGS = 32
const VIA_CIRCLE_SEGS = 28

/** 叠层 thickness → mm；支持 mil/um/in（裸数字按 mm）。误把 mil 当 mm 会把板挤成百毫米级。 */
function parseThickMm(text) {
  if (text == null || text === '') return 0
  const s = String(text).trim().replace(/,/g, '.')
  const m = s.match(/^([+-]?[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?)\s*(.*)$/)
  if (!m) return 0
  let v = Number(m[1])
  if (!(v > 0) || !Number.isFinite(v)) return 0
  const unit = (m[2] || '').trim().toLowerCase()
  if (!unit || unit.startsWith('mm')) return v
  if (unit.startsWith('um') || unit.startsWith('µm') || unit.startsWith('μm')) return v * 0.001
  if (unit.startsWith('mil')) return v * 0.0254
  if (unit.startsWith('in')) return v * 25.4
  return v
}

function displayCuThick(stackMm) {
  let h = (stackMm > 1e-6 ? stackMm : CU_THICK) * 2
  if (h < CU_DISP_MIN) h = CU_DISP_MIN
  if (h > CU_DISP_MAX) h = CU_DISP_MAX
  return h
}

function boardThicknessOf(sc) {
  const phys = sc?.layer_stack?.current?.physical
  if (Array.isArray(phys) && phys.length) {
    let sum = 0
    for (const r of phys) {
      const t = parseThickMm(r.thickness)
      if (t > 0) sum += t
    }
    if (sum > 1e-4) return sum
  }
  const bt = parseThickMm(sc?.layer_stack?.current?.board_thickness)
  return bt > 1e-4 ? bt : 1.6
}

/** 导体层 id → {z0,z1}（板底 z=0、板顶 z=thick）。 */
export function buildCuBands(sc, boardThick) {
  const out = new Map()
  const phys = sc?.layer_stack?.current?.physical || []
  const cus = []
  let depth = 0
  for (const r of phys) {
    const th = parseThickMm(r.thickness)
    const typ = String(r.type || '')
    if (/^conductor$/i.test(typ)) {
      let id = cus.length
      const sys = String(r.system_id || '')
      const m = sys.match(/conductor\s*(\d+)/i)
      if (m) id = Math.max(0, Number(m[1]) - 1)
      cus.push({ id, thick: th, depth })
    }
    if (th > 0) depth += th
  }
  if (!cus.length) {
    const ids = (sc.layers || []).filter((l) => String(l.group || '').toLowerCase() === 'conductor').map((l) => l.id)
    ids.sort((a, b) => a - b)
    if (!ids.length) ids.push(0, 1)
    const h = displayCuThick(CU_THICK)
    out.set(ids[0], { z0: boardThick + CLEAR, z1: boardThick + CLEAR + h })
    if (ids.length > 1) {
      const bot = ids[ids.length - 1]
      out.set(bot, { z0: -BOT_GAP - CLEAR - h, z1: -BOT_GAP - CLEAR })
      for (let i = 1; i < ids.length - 1; i++) {
        const frac = i / (ids.length - 1)
        const zFace = boardThick * (1 - frac)
        out.set(ids[i], { z0: zFace - h, z1: zFace })
      }
    }
    return out
  }
  for (let i = 0; i < cus.length; i++) {
    const n = cus[i]
    const h = displayCuThick(n.thick || CU_THICK)
    if (i === 0) {
      out.set(n.id, { z0: boardThick + CLEAR, z1: boardThick + CLEAR + h })
    } else if (i === cus.length - 1) {
      const z1 = -BOT_GAP - CLEAR
      out.set(n.id, { z0: z1 - h, z1 })
    } else {
      const zFace = boardThick - n.depth
      out.set(n.id, { z0: zFace - h, z1: zFace })
    }
  }
  return out
}

function ensureThick(z0, z1) {
  if (z1 - z0 >= THIN) return [z0, z1]
  const mid = (z0 + z1) * 0.5
  return [mid - THIN * 0.5, mid + THIN * 0.5]
}

function pushTri(verts, ax, ay, az, bx, by, bz, cx, cy, cz) {
  let nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay)
  let ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az)
  let nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
  const len = Math.hypot(nx, ny, nz) || 1
  nx /= len
  ny /= len
  nz /= len
  verts.push(ax, ay, az, nx, ny, nz, bx, by, bz, nx, ny, nz, cx, cy, cz, nx, ny, nz)
}

/** 凸包扇形挤出（焊盘/走线/过孔）：避免 earcut 在近圆/胶囊上漏三角 →「圆有缺口」。 */
function appendConvexPrism(outer, z0, z1, verts, exact = false) {
  if (!outer || outer.length < 3 || !(z1 > z0)) return false
  const [za, zb] = exact ? [z0, z1] : ensureThick(z0, z1)
  const before = verts.length
  const n = outer.length
  let cx = 0
  let cy = 0
  for (const p of outer) {
    cx += p[0]
    cy += p[1]
  }
  cx /= n
  cy /= n
  const drawSides = exact || zb - za >= THIN
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    pushTri(verts, cx, cy, zb, outer[i][0], outer[i][1], zb, outer[j][0], outer[j][1], zb)
    if (drawSides) {
      pushTri(verts, cx, cy, za, outer[j][0], outer[j][1], za, outer[i][0], outer[i][1], za)
    }
  }
  if (drawSides) {
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      const ax = outer[i][0]
      const ay = outer[i][1]
      const bx = outer[j][0]
      const by = outer[j][1]
      pushTri(verts, ax, ay, za, bx, by, za, bx, by, zb)
      pushTri(verts, ax, ay, za, bx, by, zb, ax, ay, zb)
    }
  }
  return verts.length - before >= 18
}

/**
 * 圆环形通孔焊盘（外环-内孔）：按扇区直接铺三角，不走 earcut（V5 appendPad asCircle+hole）。
 * 三角化失败封孔/缺瓣是「焊盘圆有缺口」主因之一。
 */
function appendAnnulus(cx, cy, outerR, holeR, z0, z1, verts, segs = PAD_CIRCLE_SEGS) {
  if (!(outerR > holeR + 1e-4) || !(z1 > z0)) return false
  // 环带过窄时改实心圆，避免细环缺瓣像「缺口」
  if (outerR - holeR < 0.03) return appendDisk(cx, cy, outerR, z0, z1, verts, segs)
  const [za, zb] = ensureThick(z0, z1)
  const before = verts.length
  const n = Math.max(24, segs | 0)
  const drawSides = zb - za >= THIN
  for (let i = 0; i < n; i++) {
    const a0 = (i / n) * Math.PI * 2
    const a1 = ((i + 1) / n) * Math.PI * 2
    const c0 = Math.cos(a0)
    const s0 = Math.sin(a0)
    const c1 = Math.cos(a1)
    const s1 = Math.sin(a1)
    const o0x = cx + c0 * outerR
    const o0y = cy + s0 * outerR
    const o1x = cx + c1 * outerR
    const o1y = cy + s1 * outerR
    const i0x = cx + c0 * holeR
    const i0y = cy + s0 * holeR
    const i1x = cx + c1 * holeR
    const i1y = cy + s1 * holeR
    // 顶面两三角（外→内），绕序统一 CCW 朝上
    pushTri(verts, o0x, o0y, zb, o1x, o1y, zb, i1x, i1y, zb)
    pushTri(verts, o0x, o0y, zb, i1x, i1y, zb, i0x, i0y, zb)
    if (drawSides) {
      pushTri(verts, o0x, o0y, za, i1x, i1y, za, o1x, o1y, za)
      pushTri(verts, o0x, o0y, za, i0x, i0y, za, i1x, i1y, za)
      pushTri(verts, o0x, o0y, za, o1x, o1y, za, o1x, o1y, zb)
      pushTri(verts, o0x, o0y, za, o1x, o1y, zb, o0x, o0y, zb)
      pushTri(verts, i0x, i0y, za, i0x, i0y, zb, i1x, i1y, zb)
      pushTri(verts, i0x, i0y, za, i1x, i1y, zb, i1x, i1y, za)
    }
  }
  return verts.length - before >= 18
}

/**
 * 挤出棱柱。铺铜/板框必须走 earcut：无孔时若直接凸扇，凹口会被填成多余三角（如 182,-60 梯形铜）。
 * 走线/焊盘等凸形可另调 appendConvexPrism / appendRibbon。
 */
function appendPrism(outer, holes, z0, z1, verts, exact = false) {
  if (!outer || outer.length < 3 || !(z1 > z0)) return false
  const [za, zb] = exact ? [z0, z1] : ensureThick(z0, z1)
  const before = verts.length
  const holeList = holes || []
  const flat = triangulateWithHoles(outer, holeList) || []
  const drawSides = exact || zb - za >= THIN
  if (flat.length >= 6) {
    for (let i = 0; i + 5 < flat.length; i += 6) {
      pushTri(verts, flat[i], flat[i + 1], zb, flat[i + 2], flat[i + 3], zb, flat[i + 4], flat[i + 5], zb)
      if (drawSides) {
        pushTri(verts, flat[i], flat[i + 1], za, flat[i + 4], flat[i + 5], za, flat[i + 2], flat[i + 3], za)
      }
    }
    if (drawSides) {
      for (let i = 0; i < outer.length; i++) {
        const j = (i + 1) % outer.length
        const ax = outer[i][0]
        const ay = outer[i][1]
        const bx = outer[j][0]
        const by = outer[j][1]
        pushTri(verts, ax, ay, za, bx, by, za, bx, by, zb)
        pushTri(verts, ax, ay, za, bx, by, zb, ax, ay, zb)
      }
      for (const hole of holeList) {
        if (!hole || hole.length < 3) continue
        for (let i = 0; i < hole.length; i++) {
          const j = (i + 1) % hole.length
          const ax = hole[i][0]
          const ay = hole[i][1]
          const bx = hole[j][0]
          const by = hole[j][1]
          pushTri(verts, ax, ay, za, bx, by, zb, bx, by, za)
          pushTri(verts, ax, ay, za, ax, ay, zb, bx, by, zb)
        }
      }
    }
    return verts.length - before >= 18
  }
  // earcut 失败且无孔时才凸扇回退（凹铺铜绝不走这条）
  if (!holeList.length) return appendConvexPrism(outer, z0, z1, verts, exact)
  return false
}

/** 圆头矩形（obround）：长轴两端半圆。 */
function obroundRing(cx, cy, w, h, rotDeg, segs = 10) {
  const hw = Math.max(w, h) * 0.5
  const hh = Math.min(w, h) * 0.5
  const alongX = w >= h
  const rad = (rotDeg * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  const xf = (lx, ly) => [cx + lx * c - ly * s, cy + lx * s + ly * c]
  const pts = []
  const n = Math.max(4, segs | 0)
  if (alongX) {
    const flat = hw - hh
    for (let i = 0; i <= n; i++) {
      const a = -Math.PI / 2 + (i * Math.PI) / n
      pts.push(xf(flat + hh * Math.cos(a), hh * Math.sin(a)))
    }
    for (let i = 0; i <= n; i++) {
      const a = Math.PI / 2 + (i * Math.PI) / n
      pts.push(xf(-flat + hh * Math.cos(a), hh * Math.sin(a)))
    }
  } else {
    const flat = hw - hh
    for (let i = 0; i <= n; i++) {
      const a = (i * Math.PI) / n
      pts.push(xf(hh * Math.cos(a), flat + hh * Math.sin(a)))
    }
    for (let i = 0; i <= n; i++) {
      const a = Math.PI + (i * Math.PI) / n
      pts.push(xf(hh * Math.cos(a), -flat + hh * Math.sin(a)))
    }
  }
  return pts
}

/** 按 shape / 宽高选焊盘外环；圆形通孔走圆环带。 */
function appendPadMesh(pad, w, h, z0, z1, verts) {
  const sh = String(pad.shape || '').toLowerCase()
  const asCircle =
    sh === 'circle' ||
    sh === 'round' ||
    (sh !== 'rect' &&
      sh !== 'roundrect' &&
      sh !== 'rounded_rectangle' &&
      sh !== 'obround' &&
      sh !== 'oblong' &&
      sh !== 'oval' &&
      Math.abs(w - h) < 1e-3)
  const asObround = sh === 'obround' || sh === 'oblong' || sh === 'oval'
  const drill = Number(pad.drill) || 0
  const holeR = drill * 0.5
  if (asCircle) {
    const r = Math.max(w, h) * 0.5
    if (holeR > 0.02 && holeR < r - 0.02) {
      return appendAnnulus(pad.x, pad.y, r, holeR, z0, z1, verts, PAD_CIRCLE_SEGS)
    }
    return appendDisk(pad.x, pad.y, r, z0, z1, verts, PAD_CIRCLE_SEGS)
  }
  if (asObround) {
    return appendConvexPrism(obroundRing(pad.x, pad.y, w, h, pad.rot || 0), z0, z1, verts)
  }
  const outer = rectRing(pad.x, pad.y, w, h, pad.rot || 0)
  if (holeR > 0.02 && holeR < Math.min(w, h) * 0.5 - 0.02) {
    return appendPrism(outer, [circleRing(pad.x, pad.y, holeR, 16)], z0, z1, verts)
  }
  return appendConvexPrism(outer, z0, z1, verts)
}

/**
 * 圆头走线外环 — 对齐 V5 Board3DMesh::appendRibbon。
 * 旧实现把两端半圆首尾硬接，缺左右直边，扇形三角化后呈「沙漏」。
 * 正确顺序：起点+N → 终点+N → 终点半圆 → 终点-N → 起点-N → 起点半圆。
 */
function stadiumRing(x1, y1, x2, y2, halfW, segs = 4) {
  const hw = Math.max(halfW, 1e-6)
  const dx = x2 - x1
  const dy = y2 - y1
  const len = Math.hypot(dx, dy)
  // 端点重合：退化为圆（由 appendRibbon 画盘）
  if (len < 1e-5) return circleRing(x1, y1, hw, Math.max(12, segs * 4))
  const ux = dx / len
  const uy = dy / len
  const nx = -uy * hw
  const ny = ux * hw
  const cap = Math.max(4, segs | 0)
  const pts = []
  pts.push([x1 + nx, y1 + ny])
  pts.push([x2 + nx, y2 + ny])
  const aEnd0 = Math.atan2(ny, nx)
  for (let i = 1; i < cap; i++) {
    const a = aEnd0 - (i / cap) * Math.PI
    pts.push([x2 + Math.cos(a) * hw, y2 + Math.sin(a) * hw])
  }
  pts.push([x2 - nx, y2 - ny])
  pts.push([x1 - nx, y1 - ny])
  const aStart0 = Math.atan2(-ny, -nx)
  for (let i = 1; i < cap; i++) {
    const a = aStart0 - (i / cap) * Math.PI
    pts.push([x1 + Math.cos(a) * hw, y1 + Math.sin(a) * hw])
  }
  return pts
}

/** 实心圆盘（扇区三角），比 circleRing+中心扇更不易缺瓣。 */
function appendDisk(cx, cy, r, z0, z1, verts, segs = PAD_CIRCLE_SEGS) {
  if (!(r > 1e-6) || !(z1 > z0)) return false
  const [za, zb] = ensureThick(z0, z1)
  const n = Math.max(16, segs | 0)
  const drawSides = zb - za >= THIN
  const before = verts.length
  for (let i = 0; i < n; i++) {
    const a0 = (i * 2 * Math.PI) / n
    const a1 = ((i + 1) * 2 * Math.PI) / n
    const x0 = cx + r * Math.cos(a0)
    const y0 = cy + r * Math.sin(a0)
    const x1 = cx + r * Math.cos(a1)
    const y1 = cy + r * Math.sin(a1)
    pushTri(verts, cx, cy, zb, x0, y0, zb, x1, y1, zb)
    if (drawSides) {
      pushTri(verts, cx, cy, za, x1, y1, za, x0, y0, za)
      pushTri(verts, x0, y0, za, x1, y1, za, x1, y1, zb)
      pushTri(verts, x0, y0, za, x1, y1, zb, x0, y0, zb)
    }
  }
  return verts.length - before >= 18
}

/** 挤出一条圆头走线；过短则画圆盘，避免沙漏。 */
function appendRibbon(x1, y1, x2, y2, width, z0, z1, verts, segs = 6) {
  const w = Math.max(width, 1e-4)
  const len = Math.hypot(x2 - x1, y2 - y1)
  if (len < 1e-5) return appendDisk(x1, y1, w * 0.5, z0, z1, verts, 20)
  return appendConvexPrism(stadiumRing(x1, y1, x2, y2, w * 0.5, segs), z0, z1, verts)
}

function rectRing(cx, cy, w, h, rotDeg) {
  const hw = w * 0.5
  const hh = h * 0.5
  const rad = (rotDeg * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  const corners = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]]
  return corners.map(([px, py]) => [cx + px * c - py * s, cy + px * s + py * c])
}

function circleRing(cx, cy, r, segs = 24) {
  const n = Math.max(12, segs | 0)
  const out = []
  for (let i = 0; i < n; i++) {
    const a = (i * 2 * Math.PI) / n
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
  }
  return out
}

function packPart(name, kind, color, layerId, verts, extra = {}) {
  if (!verts || verts.length < 18) return null
  // 直接带 Float32Array，board3dView.vertsOf 可认
  return {
    name,
    kind,
    color,
    layer_id: layerId,
    verts: Float32Array.from(verts),
    ...extra,
  }
}

/**
 * @param {object} sc2d 已加载的 2D pcbview scene
 * @param {object} [opts]
 * @returns {object} Board3DScene 兼容结构（parts 用 verts，非 vb）
 */
export function extrudeBoard3DFrom2D(sc2d, opts = {}) {
  const maxTrace = opts.maxTraces ?? 2400
  const maxPad = opts.maxPads ?? 800
  const maxVia = opts.maxVias ?? 600
  const maxPour = opts.maxPours ?? 12
  const thick = boardThicknessOf(sc2d)
  const bands = buildCuBands(sc2d, thick)
  const bandOf = (lid) => {
    if (bands.has(lid)) return bands.get(lid)
    const h = displayCuThick(CU_THICK)
    return { z0: thick + CLEAR, z1: thick + CLEAR + h }
  }

  const parts = []
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  const expand = (v) => {
    for (let i = 0; i + 5 < v.length; i += 6) {
      const x = v[i]
      const y = v[i + 1]
      const z = v[i + 2]
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (z < minZ) minZ = z
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
      if (z > maxZ) maxZ = z
    }
  }

  // —— 基板 ——
  let boardN = 0
  for (let i = 0; i < (sc2d.outlines || []).length; i++) {
    const o = sc2d.outlines[i]
    if (o.kind !== 'board' || !o.points || o.points.length < 3) continue
    const verts = []
    if (appendPrism(o.points, null, 0, thick, verts)) {
      const p = packPart(`board_${i}`, 'board', [0.12, 0.38, 0.22], undefined, verts)
      if (p) {
        parts.push(p)
        expand(verts)
        boardN++
      }
    }
  }

  // Fit physical board outlines, excluding documentation and off-board graphics.
  const boardBounds = boardN ? { minX, minY, maxX, maxY } : null

  // —— 铺铜（按 region 配对外环+孔；必须 earcut，禁止凸扇填凹）——
  const pourBuckets = new Map()
  for (const c of sc2d.coppers || []) {
    if (!c.points || c.points.length < 3) continue
    const key = `${c.layer_id}:${c.region_id || c.id}`
    if (!pourBuckets.has(key)) pourBuckets.set(key, { layer_id: c.layer_id, id: c.id, outer: null, holes: [] })
    const b = pourBuckets.get(key)
    if (c.hole) b.holes.push(c.points)
    else if (!b.outer) b.outer = c.points
  }
  let pourN = 0
  for (const b of pourBuckets.values()) {
    if (pourN >= maxPour || !b.outer) continue
    let { z0, z1 } = bandOf(b.layer_id)
    z0 += BIAS_POUR
    z1 += BIAS_POUR
    const verts = []
    const outer = b.outer.length > 8000 ? b.outer.slice(0, 8000) : b.outer
    const holes = (b.holes || []).filter((h) => h && h.length >= 3).slice(0, 64)
    if (appendPrism(outer, holes, z0, z1, verts)) {
      const p = packPart(`pour_${b.id}`, 'pour', [0.85, 0.58, 0.16], b.layer_id, verts, { pick_id: String(b.id) })
      if (p) {
        parts.push(p)
        expand(verts)
        pourN++
      }
    }
  }

  // —— 走线：顶→底→内 配额 ——
  const byLayer = new Map()
  for (const t of sc2d.traces || []) {
    if (!(t.width > 1e-4)) continue
    if (!byLayer.has(t.layer_id)) byLayer.set(t.layer_id, [])
    byLayer.get(t.layer_id).push(t)
  }
  const layerIds = [...byLayer.keys()].sort((a, b) => a - b)
  const ordered = []
  if (layerIds.length) {
    ordered.push(layerIds[0])
    if (layerIds.length > 1) {
      ordered.push(layerIds[layerIds.length - 1])
      ordered.push(...layerIds.slice(1, -1))
    }
  }
  const per = Math.max(48, Math.floor(maxTrace / Math.max(ordered.length, 1)))
  let traceN = 0
  for (let li = 0; li < ordered.length; li++) {
    const lid = ordered[li]
    const list = byLayer.get(lid) || []
    let quota = per + (li < 2 ? Math.floor(per / 2) : 0)
    const verts = []
    let took = 0
    for (const t of list) {
      if (took >= quota || traceN >= maxTrace) break
      let { z0, z1 } = bandOf(lid)
      z0 += BIAS_TRACE
      z1 += BIAS_TRACE
      // 显示宽度下限：真宽过细时 3D 俯视几乎成线
      const tw = Math.max(Number(t.width) || 0, TRACE_W_MIN)
      if (appendRibbon(t.x1, t.y1, t.x2, t.y2, tw, z0, z1, verts, 6)) {
        took++
        traceN++
      }
    }
    if (verts.length >= 18) {
      const p = packPart(`traces_L${lid}`, 'trace', [0.95, 0.72, 0.18], lid, verts)
      if (p) {
        parts.push(p)
        expand(verts)
      }
    }
  }

  // —— 焊盘（圆/obround/矩形；通孔走圆环带，避免缺口）——
  let padN = 0
  for (const pad of sc2d.pads || []) {
    if (padN >= maxPad) break
    let w = pad.w || 0
    let h = pad.h || 0
    if (w < 1e-4 && h < 1e-4) continue
    if (w < 1e-4) w = h
    if (h < 1e-4) h = w
    let { z0, z1 } = bandOf(pad.layer_id)
    z0 += BIAS_PAD
    z1 += BIAS_PAD
    const verts = []
    if (appendPadMesh(pad, w, h, z0, z1, verts)) {
      const p = packPart(
        `pad_${pad.id || padN}`,
        'pad',
        [0.9, 0.72, 0.22],
        pad.layer_id,
        verts,
        {
          pick_id: pad.root_id ? String(pad.root_id) : String(pad.id || ''),
          selectable: !!pad.root_id,
        },
      )
      if (p) {
        parts.push(p)
        expand(verts)
        padN++
      }
    }
  }

  // —— 过孔：顶/底铜环 + 孔壁（整柱实心会像焊盘「封死」）——
  let viaN = 0
  for (const v of sc2d.vias || []) {
    if (viaN >= maxVia) break
    const r = v.r || 0
    if (r < 1e-4) continue
    const hCu = displayCuThick(CU_THICK)
    const holeR = Math.max(r * 0.4, Math.min(r * 0.55, r - 0.05))
    const topZ0 = thick + CLEAR
    const topZ1 = topZ0 + hCu
    const botZ1 = -BOT_GAP - CLEAR
    const botZ0 = botZ1 - hCu
    const verts = []
    if (holeR > 0.02 && holeR < r - 0.02) {
      appendAnnulus(v.x, v.y, r, holeR, topZ0, topZ1, verts, VIA_CIRCLE_SEGS)
      appendAnnulus(v.x, v.y, r, holeR, botZ0, botZ1, verts, VIA_CIRCLE_SEGS)
    } else {
      appendDisk(v.x, v.y, r, topZ0, topZ1, verts, VIA_CIRCLE_SEGS)
      appendDisk(v.x, v.y, r, botZ0, botZ1, verts, VIA_CIRCLE_SEGS)
    }
    if (verts.length >= 18) {
      const p = packPart(`via_${v.id || viaN}`, 'via', [0.9, 0.72, 0.22], 0, verts, {
        pick_id: v.id ? String(v.id) : '',
      })
      if (p) {
        parts.push(p)
        expand(verts)
        viaN++
      }
    }
  }

  // —— 丝印：PathSeg 为 x1/y1/x2/y2（非 points 折线）；层号 1004/1005 或 group=silkscreen ——
  const silkLayerIds = new Set(
    (sc2d.layers || [])
      .filter((l) => String(l.group || '').toLowerCase() === 'silkscreen')
      .map((l) => l.id),
  )
  silkLayerIds.add(1004)
  silkLayerIds.add(1005)
  const silkBotIds = new Set(
    (sc2d.layers || [])
      .filter((l) => {
        if (String(l.group || '').toLowerCase() !== 'silkscreen') return false
        const n = String(l.name || '').toLowerCase()
        return n.includes('bot') || n.includes('bottom') || n.startsWith('b.')
      })
      .map((l) => l.id),
  )
  silkBotIds.add(1005)

  function silkZOf(lid) {
    const bot = silkBotIds.has(lid)
    if (bot) {
      const z1 = -BOT_GAP - CLEAR - displayCuThick(CU_THICK) - 0.02
      return [z1 - SILK_H, z1]
    }
    const z0 = thick + CLEAR + displayCuThick(CU_THICK) + BIAS_TRACE + 0.02
    return [z0, z0 + SILK_H]
  }

  /** 圆弧丝印密化为多段直线（显示用）。 */
  function silkArcChords(p, segs = 8) {
    if (!p.arc || !(p.r > 0)) return null
    const a0 = Math.atan2(p.y1 - p.cy, p.x1 - p.cx)
    const a1 = Math.atan2(p.y2 - p.cy, p.x2 - p.cx)
    let sweep = a1 - a0
    if (p.cw) {
      if (sweep > 0) sweep -= Math.PI * 2
    } else if (sweep < 0) {
      sweep += Math.PI * 2
    }
    if (Math.abs(sweep) < 1e-6) sweep = p.cw ? -Math.PI * 2 : Math.PI * 2
    const out = []
    const n = Math.max(2, Math.min(24, Math.ceil((Math.abs(sweep) / Math.PI) * segs)))
    for (let i = 0; i < n; i++) {
      const t0 = a0 + (sweep * i) / n
      const t1 = a0 + (sweep * (i + 1)) / n
      out.push([
        p.cx + p.r * Math.cos(t0),
        p.cy + p.r * Math.sin(t0),
        p.cx + p.r * Math.cos(t1),
        p.cy + p.r * Math.sin(t1),
      ])
    }
    return out
  }

  let silkN = 0
  const silkVertsTop = []
  const silkVertsBot = []
  const maxSilk = opts.maxSilk ?? 1200
  for (const p of sc2d.paths || []) {
    if (silkN >= maxSilk) break
    const lid = p.layer_id
    if (!silkLayerIds.has(lid)) continue
    const [z0, z1] = silkZOf(lid)
    const bot = silkBotIds.has(lid)
    const bucket = bot ? silkVertsBot : silkVertsTop
    const w = Math.max(Number(p.width) || 0.15, 0.08)
    const segs = silkArcChords(p) || [[p.x1, p.y1, p.x2, p.y2]]
    for (const s of segs) {
      if (silkN >= maxSilk) break
      if (!(Number.isFinite(s[0]) && Number.isFinite(s[2]))) continue
      if (appendRibbon(s[0], s[1], s[2], s[3], w, z0, z1, bucket, 4)) silkN++
    }
  }
  // 封装外形轮廓（2D showSilk 也会画 package outline）
  for (const o of sc2d.outlines || []) {
    if (silkN >= maxSilk) break
    if (o.kind !== 'package' || !o.points || o.points.length < 2) continue
    const lid = o.layer_id
    // 有层号且非丝印层则跳过；无层号默认顶丝印
    if (lid != null && !silkLayerIds.has(lid)) continue
    const useLid = lid != null ? lid : 1004
    const [z0, z1] = silkZOf(useLid)
    const bucket = silkBotIds.has(useLid) ? silkVertsBot : silkVertsTop
    const w = 0.1
    for (let i = 0; i + 1 < o.points.length; i++) {
      if (silkN >= maxSilk) break
      const a = o.points[i]
      const b = o.points[i + 1]
      if (appendRibbon(a[0], a[1], b[0], b[1], w, z0, z1, bucket, 3)) silkN++
    }
  }
  // 丝印填充区域（kicad_filled_circle / filled_poly → outlines.kind=area）
  for (const o of sc2d.outlines || []) {
    if (silkN >= maxSilk) break
    if (o.kind !== 'area' || !o.points || o.points.length < 3) continue
    const lid = o.layer_id
    if (lid != null && !silkLayerIds.has(lid)) continue
    const useLid = lid != null ? lid : 1004
    const [z0, z1] = silkZOf(useLid)
    const bucket = silkBotIds.has(useLid) ? silkVertsBot : silkVertsTop
    const before = bucket.length
    if (appendPrism(o.points, null, z0, z1, bucket)) {
      silkN++
    } else if (bucket.length === before) {
      // earcut 失败时至少描边，避免整块消失。
      const w = 0.12
      for (let i = 0; i + 1 < o.points.length; i++) {
        if (silkN >= maxSilk) break
        const a = o.points[i]
        const b = o.points[i + 1]
        if (appendRibbon(a[0], a[1], b[0], b[1], w, z0, z1, bucket, 3)) silkN++
      }
    }
  }
  if (silkVertsTop.length >= 18) {
    const p = packPart('silk_top', 'silk', [0.96, 0.96, 0.96], 1004, silkVertsTop)
    if (p) {
      parts.push(p)
      expand(silkVertsTop)
    }
  }
  if (silkVertsBot.length >= 18) {
    const p = packPart('silk_bot', 'silk', [0.96, 0.96, 0.96], 1005, silkVertsBot)
    if (p) {
      parts.push(p)
      expand(silkVertsBot)
    }
  }

  // —— 丝印文字：graphic_label → silk_labels（Canvas 贴图，对齐 V5 from2d texts）——
  const maxSilkText = opts.maxSilkText ?? 2500
  const silkLabels = []
  let silkTextN = 0
  for (const t of sc2d.texts || []) {
    if (silkTextN >= maxSilkText) break
    const raw = String(t.text || '').trim()
    if (!raw) continue
    if (t.renderCache || !textVisibleByView(t, opts)) continue
    const useLid = t.layer_id
    if (!silkLayerIds.has(useLid)) continue
    const sizeMm = t.size > 0 ? t.size : 1.2
    if (!(sizeMm > 0.05)) continue
    const [z0, z1] = silkZOf(useLid)
    const bot = silkBotIds.has(useLid)
    const cy = tipBaselineCy(t.y, sizeMm, t.baseline)
    silkLabels.push({
      text: raw,
      vector: t.vector,
      maxWidth: t.maxWidth,
      x: t.x,
      y: cy,
      z: (z0 + z1) * 0.5,
      rot: t.rot || 0,
      size: sizeMm,
      align: t.align || 'left',
      baseline: t.baseline || 'top',
      mirrored: !!t.mirrored,
      bot,
      layer_id: useLid,
      designator: !!t.designator,
    })
    silkTextN++
  }

  // 底面：mirrored，或 ≥2 导体层且 layer_id=底层（勿把顶层 id=min 误判为底）
  const conductorIds = (sc2d.layers || [])
    .filter((l) => String(l.group || '').toLowerCase() === 'conductor')
    .map((l) => l.id)
  const topLayerId = conductorIds.length ? Math.min(...conductorIds) : -1
  const botLayerId = conductorIds.length ? Math.max(...conductorIds) : -1

  // 先为每个已放置实例建轻量封装体，只有该实例的网格成功上板后才替换。
  const bodyH = Math.max(0.6, Math.min(2.4, thick * 0.55))
  const padsByRoot = new Map()
  for (const p of sc2d.pads || []) {
    const key = p.root_id != null ? String(p.root_id) : p.refdes ? String(p.refdes) : ''
    if (!key) continue
    if (!padsByRoot.has(key)) padsByRoot.set(key, [])
    padsByRoot.get(key).push(p)
  }
  let bodyN = 0
  const maxBody = opts.maxBodies ?? Infinity
  for (const c of sc2d.components || []) {
    if (bodyN >= maxBody) break
    if (c.placed === false || c.refdes === '*AD_PADS*' || c.package === 'AD_FREE_PADS') continue
    // 光学定位点只显示铜箔，显式 STEP 仍由下方模型循环独立处理。
    if (/^fid/i.test(c.refdes || '') && /^fid/i.test(c.package || '')) continue
    const key = c.id != null ? String(c.id) : c.refdes ? String(c.refdes) : ''
    const pads = (key && padsByRoot.get(key)) || []
    // 有完整焊盘归属的板上，无引脚且无模型的丝印图形不生成虚构的实体。
    if (c.pin_bounds === null && !pads.length && !c.body_contours?.length && !c.com_def_id && !c.has_step) continue
    // 自定义焊盘可能只出现在铜区。普通 pad 仅覆盖部分引脚时也要用完整的板坐标范围。
    let pins = Array.isArray(c.pin_bounds) && c.pin_bounds.length === 4 && c.pin_bounds.every(Number.isFinite)
      ? c.pin_bounds : null
    if (pins && pads.length) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
      for (const p of pads) {
        x0 = Math.min(x0, p.x)
        y0 = Math.min(y0, p.y)
        x1 = Math.max(x1, p.x)
        y1 = Math.max(y1, p.y)
      }
      // 完整覆盖时仍按真实焊盘尺寸和角度生成，容许存储坐标取整。
      if (x0 <= pins[0] + 0.001 && y0 <= pins[1] + 0.001 &&
          x1 >= pins[2] - 0.001 && y1 >= pins[3] - 0.001) pins = null
    }
    // 在封装轴上投影，避免斜放器件的世界轴包围盒遮住相邻器件。
    const angle = pins ? 0 : (Number(c.angle) || 0) * Math.PI / 180
    const ca = Math.cos(angle), sa = Math.sin(angle)
    const ox = Number(c.x) || 0, oy = Number(c.y) || 0
    let minBx = Infinity
    let minBy = Infinity
    let maxBx = -Infinity
    let maxBy = -Infinity
    for (const p of pins ? [] : pads) {
      const x = (p.x - ox) * ca + (p.y - oy) * sa
      const y = (p.y - oy) * ca - (p.x - ox) * sa
      const r = (Number(p.rot) || 0) * Math.PI / 180 - angle
      const w = Number(p.w) || 0.4, h = Number(p.h) || 0.4
      const hw = Math.max(0.1, (w * Math.abs(Math.cos(r)) + h * Math.abs(Math.sin(r))) / 2)
      const hh = Math.max(0.1, (h * Math.abs(Math.cos(r)) + w * Math.abs(Math.sin(r))) / 2)
      minBx = Math.min(minBx, x - hw)
      minBy = Math.min(minBy, y - hh)
      maxBx = Math.max(maxBx, x + hw)
      maxBy = Math.max(maxBy, y + hh)
    }
    if (pins) {
      minBx = pins[0] - ox - 0.25
      minBy = pins[1] - oy - 0.25
      maxBx = pins[2] - ox + 0.25
      maxBy = pins[3] - oy + 0.25
    }
    if (!(maxBx > minBx && maxBy > minBy)) {
      minBx = minBy = -0.8
      maxBx = maxBy = 0.8
    }
    // 略收缩，避免盖住焊盘外缘
    const pad = 0.05
    minBx += pad
    minBy += pad
    maxBx -= pad
    maxBy -= pad
    if (!(maxBx > minBx && maxBy > minBy)) continue
    const onBot =
      !!c.mirrored ||
      (conductorIds.length >= 2 && c.layer_id === botLayerId && c.layer_id !== topLayerId)
    const z0 = onBot ? -BOT_GAP - CLEAR - bodyH : thick + CLEAR
    const z1 = onBot ? -BOT_GAP - CLEAR : thick + CLEAR + bodyH
    const rect = [
      [minBx, minBy],
      [maxBx, minBy],
      [maxBx, maxBy],
      [minBx, maxBy],
    ].map(([x, y]) => [ox + x * ca - y * sa, oy + y * ca + x * sa])
    const verts = []
    // 已按板坐标展开的器件体可能偏心，例如振动马达。焊盘边界仅作缺轮廓回退。
    for (const body of c.body_contours || []) {
      // 混合装配的独立体与 STEP 使用相同的板面间隙。偏移量沿贴装面法向，允许穿板。
      const bottom = onBot !== (body.model_opposite === true)
      const offset = Number.isFinite(body.standoff) ? 0.02 + body.standoff : 0.03
      const start = bottom ? -offset - body.height : thick + offset
      // 实体薄片保留真实厚度。圆柱按模型圆心重建，端面保持平法线。
      const first = verts.length
      const ring = body.radius ? circleRing(body.cx, body.cy, body.radius, 96) : body.ring
      appendPrism(ring, [], start, start + body.height, verts, Number.isFinite(body.standoff))
      if (body.radius) {
        for (let i = first; i < verts.length; i += 6) {
          if (Math.abs(verts[i + 5]) > 0.5) continue
          verts[i + 3] = (verts[i] - body.cx) / body.radius
          verts[i + 4] = (verts[i + 1] - body.cy) / body.radius
        }
      }
    }
    const permanent = c.has_step && verts.length > 0 && c.body_contours?.some(b => Number.isFinite(b.standoff))
    if (!verts.length && !appendConvexPrism(rect, z0, z1, verts)) continue
    const p = packPart(
      `body_${c.refdes || c.id || bodyN}`,
      'body',
      onBot ? [0.35, 0.38, 0.45] : [0.22, 0.24, 0.3],
      c.layer_id || 0,
      verts,
      { refdes: c.refdes || '', pick_id: String(c.id || '') }
    )
    if (p) {
      if (permanent) p.model_extrusion = true
      parts.push(p)
      expand(verts)
      bodyN++
    }
  }

  // 与原生视图一致，独立装配轮廓单独挤出，不增加虚构位号或 STEP 请求。
  for (const outline of sc2d.outlines || []) {
    const body = outline.free_body
    if (!body || outline.kind !== 'package' || !outline.points?.length || bodyN >= maxBody) continue
    const h = Math.min(body.height > 1e-4 ? body.height : bodyH, 12)
    const start = body.bottom ? -0.03 - h : thick + 0.03
    const verts = []
    if (!appendPrism(outline.points, [], start, start + h, verts)) continue
    const part = packPart(`body_mechanical_${bodyN}`, 'body', [0.42, 0.44, 0.48], outline.layer_id, verts)
    if (part) {
      parts.push(part)
      expand(verts)
      bodyN++
    }
  }

  // —— STEP 位姿：has_step = 场景标注 / 嵌入 blob / 预烘焙 / 显式 stepDefIds ——
  const stepDefIds = opts.stepDefIds instanceof Set
    ? opts.stepDefIds
    : new Set([
        ...Object.keys(globalThis.__PCBVIEW__?.meshByDefGzip || {}),
        ...Object.keys(globalThis.__PCBVIEW__?.stepByDefGzip || {}),
        ...Object.keys(globalThis.__PCBVIEW__?.stepByDef || {}),
      ].map(String))
  const liveStep = !!opts.liveStep
  const steps = []
  let stepOk = 0
  for (const c of sc2d.components || []) {
    if (c.placed === false || c.refdes === '*AD_PADS*' || c.package === 'AD_FREE_PADS') continue
    // 所有附属模型使用同一板级位姿，不额外创建封装体。
    const poses = Array.isArray(c.model_parts) ? [c, ...c.model_parts] : [c]
    for (const pose of poses) {
      // 优先字符串 com_def_id（Extract fmt≥21）；兼容旧 number。
      const defId = pose.com_def_id != null && pose.com_def_id !== '' ? String(pose.com_def_id) : ''
      if (!defId || defId === '0') continue
      const onBot = !!c.mirrored || (conductorIds.length >= 2 && c.layer_id === botLayerId && c.layer_id !== topLayerId)
      const has =
        !!pose.has_step ||
        stepDefIds.has(defId) ||
        (liveStep && pose.has_step == null)
      if (has) stepOk++
      steps.push({
        pick_id: String(c.id),
        com_def_id: defId,
        refdes: c.refdes || '',
        package: c.package || '',
        x: c.x,
        y: c.y,
        angle: c.angle || 0,
        mirrored: onBot,
        on_bot: onBot,
        layer_id: c.layer_id || 0,
        has_step: has,
        step_bytes: has ? 1 : 0,
        rx: pose.rx, ry: pose.ry, rz: pose.rz, dx: pose.dx, dy: pose.dy,
        // AD 反向投影从另一板面计算 DZ，封装拾取与翻面保持不变。
        dz: pose.dz, z_shift: pose.model_opposite ? pose.z_shift - 2 * pose.dz - thick : pose.z_shift,
        standoff: pose.standoff,
        has_standoff: pose.has_standoff, model_scale: pose.model_scale,
      })
    }
  }

  if (boardBounds) ({ minX, minY, maxX, maxY } = boardBounds)
  const have = Number.isFinite(minX)
  const cx = have ? (minX + maxX) * 0.5 : 0
  const cy = have ? (minY + maxY) * 0.5 : 0
  const cz = have ? (minZ + maxZ) * 0.5 : thick * 0.5
  const dx = have ? maxX - minX : 1
  const dy = have ? maxY - minY : 1
  const dz = have ? maxZ - minZ : thick
  const radius = Math.max(1, 0.5 * Math.hypot(dx, dy, dz))

  let tris = 0
  for (const p of parts) tris += (p.verts?.length || 0) / 18

  return {
    fmt: 8,
    unit: 'mm',
    thickness: thick,
    center: [cx, cy, cz],
    radius,
    parts,
    // 供 STEP 偏航校正（与 parts 内 pad 互补）
    pads2d: (sc2d.pads || []).map((p) => ({
      x: p.x, y: p.y, root_id: p.root_id, pick_id: p.root_id || p.id,
    })),
    layers: (sc2d.layers || []).map((l) => ({
      id: l.id,
      name: l.name,
      group: l.group,
      visible: opts.layerOn?.[l.id] ?? (l.visible !== false),
    })),
    steps,
    /** 丝印文字标签；board3dView 用 CanvasTexture 平面绘制（可读字，非空框） */
    silk_labels: silkLabels,
    stats: {
      parts: parts.length,
      tris: Math.floor(tris),
      board: boardN,
      pours: pourN,
      traces: traceN,
      pads: padN,
      vias: viaN,
      silk: silkN,
      silk_text: silkTextN,
      bodies: bodyN,
      steps: steps.length,
      steps_with_blob: stepOk,
    },
    message: 'from2d:frontend',
    load_ms: 0,
  }
}
