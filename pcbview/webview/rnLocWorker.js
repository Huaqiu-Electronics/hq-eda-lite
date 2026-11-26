/**
 * Loc Offscreen Worker — 对齐 PCB_V5 LocOffscreenWorker（Architecture §13.1 例外）。
 * Dedicated Worker 内 OffscreenCanvas + WebGL2 视口离屏；transferToImageBitmap 回传主线程 blit。
 */
import { createGpuDirectPass } from './rnDirect.js'

/** @type {OffscreenCanvas|null} */
let canvas = null
/** @type {WebGL2RenderingContext|null} */
let gl = null
/** @type {ReturnType<typeof createGpuDirectPass>|null} */
let gpu = null
/** @type {object|null} */
let scene = null
/** @type {object} 可结构化克隆的样式/层选项 */
let styleOpts = {}
/** 宿主当前世代；失配则丢弃本帧 */
let liveGen = 0

function fail(message) {
  self.postMessage({ type: 'error', message: String(message || 'loc worker error') })
}

function ensureGl() {
  if (gpu && gl && !gl.isContextLost()) return true
  canvas = new OffscreenCanvas(64, 64)
  gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    // 需读出像素生成 ImageBitmap；主线程 DirectZoom 仍用 preserveDrawingBuffer:false。
    preserveDrawingBuffer: true,
  })
  if (!gl) {
    fail('webgl2 unavailable in worker')
    return false
  }
  gl.getExtension('EXT_color_buffer_float')
  try {
    gpu = createGpuDirectPass(gl)
  } catch (e) {
    fail(e?.message || e)
    gpu = null
    return false
  }
  if (!gpu) {
    fail('createGpuDirectPass failed')
    return false
  }
  return true
}

/**
 * 执行 LocBakeJob：按文档矩形离屏绘制，世代有效则回传 bitmap。
 * @param {object} job gen/quality/doc/texW/texH/lodMinPx/skipTips/skipCopper/skipSilk/gray
 */
function runBake(job) {
  const gen = job?.gen >>> 0
  if (!gen || gen !== liveGen) return
  if (!scene?.bounds) return
  if (!ensureGl() || !gpu) return
  if (gen !== liveGen) return

  const doc = job.doc
  const texW = Math.max(1, job.texW | 0)
  const texH = Math.max(1, job.texH | 0)
  if (!doc || !(doc.maxX > doc.minX) || !(doc.maxY > doc.minY)) return

  // tip 10px 门限按屏幕 ppm≈texW/docW（与主线程 view.scale×dpr 一致）
  const ppm = texW / Math.max(1e-9, doc.maxX - doc.minX)
  const viewScale = Number(styleOpts.view?.scale) || 1
  const tipDpr = viewScale > 1e-9 ? ppm / viewScale : 1
  const opts = {
    ...styleOpts,
    scene,
    canvas,
    bakeDoc: doc,
    pixelW: texW,
    pixelH: texH,
    dpr: tipDpr,
    gray: !!job.gray,
    lodMinPx: job.lodMinPx,
    skipTips: !!job.skipTips,
    skipCopper: !!job.skipCopper,
    skipSilk: !!job.skipSilk,
    interacting: job.quality === 'Interact',
    // 离屏几何不镜像；主线程 blit 水平翻转（对齐 CpuCanvas / PCB_V5）。
    // tip 在 bake 内预翻字序，Present 后再翻即正向可读（对齐 RasterNext tip 校正）。
    viewMirror: false,
    tipCounterMirror: !!styleOpts.viewMirror,
    view: styleOpts.view || { scale: 1, ox: 0, oy: 0 },
  }
  // postMessage 把 Set 变成 Array，重建供 mesh 选择逻辑使用。
  if (Array.isArray(opts.selectedKeys)) {
    opts.selectedKeys = new Set(opts.selectedKeys)
  }

  if (!gpu.sync(opts)) return
  if (gen !== liveGen) return
  gpu.draw(opts, 0, 0)
  if (gen !== liveGen) return

  let bitmap
  try {
    bitmap = canvas.transferToImageBitmap()
  } catch (e) {
    fail(e?.message || e)
    return
  }
  if (gen !== liveGen) {
    try { bitmap.close?.() } catch { /* ignore */ }
    return
  }

  const pxPerMm = texW / (doc.maxX - doc.minX)
  self.postMessage(
    {
      type: 'ready',
      gen,
      quality: job.quality === 'Steady' ? 'Steady' : 'Interact',
      doc: { minX: doc.minX, maxX: doc.maxX, minY: doc.minY, maxY: doc.maxY },
      pxPerMm,
      texW,
      texH,
      bitmap,
    },
    [bitmap],
  )
}

self.onmessage = (ev) => {
  const msg = ev.data || {}
  switch (msg.type) {
    case 'init':
      liveGen = 0
      if (ensureGl()) self.postMessage({ type: 'inited', ok: true })
      break
    case 'setScene':
      scene = msg.scene || null
      gpu?.invalidate?.()
      break
    case 'setOpts':
      styleOpts = msg.opts && typeof msg.opts === 'object' ? msg.opts : {}
      gpu?.invalidateStyles?.()
      break
    case 'invalidate':
      gpu?.invalidate?.()
      break
    case 'bake':
      liveGen = (msg.liveGen >>> 0) || (msg.job?.gen >>> 0) || liveGen
      runBake(msg.job)
      break
    case 'abort':
      liveGen = (msg.liveGen >>> 0) || liveGen
      break
    case 'dispose':
      liveGen = 0
      scene = null
      styleOpts = {}
      gpu = null
      gl = null
      canvas = null
      break
    default:
      break
  }
}
