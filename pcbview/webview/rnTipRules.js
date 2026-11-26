/**
 * Tip 绘制契约 — 对齐 PCB_V5 RasterNext（Architecture §14 / Cooper-Tooltip）：
 * - 字高屏幕像素 < ~10×DPR 不绘（跟手 Interact 另由 uSkipTips 整档关闭）
 * - 铜 tip：落在铜皮∩当前视口内；简化 5×5 栅格取点（无完整 CopperTipPlace 填充分析）
 * - 走线 tip：锚在线段中点；线段过短或字高不够则跳过
 */

/** 桌面 CpuCanvas：逻辑 10px × devicePixelRatio。 */
export const TIP_MIN_SCREEN_PX = 10

/**
 * @param {number} sizeMm 字高（文档 mm）
 * @param {number} scale  视口 px/mm（view.scale）
 * @param {number} [dpr]  devicePixelRatio
 * @returns {boolean} true = 可绘
 */
export function tipTallEnough(sizeMm, scale, dpr = 1) {
  const emPx = Number(sizeMm) * Number(scale) * Math.max(1, Number(dpr) || 1)
  return emPx >= TIP_MIN_SCREEN_PX
}

/**
 * 有效屏幕 ppm（px/mm），供 tip LOD / meshKey 分桶。
 * WorkerSnap 离屏：pixelW/bakeDoc；DirectZoom：view.scale×dpr。
 * @param {object} opts
 * @returns {number}
 */
export function tipScreenPpm(opts) {
  if (opts?.bakeDoc && opts.pixelW > 0) {
    const w = opts.bakeDoc.maxX - opts.bakeDoc.minX
    if (w > 1e-9) return opts.pixelW / w
  }
  const scale = Number(opts?.view?.scale) || 1
  const dpr = Number(opts?.dpr) || (typeof devicePixelRatio !== 'undefined' ? devicePixelRatio : 1)
  return scale * Math.max(1, dpr)
}

/**
 * tip 分桶写入 meshKey。
 * Loc 离屏：固定 t0/t1，勿按 ppm 分桶（否则每次缩放 Steady 重 earcut 全板铜皮，远慢于 V5 复用 Static VBO）。
 * DirectZoom：粗 ppm 分桶。
 * @param {object} opts
 * @returns {string}
 */
export function tipMeshLodKey(opts) {
  const tipBit = (opts?.skipTips || opts?.interacting) ? '0' : '1'
  // WorkerSnap / Loc：bakeDoc 存在时锁定 tip 档，最大化 VBO 复用
  if (opts?.bakeDoc && opts.bakeDoc.maxX > opts.bakeDoc.minX) {
    return `loc|t${tipBit}`
  }
  const ppm = tipScreenPpm(opts)
  const lod = String(Math.max(0, Math.round(Math.log2(Math.max(1, ppm)) * 4)))
  return `${lod}|t${tipBit}`
}

/**
 * bakeDoc 量化进 meshKey（视口铜皮裁剪区）。步长约文档框 1/4，平移细抖不重建。
 * @param {object} opts
 * @returns {string}
 */
export function bakeDocMeshKey(opts) {
  const d = opts?.bakeDoc
  if (!d || !(d.maxX > d.minX) || !(d.maxY > d.minY)) return ''
  const sx = Math.max(1, (d.maxX - d.minX) * 0.25)
  const sy = Math.max(1, (d.maxY - d.minY) * 0.25)
  const q = (v, s) => Math.round(v / s)
  return `d${q(d.minX, sx)}_${q(d.maxX, sx)}_${q(d.minY, sy)}_${q(d.maxY, sy)}`
}

/**
 * 估算 DirectZoom 三角量是否超预算 — 对齐 PCB_V5 maxDirectTris（默认 5 万）。
 * 超预算应走 WorkerSnap/blit，避免大板每帧直绘卡顿。
 * @param {object|null|undefined} scene
 * @param {number} [maxTris=50000]
 * @returns {boolean}
 */
export function sceneOverDirectBudget(scene, maxTris = 50000) {
  if (!scene) return false
  const traces = scene.traces?.length || 0
  const pads = scene.pads?.length || 0
  const vias = scene.vias?.length || 0
  const paths = scene.paths?.length || 0
  const texts = scene.texts?.length || 0
  let copperTris = 0
  for (const c of scene.coppers || []) {
    const n = c.points?.length || 0
    if (n >= 3) copperTris += n - 2
  }
  // stadium 走线/焊盘/过孔粗估；铜皮按 earcut 三角数
  const est = copperTris + traces * 14 + pads * 20 + vias * 28 + paths * 12 + texts * 4
  return est > maxTris
}

/**
 * tip 放置用的文档视口：Loc 离屏用 bakeDoc；DirectZoom 可选传入。
 * @param {object} opts
 * @returns {{ minX:number, maxX:number, minY:number, maxY:number }|null}
 */
export function tipViewDoc(opts) {
  const d = opts?.bakeDoc
  if (d && d.maxX > d.minX && d.maxY > d.minY) return d
  return opts?.tipViewDoc || null
}

/**
 * 铜 tip 锚点：在铜 AABB ∩ 视口（若有）内取可见中心；无视口则用 AABB 中心。
 * @param {{ min_x:number, max_x:number, min_y:number, max_y:number, points?: number[][] }} copper
 * @param {{ minX:number, maxX:number, minY:number, maxY:number }|null} [viewDoc]
 * @returns {{ x:number, y:number }|null}
 */
export function copperTipAnchor(copper, viewDoc = null) {
  if (!copper) return null
  let minX = copper.min_x
  let maxX = copper.max_x
  let minY = copper.min_y
  let maxY = copper.max_y
  if (viewDoc) {
    minX = Math.max(minX, viewDoc.minX)
    maxX = Math.min(maxX, viewDoc.maxX)
    minY = Math.max(minY, viewDoc.minY)
    maxY = Math.min(maxY, viewDoc.maxY)
    if (maxX - minX < 1e-6 || maxY - minY < 1e-6) return null
  }
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  // 有多边形时：5×5 栅格找落在 poly 内的点，优先靠近视口中心。
  const pts = copper.points
  if (pts?.length >= 3) {
    let best = null
    let bestD = Infinity
    for (let gy = 0; gy < 5; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        const x = minX + ((gx + 0.5) / 5) * (maxX - minX)
        const y = minY + ((gy + 0.5) / 5) * (maxY - minY)
        if (!pointInPoly(x, y, pts)) continue
        const d = (x - cx) * (x - cx) + (y - cy) * (y - cy)
        if (d < bestD) {
          bestD = d
          best = { x, y }
        }
      }
    }
    if (best) return best
    // 无交点：退回 AABB 中心（可能落在洞上，仍优于不画）
  }
  return { x: cx, y: cy }
}

/**
 * 走线 tip：线段与视口相交时用可见中点；无视口则用几何中点。
 * @returns {{ x:number, y:number, ang:number }|null}
 */
export function trackTipAnchor(t, viewDoc = null) {
  if (!t) return null
  const x1 = t.x1
  const y1 = t.y1
  const x2 = t.x2
  const y2 = t.y2
  const dx = x2 - x1
  const dy = y2 - y1
  const len = Math.hypot(dx, dy)
  if (len < 0.4) return null
  let ax = (x1 + x2) / 2
  let ay = (y1 + y2) / 2
  if (viewDoc) {
    // 粗判：两端都不在视口且 AABB 不相交 → 跳过
    const minX = Math.min(x1, x2)
    const maxX = Math.max(x1, x2)
    const minY = Math.min(y1, y2)
    const maxY = Math.max(y1, y2)
    if (maxX < viewDoc.minX || minX > viewDoc.maxX || maxY < viewDoc.minY || minY > viewDoc.maxY) {
      return null
    }
  }
  return { x: ax, y: ay, ang: Math.atan2(dy, dx) }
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
