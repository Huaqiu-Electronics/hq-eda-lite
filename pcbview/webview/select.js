/**
 * PCBView selection helpers — aligned with PCB_V5 RasterNext CPU Pick
 * (see PCB_V5 docs/.../PCBView-HoverSelect-for-Cloud.md):
 * point pick, box (L→R Intersect / R→L Contain), lasso (CW Intersect / CCW Contain),
 * and stacked-hit cycle for Select overlapped / Select next.
 */

import { zLookup } from './layerZ.js'

export const BoxMode = { Intersect: 'intersect', Contain: 'contain' }

/** Precise geometry tolerance (mm) — ScenePickIndex. */
export const HIT_TOL_MM = 0.12
/** Coarse AABB inflate (mm). */
export const AABB_PAD_MM = 0.35

/** Screen-pixel drag threshold → click vs box/lasso (InputCtrl). */
export const DRAG_THRESH_PX = 4

/** Hover throttle interval (ms) ≈ 30 Hz. */
export const HOVER_THROTTLE_MS = 33

/** Shape rank: circle/hole(4) > line/arc(3) > text(2) > area/tri(1). */
const ShapeRank = { circle: 4, line: 3, text: 2, area: 1 }

/** Raster idle LOD (px) — objects smaller than this are not drawn / not hoverable. */
export const RASTER_LOD_MIN_PX = 0.5

/**
 * 精确几何容差（mm）— 对齐桌面 ScenePickQuery kGeomTolMm=0.12。
 * 缩放不再放宽（旧实现 max(0.12, 4/scale) 会在缩小时放大命中）。
 * 4px 仅用于 click/drag 阈值（DRAG_THRESH_PX）。
 */
export function pickTolMm(_scale) {
  return HIT_TOL_MM
}

/** 属性面板 / 会话同步上限（对齐桌面 |ids|≤256） */
export const PROP_SESSION_MAX = 256

/** True if doc-span (mm) is large enough to appear in Raster at current ppm. */
export function rasterVisibleSpan(spanMm, ppm, minPx = RASTER_LOD_MIN_PX) {
  const s = Number(spanMm) || 0
  const p = Number(ppm) || 0
  if (p <= 0) return true
  return s * p >= minPx
}

/** L→R = Intersect, R→L = Contain (PCB_V5 sceneBoxSelectModeFromDrag). */
export function boxModeFromDrag(pressX, releaseX) {
  return releaseX >= pressX ? BoxMode.Intersect : BoxMode.Contain
}

/** Doc mm Y-up: CCW area>0 → Contain, CW → Intersect (sceneBoxSelectModeFromLasso). */
export function boxModeFromLasso(pts) {
  const a = signedArea(pts)
  if (Math.abs(a) < 1e-12) return BoxMode.Intersect
  return a > 0 ? BoxMode.Contain : BoxMode.Intersect
}

function signedArea(pts) {
  if (!pts || pts.length < 3) return 0
  let sum = 0
  const n = pts.length
  for (let i = 0; i < n; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % n]
    sum += a[0] * b[1] - b[0] * a[1]
  }
  return sum * 0.5
}

function pointInPoly(x, y, pts) {
  let inside = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0]
    const yi = pts[i][1]
    const xj = pts[j][0]
    const yj = pts[j][1]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-30) + xi) {
      inside = !inside
    }
  }
  return inside
}

function dist2PointSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1
  const dy = y2 - y1
  const len2 = dx * dx + dy * dy
  if (len2 < 1e-18) {
    const ex = px - x1
    const ey = py - y1
    return ex * ex + ey * ey
  }
  let t = ((px - x1) * dx + (py - y1) * dy) / len2
  t = Math.max(0, Math.min(1, t))
  const qx = x1 + t * dx
  const qy = y1 + t * dy
  const ex = px - qx
  const ey = py - qy
  return ex * ex + ey * ey
}

function segHitsRect(x1, y1, x2, y2, r, mode) {
  const minX = Math.min(x1, x2)
  const maxX = Math.max(x1, x2)
  const minY = Math.min(y1, y2)
  const maxY = Math.max(y1, y2)
  if (mode === BoxMode.Contain) {
    return minX >= r.minX && maxX <= r.maxX && minY >= r.minY && maxY <= r.maxY
  }
  if (maxX < r.minX || minX > r.maxX || maxY < r.minY || minY > r.maxY) return false
  if (x1 >= r.minX && x1 <= r.maxX && y1 >= r.minY && y1 <= r.maxY) return true
  if (x2 >= r.minX && x2 <= r.maxX && y2 >= r.minY && y2 <= r.maxY) return true
  // Edge cross (coarse AABB already passed)
  return true
}

function circleHitsRect(x, y, rad, r, mode) {
  if (mode === BoxMode.Contain) {
    return x - rad >= r.minX && x + rad <= r.maxX && y - rad >= r.minY && y + rad <= r.maxY
  }
  const cx = Math.max(r.minX, Math.min(x, r.maxX))
  const cy = Math.max(r.minY, Math.min(y, r.maxY))
  const dx = x - cx
  const dy = y - cy
  return dx * dx + dy * dy <= rad * rad
}

function aabbHitsRect(bb, r, mode) {
  if (mode === BoxMode.Contain) {
    return bb.minX >= r.minX && bb.maxX <= r.maxX && bb.minY >= r.minY && bb.maxY <= r.maxY
  }
  return !(bb.maxX < r.minX || bb.minX > r.maxX || bb.maxY < r.minY || bb.minY > r.maxY)
}

function aabbHitsPoly(bb, poly, mode) {
  if (mode === BoxMode.Contain) {
    const corners = [
      [bb.minX, bb.minY], [bb.maxX, bb.minY], [bb.maxX, bb.maxY], [bb.minX, bb.maxY],
    ]
    return corners.every((c) => pointInPoly(c[0], c[1], poly))
  }
  if (pointInPoly((bb.minX + bb.maxX) / 2, (bb.minY + bb.maxY) / 2, poly)) return true
  const corners = [
    [bb.minX, bb.minY], [bb.maxX, bb.minY], [bb.maxX, bb.maxY], [bb.minX, bb.maxY],
  ]
  if (corners.some((c) => pointInPoly(c[0], c[1], poly))) return true
  // Segment vs poly edges — coarse: any poly vertex in AABB
  for (const p of poly) {
    if (p[0] >= bb.minX && p[0] <= bb.maxX && p[1] >= bb.minY && p[1] <= bb.maxY) return true
  }
  return false
}

import { layerInSchema } from './layerZ.js'

function layerOk(scene, layerId, ctx) {
  if (layerId == null) return false
  if (!layerInSchema(scene, layerId)) return false
  if (ctx.layerOn?.[layerId] === false) return false
  // Prefer Raster style slot layer_<id>.selectable (PCB_V5); fall back to layerSel.
  if (ctx.style) {
    if (!ctx.style.isLayerSelectable(layerId)) return false
  } else if (ctx.layerSel?.[layerId] === false) {
    return false
  }
  return true
}

/** Type pick flags from Raster type_* selectable slots (after applySelectScope). */
function typeFlags(ctx) {
  if (ctx.style?.pickFlags) return ctx.style.pickFlags()
  const sel = ctx.sel || {}
  return {
    track: !!(sel.track || sel.trackSeg),
    pin: !!(sel.pin || sel.pad || sel.component || sel.symbol),
    via: !!sel.via,
    area: !!sel.area,
    mechanical: !!sel.mechanical,
    testpoint: !!sel.testpoint,
    text: !!sel.text,
    line: !!sel.line,
    component: !!(sel.component || sel.symbol),
    dimension: !!sel.dimension,
    holeSym: !!sel.holeSym,
    holeChar: !!sel.holeChar,
    rats: !!sel.rats,
    drill: !!sel.drill,
    slot: !!sel.slot,
  }
}

function mk(kind, key, label, x, y, extra = null, net = '', layerId = null, meta = {}) {
  return {
    kind, key, label, x, y, extra, net: net || '', layerId,
    d2: meta.d2 || 0,
    z: meta.z || 0,
    shape: meta.shape || ShapeRank.area,
    area: meta.area != null ? meta.area : 1,
    // 导入顺序 / 数组下标，对齐桌面 pick 并列时更大 oi 优先
    oi: meta.oi != null ? meta.oi : 0,
    refdes: meta.refdes || '',
    // Document 主键对照桌面 ObjectId / parent / root
    objectId: meta.objectId || 0,
    parentId: meta.parentId || 0,
    rootId: meta.rootId || 0,
  }
}

function rankCmp(a, b) {
  // z → shape → 更小面积 → 更大 oi（去掉 d2，对齐 ScenePickQuery）
  if (b.z !== a.z) return b.z - a.z
  if (b.shape !== a.shape) return b.shape - a.shape
  if (a.area !== b.area) return a.area - b.area
  return (b.oi || 0) - (a.oi || 0)
}

/**
 * 由焊盘反查 refdes：优先 Scene.pads.refdes（Extract fmt≥7），再 browser / 近邻。
 */
export function padRefDes(scene, pad) {
  if (!pad || !scene) return ''
  if (pad.refdes) return pad.refdes
  if (pad.root_id || pad.rootId) {
    const rid = pad.root_id || pad.rootId
    const c = (scene.components || []).find((x) => x.id === rid)
    if (c?.refdes) return c.refdes
  }
  for (const c of scene.browser?.components || []) {
    for (const pin of c.pins || []) {
      if (Math.hypot((pin.x || 0) - pad.x, (pin.y || 0) - pad.y) < 0.08) return c.refdes || ''
    }
  }
  let best = ''
  let bestD = 1e9
  for (const c of scene.components || []) {
    const d = Math.hypot(c.x - pad.x, c.y - pad.y)
    if (d < bestD) {
      bestD = d
      best = c.refdes || ''
    }
  }
  return bestD < 80 ? best : ''
}

/**
 * 叠放消歧分组键 — 对齐 SelectExpand::groupStackPicks：
 * 优先 ObjectId / rootId；否则同网走线、同器件 pad/comp。
 */
export function stackGroupKey(it) {
  if (!it) return ''
  // 走线优先 path 父（整轨），再 root/oid，最后退化为网名
  if (it.kind === '走线' && it.parentId) return `path:${it.parentId}`
  if (it.rootId) return `root:${it.rootId}`
  if (it.objectId) return `oid:${it.objectId}`
  if (it.kind === '走线' && it.net) return `track:${it.net}`
  if ((it.kind === '焊盘' || it.kind === '引脚') && it.refdes) return `comp:${it.refdes}`
  if (it.kind === '器件' && it.label) return `comp:${it.label}`
  if (it.kind === '面' && it.key) return it.key.replace(/:\d+$/, ':region')
  return it.key || ''
}

/**
 * 同 ObjectId 多叶去重：保留排名更优的一条（在 sort 前调用）。
 */
export function dedupByObjectId(hits) {
  if (!hits?.length) return hits || []
  const best = new Map()
  const noId = []
  for (const h of hits) {
    const oid = h.objectId || 0
    if (!oid) {
      noId.push(h)
      continue
    }
    const prev = best.get(oid)
    if (!prev || rankCmp(h, prev) < 0) best.set(oid, h)
  }
  return [...best.values(), ...noId]
}

/**
 * 同层命中 → 按业务组去重，保留各组最高排名代表。
 * @returns {object[]} 组代表列表（已按 rank 排序）
 */
export function groupStackPicks(hits) {
  if (!hits?.length) return []
  const seen = new Map()
  for (const h of hits) {
    const gk = stackGroupKey(h)
    if (!seen.has(gk)) seen.set(gk, h)
  }
  return [...seen.values()]
}

/**
 * @param {object} scene
 * @param {object} ctx { sel, layerOn, layerSel, viewVisible(id), viewMirror? }
 * @param {number} wx
 * @param {number} wy
 * @param {number} tolMm  precise hit pad; floored with HIT_TOL_MM
 * @returns {object[]} candidates sorted by RasterNext rank (top first)
 */
export function pickAtPoint(scene, ctx, wx, wy, tolMm) {
  if (!scene) return []
  const eps = Math.max(HIT_TOL_MM, Number(tolMm) || 0)
  const pad = AABB_PAD_MM
  let out = []
  const sel = ctx.sel || {}
  const tf = typeFlags(ctx)
  const vis = ctx.viewVisible || (() => true)
  const zOf = zLookup(scene, !!ctx.viewMirror)
  const ppm = Number(ctx.ppm) || 0
  const lodOk = (spanMm) => !ppm || rasterVisibleSpan(spanMm, ppm)
  // Vias draw above copper layers in Raster; rank slightly above top conductor.
  let viaZ = 1
  for (const L of scene.layers || []) {
    const z = zOf(L.id)
    if (z > viaZ) viaZ = z
  }
  viaZ += 1

  if (tf.component && vis('pin')) {
    for (const c of scene.components || []) {
      if (!layerOk(scene,c.layer_id, ctx)) continue
      const hitR = Math.max(eps, 0.8)
      if (!lodOk(hitR * 2)) continue
      const d2 = (c.x - wx) * (c.x - wx) + (c.y - wy) * (c.y - wy)
      if (d2 > (hitR + pad) * (hitR + pad)) continue
      if (d2 > hitR * hitR) continue
      out.push(mk('器件', `comp:${c.refdes}`, c.refdes, c.x, c.y, { 封装: c.package }, '', c.layer_id, {
        d2, z: zOf(c.layer_id), shape: ShapeRank.area, area: hitR * hitR * 4, oi: 0,
        refdes: c.refdes, objectId: c.id || 0, rootId: c.id || 0,
      }))
    }
  }

  if (tf.pin && vis('pin')) {
    for (let i = 0; i < (scene.pads || []).length; i++) {
      const p = scene.pads[i]
      if (!layerOk(scene,p.layer_id, ctx)) continue
      const w = p.w || 0.8
      const h = p.h || p.w || 0.8
      if (!lodOk(Math.max(w, h))) continue
      const hw = Math.max(w / 2, eps)
      const hh = Math.max(h / 2, eps)
      const dx = Math.abs(p.x - wx)
      const dy = Math.abs(p.y - wy)
      if (dx > hw + pad || dy > hh + pad) continue
      if (dx > hw || dy > hh) continue
      const d2 = (p.x - wx) * (p.x - wx) + (p.y - wy) * (p.y - wy)
      const kind = sel.pin && !sel.pad ? '引脚' : '焊盘'
      const label = p.pin_num ? `${p.pin_num}` : (p.net || 'pad')
      const round = Math.abs(w - h) < 0.05
      const rd = padRefDes(scene, p)
      out.push(mk(kind, `pad:${i}`, label, p.x, p.y, {
        网络: p.net || '-', 层: p.layer_id, 引脚: p.pin_num || '-',
      }, p.net, p.layer_id, {
        d2, z: zOf(p.layer_id), shape: round ? ShapeRank.circle : ShapeRank.area,
        area: w * h, oi: i, refdes: rd,
        objectId: p.id || 0, rootId: p.root_id || p.rootId || 0, parentId: p.parent_id || p.parentId || 0,
      }))
    }
  }

  if (tf.via && vis('via')) {
    for (let i = 0; i < (scene.vias || []).length; i++) {
      const v = scene.vias[i]
      if (v.mechanical && !tf.mechanical) continue
      const r = Math.max(v.r || 0.2, eps * 0.5)
      if (!lodOk(r * 2)) continue
      const d2 = (v.x - wx) * (v.x - wx) + (v.y - wy) * (v.y - wy)
      const hit = r + eps
      if (d2 > (hit + pad) * (hit + pad)) continue
      if (d2 > hit * hit) continue
      out.push(mk('过孔', `via:${i}`, v.net || 'via', v.x, v.y, { 网络: v.net || '-' }, v.net, null, {
        d2, z: viaZ, shape: ShapeRank.circle, area: Math.PI * r * r, oi: i, objectId: v.id || 0,
      }))
    }
  }

  if (tf.track && vis('track')) {
    for (let i = 0; i < (scene.traces || []).length; i++) {
      const t = scene.traces[i]
      if (!layerOk(scene,t.layer_id, ctx)) continue
      const half = Math.max((t.width || 0) / 2, 0)
      if (!lodOk(Math.max(t.width || 0.15, half * 2))) continue
      const minX = Math.min(t.x1, t.x2) - half - pad
      const maxX = Math.max(t.x1, t.x2) + half + pad
      const minY = Math.min(t.y1, t.y2) - half - pad
      const maxY = Math.max(t.y1, t.y2) + half + pad
      if (wx < minX || wx > maxX || wy < minY || wy > maxY) continue
      const d2 = dist2PointSeg(wx, wy, t.x1, t.y1, t.x2, t.y2)
      const hit = half + eps
      if (d2 > hit * hit) continue
      const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1) || 0.01
      const mx = (t.x1 + t.x2) / 2
      const my = (t.y1 + t.y2) / 2
      out.push(mk('走线', `trace:${i}`, t.net || 'track', mx, my, {
        网络: t.net || '-', 层: t.layer_id, 宽: Number(t.width || 0).toFixed(3),
      }, t.net, t.layer_id, {
        d2, z: zOf(t.layer_id), shape: ShapeRank.line, area: len * Math.max(t.width || 0.15, eps), oi: i,
        objectId: t.id || 0,
        parentId: t.parent_id || t.parentId || 0,
        rootId: t.root_id || t.rootId || t.parent_id || t.parentId || 0,
      }))
    }
  }

  if (tf.area && vis('area')) {
    for (let i = 0; i < (scene.coppers || []).length; i++) {
      const c = scene.coppers[i]
      if (c.hole || !c.points?.length) continue
      if (!layerOk(scene,c.layer_id, ctx)) continue
      const span = Math.max(c.max_x - c.min_x, c.max_y - c.min_y)
      if (!lodOk(span)) continue
      if (wx < c.min_x - pad || wx > c.max_x + pad || wy < c.min_y - pad || wy > c.max_y + pad) continue
      if (!pointInPoly(wx, wy, c.points)) continue
      const cx = (c.min_x + c.max_x) / 2
      const cy = (c.min_y + c.max_y) / 2
      const d2 = (cx - wx) * (cx - wx) + (cy - wy) * (cy - wy)
      const area = Math.max(1e-6, (c.max_x - c.min_x) * (c.max_y - c.min_y))
      out.push(mk('面', `copper:${i}`, c.net || 'copper', cx, cy, {
        网络: c.net || '-', 层: c.layer_id,
      }, c.net, c.layer_id, {
        d2, z: zOf(c.layer_id), shape: ShapeRank.area, area, oi: i,
        objectId: c.id || c.region_id || 0,
      }))
    }
  }

  // 位号走视图选项 refdes；普通字走 text（对齐 LayerSchema type_8）
  if (tf.text && (vis('text') || vis('refdes'))) {
    for (let i = 0; i < (scene.texts || []).length; i++) {
      const t = scene.texts[i]
      if (t.designator ? !vis('refdes') : !vis('text')) continue
      if (!layerOk(scene,t.layer_id, ctx)) continue
      const s = Math.max(t.size || 1, eps)
      if (!lodOk(s)) continue
      const b = t.vector?.bounds
      const dx = b ? Math.max(0, b[0] - wx, wx - b[2]) : t.x - wx
      const dy = b ? Math.max(0, b[1] - wy, wy - b[3]) : t.y - wy
      const d2 = dx * dx + dy * dy
      if (d2 > (b ? eps * eps : s * s)) continue
      out.push(mk('文字', `text:${i}`, t.text || 'text', t.x, t.y, {
        层: t.layer_id, 字号: t.size, 位号: t.designator ? '是' : '否',
      }, '', t.layer_id, {
        d2, z: zOf(t.layer_id), shape: ShapeRank.text, area: s * s, oi: i,
        objectId: t.id || 0, refdes: t.designator ? String(t.text || '').trim() : '',
      }))
    }
  }

  if (tf.line && vis('line')) {
    for (let i = 0; i < (scene.paths || []).length; i++) {
      const p = scene.paths[i]
      if (!layerOk(scene,p.layer_id, ctx)) continue
      const half = Math.max((p.width || 0) / 2, 0)
      if (!lodOk(Math.max(p.width || 0.1, half * 2))) continue
      const minX = Math.min(p.x1, p.x2) - half - pad
      const maxX = Math.max(p.x1, p.x2) + half + pad
      const minY = Math.min(p.y1, p.y2) - half - pad
      const maxY = Math.max(p.y1, p.y2) + half + pad
      if (wx < minX || wx > maxX || wy < minY || wy > maxY) continue
      const d2 = dist2PointSeg(wx, wy, p.x1, p.y1, p.x2, p.y2)
      const hit = half + eps
      if (d2 > hit * hit) continue
      const len = Math.hypot(p.x2 - p.x1, p.y2 - p.y1) || 0.01
      out.push(mk('线', `path:${i}`, 'line', (p.x1 + p.x2) / 2, (p.y1 + p.y2) / 2, {
        层: p.layer_id,
      }, '', p.layer_id, {
        d2, z: zOf(p.layer_id), shape: ShapeRank.line, area: len * Math.max(p.width || 0.1, eps), oi: i,
      }))
    }
  }

  // 同 ObjectId 多岛/多几何先去重再排名
  out = dedupByObjectId(out)
  out.sort(rankCmp)
  // Pin-only scope：把引脚/焊盘提到候选首部（对齐 RnViewSelect pin reorder）
  if (sel.pin && !sel.component && !sel.symbol) {
    const pins = out.filter((h) => h.kind === '引脚' || h.kind === '焊盘')
    const rest = out.filter((h) => h.kind !== '引脚' && h.kind !== '焊盘')
    if (pins.length) return [...pins, ...rest]
  }
  return out
}

/**
 * Hover expand (PCB_V5 SelectExpand::expandHover):
 * - Take ranked top seed only (≤1 cluster).
 * - Do **not** expand tracks / whole nets.
 * - Copper: include same region_id islands.
 * - component/symbol scope：扩到同 refdes 焊盘 + 器件标记。
 */
export function expandHover(scene, seed, sel = null) {
  if (!seed) return []
  if (!scene) return [seed]
  let out = [seed]
  const keys = new Set([seed.key])

  if (seed.kind === '面' && seed.key?.startsWith('copper:')) {
    const idx = Number(seed.key.slice(7))
    const c0 = scene.coppers?.[idx]
    if (c0?.region_id != null) {
      for (let i = 0; i < scene.coppers.length; i++) {
        const c = scene.coppers[i]
        if (c.hole || !c.points?.length) continue
        if (c.region_id !== c0.region_id) continue
        const key = `copper:${i}`
        if (keys.has(key)) continue
        keys.add(key)
        out.push(mk('面', key, c.net || 'copper', (c.min_x + c.max_x) / 2, (c.min_y + c.max_y) / 2, {
          网络: c.net || '-', 层: c.layer_id,
        }, c.net, c.layer_id))
      }
    }
  }

  // 器件/符号 scope：hover 高亮整器件叶子（不扩走线）
  if (sel?.component || sel?.symbol) {
    const rd = seed.refdes || (seed.kind === '器件' ? seed.label : '') || padRefDes(scene, seed.key?.startsWith('pad:')
      ? scene.pads?.[Number(seed.key.slice(4))]
      : null)
    if (rd) {
      const comp = (scene.components || []).find((c) => c.refdes === rd)
      if (comp) {
        const ck = `comp:${rd}`
        if (!keys.has(ck)) {
          keys.add(ck)
          out.push(mk('器件', ck, rd, comp.x, comp.y, { 封装: comp.package }, '', comp.layer_id, { refdes: rd }))
        }
      }
      for (let i = 0; i < (scene.pads || []).length; i++) {
        const p = scene.pads[i]
        if (padRefDes(scene, p) !== rd) continue
        const key = `pad:${i}`
        if (keys.has(key)) continue
        keys.add(key)
        out.push(mk('焊盘', key, p.pin_num || p.net || 'pad', p.x, p.y, {
          网络: p.net || '-', 层: p.layer_id, 引脚: p.pin_num || '-',
        }, p.net, p.layer_id, { refdes: rd, oi: i }))
      }
    }
  }
  return out
}

/**
 * Select 扩选：整轨（优先 path parent）+ 整器件 + pin-only 多叶。
 * @param {'intersect'|'contain'|undefined} mode
 *   Intersect：命中任一段/叶 → 整组；
 *   Contain：仅当该 path/器件的全部叶子都已在命中集中才扩（对齐 expandPickIds）。
 */
export function expandSelection(scene, items, sel, mode = BoxMode.Intersect) {
  if (!scene || !items?.length) return items || []
  let out = [...items]
  const keys = new Set(out.map((i) => i.key))
  const contain = mode === BoxMode.Contain

  function pushTrace(i) {
    const t = scene.traces[i]
    const key = `trace:${i}`
    if (keys.has(key)) return
    keys.add(key)
    const pid = t.parent_id || t.parentId || 0
    out.push(mk('走线', key, t.net || 'track', (t.x1 + t.x2) / 2, (t.y1 + t.y2) / 2, {
      网络: t.net || '-', 层: t.layer_id,
    }, t.net, t.layer_id, {
      oi: i, objectId: t.id || 0, parentId: pid, rootId: t.root_id || t.rootId || pid,
    }))
  }

  if (sel?.track && !sel.trackSeg) {
    // 1) 有 parent_id：按 trace_path 整轨扩选（桌面 path 语义）
    const pathIds = new Set()
    for (const it of out) {
      if (it.kind === '走线' && it.parentId) pathIds.add(it.parentId)
    }
    for (const pid of pathIds) {
      const allIdx = []
      for (let i = 0; i < (scene.traces || []).length; i++) {
        const t = scene.traces[i]
        if ((t.parent_id || t.parentId || 0) === pid) allIdx.push(i)
      }
      if (!allIdx.length) continue
      if (contain && !allIdx.every((i) => keys.has(`trace:${i}`))) continue
      for (const i of allIdx) pushTrace(i)
    }
    // 2) 无 parent 的段：退化为同 net 整轨（旧库 / 未挂 object_node）
    const nets = new Set()
    for (const it of out) {
      if (it.kind === '走线' && it.net && !it.parentId) nets.add(it.net)
    }
    for (const net of nets) {
      const allIdx = []
      for (let i = 0; i < (scene.traces || []).length; i++) {
        const t = scene.traces[i]
        if (t.net === net && !(t.parent_id || t.parentId)) allIdx.push(i)
      }
      if (!allIdx.length) continue
      if (contain && !allIdx.every((i) => keys.has(`trace:${i}`))) continue
      for (const i of allIdx) pushTrace(i)
    }
  }

  // Pin-only：点到一 pin → 同 objectId 多叶焊盘（多层铜 pad）一并选中
  if (sel?.pin && !sel.component && !sel.symbol) {
    const pinIds = new Set()
    for (const it of out) {
      if ((it.kind === '引脚' || it.kind === '焊盘') && it.objectId) pinIds.add(it.objectId)
    }
    for (const oid of pinIds) {
      for (let i = 0; i < (scene.pads || []).length; i++) {
        const p = scene.pads[i]
        if ((p.id || 0) !== oid) continue
        const key = `pad:${i}`
        if (keys.has(key)) continue
        keys.add(key)
        const rd = padRefDes(scene, p)
        out.push(mk(sel.pin && !sel.pad ? '引脚' : '焊盘', key, p.pin_num || p.net || 'pad', p.x, p.y, {
          网络: p.net || '-', 层: p.layer_id, 引脚: p.pin_num || '-',
        }, p.net, p.layer_id, {
          refdes: rd, oi: i, objectId: oid, rootId: p.root_id || p.rootId || 0,
        }))
      }
    }
  }

  if (sel?.component || sel?.symbol) {
    const refs = new Set()
    for (const it of out) {
      if (it.kind === '器件' && it.label) refs.add(it.label)
      else if (it.refdes) refs.add(it.refdes)
      else if (it.key?.startsWith('pad:')) {
        const p = scene.pads?.[Number(it.key.slice(4))]
        const rd = padRefDes(scene, p)
        if (rd) refs.add(rd)
      }
    }
    for (const rd of refs) {
      const padIdx = []
      for (let i = 0; i < (scene.pads || []).length; i++) {
        if (padRefDes(scene, scene.pads[i]) === rd) padIdx.push(i)
      }
      // Contain：该器件全部焊盘叶子都在选区内才整件扩选
      if (contain && padIdx.length && !padIdx.every((i) => keys.has(`pad:${i}`))) continue

      const comp = (scene.components || []).find((c) => c.refdes === rd)
      if (comp) {
        const ck = `comp:${rd}`
        if (!keys.has(ck)) {
          keys.add(ck)
          out.push(mk('器件', ck, rd, comp.x, comp.y, { 封装: comp.package }, '', comp.layer_id, {
            refdes: rd, objectId: comp.id || 0, rootId: comp.id || 0,
          }))
        }
      }
      for (const i of padIdx) {
        const p = scene.pads[i]
        const key = `pad:${i}`
        if (keys.has(key)) continue
        keys.add(key)
        out.push(mk('焊盘', key, p.pin_num || p.net || 'pad', p.x, p.y, {
          网络: p.net || '-', 层: p.layer_id, 引脚: p.pin_num || '-',
        }, p.net, p.layer_id, {
          refdes: rd, oi: i, objectId: p.id || 0, rootId: p.root_id || p.rootId || 0,
        }))
      }
    }
  }
  return out
}

/**
 * Region select by axis-aligned rect (doc mm).
 */
export function pickInRect(scene, ctx, rect, mode) {
  if (!scene || !rect) return []
  const r = {
    minX: Math.min(rect.x1, rect.x2),
    maxX: Math.max(rect.x1, rect.x2),
    minY: Math.min(rect.y1, rect.y2),
    maxY: Math.max(rect.y1, rect.y2),
  }
  if (r.maxX - r.minX < 1e-9 || r.maxY - r.minY < 1e-9) return []
  return collectRegion(scene, ctx, (bb, x, y, rad, x1, y1, x2, y2) => {
    if (bb) return aabbHitsRect(bb, r, mode)
    if (rad != null) return circleHitsRect(x, y, rad, r, mode)
    if (x1 != null) return segHitsRect(x1, y1, x2, y2, r, mode)
    return x >= r.minX && x <= r.maxX && y >= r.minY && y <= r.maxY
  })
}

/**
 * Region select by closed polygon (doc mm).
 */
export function pickInLasso(scene, ctx, pts, mode) {
  if (!scene || !pts || pts.length < 3) return []
  return collectRegion(scene, ctx, (bb, x, y, rad, x1, y1, x2, y2) => {
    if (bb) return aabbHitsPoly(bb, pts, mode)
    if (rad != null) {
      if (mode === BoxMode.Contain) {
        // Approximate: center + offsets
        const offs = [[0, 0], [rad, 0], [-rad, 0], [0, rad], [0, -rad]]
        return offs.every(([dx, dy]) => pointInPoly(x + dx, y + dy, pts))
      }
      return pointInPoly(x, y, pts) || circleHitsPolyRough(x, y, rad, pts)
    }
    if (x1 != null) {
      if (mode === BoxMode.Contain) {
        return pointInPoly(x1, y1, pts) && pointInPoly(x2, y2, pts)
      }
      return pointInPoly(x1, y1, pts) || pointInPoly(x2, y2, pts)
        || pointInPoly((x1 + x2) / 2, (y1 + y2) / 2, pts)
    }
    return pointInPoly(x, y, pts)
  })
}

function circleHitsPolyRough(x, y, rad, pts) {
  if (pointInPoly(x, y, pts)) return true
  for (const p of pts) {
    const dx = p[0] - x
    const dy = p[1] - y
    if (dx * dx + dy * dy <= rad * rad) return true
  }
  return false
}

function collectRegion(scene, ctx, hitFn) {
  const out = []
  const sel = ctx.sel || {}
  const tf = typeFlags(ctx)
  const vis = ctx.viewVisible || (() => true)

  if (tf.component && vis('pin')) {
    for (const c of scene.components || []) {
      if (!layerOk(scene,c.layer_id, ctx)) continue
      if (!hitFn(null, c.x, c.y, 0.4)) continue
      out.push(mk('器件', `comp:${c.refdes}`, c.refdes, c.x, c.y, { 封装: c.package }, '', c.layer_id))
    }
  }
  if (tf.pin && vis('pin')) {
    for (let i = 0; i < (scene.pads || []).length; i++) {
      const p = scene.pads[i]
      if (!layerOk(scene,p.layer_id, ctx)) continue
      const bb = {
        minX: p.x - (p.w || 0) / 2, maxX: p.x + (p.w || 0) / 2,
        minY: p.y - (p.h || 0) / 2, maxY: p.y + (p.h || 0) / 2,
      }
      if (!hitFn(bb, p.x, p.y)) continue
      out.push(mk(sel.pin && !sel.pad ? '引脚' : '焊盘', `pad:${i}`, p.pin_num || p.net || 'pad', p.x, p.y, {
        网络: p.net || '-', 层: p.layer_id,
      }, p.net, p.layer_id))
    }
  }
  if (tf.via && vis('via')) {
    for (let i = 0; i < (scene.vias || []).length; i++) {
      const v = scene.vias[i]
      if (v.mechanical && !tf.mechanical) continue
      const rad = Math.max(v.r || 0.2, 0.15)
      if (!hitFn(null, v.x, v.y, rad)) continue
      out.push(mk('过孔', `via:${i}`, v.net || 'via', v.x, v.y, { 网络: v.net || '-' }, v.net))
    }
  }
  if (tf.track && vis('track')) {
    for (let i = 0; i < (scene.traces || []).length; i++) {
      const t = scene.traces[i]
      if (!layerOk(scene,t.layer_id, ctx)) continue
      if (!hitFn(null, null, null, null, t.x1, t.y1, t.x2, t.y2)) continue
      out.push(mk('走线', `trace:${i}`, t.net || 'track', (t.x1 + t.x2) / 2, (t.y1 + t.y2) / 2, {
        网络: t.net || '-', 层: t.layer_id,
      }, t.net, t.layer_id))
    }
  }
  if (tf.area && vis('area')) {
    for (let i = 0; i < (scene.coppers || []).length; i++) {
      const c = scene.coppers[i]
      if (c.hole || !c.points?.length) continue
      if (!layerOk(scene,c.layer_id, ctx)) continue
      const bb = { minX: c.min_x, minY: c.min_y, maxX: c.max_x, maxY: c.max_y }
      if (!hitFn(bb)) continue
      out.push(mk('面', `copper:${i}`, c.net || 'copper', (c.min_x + c.max_x) / 2, (c.min_y + c.max_y) / 2, {
        网络: c.net || '-', 层: c.layer_id,
      }, c.net, c.layer_id))
    }
  }
  if (tf.text && (vis('text') || vis('refdes'))) {
    for (let i = 0; i < (scene.texts || []).length; i++) {
      const t = scene.texts[i]
      if (t.designator ? !vis('refdes') : !vis('text')) continue
      if (!layerOk(scene,t.layer_id, ctx)) continue
      const b = t.vector?.bounds
      if (b) {
        if (!hitFn({ minX: b[0], minY: b[1], maxX: b[2], maxY: b[3] })) continue
      } else if (!hitFn(null, t.x, t.y, Math.max(t.size || 1, 0.3) / 2)) continue
      out.push(mk('文字', `text:${i}`, t.text || 'text', t.x, t.y, {
        层: t.layer_id, 位号: t.designator ? '是' : '否',
      }, '', t.layer_id, {
        objectId: t.id || 0, refdes: t.designator ? String(t.text || '').trim() : '',
      }))
    }
  }
  if (tf.line && vis('line')) {
    for (let i = 0; i < (scene.paths || []).length; i++) {
      const p = scene.paths[i]
      if (!layerOk(scene,p.layer_id, ctx)) continue
      if (!hitFn(null, null, null, null, p.x1, p.y1, p.x2, p.y2)) continue
      out.push(mk('线', `path:${i}`, 'line', (p.x1 + p.x2) / 2, (p.y1 + p.y2) / 2, {
        层: p.layer_id,
      }, '', p.layer_id))
    }
  }
  return out
}

/** Deduplicate by key, preserve order. */
export function uniqueByKey(items) {
  const seen = new Set()
  const out = []
  for (const it of items || []) {
    if (!it?.key || seen.has(it.key)) continue
    seen.add(it.key)
    out.push(it)
  }
  return out
}
