/**
 * PCBView render backends:
 * - CPU Mode: RasterNext CpuCanvas — bake viewport(+margin) then affine blit.
 * - WebGL Mode: 对齐 PCB_V5 大板 blit — 默认 WorkerSnap（跟手拉伸离屏纹）；
 *   流式加载早期几何偏少，不可按「当时三角预算」锁死 DirectZoom（否则大板跟手每帧直绘卡死）。
 */
import { createGpuDirectPass } from './rnDirect.js'
import {
  createRnLocHost,
  locWorkerSupported,
  LOC_FOLLOW_REBAKE_RATIO,
} from './rnLocHost.js'
import { zLookup, layerInSchema, knownLayerIds } from './layerZ.js'
import {
  copperTipAnchor, trackTipAnchor, TIP_MIN_SCREEN_PX,
} from './rnTipRules.js'
import { canvasTextAlign, canvasTextBaseline, drawLabelVector, textVisibleByView } from './textAlign.js'

/** CPU bake：缩放相对漂移超过该比例才重烤（CPU 路径仍偏敏感） */
const ZOOM_REBAKE = 0.12
const IDLE_MARGIN = 0.12
const INTERACT_MARGIN = 0.40
const INTERACT_QUALITY = 0.45
const INTERACT_SIMPLIFY_PX = 16
const INTERACT_LINE_MIN_PX = 2
const INTERACT_LOD_MIN_PX = 4
const IDLE_LOD_MIN_PX = 0.5
const MAX_BAKE_DIM = 8192
const MAX_BAKE_BYTES = 256 * 1024 * 1024

/** 对齐 PCB_V5 Canvas::m_zoomRatePct 默认 130（每档约 1.3×） */
export const DEFAULT_ZOOM_RATE_PCT = 130
export const ZOOM_RATE_CHOICES_PCT = [110, 120, 130, 140, 150, 160, 170, 180, 200, 220, 250, 300]
export const ZOOM_RATE_STORAGE_KEY = 'pcbview-zoom-rate-pct'

/** @param {number} pct */
export function clampZoomRatePct(pct) {
  const n = Math.round(Number(pct) || DEFAULT_ZOOM_RATE_PCT)
  return Math.max(110, Math.min(300, n))
}

/** @returns {number} */
export function loadZoomRatePct() {
  try {
    const raw = localStorage.getItem(ZOOM_RATE_STORAGE_KEY)
    if (raw != null) return clampZoomRatePct(raw)
  } catch { /* ignore */ }
  return DEFAULT_ZOOM_RATE_PCT
}

/** @param {number} pct */
export function saveZoomRatePct(pct) {
  const v = clampZoomRatePct(pct)
  try { localStorage.setItem(ZOOM_RATE_STORAGE_KEY, String(v)) } catch { /* ignore */ }
  return v
}

const hexCache = new Map()
function hex(hexColor, a = 1) {
  const key = `${hexColor}|${a}`
  let v = hexCache.get(key)
  if (v) return v
  const h = String(hexColor || '#888888').replace('#', '')
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
  const r = parseInt(n.slice(0, 2), 16) || 0
  const g = parseInt(n.slice(2, 4), 16) || 0
  const b = parseInt(n.slice(4, 6), 16) || 0
  v = `rgba(${r},${g},${b},${a})`
  hexCache.set(key, v)
  return v
}

/**
 * 滚轮缩放因子 — 对齐 PCB_V5 Canvas::wheelEvent：
 * factor = (zoomRatePct/100) ** steps；默认 130% → 约 1.3×/档。
 * 鼠标档：angleDelta/120；触控板像素：pixelDelta/48。
 * @param {WheelEvent} e
 * @param {number} [height]
 * @param {number} [ratePct] 省略则读 localStorage / 默认 130
 */
export function wheelZoomFactor(e, height = 800, ratePct) {
  const base = Math.max(1.01, clampZoomRatePct(ratePct ?? loadZoomRatePct()) / 100)
  let dy = e.deltaY
  let steps
  if (e.deltaMode === 1) {
    // DOM_DELTA_LINE
    dy *= 16
    steps = -dy / 120
  } else if (e.deltaMode === 2) {
    dy *= height || 800
    steps = -dy / 120
  } else if (Math.abs(dy) < 40) {
    // DOM_DELTA_PIXEL 触控板：V5 pixelDelta/48
    steps = -dy / 48
  } else {
    // 鼠标滚轮常见 ±100~120 像素/档
    steps = -dy / 120
  }
  steps = Math.max(-4, Math.min(4, steps))
  return base ** steps
}

function hits(minX, minY, maxX, maxY, doc) {
  return maxX >= doc.minX && minX <= doc.maxX && maxY >= doc.minY && minY <= doc.maxY
}

/** World-space AABB for a straight or arc stroke. */
function strokeAABB(s) {
  const pad = (s.width || 0) * 0.5
  if (s.arc && s.r > 0) {
    return {
      minX: s.cx - s.r - pad,
      minY: s.cy - s.r - pad,
      maxX: s.cx + s.r + pad,
      maxY: s.cy + s.r + pad,
    }
  }
  return {
    minX: Math.min(s.x1, s.x2) - pad,
    minY: Math.min(s.y1, s.y2) - pad,
    maxX: Math.max(s.x1, s.x2) + pad,
    maxY: Math.max(s.y1, s.y2) + pad,
  }
}

/**
 * Stroke an arc in bake space (world Y-up → bake Y-down via worldToBake).
 * a0/a1 are already atan2 in bake pixels, so the visual sweep matches world:
 * world CW → screen CW → ctx.arc counterclockwise=false. Do NOT pass world CW
 * as the 5th arg (that double-flips after the Y bake).
 */
function strokeBakeArc(ctx, a, b, c, rPx, clockwiseWorld) {
  const a0 = Math.atan2(a[1] - c[1], a[0] - c[0])
  const a1 = Math.atan2(b[1] - c[1], b[0] - c[0])
  ctx.beginPath()
  ctx.arc(c[0], c[1], rPx, a0, a1, !clockwiseWorld)
  ctx.stroke()
}

function bboxOf(o) {
  if (o.min_x != null) return { minX: o.min_x, minY: o.min_y, maxX: o.max_x, maxY: o.max_y }
  const pts = o.points
  if (!pts?.length) return null
  let minX = pts[0][0]
  let minY = pts[0][1]
  let maxX = minX
  let maxY = minY
  for (let i = 1; i < pts.length; i++) {
    const x = pts[i][0]
    const y = pts[i][1]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  return { minX, minY, maxX, maxY }
}

function visKey(obj) {
  if (!obj) return ''
  let s = ''
  for (const k of Object.keys(obj)) {
    const v = obj[k]
    if (v === false || (v && v !== true && v !== 'solid')) s += `${k}:${v},`
  }
  return s
}

const hatchCache = new Map()

/** Stripe / cross hatch pattern (aligns with PCB_V5 ObjectFillPattern Stripe|Cross).
 *  style.pitch / style.width are screen pixels (not document mm). */
function hatchPattern(ctx, color, mode = 'hatch', style = {}) {
  const angle = Number(style.angle) || 0
  const pitch = Math.max(1, Number(style.pitch) || 5)
  const width = Math.max(1, Number(style.width) || 1)
  const key = `${color}|${mode}|${angle}|${pitch}|${width}`
  let p = hatchCache.get(key)
  if (p) return p
  const size = Math.max(8, Math.ceil(pitch * (angle % 90 === 0 ? 1 : 2)))
  const c = document.createElement('canvas')
  c.width = size
  c.height = size
  const g = c.getContext('2d')
  g.clearRect(0, 0, size, size)
  g.strokeStyle = color
  g.lineWidth = width
  g.lineCap = 'butt'
  const drawStripes = (angDeg) => {
    const rad = (angDeg * Math.PI) / 180
    g.save()
    g.translate(size / 2, size / 2)
    g.rotate(rad)
    const span = size * 2
    for (let y = -span; y <= span; y += pitch) {
      g.beginPath()
      g.moveTo(-span, y)
      g.lineTo(span, y)
      g.stroke()
    }
    g.restore()
  }
  drawStripes(angle)
  if (mode === 'hatch' || mode === 'grid') drawStripes(angle + 90)
  p = ctx.createPattern(c, 'repeat')
  hatchCache.set(key, p)
  return p
}

function fillStyleKey(obj) {
  if (!obj) return ''
  let s = ''
  for (const k of Object.keys(obj)) {
    const v = obj[k]
    if (!v || typeof v !== 'object') continue
    s += `${k}:${v.angle || 0},${v.pitch || 5},${v.width || 1};`
  }
  return s
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

function groupByLayer(arr, fallbackId = 0) {
  const m = new Map()
  if (!arr) return m
  for (let i = 0; i < arr.length; i++) {
    const o = arr[i]
    o.__si = i
    const id = o.layer_id == null ? fallbackId : o.layer_id
    let list = m.get(id)
    if (!list) {
      list = []
      m.set(id, list)
    }
    list.push(o)
  }
  return m
}

const SEL_HEX = '#3d8bfd'
function viewColorsOf(opts) {
  return opts?.viewColors || {}
}
function selHex(opts) {
  return viewColorsOf(opts).selected || SEL_HEX
}
function hiNetHex(opts) {
  return viewColorsOf(opts).highlight_net || '#ff3333'
}
function bgHex(opts) {
  return viewColorsOf(opts).background || '#050607'
}
function selKeysOf(opts) {
  return opts.selectedKeys instanceof Set ? opts.selectedKeys : null
}
function isSelKey(keys, key) {
  return !!(keys && key && keys.has(key))
}

/** LayerViewZIndexTable — see layerZ.js (buildNormal / buildMirror). */

function foldReadable(ang) {
  const half = Math.PI / 2
  if (ang > half) return ang - Math.PI
  if (ang < -half) return ang + Math.PI
  return ang
}

/**
 * Bake 路径不镜像几何，Present 再水平翻转（PCB_V5）。
 * tip 须在 bake 内预翻，blit 后才能正向可读（对齐 RasterNext tip det/正立校正）。
 */
function tipCounterMirror(opts) {
  if (opts?.tipCounterMirror != null) return !!opts.tipCounterMirror
  // CPU bake：viewMirror 只作用于 blit，此处需预补偿。
  return !!opts?.viewMirror
}

function drawTipLine(ctx, text, sx, sy, emPx, color, ang, counterMirror) {
  // 低于契约门限由 tipTallEnough 过滤；此处再兜底。
  if (!text || emPx < TIP_MIN_SCREEN_PX * 0.8) return false
  ctx.save()
  ctx.fillStyle = color
  ctx.font = `${Math.max(8, Math.round(emPx))}px "IBM Plex Sans", sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.translate(sx, sy)
  // 预水平翻转：抵消 blit 的 scale(-1,1)，避免 tip 成镜面字。
  if (counterMirror) ctx.scale(-1, 1)
  if (ang) ctx.rotate(ang)
  ctx.fillText(text, 0, 0)
  ctx.restore()
  return true
}

function drawTips(ctx, opts, scene, doc, ppm, hits, layerOn, worldToBake, hi) {
  const showPinNum = !!opts.showPinNum
  const showPinName = !!opts.showPinName
  const showNetPin = !!opts.showNetPin
  const showNetTrack = !!opts.showNetTrack
  const showNetVia = !!opts.showNetVia
  const showNetCu = !!opts.showNetCu
  if (!showPinNum && !showPinName && !showNetPin && !showNetTrack && !showNetVia && !showNetCu) return

  const layerOk = (lid) => layerInSchema(scene, lid) && layerOn(opts, lid)
  // ppm 已含 dpr 时与桌面「10×DPR」一致；bake 路径 ppm = scale*dpr。
  const minPx = TIP_MIN_SCREEN_PX
  const counter = tipCounterMirror(opts)

  const pinNumCol = '#d43030'
  const pinNameCol = '#ff8d1a'
  const netCol = 'rgba(255,255,255,0.82)'

  if ((showPinNum || showPinName || showNetPin) && scene.pads?.length) {
    const seen = new Set()
    for (const p of scene.pads) {
      if (!layerOk(p.layer_id)) continue
      if (!hits(p.x, p.y, p.x, p.y, doc)) continue
      const key = `${p.x.toFixed(4)},${p.y.toFixed(4)}`
      if (seen.has(key)) continue
      seen.add(key)
      const pinNum = String(p.pin_num || '').trim()
      const pinName = String(p.pin_name || '').trim()
      const net = String(p.net || '').trim()
      const rows = []
      if (showPinNum && pinNum) rows.push({ t: pinNum, c: hi(p.net) ? hiNetHex(opts) : pinNumCol })
      if (showPinName && pinName && pinName !== pinNum) rows.push({ t: pinName, c: pinNameCol })
      if (showNetPin && net) rows.push({ t: net, c: hi(p.net) ? hiNetHex(opts) : netCol })
      if (!rows.length) continue
      const avail = Math.min(p.w > 0 ? p.w : 0.4, p.h > 0 ? p.h : 0.4) * 0.85
      const n = rows.length
      const lineH = n <= 1 ? avail : avail / (1.05 * (n - 1) + 1)
      const [sx, sy] = worldToBake(p.x, p.y, doc, ppm)
      const emPx = lineH * ppm
      // 字高不足：整簇跳过（对齐桌面 LOD，不再强行画糊字）
      if (emPx < minPx) continue
      const step = lineH * ppm * 1.05
      const y0 = sy - ((n - 1) * step) / 2
      for (let i = 0; i < n; i++) {
        const wem = rows[i].t.length * 0.62
        const fit = Math.min(emPx, (avail * ppm) / Math.max(0.5, wem))
        if (fit < minPx) continue
        drawTipLine(ctx, rows[i].t, sx, y0 + i * step, fit, rows[i].c, 0, counter)
      }
    }
  }

  if (showNetTrack && scene.traces) {
    for (const t of scene.traces) {
      if (!t.net) continue
      if (!layerOk(t.layer_id)) continue
      const anchor = trackTipAnchor(t, doc)
      if (!anchor) continue
      const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1)
      const emMm = Math.min(t.width || 0.15, (len * 0.95) / Math.max(1, t.net.length * 0.62))
      const emPx = emMm * ppm
      if (emPx < minPx) continue
      const [sx, sy] = worldToBake(anchor.x, anchor.y, doc, ppm)
      // bake 角 = -foldReadable（Y-down）；Present 水平翻 + tip 预翻后文字朝向须再取反，
      // 才能贴合翻转后的走线方向且保持正向可读（对齐 PCB_V5 tip det 校正）。
      const ang = foldReadable(anchor.ang)
      drawTipLine(ctx, t.net, sx, sy, emPx, hi(t.net) ? hiNetHex(opts) : netCol, counter ? ang : -ang, counter)
    }
  }

  if (showNetVia && scene.vias) {
    for (const v of scene.vias) {
      if (!v.net) continue
      if (!hits(v.x, v.y, v.x, v.y, doc)) continue
      const avail = Math.max(0.15, (v.r || 0.2) * 1.4)
      const emPx = avail * ppm
      if (emPx < 10) continue
      const [sx, sy] = worldToBake(v.x, v.y, doc, ppm)
      drawTipLine(ctx, v.net, sx, sy, emPx, hi(v.net) ? hiNetHex(opts) : netCol, 0, counter)
    }
  }

  if (showNetCu && scene.coppers) {
    for (const c of scene.coppers) {
      if (c.hole || !c.net) continue
      if (!layerOk(c.layer_id)) continue
      // 简化 CopperTipPlace：锚在铜∩视口内一点，避免整格 AABB 撒字
      const anchor = copperTipAnchor(c, doc)
      if (!anchor) continue
      const w = (c.max_x ?? 0) - (c.min_x ?? 0)
      const h = (c.max_y ?? 0) - (c.min_y ?? 0)
      if (w < 0.4 || h < 0.4) continue
      const wem = Math.max(1, c.net.length * 0.62)
      const emMm = Math.min((w * 0.85) / wem, h * 0.85, 1.2)
      const emPx = emMm * ppm
      if (emPx < minPx) continue
      const [sx, sy] = worldToBake(anchor.x, anchor.y, doc, ppm)
      drawTipLine(ctx, c.net, sx, sy, emPx, hi(c.net) ? hiNetHex(opts) : netCol, 0, counter)
    }
  }
}

/** Code39: 9-bit wide/narrow pattern (1=wide) for 5 bars + 4 gaps. */
const CODE39_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%*'
const CODE39_PATS = [
  '000110100', '100100001', '001100001', '101100000', '000110001',
  '100110000', '001110000', '000100101', '100100100', '001100100',
  '100001001', '001001001', '101001000', '000011001', '100011000',
  '001011000', '000001101', '100001100', '001001100', '000011100',
  '100000011', '001000011', '101000010', '000010011', '100010010',
  '001010010', '000000111', '100000110', '001000110', '000010110',
  '110000001', '011000001', '111000000', '010010001', '110010000',
  '011010000', '010000101', '110000100', '011000100', '010101000',
  '010100010', '010001010', '000101010', '010010100',
]

function code39Mods(text, wideRatio = 2) {
  let body = String(text || '').trim().toUpperCase()
  if (!body) return []
  if (!body.startsWith('*')) body = `*${body}`
  if (!body.endsWith('*')) body = `${body}*`
  const wide = wideRatio >= 2.5 ? 3 : 2
  const mods = []
  for (let ci = 0; ci < body.length; ci++) {
    const idx = CODE39_CHARS.indexOf(body[ci])
    if (idx < 0) return []
    const pat = CODE39_PATS[idx]
    for (let i = 0; i < 9; i++) {
      const w = pat[i] === '1' ? wide : 1
      mods.push(i % 2 === 0 ? w : -w)
    }
    if (ci + 1 < body.length) mods.push(-1)
  }
  return mods
}

function mapBarcodePt(lx, ly, ox, oy, deg, mir) {
  let x = mir ? -lx : lx
  let y = ly
  const rad = (deg * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return [ox + x * c - y * s, oy + x * s + y * c]
}

function saneBarcodeMm(v, fallback = 0) {
  if (!(v > 0) || !Number.isFinite(v)) return fallback
  // Guard against leaked DBU values.
  if (v >= 10000) return v / 1e6
  return v
}

function paintBarcode(ctx, b, doc, ppm, color, worldToBake) {
  const minW = saneBarcodeMm(b.min_width, 0)
  // MiniPC / AD：min_width×模块数≈area_w 时用 2:1；否则与 PCB_V5 一样 3:1 再拉伸。
  let wideRatio = 3
  if (minW > 0) {
    const s2 = code39Mods(b.content, 2).reduce((a, m) => a + Math.abs(m), 0)
    const s3 = code39Mods(b.content, 3).reduce((a, m) => a + Math.abs(m), 0)
    const areaW0 = saneBarcodeMm(b.area_w, 0)
    if (s2 > 0 && s3 > 0 && areaW0 > 0) {
      wideRatio = Math.abs(s2 * minW - areaW0) <= Math.abs(s3 * minW - areaW0) ? 2 : 3
    } else {
      wideRatio = 2
    }
  }

  let mods = code39Mods(b.content, wideRatio)
  if (!mods.length) mods = [1, -1, 1]
  let unitSum = 0
  for (const m of mods) unitSum += Math.abs(m)
  if (unitSum <= 0) return

  const marginX = saneBarcodeMm(b.margin_x, 0)
  const marginY = saneBarcodeMm(b.margin_y, 0)
  // 宽度以数据库 area_w 为准（服务端已 toMM）；勿用 min_width×模块数拉长/截断。
  let areaW = saneBarcodeMm(b.area_w, 0)
  let barBandH = saneBarcodeMm(b.area_h, 0) || saneBarcodeMm(b.code_h, 0)
  if (!(barBandH > 0)) barBandH = saneBarcodeMm(b.text_h, 1) || 1
  if (!(areaW > 0) && minW > 0) {
    areaW = unitSum * minW
  }
  if (!(areaW > 0)) areaW = unitSum * 0.2

  const textHRaw = saneBarcodeMm(b.text_h, 0)
  // 可读字：有字高即显示（对齐 PCB_V5，避免 show_text 误清）。
  const showText = textHRaw > 0 && !!String(b.content || '').trim()
  const textH = showText ? textHRaw : 0
  const totalH = textH + barBandH
  const innerW = Math.max(0.01, areaW - 2 * marginX)
  const barY0 = textH
  const barY1 = Math.max(barY0 + 0.01, textH + barBandH - marginY)
  const ox = b.x
  const oy = b.y
  const deg = b.rot || 0
  const mir = !!b.mirrored
  const bg = '#050607'

  const toBake = (wx, wy) => worldToBake(wx, wy, doc, ppm)
  const ringPts = (lx0, ly0, lx1, ly1) => [
    mapBarcodePt(lx0, ly0, ox, oy, deg, mir),
    mapBarcodePt(lx1, ly0, ox, oy, deg, mir),
    mapBarcodePt(lx1, ly1, ox, oy, deg, mir),
    mapBarcodePt(lx0, ly1, ox, oy, deg, mir),
  ]
  const pathRing = (lx0, ly0, lx1, ly1) => {
    const pts = ringPts(lx0, ly0, lx1, ly1)
    pts.forEach((p, i) => {
      const [sx, sy] = toBake(p[0], p[1])
      if (i === 0) ctx.moveTo(sx, sy)
      else ctx.lineTo(sx, sy)
    })
    ctx.closePath()
  }
  const fillRing = (lx0, ly0, lx1, ly1, fill) => {
    ctx.beginPath()
    pathRing(lx0, ly0, lx1, ly1)
    ctx.fillStyle = fill
    ctx.fill()
  }
  const drawLabel = (fill) => {
    const [cx, cy] = mapBarcodePt(areaW * 0.5, textH * 0.5, ox, oy, deg, mir)
    const [sx, sy] = toBake(cx, cy)
    const fontPx = Math.max(1, textH * ppm * 0.9)
    ctx.save()
    ctx.translate(sx, sy)
    const rot = ((deg % 360) + 360) % 360
    if (rot) ctx.rotate((-rot * Math.PI) / 180)
    if (mir) ctx.scale(-1, 1)
    ctx.fillStyle = fill
    ctx.font = `${fontPx}px Arial, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(b.content, 0, 0)
    ctx.restore()
  }

  const barRects = []
  let cursor = marginX
  for (const m of mods) {
    const w = Math.max(0.01, (innerW * Math.abs(m) + unitSum * 0.5) / unitSum)
    if (m > 0) barRects.push([cursor, barY0, cursor + w, barY1])
    cursor += w
  }

  if (b.inverted) {
    // 阴文：字带丝印底板 + 条带 evenodd 镂空；文字用背景色挖空显示。
    if (showText) {
      fillRing(0, 0, areaW, textH, color)
      drawLabel(bg)
    }
    const outerY0 = showText ? textH : 0
    ctx.beginPath()
    pathRing(0, outerY0, areaW, totalH)
    for (const r of barRects) pathRing(r[0], r[1], r[2], r[3])
    ctx.fillStyle = color
    ctx.fill('evenodd')
  } else {
    for (const r of barRects) fillRing(r[0], r[1], r[2], r[3], color)
    if (showText) drawLabel(color)
  }
}

export function createRnView() {
  const bake = document.createElement('canvas')
  let dirty = true
  let sceneRef = null
  let bakedDoc = null
  let bakedPxPerMm = 0
  let bakedInteractive = false
  let bakedDpr = 0
  let lastKey = ''
  let index = null
  let glState = null
  let gpuDirect = null
  let bakeGen = 0
  let uploadedBakeGen = -1
  /**
   * WebGL 路径：默认 WorkerSnap（true）。
   * 流式场景早期 decide 会低估三角数；若锁成 DirectZoom，大板跟手每帧直绘必卡。
   * false = 强制前台 DirectZoom（仅调试）；Worker 不可用时仍回退 DirectZoom。
   */
  const USE_LOC_WORKER_SNAP = true
  /** @type {ReturnType<typeof createRnLocHost>|null} WorkerSnap 宿主；失败则永久 DirectZoom */
  let locHost = null
  let locDisabled = !USE_LOC_WORKER_SNAP || !locWorkerSupported()
  let locPathDecided = false
  let locPathLogged = false
  /** 一旦在显示 canvas 上取过 2d，就不可再对该 canvas getContext('webgl2') */
  let locUsed2d = false
  /** 主线程在 Loc ready 时触发的重绘钩子（由 draw opts.onLocReady 注入） */
  let locReadyHook = null
  // 跟手期间限制 request 频率，避免每 RAF 都 abort+重建离屏。

  /** 锁定 WebGL 路径（canvas 不能 WebGL↔2d 来回切）。 */
  function decideWebGLPath(scene) {
    if (locPathDecided) return
    locPathDecided = true
    void scene
    if (!USE_LOC_WORKER_SNAP || !locWorkerSupported()) {
      locDisabled = true
      return
    }
    locDisabled = false
  }

  function invalidate() {
    dirty = true
    gpuDirect?.invalidate()
    locHost?.invalidate()
  }

  function invalidateStyles() {
    gpuDirect?.invalidateStyles?.()
    locHost?.invalidate()
    dirty = true
  }

  // NDJSON streaming mutates the same scene object (replacing arrays in place).
  // Cache the layer index by array identity, not scene identity.
  function geomKey(scene) {
    return [
      scene?.layers?.length || 0,
      scene?.coppers?.length || 0,
      scene?.pads?.length || 0,
      scene?.traces?.length || 0,
      scene?.paths?.length || 0,
      scene?.outlines?.length || 0,
      scene?.vias?.length || 0,
      scene?.texts?.length || 0,
      scene?.barcodes?.length || 0,
      scene?.components?.length || 0,
    ].join('|')
  }

  function ensureIndex(scene, mirrored) {
    const mir = !!mirrored
    if (index && index.scene === scene &&
        index.mirrored === mir &&
        index.coppers === scene.coppers &&
        index.pads === scene.pads &&
        index.traces === scene.traces &&
        index.paths === scene.paths &&
        index.outlines === scene.outlines &&
        index.layers === scene.layers) return
    const color = new Map()
    for (const l of scene.layers || []) color.set(l.id, l.color || '#c83434')
    const coppersBy = groupByLayer(scene.coppers)
    const padsBy = groupByLayer(scene.pads)
    const tracesBy = groupByLayer(scene.traces)
    const pathsBy = groupByLayer(scene.paths)
    const outlinesBy = groupByLayer(scene.outlines, 3000)
    const layerIds = new Set()
    const known = knownLayerIds(scene)
    for (const l of scene.layers || []) layerIds.add(l.id)
    for (const m of [coppersBy, padsBy, tracesBy, pathsBy, outlinesBy]) {
      for (const k of m.keys()) {
        if (known.has(k)) layerIds.add(k)
      }
    }
    const zOf = zLookup(scene, mir)
    index = {
      scene,
      mirrored: mir,
      layers: scene.layers,
      coppers: scene.coppers,
      pads: scene.pads,
      traces: scene.traces,
      paths: scene.paths,
      outlines: scene.outlines,
      color,
      coppersBy,
      padsBy,
      tracesBy,
      pathsBy,
      outlinesBy,
      order: [...layerIds].sort((a, b) => zOf(a) - zOf(b) || a - b),
    }
  }

  function layerColor(opts, id) {
    const override = opts.layerColor?.[id]
    if (override) return override
    return index?.color.get(id) || '#c83434'
  }

  function layerOn(opts, id) {
    if (id == null) return false
    if (!layerInSchema(index?.scene || opts.scene, id)) return false
    if (!opts.layerOn) return true
    const v = opts.layerOn[id]
    return v === undefined ? true : !!v
  }

  function fillMode(opts, id) {
    return opts.layerFill?.[id] || 'solid'
  }

  function fillOpts(opts, id) {
    return opts.layerFillStyle?.[id] || { angle: 0, pitch: 5, width: 1 }
  }

  function paintCopperFill(ctx, col, a, mode, style, interacting) {
    if (mode === 'outline') {
      ctx.strokeStyle = hex(col, Math.max(0.55, a))
      ctx.lineWidth = Math.max(0.8, style.width || 1)
      ctx.stroke()
      return
    }
    if ((mode === 'line' || mode === 'hatch' || mode === 'grid') && !interacting) {
      ctx.save()
      ctx.globalAlpha = a
      ctx.fillStyle = hatchPattern(ctx, col, mode === 'line' ? 'line' : 'hatch', style) || hex(col, a)
      ctx.fill()
      ctx.restore()
      return
    }
    ctx.fillStyle = hex(col, a)
    ctx.fill()
  }

  function worldToBake(x, y, doc, ppm) {
    return [(x - doc.minX) * ppm, (doc.maxY - y) * ppm]
  }

  function currentDocRect(scene, view, w, h, mirror) {
    // PCB_V5 SceneViewControl::viewportDocumentRect — sample 4 corners.
    const b = scene.bounds
    const toDoc = (sx, sy) => {
      const sxEff = mirror ? w - sx : sx
      return [
        b.min_x + (sxEff - view.ox) / view.scale,
        b.max_y - (sy - view.oy) / view.scale,
      ]
    }
    const pts = [toDoc(0, 0), toDoc(w, 0), toDoc(w, h), toDoc(0, h)]
    let minX = pts[0][0]
    let maxX = pts[0][0]
    let minY = pts[0][1]
    let maxY = pts[0][1]
    for (let i = 1; i < 4; i++) {
      minX = Math.min(minX, pts[i][0])
      maxX = Math.max(maxX, pts[i][0])
      minY = Math.min(minY, pts[i][1])
      maxY = Math.max(maxY, pts[i][1])
    }
    return { minX, maxX, minY, maxY }
  }

  // Canvas2D copper: always evenodd (outer + holes). No triangulation mesh path.

  function pathPoly(ctx, pts, doc, ppm, minStepPx = 0) {
    if (!pts?.length) return
    const minD2 = minStepPx > 0 ? (minStepPx / ppm) ** 2 : 0
    let lx = pts[0][0]
    let ly = pts[0][1]
    const p0 = worldToBake(lx, ly, doc, ppm)
    ctx.moveTo(p0[0], p0[1])
    const last = pts.length - 1
    for (let i = 1; i <= last; i++) {
      const x = pts[i][0]
      const y = pts[i][1]
      if (minD2 && i !== last) {
        const dx = x - lx
        const dy = y - ly
        if (dx * dx + dy * dy < minD2) continue
      }
      lx = x
      ly = y
      const p = worldToBake(x, y, doc, ppm)
      ctx.lineTo(p[0], p[1])
    }
  }

  function rasterize(opts, doc, ppm, interacting) {
    const { scene } = opts
    ensureIndex(scene, opts.viewMirror)
    const w = Math.max(1, Math.ceil((doc.maxX - doc.minX) * ppm))
    const h = Math.max(1, Math.ceil((doc.maxY - doc.minY) * ppm))
    const ctx = bake.getContext('2d', { alpha: false })
    if (bake.width !== w || bake.height !== h) {
      bake.width = w
      bake.height = h
      hatchCache.clear()
    }
    ctx.fillStyle = bgHex(opts)
    ctx.fillRect(0, 0, w, h)
    if (opts.gray) ctx.filter = 'grayscale(1)'

    const lodMin = interacting ? INTERACT_LOD_MIN_PX : IDLE_LOD_MIN_PX
    const lineMin = interacting ? INTERACT_LINE_MIN_PX : 0
    const simplify = interacting ? INTERACT_SIMPLIFY_PX : 0
    const skipText = interacting
    const skipSilk = interacting || ppm < 1.25
    const polyStep = interacting ? 1.6 : 0.75
    const strokeCap = interacting ? 'square' : 'round'

    const screenSpan = (bb) => Math.max((bb.maxX - bb.minX) * ppm, (bb.maxY - bb.minY) * ppm)
    const hi = (net) => opts.highlightNet && net && net === opts.highlightNet
    const selKeys = selKeysOf(opts)
    // 有高亮网或选中键时才启用变暗，避免空选把整板压灰。
    const dim = !!(opts.dim && (opts.highlightNet || (selKeys && selKeys.size > 0)))
    const alpha = (net, base, key) => {
      if (hi(net) || isSelKey(selKeys, key)) return 1
      if (dim) return base * 0.18
      return base
    }
    const paintCol = (net, lid, key) => {
      if (isSelKey(selKeys, key)) return selHex(opts)
      if (hi(net)) return hiNetHex(opts)
      return layerColor(opts, lid)
    }

    const { coppersBy, padsBy, tracesBy, pathsBy, outlinesBy, order } = index

    for (const lid of order) {
      if (!layerOn(opts, lid)) continue

      const boardOutlines = (outlinesBy.get(lid) || []).filter((o) => o.kind !== 'package' && o.points?.length)
      if (opts.showBoard && boardOutlines.length) {
        // area 填充（kicad_filled_*）；board/keepin 描边。
        const areas = boardOutlines.filter((o) => o.kind === 'area')
        const strokes = boardOutlines.filter((o) => o.kind !== 'area')
        if (areas.length) {
          ctx.beginPath()
          for (const o of areas) {
            const bb = bboxOf(o)
            if (bb && !hits(bb.minX, bb.minY, bb.maxX, bb.maxY, doc)) continue
            pathPoly(ctx, o.points, doc, ppm, polyStep)
            ctx.closePath()
          }
          ctx.fillStyle = hex(layerColor(opts, lid), 0.85)
          ctx.fill('nonzero')
        }
        if (strokes.length) {
          ctx.strokeStyle = '#9aa8b8'
          ctx.lineWidth = Math.max(1, 0.15 * ppm)
          ctx.beginPath()
          for (const o of strokes) {
            const bb = bboxOf(o)
            if (bb && !hits(bb.minX, bb.minY, bb.maxX, bb.maxY, doc)) continue
            pathPoly(ctx, o.points, doc, ppm, polyStep)
            ctx.closePath()
          }
          ctx.stroke()
        }
      }

      const coppers = coppersBy.get(lid) || []
      if (opts.showCopper && coppers.length) {
        // 同层多个 pour：hole 只能挖自己 region 的 outer，避免大铺铜避让孔打穿其它铜皮岛。
        const regionOrder = []
        const byRegion = new Map()
        for (const c of coppers) {
          if (!c.points?.length) continue
          const rid = c.region_id != null ? c.region_id : (c.hole ? `h:${c.min_x},${c.min_y}` : `f:${c.min_x},${c.min_y}`)
          let g = byRegion.get(rid)
          if (!g) {
            g = { fills: [], holes: [] }
            byRegion.set(rid, g)
            regionOrder.push(rid)
          }
          if (c.hole) g.holes.push(c)
          else g.fills.push(c)
        }
        for (const rid of regionOrder) {
          const g = byRegion.get(rid)
          const fills = []
          for (const c of g.fills) {
            const bb = bboxOf(c)
            if (bb && !hits(bb.minX, bb.minY, bb.maxX, bb.maxY, doc)) continue
            const span = bb ? screenSpan(bb) : 1e9
            if (span < lodMin) continue
            fills.push({ c, bb, span })
          }
          if (!fills.length) continue
          const c0 = fills[0].c
          const anySel = fills.some(({ c }) => isSelKey(selKeys, `copper:${c.__si}`))
          const col = anySel ? selHex(opts) : (hi(c0.net) ? hiNetHex(opts) : layerColor(opts, lid))
          const mode = fillMode(opts, lid)
          const style = fillOpts(opts, lid)
          const a = alpha(c0.net, anySel ? 0.55 : 0.38, anySel ? `copper:${c0.__si}` : '')

          // 交互 / 流式加载：小特征 AABB；大铜皮 evenodd（跳过亚像素孔）。
          if (simplify) {
            for (const { bb, span } of fills) {
              if (!(span < simplify && bb)) continue
              const [x0, y0] = worldToBake(bb.minX, bb.maxY, doc, ppm)
              const [x1, y1] = worldToBake(bb.maxX, bb.minY, doc, ppm)
              ctx.fillStyle = hex(col, a)
              ctx.fillRect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0))
            }
            const large = fills.filter(({ span }) => span >= simplify)
            if (large.length) {
              ctx.beginPath()
              for (const { c } of large) {
                pathPoly(ctx, c.points, doc, ppm, polyStep)
                ctx.closePath()
              }
              for (const h of g.holes) {
                const hbb = bboxOf(h)
                if (hbb && !hits(hbb.minX, hbb.minY, hbb.maxX, hbb.maxY, doc)) continue
                if (hbb && screenSpan(hbb) < lodMin) continue
                pathPoly(ctx, h.points, doc, ppm, polyStep)
                ctx.closePath()
              }
              ctx.fillStyle = hex(col, a)
              ctx.fill('evenodd')
            }
            continue
          }

          if (mode === 'outline') {
            for (const { c } of fills) {
              ctx.beginPath()
              pathPoly(ctx, c.points, doc, ppm, polyStep)
              ctx.closePath()
              paintCopperFill(ctx, col, a, 'outline', style, false)
            }
            continue
          }

          // evenodd：同 region 的 hole 镂空。不用 mesh_verts（Canvas 三角路径更卡）。
          ctx.beginPath()
          for (const { c } of fills) {
            pathPoly(ctx, c.points, doc, ppm, polyStep)
            ctx.closePath()
          }
          for (const c of g.holes) {
            const bb = bboxOf(c)
            if (bb && !hits(bb.minX, bb.minY, bb.maxX, bb.maxY, doc)) continue
            if (bb && screenSpan(bb) < lodMin) continue
            pathPoly(ctx, c.points, doc, ppm, polyStep)
            ctx.closePath()
          }
          if (mode === 'line' || mode === 'hatch' || mode === 'grid') {
            ctx.save()
            ctx.globalAlpha = a
            ctx.fillStyle = hatchPattern(ctx, col, mode === 'line' ? 'line' : 'hatch', style) || hex(col, a)
            ctx.fill('evenodd')
            ctx.restore()
          } else {
            ctx.fillStyle = hex(col, a)
            ctx.fill('evenodd')
          }
        }
      }

      const pads = padsBy.get(lid) || []
      if (opts.showPad !== false && pads.length) {
        for (const p of pads) {
          if (!hits(p.x, p.y, p.x, p.y, doc)) continue
          // 不用 Math.max(1,…) 抬高亚像素焊盘，避免放大后糊成一片。
          const w = Math.max(0.25, (p.w > 0 ? p.w : 0.5) * ppm)
          const h = Math.max(0.25, (p.h > 0 ? p.h : p.w > 0 ? p.w : 0.5) * ppm)
          const pSel = isSelKey(selKeys, `pad:${p.__si}`)
          if (Math.max(w, h) < lodMin && !hi(p.net) && !pSel) continue
          const [sx, sy] = worldToBake(p.x, p.y, doc, ppm)
          ctx.save()
          ctx.translate(sx, sy)
          ctx.rotate(-(p.rot || 0) * Math.PI / 180)
          ctx.fillStyle = hex(paintCol(p.net, lid, `pad:${p.__si}`), alpha(p.net, 1, `pad:${p.__si}`))
          const sh = String(p.shape || '').toLowerCase()
          // oval/oblong/obround = 圆头矩形（两端半圆 + 中间矩形），不是椭圆。
          // 半圆半径 = 短边/2；中间矩形 = (长边-短边)×短边。
          if (sh === 'oval' || sh === 'oblong' || sh === 'obround') {
            roundRect(ctx, -w / 2, -h / 2, w, h, Math.min(w, h) / 2)
            ctx.fill()
          } else if (sh === 'circle' || (sh !== 'rect' && sh !== 'roundrect' && sh !== 'rounded_rectangle' && Math.abs(w - h) < 0.5)) {
            ctx.beginPath()
            ctx.arc(0, 0, Math.min(w, h) / 2, 0, Math.PI * 2)
            ctx.fill()
          } else if (sh === 'roundrect' || sh === 'rounded_rectangle') {
            const r = Math.min(w, h) * 0.2
            roundRect(ctx, -w / 2, -h / 2, w, h, r)
            ctx.fill()
          } else {
            ctx.fillRect(-w / 2, -h / 2, w, h)
          }
          ctx.restore()
        }
      }

      const traces = tracesBy.get(lid) || []
      // WebGL mode draws tracks as kind=5 ribbons in a separate pass (skip Canvas stroke).
      if (opts.showTrace && traces.length && !opts.gpuTraces) {
        const buckets = new Map()
        ctx.lineCap = strokeCap
        ctx.lineJoin = strokeCap === 'round' ? 'round' : 'miter'
        for (const t of traces) {
          const bb = strokeAABB(t)
          if (!hits(bb.minX, bb.minY, bb.maxX, bb.maxY, doc)) continue
          const tKey = `trace:${t.__si}`
          const highlighted = hi(t.net) || isSelKey(selKeys, tKey)
          const lw = Math.max(1, (t.width || 0.15) * ppm)
          if (lw < lineMin && !highlighted) continue
          const col = paintCol(t.net, lid, tKey)
          const a = alpha(t.net, 1, tKey)
          if (t.arc && t.r > 0) {
            ctx.strokeStyle = hex(col, a)
            ctx.lineWidth = lw
            const p0 = worldToBake(t.x1, t.y1, doc, ppm)
            const p1 = worldToBake(t.x2, t.y2, doc, ppm)
            const c = worldToBake(t.cx, t.cy, doc, ppm)
            const r = Math.max(0.5, t.r * ppm)
            strokeBakeArc(ctx, p0, p1, c, r, !!t.cw)
            continue
          }
          const key = `${col}|${Math.round(lw * 2)}|${a}`
          let bkt = buckets.get(key)
          if (!bkt) {
            bkt = { col, lw, a, segs: [] }
            buckets.set(key, bkt)
          }
          const p0 = worldToBake(t.x1, t.y1, doc, ppm)
          const p1 = worldToBake(t.x2, t.y2, doc, ppm)
          bkt.segs.push(p0[0], p0[1], p1[0], p1[1])
        }
        for (const bkt of buckets.values()) {
          ctx.strokeStyle = hex(bkt.col, bkt.a)
          ctx.lineWidth = bkt.lw
          ctx.beginPath()
          const s = bkt.segs
          for (let i = 0; i < s.length; i += 4) {
            ctx.moveTo(s[i], s[i + 1])
            ctx.lineTo(s[i + 2], s[i + 3])
          }
          ctx.stroke()
        }
      }

      if (opts.showSilk && !skipSilk) {
        const paths = pathsBy.get(lid) || []
        if (paths.length) {
          ctx.lineCap = strokeCap
          ctx.lineJoin = strokeCap === 'round' ? 'round' : 'miter'
          const buckets = new Map()
          const silkCol = hex(layerColor(opts, lid), 0.95)
          for (const s of paths) {
            const bb = strokeAABB(s)
            if (!hits(bb.minX, bb.minY, bb.maxX, bb.maxY, doc)) continue
            const lw = Math.max(0.7, (s.width || 0.12) * ppm)
            if (lw < lineMin) continue
            const a = worldToBake(s.x1, s.y1, doc, ppm)
            const b = worldToBake(s.x2, s.y2, doc, ppm)
            if (s.arc && s.r > 0) {
              ctx.strokeStyle = silkCol
              ctx.lineWidth = lw
              const c = worldToBake(s.cx, s.cy, doc, ppm)
              const r = Math.max(0.5, s.r * ppm)
              strokeBakeArc(ctx, a, b, c, r, !!s.cw)
              continue
            }
            const key = Math.round(lw * 2)
            let bkt = buckets.get(key)
            if (!bkt) {
              bkt = { lw, segs: [] }
              buckets.set(key, bkt)
            }
            bkt.segs.push(a[0], a[1], b[0], b[1])
          }
          for (const bkt of buckets.values()) {
            ctx.strokeStyle = silkCol
            ctx.lineWidth = bkt.lw
            ctx.beginPath()
            const s = bkt.segs
            for (let i = 0; i < s.length; i += 4) {
              ctx.moveTo(s[i], s[i + 1])
              ctx.lineTo(s[i + 2], s[i + 3])
            }
            ctx.stroke()
          }
        }
        const pkgs = (outlinesBy.get(lid) || []).filter((o) => o.kind === 'package' && o.points?.length)
        if (pkgs.length) {
          ctx.lineWidth = Math.max(0.8, 0.08 * ppm)
          const pkgCol = hex(layerColor(opts, lid), 0.85)
          // 板中心：用于识别「未贴装、仍停在局部原点」的 package 杂框。
          const bcx = ((doc?.minX ?? 0) + (doc?.maxX ?? 0)) / 2
          const bcy = ((doc?.minY ?? 0) + (doc?.maxY ?? 0)) / 2
          for (const o of pkgs) {
            const bb = bboxOf(o)
            if (bb && !hits(bb.minX, bb.minY, bb.maxX, bb.maxY, doc)) continue
            if (bb && screenSpan(bb) < lodMin) continue
            if (simplify && bb && screenSpan(bb) < simplify) continue
            // Component Area/Assembly 导出常缺贴装变换：包络贴在 (0,0) 而板心远离 → 跳过。
            if (
              bb &&
              Math.abs(bb.minX) < 1e-6 &&
              Math.abs(bb.minY) < 1e-6 &&
              (Math.abs(bcx) > 2 || Math.abs(bcy) > 2)
            ) {
              continue
            }
            ctx.strokeStyle = pkgCol
            ctx.beginPath()
            pathPoly(ctx, o.points, doc, ppm, polyStep)
            ctx.closePath()
            ctx.stroke()
          }
        }
        // 丝印填充（area）：跟 showSilk，避免只挂在 showBoard 时被关掉。
        const silkAreas = (outlinesBy.get(lid) || []).filter((o) => o.kind === 'area' && o.points?.length >= 3)
        if (silkAreas.length) {
          ctx.beginPath()
          for (const o of silkAreas) {
            const bb = bboxOf(o)
            if (bb && !hits(bb.minX, bb.minY, bb.maxX, bb.maxY, doc)) continue
            pathPoly(ctx, o.points, doc, ppm, polyStep)
            ctx.closePath()
          }
          ctx.fillStyle = hex(layerColor(opts, lid), 0.92)
          ctx.fill('nonzero')
        }
      }
    }

    if (opts.showPad !== false && scene.pads?.length) {
      ctx.fillStyle = bgHex(opts)
      for (const p of scene.pads) {
        if (!p.drill) continue
        if (!hits(p.x, p.y, p.x, p.y, doc)) continue
        const r = Math.max(0.25, (p.drill / 2) * ppm)
        if (r < lodMin) continue
        const [sx, sy] = worldToBake(p.x, p.y, doc, ppm)
        ctx.beginPath()
        ctx.arc(sx, sy, r, 0, Math.PI * 2)
        ctx.fill()
      }
    }

    if (opts.showVia && scene.vias) {
      for (let i = 0; i < scene.vias.length; i++) {
        const v = scene.vias[i]
        if (!hits(v.x, v.y, v.x, v.y, doc)) continue
        const r = Math.max(0.25, (v.r > 0 ? v.r : 0.2) * ppm)
        const vSel = isSelKey(selKeys, `via:${i}`)
        if (r < lodMin && !hi(v.net) && !vSel) continue
        ctx.fillStyle = hex(vSel ? selHex(opts) : (hi(v.net) ? hiNetHex(opts) : '#f0f3f7'), alpha(v.net, 1, `via:${i}`))
        const [sx, sy] = worldToBake(v.x, v.y, doc, ppm)
        ctx.beginPath()
        ctx.arc(sx, sy, r, 0, Math.PI * 2)
        ctx.fill()
      }
    }

    if (opts.showComp && scene.components) {
      for (const c of scene.components) {
        const cSel = isSelKey(selKeys, `comp:${c.refdes}`) || opts.selectedLabel === c.refdes
        if (!cSel) continue
        if (!hits(c.x, c.y, c.x, c.y, doc)) continue
        const s = Math.max(2, 0.7 * ppm)
        const [sx, sy] = worldToBake(c.x, c.y, doc, ppm)
        ctx.fillStyle = selHex(opts)
        ctx.fillRect(sx - s, sy - s * 0.55, s * 2, s * 1.1)
      }
    }

    if (!skipText && (opts.showText || opts.showRefDes) && scene.texts) {
      for (let ti = 0; ti < scene.texts.length; ti++) {
        const t = scene.texts[ti]
        if (t.renderCache || !textVisibleByView(t, opts)) continue
        if (!layerOn(opts, t.layer_id)) continue
        if (!hits(...(t.vector?.bounds || [t.x, t.y, t.x, t.y]), doc)) continue
        const sizeMm = t.size > 0 ? t.size : 1.2
        const fontPx = sizeMm * ppm
        if (fontPx < lodMin) continue
        const color = isSelKey(selKeys, `text:${ti}`) ? selHex(opts) : (layerColor(opts, t.layer_id) || '#cfd8e3')
        if (t.vector) {
          drawLabelVector(ctx, t.vector, doc.minX, doc.maxY, ppm, color)
          continue
        }
        const [sx, sy] = worldToBake(t.x, t.y, doc, ppm)
        ctx.save()
        ctx.translate(sx, sy)
        // Board CCW (Y-up) → canvas CW (Y-down).
        const rot = ((t.rot || 0) % 360 + 360) % 360
        if (rot) ctx.rotate((-rot * Math.PI) / 180)
        if (t.mirrored) ctx.scale(-1, 1)
        ctx.textAlign = canvasTextAlign(t.align)
        ctx.textBaseline = canvasTextBaseline(t.baseline)
        ctx.fillStyle = color
        ctx.font = `${Math.max(1, fontPx)}px Arial, "IBM Plex Sans", sans-serif`
        ctx.fillText(t.text || '', 0, 0)
        ctx.restore()
      }
    }

    if (!skipText && (opts.showSilk || opts.showText) && scene.barcodes?.length) {
      for (const b of scene.barcodes) {
        if (!layerOn(opts, b.layer_id)) continue
        const aw = b.area_w || 0
        const ah = Math.max(b.area_h || 0, b.code_h || 0, 1)
        if (aw * ppm < lodMin && ah * ppm < lodMin) continue
        // Loose cull using axis-aligned extent of rotated box.
        const pad = Math.max(aw, ah)
        if (!hits(b.x - pad, b.y - pad, b.x + pad, b.y + pad, doc)) continue
        paintBarcode(ctx, b, doc, ppm, layerColor(opts, b.layer_id) || '#ecf0f1', worldToBake)
      }
    }

    if (!skipText) {
      drawTips(ctx, opts, scene, doc, ppm, hits, layerOn, worldToBake, hi)
    }

    ctx.filter = 'none'
  }

  function ensureBake(opts, cssW, cssH) {
    const { scene, view, interacting } = opts
    const cur = currentDocRect(scene, view, cssW, cssH, !!opts.viewMirror)
    const pxPerMm = view.scale
    const key = [
      opts.showCopper, opts.showTrace, opts.showVia, opts.showSilk, opts.showBoard, opts.showComp, opts.showText, opts.showRefDes, opts.showPad,
      opts.showPinNum, opts.showPinName, opts.showNetPin, opts.showNetTrack, opts.showNetVia, opts.showNetCu,
      opts.gray, opts.dim, opts.highlightNet || '', opts.selectedLabel || '',
      opts.selectedKeys instanceof Set ? [...opts.selectedKeys].join(',') : '',
      opts.renderBackend || 'webgl',
      opts.gpuTraces ? 1 : 0,
      // tip 预补偿随翻转变化，须重 bake（几何 blit 仍可复用思路，tip 不行）
      !!opts.viewMirror ? 1 : 0,
      geomKey(scene),
    ].join('|')
    if (sceneRef !== scene || key !== lastKey) {
      dirty = true
      sceneRef = scene
      lastKey = key
    }

    // Gesture frames: affine-blit the last bake. MiniPC-scale Canvas rebake on every
    // wheel tick is what made zoom hitch. Idle / layer change still rasterizes.
    if (opts.interacting && bakedDoc && !dirty) return

    let need = dirty || !bakedDoc
    if (!need && bakedInteractive && !interacting) need = true
    if (!need && bakedPxPerMm > 0 && Math.abs(pxPerMm - bakedPxPerMm) / bakedPxPerMm > ZOOM_REBAKE) need = true
    if (!need && bakedDoc && (cur.minX < bakedDoc.minX || cur.maxX > bakedDoc.maxX || cur.minY < bakedDoc.minY || cur.maxY > bakedDoc.maxY)) {
      need = true
    }
    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1
    if (!need && bakedDpr > 0 && Math.abs(dpr - bakedDpr) > 0.01) need = true
    if (!need) return

    const margin = interacting ? INTERACT_MARGIN : IDLE_MARGIN
    const dw = cur.maxX - cur.minX
    const dh = cur.maxY - cur.minY
    const doc = {
      minX: cur.minX - dw * margin,
      maxX: cur.maxX + dw * margin,
      minY: cur.minY - dh * margin,
      maxY: cur.maxY + dh * margin,
    }
    const quality = interacting ? INTERACT_QUALITY : 1
    let ppm = pxPerMm * quality * dpr
    let bw = Math.ceil((doc.maxX - doc.minX) * ppm)
    let bh = Math.ceil((doc.maxY - doc.minY) * ppm)
    if (bw > MAX_BAKE_DIM || bh > MAX_BAKE_DIM) {
      ppm *= MAX_BAKE_DIM / Math.max(bw, bh)
      bw = Math.ceil((doc.maxX - doc.minX) * ppm)
      bh = Math.ceil((doc.maxY - doc.minY) * ppm)
    }
    const bytes = bw * bh * 4
    if (bytes > MAX_BAKE_BYTES && bw > 0 && bh > 0) {
      ppm *= Math.sqrt(MAX_BAKE_BYTES / bytes)
    }
    rasterize(opts, doc, ppm, interacting)
    bakedDoc = doc
    bakedPxPerMm = pxPerMm
    bakedInteractive = interacting
    bakedDpr = dpr
    dirty = false
    bakeGen++
  }

  function ensureGl(canvas) {
    if (glState && glState.canvas === canvas && glState.gl && !glState.gl.isContextLost()) {
      return glState
    }
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: false })
    if (!gl) {
      glState = null
      gpuDirect = null
      return null
    }
    gl.getExtension('EXT_color_buffer_float')
    try {
      gpuDirect = createGpuDirectPass(gl)
    } catch (e) {
      console.warn('[rnView] WebGL DirectZoom init failed', e)
      gpuDirect = null
    }
    if (!gpuDirect) {
      glState = null
      return null
    }
    glState = { canvas, gl }
    return glState
  }

  /**
   * 主线程 DirectZoom 回退（无 Worker / Worker 失败）：
   * VBO once; zoom only updates uMat. uSkipTips drops kind=1 lineCap and kind=3 tips.
   */
  function drawWebGLDirect(opts, canvas, cssW, cssH) {
    if (!ensureGl(canvas) || !gpuDirect) return false
    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1
    opts.dpr = dpr
    opts.lodMinPx = opts.interacting ? INTERACT_LOD_MIN_PX : IDLE_LOD_MIN_PX
    opts.skipTips = !!opts.interacting
    gpuDirect.sync(opts)
    gpuDirect.draw(opts, cssW, cssH)
    return true
  }

  function styleKeyOf(opts, scene) {
    // 不含 geom：几何变更走 setScene；此处只驱动 class/可见性/选中等样式纹。
    void scene
    return [
      opts.showCopper, opts.showTrace, opts.showVia, opts.showSilk, opts.showBoard, opts.showComp, opts.showText, opts.showRefDes, opts.showPad,
      opts.showPinNum, opts.showPinName, opts.showNetPin, opts.showNetTrack, opts.showNetVia, opts.showNetCu,
      opts.gray, opts.dim, opts.highlightNet || '', opts.selectedLabel || '',
      opts.selectedKeys instanceof Set ? [...opts.selectedKeys].join(',') : '',
      opts.viewColors?.selected, opts.viewColors?.highlight_net, opts.viewColors?.background,
      // 层可见/颜色/填充：签名用 JSON，避免每层手写
      JSON.stringify(opts.layerOn || {}),
      JSON.stringify(opts.layerColor || {}),
      JSON.stringify(opts.layerFill || {}),
      JSON.stringify(opts.layerFillStyle || {}),
      // tip 预补偿随翻转变化
      !!opts.viewMirror ? 1 : 0,
    ].join('|')
  }

  function ensureLocHost() {
    if (locDisabled) return null
    if (locHost) {
      if (locHost.failed) {
        locDisabled = true
        locHost.dispose()
        locHost = null
        return null
      }
      return locHost
    }
    locHost = createRnLocHost({
      onReady: () => { locReadyHook?.() },
      onError: (msg) => {
        console.warn('[rnView] WorkerSnap error → DirectZoom', msg)
        locDisabled = true
      },
    })
    locHost.ensureWorker()
    if (locHost.failed) {
      locDisabled = true
      locHost.dispose()
      locHost = null
      return null
    }
    return locHost
  }

  /**
   * WorkerSnap Present：对齐 V5 ensureLocPresentRefresh。
   * 跟手优先拉伸旧纹；仅缺纹/盖不住/密度<50% 才投 Interact。
   * 停手再升 Steady。显示 canvas 只用 2d。
   */
  function drawWebGLWorkerSnap(opts, canvas, cssW, cssH) {
    const host = ensureLocHost()
    if (!host) return false
    if (typeof opts.onLocReady === 'function') locReadyHook = opts.onLocReady

    const { scene, view, interacting } = opts
    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1
    const cur = currentDocRect(scene, view, cssW, cssH, !!opts.viewMirror)
    const gk = geomKey(scene)
    const sk = styleKeyOf(opts, scene)
    host.setScene(scene, gk)
    host.setOpts(opts, sk)

    const present = host.takePresent()
    const screenPpm = view.scale * dpr
    // 对齐 V5 ensureLocPresentRefresh：
    // - 跟手优先拉伸已有 Present（Steady/Interact 均可），勿起手无条件降配重烤
    // - 仅缺纹 / 盖不住 / 拉伸>2× 才投 Interact
    // - 停手再升 Steady；在途不互踢（host.request 内）
    // !inited：写入 pendingQuality，避免流式结束早于 worker init 导致空白
    if (!present) {
      // 无纹：Interact 快出（无 tip）；有纹后跟手只拉伸，停手再 Steady
      host.request('Interact', cur, opts, dpr)
    } else if (interacting) {
      // 有 Steady/Interact 纹：优先 workerSnapStretch；仅过糊才降配重烤
      if (host.needFollowInteract(cur, screenPpm)) {
        host.request('Interact', cur, opts, dpr)
      }
    } else {
      const needSteady = !host.covers(cur) || present.quality !== 'Steady'
        || (present.pxPerMm > 0 && present.pxPerMm + 1e-4 < screenPpm * LOC_FOLLOW_REBAKE_RATIO)
      if (needSteady || !host.inited) {
        host.request('Steady', cur, opts, dpr)
      }
    }
    if (!locPathLogged && host.mode() === 'workersnap') {
      locPathLogged = true
      console.info('[rnView] WebGL Mode → WorkerSnap (LocOffscreen)')
    }

    if (canvas.width !== Math.floor(cssW * dpr) || canvas.height !== Math.floor(cssH * dpr)) {
      canvas.width = Math.floor(cssW * dpr)
      canvas.height = Math.floor(cssH * dpr)
    }
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return false
    locUsed2d = true

    const p = host.takePresent()
    if (p?.bitmap && p.doc) {
      const b = scene.bounds
      const map = (x, y) => [
        view.ox + (x - b.min_x) * view.scale,
        view.oy + (b.max_y - y) * view.scale,
      ]
      const a = map(p.doc.minX, p.doc.maxY)
      const c = map(p.doc.maxX, p.doc.minY)
      try {
        // 切回 2D 首帧依赖此 blit；禁止上游 closePresent / 清 width
        blitImage(ctx, p.bitmap, cssW, cssH, a, c[0] - a[0], c[1] - a[1], !!opts.viewMirror, opts, dpr)
        return true
      } catch (e) {
        // GPU 争用后 ImageBitmap 可能失效：作废并强制 Steady，避免一直空白
        console.warn('[rnView] present blit failed, rebake', e)
        host.invalidate()
        host.request('Steady', cur, opts, dpr, { force: true })
      }
    }

    // 无 Present：默认清背景等 worker。
    // 退出 3D 时 preserveLastFrame：保留进 3D 前画布像素，避免立刻变成纯色空板。
    if (!opts.preserveLastFrame) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.fillStyle = bgHex(opts)
      ctx.fillRect(0, 0, cssW, cssH)
    }
    return true
  }

  function blitImage(ctx, image, cssW, cssH, a, dx, dy, mirror, opts, dpr) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = bgHex(opts)
    ctx.fillRect(0, 0, cssW, cssH)
    const devW = Math.abs(dx) * dpr
    const devH = Math.abs(dy) * dpr
    const iw = image.width || bake.width
    const ih = image.height || bake.height
    ctx.imageSmoothingEnabled = Math.abs(devW - iw) > 1.5 || Math.abs(devH - ih) > 1.5
    // PCB_V5：水平镜像在 Present；勿用负 width drawImage。
    if (mirror) {
      ctx.translate(cssW, 0)
      ctx.scale(-1, 1)
    }
    ctx.drawImage(image, a[0], a[1], dx, dy)
  }

  function blitCpu(ctx, cssW, cssH, a, dx, dy, mirror, opts) {
    const dpr = window.devicePixelRatio || 1
    blitImage(ctx, bake, cssW, cssH, a, dx, dy, mirror, opts, dpr)
  }

  function draw(opts) {
    const { canvas, scene, view } = opts
    if (!canvas || !scene?.bounds) return false
    const cssW = canvas.clientWidth
    const cssH = canvas.clientHeight
    if (cssW < 1 || cssH < 1) return false
    const backend = opts.renderBackend === 'webgl' ? 'webgl' : 'cpu'
    const mirror = !!opts.viewMirror

    if (backend === 'webgl') {
      decideWebGLPath(scene)
      // 大板：WorkerSnap（跟手拉伸旧纹，对齐 V5 BlitInteractive）；小图：DirectZoom。
      if (!locDisabled) {
        if (drawWebGLWorkerSnap(opts, canvas, cssW, cssH)) {
          if (!locPathLogged) {
            locPathLogged = true
            console.info('[rnView] WebGL Mode → WorkerSnap (over DirectZoom budget)')
          }
          return true
        }
      }
      if (!locUsed2d && drawWebGLDirect(opts, canvas, cssW, cssH)) {
        if (!locPathLogged) {
          locPathLogged = true
          console.info('[rnView] WebGL Mode → DirectZoom (main thread)')
        }
        return true
      }
      // Soft-GL / no-GL / 2d 已占用 → CPU bake+blit.
    } else if (locHost) {
      // 切到 CPU 时释放 worker，避免占显存。
      locHost.dispose()
      locHost = null
      locReadyHook = null
    }

    ensureBake(opts, cssW, cssH)
    if (!bakedDoc) return true

    const b = scene.bounds
    // Map in unmirrored doc→screen; horizontal flip applied in blitCpu (PCB_V5).
    const map = (x, y) => [
      view.ox + (x - b.min_x) * view.scale,
      view.oy + (b.max_y - y) * view.scale,
    ]
    const a = map(bakedDoc.minX, bakedDoc.maxY)
    const c = map(bakedDoc.maxX, bakedDoc.minY)
    const dx = c[0] - a[0]
    const dy = c[1] - a[1]

    const dpr = window.devicePixelRatio || 1
    if (canvas.width !== Math.floor(cssW * dpr) || canvas.height !== Math.floor(cssH * dpr)) {
      canvas.width = Math.floor(cssW * dpr)
      canvas.height = Math.floor(cssH * dpr)
    }
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return false
    blitCpu(ctx, cssW, cssH, a, dx, dy, mirror, opts)
    return true
  }

  function dispose() {
    locReadyHook = null
    if (locHost) {
      locHost.dispose()
      locHost = null
    }
  }

  return {
    draw,
    invalidate,
    invalidateStyles,
    dispose,
    locMode: () => (locDisabled ? 'direct' : (locHost?.mode?.() || 'none')),
    /** 是否已有可 blit 的 Loc Present（退出 3D 判是否可关 preserveLastFrame） */
    locHasPresent: () => !!locHost?.takePresent()?.bitmap,
  }
}
