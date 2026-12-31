/**
 * WebGL DirectZoom / Loc 离屏共用 pass（对齐 PCB_V5 RasterNext Rest）。
 * - 主线程 DirectZoom：视口 css 尺寸 + view→NDC；缩放只改 uMat。
 * - Loc Worker 离屏：bakeDoc→NDC 画到 OffscreenCanvas，主线程 ImageBitmap blit（WorkerSnap）。
 * 可在 Dedicated Worker 中复用（勿依赖 window）。
 */
import { RN_VS, RN_FS } from './rnShader.js'
import { createGlyphAtlas } from './rnAtlas.js'
import {
  VertBuf,
  writeCircleVerts,
  writeArcVerts,
  writeLineVertsMm,
  writeTriangleVerts,
  arcSweep,
  stampTipLine,
} from './rnGeom.js'
import { pointInPoly, triangulateWithHoles } from './rnEarcut.js'
import { zLookup, layerInSchema } from './layerZ.js'
import { createRnClassStyle, writeObjLayerClass } from './rnClassStyle.js'
import {
  tipTallEnough, tipMeshLodKey, tipScreenPpm, tipViewDoc, bakeDocMeshKey,
  copperTipAnchor, trackTipAnchor,
} from './rnTipRules.js'
import { tipHAlign, tipBaselineCy, textVisibleByView } from './textAlign.js'

const OBJ_ROWS = 18
const OBJ_TEX_W = 256
const LOD_MIN_PX = 0.5

function compile(gl, type, src) {
  const sh = gl.createShader(type)
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    console.warn('[rnDirect] shader', gl.getShaderInfoLog(sh))
    gl.deleteShader(sh)
    return null
  }
  return sh
}

function parseRgb(hexColor, alpha = 1) {
  const h = String(hexColor || '#888888').replace('#', '')
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
  return [
    (parseInt(n.slice(0, 2), 16) || 0) / 255,
    (parseInt(n.slice(2, 4), 16) || 0) / 255,
    (parseInt(n.slice(4, 6), 16) || 0) / 255,
    alpha,
  ]
}

function geomKey(scene) {
  return [
    scene?.coppers?.length || 0,
    scene?.pads?.length || 0,
    scene?.traces?.length || 0,
    scene?.paths?.length || 0,
    scene?.outlines?.length || 0,
    scene?.vias?.length || 0,
    scene?.texts?.length || 0,
  ].join('|')
}

function layerColor(opts, scene, id) {
  if (opts.layerColor?.[id]) return opts.layerColor[id]
  const L = (scene.layers || []).find((x) => x.id === id)
  return L?.color || '#c83434'
}

function viewColorRgb(opts, key, fallbackHex) {
  const hex = opts.viewColors?.[key] || fallbackHex
  return parseRgb(hex)
}

function rgbOf(opts, scene, lid, net, dim, hi, selected = false) {
  const highlighted = selected || (hi && net && net === hi)
  let rgb = selected
    ? viewColorRgb(opts, 'selected', '#3d8bfd')
    : (highlighted ? viewColorRgb(opts, 'highlight_net', '#ff3333') : parseRgb(layerColor(opts, scene, lid)))
  if (dim && !highlighted) rgb = [rgb[0] * 0.18, rgb[1] * 0.18, rgb[2] * 0.18, rgb[3]]
  return rgb
}

function foldReadable(ang) {
  const half = Math.PI / 2
  if (ang > half) return ang - Math.PI
  if (ang < -half) return ang + Math.PI
  return ang
}

function padTipLineH(rowCount, avail) {
  if (!(avail > 0)) return 0
  if (rowCount <= 1) return avail
  return avail / (1.05 * (rowCount - 1) + 1)
}

function addStroke(buf, x1, y1, x2, y2, width, obj, lodExempt, caps) {
  writeLineVertsMm(buf, x1, y1, x2, y2, width, obj, lodExempt)
  if (!caps) return
  const half = Math.max(width * 0.5, 0.01)
  writeCircleVerts(buf, { cx: x1, cy: y1, rx: half, ry: half, obj, lodExempt, lineCap: true })
  writeCircleVerts(buf, { cx: x2, cy: y2, rx: half, ry: half, obj, lodExempt, lineCap: true })
}

function addArcStroke(buf, t, obj, lodExempt, caps) {
  const half = Math.max((t.width || 0.15) * 0.5, 0.01)
  const sw = arcSweep(t.x1, t.y1, t.x2, t.y2, t.cx, t.cy, !!t.cw)
  writeArcVerts(buf, {
    cx: t.cx, cy: t.cy, radius: t.r, halfW: half,
    startAng: sw.startAng, sweepAng: sw.sweepAng, obj, lodExempt,
  })
  if (!caps) return
  writeCircleVerts(buf, { cx: t.x1, cy: t.y1, rx: half, ry: half, obj, lodExempt, lineCap: true })
  writeCircleVerts(buf, { cx: t.x2, cy: t.y2, rx: half, ry: half, obj, lodExempt, lineCap: true })
}

function addPolyLines(buf, pts, width, obj, lodExempt, caps) {
  if (!pts?.length) return
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % pts.length]
    addStroke(buf, a[0], a[1], b[0], b[1], width, obj, lodExempt, caps)
  }
}

function addRectPad(buf, p, obj) {
  const w = p.w || 0.8
  const h = p.h || p.w || 0.8
  const rad = ((p.rot || 0) * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  const hx = w / 2
  const hy = h / 2
  const corner = (lx, ly) => [p.x + lx * c - ly * s, p.y + lx * s + ly * c]
  const q = [corner(-hx, -hy), corner(hx, -hy), corner(hx, hy), corner(-hx, hy)]
  writeTriangleVerts(buf, q[0][0], q[0][1], q[1][0], q[1][1], q[2][0], q[2][1], obj)
  writeTriangleVerts(buf, q[0][0], q[0][1], q[2][0], q[2][1], q[3][0], q[3][1], obj)
}

function meshKey(opts, scene) {
  return [
    geomKey(scene),
    opts.showCopper, opts.showTrace, opts.showVia, opts.showSilk, opts.showBoard,
    opts.showComp, opts.showText, opts.showRefDes, opts.showPad,
    opts.showPinNum, opts.showPinName, opts.showNetPin, opts.showNetTrack, opts.showNetVia, opts.showNetCu,
    // Interact 降配：跳铜/丝印，与 Steady 分槽缓存（对齐 V5 Interact 减顶点）
    !!opts.skipCopper, !!opts.skipSilk,
    opts.dim, opts.highlightNet || '',
    !!opts.viewMirror,
    // bake 不镜像、Present 再翻时 tip 预翻（与 viewMirror 矩阵路径互斥）
    !!opts.tipCounterMirror,
    tipMeshLodKey(opts),
    // Loc：视口裁剪区入 key；DirectZoom 为空
    bakeDocMeshKey(opts),
    opts.selectedKeys instanceof Set ? [...opts.selectedKeys].join(',') : '',
    opts.viewColors?.selected, opts.viewColors?.highlight_net, opts.viewColors?.background,
  ].join('|')
}

/** AABB 是否与 bakeDoc 相交；无 bakeDoc 则全板保留。 */
function hitsBakeDoc(minX, minY, maxX, maxY, doc) {
  if (!doc) return true
  return !(maxX < doc.minX || minX > doc.maxX || maxY < doc.minY || minY > doc.maxY)
}

// 每条圆头笔画只提交一个矩形，两个端帽由片元着色器计算。
// 和普通走线分开，避免最小线宽或交互时省略端帽改变字形。
const strokeCorners = [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]
export function writeLabelMesh(buf, vector, size, obj) {
  const a = vector.lines || []
  for (let i = 0; i < a.length; i += 5) {
    const cx = (a[i] + a[i + 2]) / 2
    const cy = (a[i + 1] + a[i + 3]) / 2
    const dx = a[i + 2] - cx
    const dy = a[i + 3] - cy
    for (const [u, v] of strokeCorners) {
      buf.writeVertex14(cx, cy, dx, dy, a[i + 4] / 2, size, u, v, 6, obj)
    }
  }
  for (const [outer, ...holes] of vector.faces || []) {
    const tris = triangulateWithHoles(outer, holes)
    for (let i = 0; i < tris.length; i += 6) {
      writeTriangleVerts(buf, tris[i], tris[i + 1], tris[i + 2], tris[i + 3], tris[i + 4], tris[i + 5], obj)
    }
  }
}

function buildMesh(scene, opts, atlas, classStyle) {
  const buf = new VertBuf()
  const objs = []
  const addObj = (rgba, tipRgba = null, layerClassId = 0) => {
    const id = objs.length
    objs.push({ rgba, tipRgba, layerClassId })
    return id
  }
  const hi = opts.highlightNet || ''
  const selKeys = opts.selectedKeys instanceof Set ? opts.selectedKeys : null
  // 与 CPU 路径一致：变暗需已有高亮网或选中对象。
  const dim = !!(opts.dim && (hi || (selKeys && selKeys.size > 0)))
  const isSel = (k) => !!(selKeys && k && selKeys.has(k))
  const colorObj = new Map()
  const layerObj = new Map()
  const tipLayerObj = new Map()
  const objForLayer = (layerId) => {
    if (layerId == null || !layerInSchema(scene, layerId)) return null
    const cid = classStyle.classIdForLayer(layerId)
    const key = `lc:${cid}`
    if (layerObj.has(key)) return layerObj.get(key)
    const id = addObj([1, 1, 1, 1], null, cid)
    layerObj.set(key, id)
    return id
  }
  const objForTipLayer = (layerId, tipRgba) => {
    if (layerId == null || !layerInSchema(scene, layerId)) return null
    const cid = classStyle.classIdForLayer(layerId)
    const key = `tl:${layerId}:${tipRgba.join(',')}`
    if (tipLayerObj.has(key)) return tipLayerObj.get(key)
    const id = addObj(tipRgba, tipRgba, cid)
    tipLayerObj.set(key, id)
    return id
  }
  // 选中图元绑到抬 z class，绘制压在同层未选中之上（hover 仍走 SVG，不抬 z）
  const selectBumpCid = classStyle.ensureSelectBumpClass?.() || 0
  const objFor = (rgba, tip = null, bumpSelect = false) => {
    const key = tip
      ? `t:${rgba.join(',')}|${tip.join(',')}|b:${bumpSelect ? 1 : 0}`
      : `${rgba.join(',')}|b:${bumpSelect ? 1 : 0}`
    if (colorObj.has(key)) return colorObj.get(key)
    const id = addObj(rgba, tip, bumpSelect ? selectBumpCid : 0)
    colorObj.set(key, id)
    return id
  }
  /** 选中色 + 抬 z */
  const objForSelected = (rgba) => objFor(rgba, null, true)

  // 镜像时层 z 序与桌面 buildMirror 一致
  const mirror = !!opts.viewMirror
  // tip 门限用屏幕 ppm（DirectZoom=scale×dpr；WorkerSnap=pixelW/bakeDocW），与 tipMeshLodKey 同源
  const tipPpm = tipScreenPpm(opts)
  // Cooper-Tooltip：铜/走线 tip 锚落在 bakeDoc∩几何内（无 bake 则全板）
  const viewDoc = tipViewDoc(opts)
  // Loc 烤图：只 earcut/写入视口内几何，避免全板剖分（V5 复用 Static；我们用裁剪逼近）
  const bakeDoc = opts.bakeDoc && opts.bakeDoc.maxX > opts.bakeDoc.minX ? opts.bakeDoc : null
  const skipCopper = !!opts.skipCopper
  const skipSilk = !!opts.skipSilk

  if (opts.showCopper && !skipCopper && scene.coppers) {
    const zOf = zLookup(scene, mirror)
    const byLayer = new Map()
    for (let ci = 0; ci < scene.coppers.length; ci++) {
      const c = scene.coppers[ci]
      c.__si = ci
      if (!c.points?.length) continue
      if (!layerInSchema(scene, c.layer_id)) continue
      if (!hitsBakeDoc(c.min_x, c.min_y, c.max_x, c.max_y, bakeDoc)) continue
      let byRegion = byLayer.get(c.layer_id)
      if (!byRegion) {
        byRegion = new Map()
        byLayer.set(c.layer_id, byRegion)
      }
      const rid = c.region_id != null ? c.region_id : (c.hole ? `h:${c.min_x},${c.min_y}` : `f:${c.min_x},${c.min_y}`)
      let g = byRegion.get(rid)
      if (!g) {
        g = { fills: [], holes: [] }
        byRegion.set(rid, g)
      }
      if (c.hole) g.holes.push(c)
      else g.fills.push(c)
    }
    const layerIds = [...byLayer.keys()]
      .filter((lid) => layerInSchema(scene, lid))
      .sort((a, b) => zOf(a) - zOf(b) || a - b)
    for (const lid of layerIds) {
      const byRegion = byLayer.get(lid)
      for (const [, g] of byRegion) {
        if (!g.fills.length) continue
        const c0 = g.fills[0]
        const anySel = g.fills.some((f) => isSel(`copper:${f.__si}`))
        const obj = anySel
          ? objForSelected(rgbOf(opts, scene, c0.layer_id, c0.net, dim, hi, true))
          : objForLayer(c0.layer_id)
        if (obj == null) continue
        for (const fill of g.fills) {
          const myHoles = []
          for (const h of g.holes) {
            const p0 = h.points[0]
            if (p0 && pointInPoly(p0[0], p0[1], fill.points)) myHoles.push(h.points)
          }
          const tris = triangulateWithHoles(fill.points, myHoles)
          if (tris.length) {
            for (let i = 0; i + 5 < tris.length; i += 6) {
              writeTriangleVerts(buf, tris[i], tris[i + 1], tris[i + 2], tris[i + 3], tris[i + 4], tris[i + 5], obj)
            }
          } else {
            // Fallback fan if earcut fails on degenerate ring.
            const pts = fill.points
            const x0 = pts[0][0]
            const y0 = pts[0][1]
            for (let i = 1; i + 1 < pts.length; i++) {
              writeTriangleVerts(buf, x0, y0, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], obj)
            }
          }
        }
      }
    }
  }

  if (opts.showPad !== false && scene.pads) {
    for (let i = 0; i < scene.pads.length; i++) {
      const p = scene.pads[i]
      if (!layerInSchema(scene, p.layer_id)) continue
      const pw = p.w > 0 ? p.w : 0.5
      const ph = p.h > 0 ? p.h : pw
      const hw = pw * 0.5
      const hh = ph * 0.5
      if (!hitsBakeDoc(p.x - hw, p.y - hh, p.x + hw, p.y + hh, bakeDoc)) continue
      const selected = isSel(`pad:${i}`)
      const obj = selected
        ? objForSelected(rgbOf(opts, scene, p.layer_id, p.net, dim, hi, true))
        : objForLayer(p.layer_id)
      if (obj == null) continue
      const w = pw
      const h = ph
      const sh = String(p.shape || '').toLowerCase()
      const round = sh === 'circle' || (sh !== 'rect' && sh !== 'roundrect' && sh !== 'rounded_rectangle' && Math.abs(w - h) < 0.5)
      if (round || sh === 'oval' || sh === 'oblong' || sh === 'obround') {
        writeCircleVerts(buf, {
          cx: p.x, cy: p.y, rx: w / 2, ry: h / 2, obj, lodExempt: true, lineCap: false,
        })
      } else {
        addRectPad(buf, p, obj)
      }
    }
    const drillObj = objFor([5 / 255, 6 / 255, 7 / 255, 1])
    for (const p of scene.pads) {
      if (!layerInSchema(scene, p.layer_id)) continue
      if (!p.drill) continue
      const r = p.drill / 2
      if (!hitsBakeDoc(p.x - r, p.y - r, p.x + r, p.y + r, bakeDoc)) continue
      writeCircleVerts(buf, {
        cx: p.x, cy: p.y, rx: r, ry: r, obj: drillObj, lodExempt: true, lineCap: false,
      })
    }
  }

  if (opts.showVia && scene.vias) {
    for (let i = 0; i < scene.vias.length; i++) {
      const v = scene.vias[i]
      const r = v.r || 0.2
      if (!hitsBakeDoc(v.x - r, v.y - r, v.x + r, v.y + r, bakeDoc)) continue
      const selected = isSel(`via:${i}`)
      const rgba = selected
        ? viewColorRgb(opts, 'selected', '#3d8bfd')
        : (hi && v.net === hi ? viewColorRgb(opts, 'highlight_net', '#ff3333') : parseRgb('#f0f3f7'))
      if (dim && !selected && !(hi && v.net === hi)) {
        rgba[0] *= 0.18; rgba[1] *= 0.18; rgba[2] *= 0.18
      }
      const obj = selected ? objForSelected(rgba) : objFor(rgba)
      writeCircleVerts(buf, { cx: v.x, cy: v.y, rx: r, ry: r, obj, lodExempt: true, lineCap: false })
    }
  }

  if (opts.showBoard && scene.outlines) {
    const obj = objFor(parseRgb('#9aa8b8'))
    for (const o of scene.outlines) {
      if (o.kind === 'package') continue
      if (!o.points?.length) continue
      if (o.layer_id != null && !layerInSchema(scene, o.layer_id)) continue
      const objL = o.layer_id != null ? objForLayer(o.layer_id) : obj
      if (objL == null) continue
      // area（含 kicad_filled_circle/poly）：对齐 V5 AreaFigure.isFilled，三角填充；板框/keepin 仍描边。
      if (o.kind === 'area') {
        const tris = triangulateWithHoles(o.points, [])
        if (tris.length) {
          for (let i = 0; i + 5 < tris.length; i += 6) {
            writeTriangleVerts(buf, tris[i], tris[i + 1], tris[i + 2], tris[i + 3], tris[i + 4], tris[i + 5], objL)
          }
        } else {
          const pts = o.points
          const x0 = pts[0][0]
          const y0 = pts[0][1]
          for (let i = 1; i + 1 < pts.length; i++) {
            writeTriangleVerts(buf, x0, y0, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], objL)
          }
        }
        continue
      }
      addPolyLines(buf, o.points, 0.15, objL, true, true)
    }
  }

  if (opts.showTrace && scene.traces) {
    for (let i = 0; i < scene.traces.length; i++) {
      const t = scene.traces[i]
      if (!layerInSchema(scene, t.layer_id)) continue
      const pad = (t.width || 0.15) * 0.5
      const minX = Math.min(t.x1, t.x2) - pad
      const maxX = Math.max(t.x1, t.x2) + pad
      const minY = Math.min(t.y1, t.y2) - pad
      const maxY = Math.max(t.y1, t.y2) + pad
      if (!hitsBakeDoc(minX, minY, maxX, maxY, bakeDoc)) continue
      const selected = isSel(`trace:${i}`)
      const obj = selected
        ? objForSelected(rgbOf(opts, scene, t.layer_id, t.net, dim, hi, true))
        : objForLayer(t.layer_id)
      if (obj == null) continue
      if (t.arc && t.r > 0) addArcStroke(buf, t, obj, true, true)
      else addStroke(buf, t.x1, t.y1, t.x2, t.y2, t.width || 0.15, obj, true, true)
    }
  }

  // Interact：跳过丝印线/封装框，减顶点（停手 Steady 再画）
  if (opts.showSilk && !skipSilk && scene.paths) {
    for (const s of scene.paths) {
      if (!layerInSchema(scene, s.layer_id)) continue
      const pad = (s.width || 0.12) * 0.5
      let minX = Math.min(s.x1, s.x2) - pad
      let maxX = Math.max(s.x1, s.x2) + pad
      let minY = Math.min(s.y1, s.y2) - pad
      let maxY = Math.max(s.y1, s.y2) + pad
      if (s.arc && s.r > 0) {
        minX = Math.min(minX, s.cx - s.r - pad)
        maxX = Math.max(maxX, s.cx + s.r + pad)
        minY = Math.min(minY, s.cy - s.r - pad)
        maxY = Math.max(maxY, s.cy + s.r + pad)
      }
      if (!hitsBakeDoc(minX, minY, maxX, maxY, bakeDoc)) continue
      const obj = objForLayer(s.layer_id)
      if (obj == null) continue
      if (s.arc && s.r > 0) addArcStroke(buf, s, obj, false, true)
      else addStroke(buf, s.x1, s.y1, s.x2, s.y2, s.width || 0.12, obj, false, true)
    }
  }
  if (opts.showSilk && !skipSilk && scene.outlines) {
    for (const o of scene.outlines) {
      if (!o.points?.length) continue
      if (o.kind !== 'package' && o.kind !== 'area') continue
      if (o.layer_id != null && !layerInSchema(scene, o.layer_id)) continue
      if (!hitsBakeDoc(o.min_x, o.min_y, o.max_x, o.max_y, bakeDoc)) continue
      const obj = o.layer_id != null ? objForLayer(o.layer_id) : objFor(parseRgb('#cfd8e3', 0.85))
      if (obj == null) continue
      // area：三角填充；package：描边。
      if (o.kind === 'area' && o.points.length >= 3) {
        const tris = triangulateWithHoles(o.points, [])
        if (tris.length) {
          for (let i = 0; i + 5 < tris.length; i += 6) {
            writeTriangleVerts(buf, tris[i], tris[i + 1], tris[i + 2], tris[i + 3], tris[i + 4], tris[i + 5], obj)
          }
        } else {
          addPolyLines(buf, o.points, 0.08, obj, false, false)
        }
        continue
      }
      addPolyLines(buf, o.points, 0.08, obj, false, false)
    }
  }

  if ((opts.showText || opts.showRefDes) && !skipSilk && scene.texts) {
    for (let ti = 0; ti < scene.texts.length; ti++) {
      const t = scene.texts[ti]
      if (t.renderCache || !textVisibleByView(t, opts)) continue
      if (!layerInSchema(scene, t.layer_id)) continue
      const sizeMm = t.size > 0 ? t.size : 1.2
      const bounds = t.vector?.bounds || [t.x - sizeMm, t.y - sizeMm, t.x + sizeMm * 8, t.y + sizeMm]
      if (!hitsBakeDoc(...bounds, bakeDoc)) continue
      // 板上丝印 (kind=3.4) 只用着色器 lodMinPx 剔除亚像素糊字；
      // 勿套 Tip 的 ~10px 门限，否则 fit 全板时丝印/位号会整批消失。
      const obj = isSel(`text:${ti}`)
        ? objForSelected(viewColorRgb(opts, 'selected', '#3d8bfd'))
        : objForLayer(t.layer_id)
      if (obj == null) continue
      if (t.vector) {
        writeLabelMesh(buf, t.vector, sizeMm, obj)
        continue
      }
      const ang = ((t.rot || 0) * Math.PI) / 180
      // 对齐 QSql：缺省 left/top，勿 center（锚点会偏半宽）
      const ha = tipHAlign(t.align)
      const cy = tipBaselineCy(t.y, sizeMm, t.baseline)
      stampTipLine(buf, atlas, t.text || '', ha, !!t.mirrored, t.x, cy, sizeMm, ang, 3.4, obj, t.maxWidth)
    }
  }

  const pinNumCol = parseRgb('#d43030')
  const pinNameCol = parseRgb('#ff8d1a')
  const netCol = [1, 1, 1, 0.82]
  const hiCol = viewColorRgb(opts, 'highlight_net', '#ff3333')
  const tipKind = 3.0
  // Interact(skipTips)：不写 tip 顶点以加速偶发跟手重烤；Steady 再写入（meshKey t0/t1）
  const tipOk = (sizeMm) => !opts.skipTips && tipTallEnough(sizeMm, tipPpm, 1)
  // Loc/CPU bake：几何不镜像、Present 水平翻 → tip 预翻字序；DirectZoom 走着色器 det 校正，勿预翻。
  const tipMir = !!opts.tipCounterMirror

  if ((opts.showPinNum || opts.showPinName || opts.showNetPin) && scene.pads) {
    const seen = new Set()
    for (const p of scene.pads) {
      if (!layerInSchema(scene, p.layer_id)) continue
      const key = `${p.x.toFixed(4)},${p.y.toFixed(4)}`
      if (seen.has(key)) continue
      seen.add(key)
      const pinNum = String(p.pin_num || '').trim()
      const pinName = String(p.pin_name || '').trim()
      const net = String(p.net || '').trim()
      const rows = []
      if (opts.showPinNum && pinNum) rows.push({ t: pinNum, c: hi && p.net === hi ? hiCol : pinNumCol })
      if (opts.showPinName && pinName && pinName !== pinNum) rows.push({ t: pinName, c: pinNameCol })
      if (opts.showNetPin && net) rows.push({ t: net, c: hi && p.net === hi ? hiCol : netCol })
      if (!rows.length) continue
      const avail = Math.min(p.w || 0.8, p.h || 0.8) * 0.9
      const lineH = padTipLineH(rows.length, avail)
      if (!tipOk(lineH)) continue
      const step = lineH * 1.05
      const y0 = p.y + ((rows.length - 1) * step) / 2
      for (let i = 0; i < rows.length; i++) {
        const wem = rows[i].t.length * 0.62
        const fit = Math.min(lineH, avail / Math.max(0.5, wem))
        if (!tipOk(fit)) continue
        const obj = objForTipLayer(p.layer_id, rows[i].c)
        if (obj == null) continue
        stampTipLine(buf, atlas, rows[i].t, 0, tipMir, p.x, y0 - i * step, fit, 0, tipKind, obj)
      }
    }
  }

  if (opts.showNetTrack && scene.traces) {
    for (const t of scene.traces) {
      if (!t.net) continue
      if (!layerInSchema(scene, t.layer_id)) continue
      const anchor = trackTipAnchor(t, viewDoc)
      if (!anchor) continue
      const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1)
      const emMm = Math.min(t.width || 0.15, (len * 0.95) / Math.max(1, t.net.length * 0.62))
      if (!tipOk(emMm)) continue
      const col = hi && t.net === hi ? hiCol : netCol
      const obj = objForTipLayer(t.layer_id, col)
      if (obj == null) continue
      // tipCounterMirror（Loc bake→Present 翻）：字序预翻时角也取反，贴合翻转后走线方向。
      // DirectZoom（viewMirror 进矩阵、tipMir=false）仍用 foldReadable，由着色器跟矩阵走。
      const ang = foldReadable(anchor.ang)
      stampTipLine(buf, atlas, t.net, 0, tipMir, anchor.x, anchor.y, emMm, tipMir ? -ang : ang, tipKind, obj)
    }
  }

  if (opts.showNetVia && scene.vias) {
    for (const v of scene.vias) {
      if (!v.net) continue
      const avail = Math.max(0.15, (v.r || 0.2) * 1.4)
      if (!tipOk(avail)) continue
      const col = hi && v.net === hi ? hiCol : netCol
      stampTipLine(buf, atlas, v.net, 0, tipMir, v.x, v.y, avail, 0, tipKind, objFor(col, col))
    }
  }

  if (opts.showNetCu && scene.coppers) {
    for (const c of scene.coppers) {
      if (c.hole || !c.net) continue
      if (!layerInSchema(scene, c.layer_id)) continue
      const w = (c.max_x ?? 0) - (c.min_x ?? 0)
      const h = (c.max_y ?? 0) - (c.min_y ?? 0)
      if (w < 0.4 || h < 0.4) continue
      const wem = Math.max(1, c.net.length * 0.62)
      const emMm = Math.min((w * 0.85) / wem, h * 0.85, 1.2)
      if (!tipOk(emMm)) continue
      const anchor = copperTipAnchor(c, viewDoc)
      if (!anchor) continue
      const col = hi && c.net === hi ? hiCol : netCol
      const obj = objForTipLayer(c.layer_id, col)
      if (obj == null) continue
      stampTipLine(buf, atlas, c.net, 0, tipMir, anchor.x, anchor.y, emMm, 0, tipKind, obj)
    }
  }

  const packed = buf.packGpu()
  return { packed, objs, key: meshKey(opts, scene) }
}

function uploadObjTex(gl, tex, objs) {
  const n = Math.max(1, objs.length)
  const w = OBJ_TEX_W
  const blocks = Math.max(1, Math.ceil(n / w))
  const h = blocks * OBJ_ROWS
  const data = new Float32Array(w * h * 4)
  const put = (oi, row, r, g, b, a) => {
    const col = oi % w
    const rowBase = Math.floor(oi / w) * OBJ_ROWS
    const i = ((rowBase + row) * w + col) * 4
    data[i] = r
    data[i + 1] = g
    data[i + 2] = b
    data[i + 3] = a
  }
  for (let i = 0; i < objs.length; i++) {
    const o = objs[i]
    if (o.layerClassId > 0) {
      const [r, g, b, a] = o.rgba
      if (o.tipRgba) {
        put(i, 0, r, g, b, a == null ? 1 : a)
        put(i, 1, 1, 0, 0, 0)
      } else {
        put(i, 0, 1, 1, 1, 1)
        put(i, 1, 1, 1, 0, 0)
      }
      writeObjLayerClass(put, i, o.layerClassId)
    } else {
      const [r, g, b, a] = o.rgba
      put(i, 0, r, g, b, a == null ? 1 : a)
      put(i, 1, 1, 0, 0, 0)
    }
    put(i, 2, 2, 0, 0, 1)
    if (o.tipRgba) {
      const t = o.tipRgba
      put(i, 8, 2, 1, 0.5, 1)
      put(i, 9, t[0], t[1], t[2], t[3] == null ? 1 : t[3])
    }
  }
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  while (gl.getError() !== gl.NO_ERROR) { /* drain */ }
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, data)
  if (gl.getError() !== gl.NO_ERROR) {
    const u8 = new Uint8Array(data.length)
    for (let i = 0; i < data.length; i++) u8[i] = Math.round(Math.min(1, Math.max(0, data[i])) * 255)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, u8)
  }
  return n
}

/** Doc→NDC; optional horizontal flip about viewport center (PCB_V5 viewMirrorHorizontal). */
function docToNdcMat(scene, view, cssW, cssH, mirror) {
  const b = scene.bounds
  const scale = view.scale
  const m = new Float32Array(16)
  m[0] = (2 * scale) / cssW
  m[5] = (2 * scale) / cssH
  m[10] = 1
  m[15] = 1
  m[12] = (2 * (view.ox - b.min_x * scale)) / cssW - 1
  m[13] = 1 - (2 * (view.oy + b.max_y * scale)) / cssH
  if (mirror) {
    m[0] = -m[0]
    m[12] = -m[12]
  }
  return m
}

/**
 * 视口离屏 bake：文档矩形 → NDC（世界 Y 向上，maxY 在纹理顶行）。
 * 对齐 LocOffscreenWorker bakeMat 语义；镜像在主线程 blit 时做。
 */
function bakeDocToNdcMat(doc) {
  const dw = Math.max(1e-9, doc.maxX - doc.minX)
  const dh = Math.max(1e-9, doc.maxY - doc.minY)
  const m = new Float32Array(16)
  m[0] = 2 / dw
  m[5] = 2 / dh
  m[10] = 1
  m[15] = 1
  m[12] = -1 - (2 * doc.minX) / dw
  m[13] = -1 - (2 * doc.minY) / dh
  return m
}

export function createGpuDirectPass(gl) {
  if (!gl) return null
  const vs = compile(gl, gl.VERTEX_SHADER, RN_VS)
  const fs = compile(gl, gl.FRAGMENT_SHADER, RN_FS)
  if (!vs || !fs) return null
  const prog = gl.createProgram()
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.warn('[rnDirect] link', gl.getProgramInfoLog(prog))
    return null
  }
  // Interact / Steady 双槽 VBO（对齐 V5 Loc 双槽），互不踢盘，避免来回 earcut
  const vboInteract = gl.createBuffer()
  const vboSteady = gl.createBuffer()
  const atlasTex = gl.createTexture()
  const objTex = gl.createTexture()
  const atlas = createGlyphAtlas()
  const classStyle = createRnClassStyle()
  const loc = {
    uMat: gl.getUniformLocation(prog, 'uMat'),
    uScale: gl.getUniformLocation(prog, 'uScale'),
    uLodMinPx: gl.getUniformLocation(prog, 'uLodMinPx'),
    uSkipTips: gl.getUniformLocation(prog, 'uSkipTips'),
    uAtlas: gl.getUniformLocation(prog, 'uAtlas'),
    uObjTex: gl.getUniformLocation(prog, 'uObjTex'),
    uClassTex: gl.getUniformLocation(prog, 'uClassTex'),
    uObjTexW: gl.getUniformLocation(prog, 'uObjTexW'),
    uGrayMode: gl.getUniformLocation(prog, 'uGrayMode'),
  }
  const classTex = gl.createTexture()
  const slots = {
    interact: { key: '', count: 0, objs: null, vbo: vboInteract },
    steady: { key: '', count: 0, objs: null, vbo: vboSteady },
  }
  let activeSlot = 'steady'
  let styleKeyStr = ''
  let vertCount = 0

  function uploadAtlas() {
    gl.bindTexture(gl.TEXTURE_2D, atlasTex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas.canvas)
    atlas.dirty = false
  }
  uploadAtlas()

  function slotOf(opts) {
    return (opts.skipCopper || opts.skipSilk || opts.skipTips || opts.interacting) ? 'interact' : 'steady'
  }

  return {
    sync(opts) {
      const name = slotOf(opts)
      const slot = slots[name]
      const key = meshKey(opts, opts.scene)
      let meshChanged = false
      if (key === slot.key && slot.count >= 3) {
        // 命中缓存：切槽即可（不 earcut）
        if (activeSlot !== name) {
          activeSlot = name
          vertCount = slot.count
          if (slot.objs) uploadObjTex(gl, objTex, slot.objs)
          meshChanged = true
        }
        vertCount = slot.count
      } else {
        const mesh = buildMesh(opts.scene, opts, atlas, classStyle)
        if (atlas.dirty) uploadAtlas()
        gl.bindBuffer(gl.ARRAY_BUFFER, slot.vbo)
        gl.bufferData(gl.ARRAY_BUFFER, mesh.packed.buffer, gl.STATIC_DRAW)
        slot.key = key
        slot.count = mesh.packed.count
        slot.objs = mesh.objs
        activeSlot = name
        vertCount = slot.count
        meshChanged = true
        uploadObjTex(gl, objTex, mesh.objs)
      }
      const sk = classStyle.syncFromOpts(opts, opts.scene)
      if (sk !== styleKeyStr || meshChanged) {
        classStyle.uploadClassTex(gl, classTex)
        styleKeyStr = sk
      }
      return vertCount > 0
    },
    /**
     * @param {object} opts scene/view/flags；Worker 离屏可带 bakeDoc / pixelW / pixelH / dpr / lodMinPx / skipTips
     * @param {number} cssW 视口 CSS 宽（DirectZoom）；bake 时可传 0
     * @param {number} cssH 视口 CSS 高（DirectZoom）；bake 时可传 0
     */
    draw(opts, cssW, cssH) {
      if (vertCount < 3 || !opts.scene?.bounds) return
      const canvas = opts.canvas
      if (!canvas) return
      // Worker / 主线程均可：显式像素尺寸优先，避免读 window.devicePixelRatio。
      const dpr = opts.dpr > 0 ? opts.dpr : 1
      const pw = opts.pixelW > 0 ? Math.floor(opts.pixelW) : Math.floor((cssW || 0) * dpr)
      const ph = opts.pixelH > 0 ? Math.floor(opts.pixelH) : Math.floor((cssH || 0) * dpr)
      if (pw < 1 || ph < 1) return
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw
        canvas.height = ph
      }
      gl.viewport(0, 0, pw, ph)
      {
        const [r, g, b] = viewColorRgb(opts, 'background', '#050607')
        gl.clearColor(r, g, b, 1)
      }
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.enable(gl.DEPTH_TEST)
      gl.depthFunc(gl.LEQUAL)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
      gl.useProgram(prog)
      gl.bindBuffer(gl.ARRAY_BUFFER, slots[activeSlot].vbo)
      gl.enableVertexAttribArray(0)
      gl.enableVertexAttribArray(1)
      gl.enableVertexAttribArray(2)
      gl.enableVertexAttribArray(3)
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 36, 0)
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 36, 8)
      gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 36, 24)
      gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_INT, 36, 32)
      // bakeDoc：Loc 离屏文档矩形；否则主线程 DirectZoom 用 view 矩阵。
      const bakeDoc = opts.bakeDoc
      let mat
      let uScale
      if (bakeDoc && bakeDoc.maxX > bakeDoc.minX && bakeDoc.maxY > bakeDoc.minY) {
        mat = bakeDocToNdcMat(bakeDoc)
        uScale = pw / (bakeDoc.maxX - bakeDoc.minX)
      } else {
        mat = docToNdcMat(opts.scene, opts.view, cssW, cssH, !!opts.viewMirror)
        uScale = opts.view?.scale || 1
      }
      const lod = opts.lodMinPx != null ? opts.lodMinPx : LOD_MIN_PX
      const skipTips = opts.skipTips != null ? (opts.skipTips ? 1 : 0) : (opts.interacting ? 1 : 0)
      gl.uniformMatrix4fv(loc.uMat, false, mat)
      gl.uniform1f(loc.uScale, uScale)
      gl.uniform1f(loc.uLodMinPx, lod)
      gl.uniform1f(loc.uSkipTips, skipTips)
      gl.uniform1f(loc.uGrayMode, opts.gray ? 1 : 0)
      gl.uniform1i(loc.uObjTexW, OBJ_TEX_W)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, atlasTex)
      gl.uniform1i(loc.uAtlas, 0)
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, objTex)
      gl.uniform1i(loc.uObjTex, 1)
      gl.activeTexture(gl.TEXTURE2)
      gl.bindTexture(gl.TEXTURE_2D, classTex)
      gl.uniform1i(loc.uClassTex, 2)
      gl.drawArrays(gl.TRIANGLES, 0, vertCount)
      gl.disable(gl.DEPTH_TEST)
      gl.disable(gl.BLEND)
    },
    invalidate() {
      slots.interact.key = ''
      slots.interact.count = 0
      slots.interact.objs = null
      slots.steady.key = ''
      slots.steady.count = 0
      slots.steady.objs = null
      vertCount = 0
      styleKeyStr = ''
    },
    invalidateStyles() {
      styleKeyStr = ''
    },
  }
}
