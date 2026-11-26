/**
 * Loc Worker 主线程宿主 — 对齐 PCB_V5 GpuSceneBake 投递 / onLocBakeFinished。
 * 职责：世代作废、Interact/Steady 请求合并、采纳 ImageBitmap、通知重绘。
 * Present 仍由 rnView 在主线程 Canvas2D blit（WorkerSnap）。
 *
 * 防闪烁契约（GpuSceneBake::ensureLocPresentRefresh）：
 * - 跟手优先拉伸旧 Present；仅缺纹 / 盖不住 / 密度 <50% 才重烤 Interact
 * - 文档范围固定约 2× 视口，减少边缘再烤
 * - 在途一单：兼容请求不 abort（m_locPendingGen）
 */

const MAX_BAKE_DIM = 8192
/** Interact 跟手烤图边长上限：全屏×2×1.0 过大，降维保证跟手重烤可在一帧量级完成 */
const MAX_INTERACT_DIM = 1536
const MAX_STEADY_DIM = 4096
const MAX_BAKE_BYTES = 256 * 1024 * 1024
/**
 * V5 LocBake：文档框约 2× 视口。
 * Interact 降分辨率（0.5）：跟手偶发重烤时像素量约 1/4，避免大板 drawArrays 卡死。
 */
export const LOC_INTERACT_QUALITY = 0.5
/** @deprecated 保留导出名；planBake 改用 LOC_DOC_SCALE */
export const LOC_INTERACT_MARGIN = 0.50
export const LOC_IDLE_MARGIN = 0.50
/** 文档矩形相对视口的线性放大（2.0 = 视口宽高各 ×2） */
export const LOC_DOC_SCALE = 2.0
/** 跟手密度低于屏幕该比例才重烤（0.33 ≈ 拉伸超 3× 才换纹，优先 workerSnapStretch） */
export const LOC_FOLLOW_REBAKE_RATIO = 0.33
export const LOC_INTERACT_LOD_MIN_PX = 6
export const LOC_IDLE_LOD_MIN_PX = 0.5
/** 跟手 Interact 节流（ms），对齐 V5；略加大减少连滚重烤 */
export const LOC_INTERACT_THROTTLE_MS = 80
/** 停手 Steady 补投节流（ms） */
export const LOC_STEADY_THROTTLE_MS = 120

/** @returns {boolean} 浏览器是否支持 OffscreenCanvas Worker 离屏 WebGL */
export function locWorkerSupported() {
  // Offline single-file HTML: no separate worker URL — use DirectZoom / CPU bake.
  return false
}

/**
 * 从 opts 抽出可 postMessage 的样式快照（去掉 canvas / 函数）。
 * selectedKeys 转数组，避免 Set 克隆失败。
 */
export function serializeLocOpts(opts) {
  const sel = opts.selectedKeys instanceof Set
    ? [...opts.selectedKeys]
    : (Array.isArray(opts.selectedKeys) ? opts.selectedKeys : [])
  return {
    showCopper: opts.showCopper,
    showTrace: opts.showTrace,
    showVia: opts.showVia,
    showSilk: opts.showSilk,
    showBoard: opts.showBoard,
    showComp: opts.showComp,
    showText: opts.showText,
    showRefDes: opts.showRefDes,
    showPad: opts.showPad,
    showPinNum: opts.showPinNum,
    showPinName: opts.showPinName,
    showNetPin: opts.showNetPin,
    showNetTrack: opts.showNetTrack,
    showNetVia: opts.showNetVia,
    showNetCu: opts.showNetCu,
    gray: !!opts.gray,
    dim: !!opts.dim,
    highlightNet: opts.highlightNet || '',
    selectedLabel: opts.selectedLabel || '',
    selectedKeys: sel,
    viewColors: opts.viewColors ? { ...opts.viewColors } : undefined,
    // reactive Proxy 不能 structuredClone；展开成普通对象
    layerOn: opts.layerOn ? { ...opts.layerOn } : undefined,
    layerFill: opts.layerFill ? { ...opts.layerFill } : undefined,
    layerColor: opts.layerColor ? { ...opts.layerColor } : undefined,
    layerFillStyle: opts.layerFillStyle
      ? Object.fromEntries(
        Object.entries(opts.layerFillStyle).map(([k, v]) => [k, v && typeof v === 'object' ? { ...v } : v]),
      )
      : undefined,
    view: opts.view ? { scale: opts.view.scale, ox: opts.view.ox, oy: opts.view.oy } : undefined,
    // 离屏 bake 几何不镜像；Present 水平翻时 tip 需预补偿（见 rnLocWorker tipCounterMirror）
    viewMirror: !!opts.viewMirror,
  }
}

/**
 * Vue ref/reactive 场景是深层 Proxy，postMessage 会 DataCloneError。
 * JSON 往返得到纯数据；geom 变更才调用，避免每帧开销。
 * @param {object} scene
 * @returns {object|null}
 */
export function serializeLocScene(scene) {
  if (!scene || typeof scene !== 'object') return null
  try {
    return JSON.parse(JSON.stringify(scene))
  } catch (e) {
    console.warn('[rnLocHost] serializeLocScene failed', e)
    return null
  }
}

/**
 * @param {object} [cfg]
 * @param {() => void} [cfg.onReady] 采纳有效 bitmap 后回调（通常 schedulePaint）
 * @param {(err: string) => void} [cfg.onError]
 */
export function createRnLocHost(cfg = {}) {
  /** @type {Worker|null} */
  let worker = null
  let inited = false
  let failed = false
  let jobGen = 0
  let sceneGeomKey = ''
  let optsKey = ''
  /** @type {{ bitmap: ImageBitmap, gen: number, quality: string, doc: object, pxPerMm: number }|null} */
  let present = null
  let pendingQuality = null
  /** 在途 bake 世代；非 0 表示勿再投兼容请求（对齐 m_locPendingGen） */
  let pendingGen = 0
  let pendingJobKey = ''
  let lastFollowInteractMs = 0
  let lastSteadyReqMs = 0

  function closePresent() {
    if (present?.bitmap) {
      try { present.bitmap.close() } catch { /* ignore */ }
    }
    present = null
  }

  function bumpGen() {
    jobGen += 1
    pendingGen = 0
    pendingJobKey = ''
    if (worker && inited) {
      worker.postMessage({ type: 'abort', liveGen: jobGen })
    }
    return jobGen
  }

  function dispose() {
    bumpGen()
    closePresent()
    if (worker) {
      try { worker.postMessage({ type: 'dispose' }) } catch { /* ignore */ }
      try { worker.terminate() } catch { /* ignore */ }
    }
    worker = null
    inited = false
  }

  function ensureWorker() {
    if (failed) return false
    if (worker && inited) return true
    if (worker && !inited) return false // 初始化中
    if (!locWorkerSupported()) {
      failed = true
      return false
    }
    try {
      worker = new Worker(new URL('./rnLocWorker.js', import.meta.url), { type: 'module' })
    } catch (e) {
      failed = true
      cfg.onError?.(String(e?.message || e))
      return false
    }
    worker.onmessage = (ev) => {
      const msg = ev.data || {}
      if (msg.type === 'inited') {
        inited = !!msg.ok
        if (!inited) {
          failed = true
          cfg.onError?.('loc worker init failed')
          return
        }
        // 无论是否已排队 pendingQuality，都唤醒主线程重绘并 request。
        // 否则「末次 paint 早于 init」时画面会一直空白，直到用户缩放。
        pendingQuality = null
        cfg.onReady?.()
        return
      }
      if (msg.type === 'error') {
        console.warn('[rnLocHost]', msg.message)
        cfg.onError?.(msg.message)
        return
      }
      if (msg.type !== 'ready') return
      if ((msg.gen >>> 0) !== jobGen) {
        try { msg.bitmap?.close?.() } catch { /* ignore */ }
        return
      }
      // 采纳后清在途标记，允许下一次 Steady/Interact
      if ((msg.gen >>> 0) === pendingGen) {
        pendingGen = 0
        pendingJobKey = ''
      }
      closePresent()
      present = {
        bitmap: msg.bitmap,
        gen: msg.gen,
        quality: msg.quality,
        doc: msg.doc,
        pxPerMm: msg.pxPerMm,
      }
      cfg.onReady?.()
    }
    worker.onerror = (e) => {
      failed = true
      cfg.onError?.(e?.message || 'loc worker crashed')
    }
    worker.postMessage({ type: 'init' })
    return false
  }

  /**
   * 同步场景；geom 签名变化才 post（大板避免每帧 clone）。
   * @param {object} scene
   * @param {string} geomKey
   */
  function setScene(scene, geomKey) {
    if (!ensureWorker() && !worker) return
    if (geomKey === sceneGeomKey && scene) return
    sceneGeomKey = geomKey
    bumpGen()
    closePresent()
    if (!worker) return
    // 必须剥掉 Vue Proxy，否则 DataCloneError。
    const plain = serializeLocScene(scene)
    if (!plain) {
      cfg.onError?.('serializeLocScene failed')
      return
    }
    try {
      worker.postMessage({ type: 'setScene', scene: plain })
    } catch (e) {
      console.warn('[rnLocHost] setScene postMessage', e)
      cfg.onError?.(e?.message || String(e))
    }
  }

  /**
   * 同步样式/层选项。
   * @param {object} opts 原始 rnView opts
   * @param {string} key 主线程算好的签名
   */
  function setOpts(opts, key) {
    if (!worker) ensureWorker()
    if (!worker) return
    if (key === optsKey) return
    optsKey = key
    bumpGen()
    // 样式变了：作废 Present，但几何 VBO 可能仍可复用（worker invalidateStyles）。
    closePresent()
    try {
      worker.postMessage({ type: 'setOpts', opts: serializeLocOpts(opts) })
    } catch (e) {
      console.warn('[rnLocHost] setOpts postMessage', e)
      cfg.onError?.(e?.message || String(e))
    }
  }

  function invalidate() {
    bumpGen()
    closePresent()
    sceneGeomKey = ''
    optsKey = ''
    if (worker) worker.postMessage({ type: 'invalidate' })
  }

  /**
   * 计算 bake 文档矩形与纹理尺寸。
   * 文档框：视口中心向外放大 LOC_DOC_SCALE（默认 2×），Interact/Steady 同框。
   */
  function planBake(cur, viewScale, dpr, quality) {
    const interacting = quality === 'Interact'
    const dw = Math.max(1e-9, cur.maxX - cur.minX)
    const dh = Math.max(1e-9, cur.maxY - cur.minY)
    const cx = (cur.minX + cur.maxX) / 2
    const cy = (cur.minY + cur.maxY) / 2
    const halfW = (dw * LOC_DOC_SCALE) / 2
    const halfH = (dh * LOC_DOC_SCALE) / 2
    const doc = {
      minX: cx - halfW,
      maxX: cx + halfW,
      minY: cy - halfH,
      maxY: cy + halfH,
    }
    const q = interacting ? LOC_INTERACT_QUALITY : 1
    let ppm = viewScale * q * dpr
    let bw = Math.ceil((doc.maxX - doc.minX) * ppm)
    let bh = Math.ceil((doc.maxY - doc.minY) * ppm)
    const dimCap = interacting
      ? Math.min(MAX_BAKE_DIM, MAX_INTERACT_DIM)
      : Math.min(MAX_BAKE_DIM, MAX_STEADY_DIM)
    if (bw > dimCap || bh > dimCap) {
      ppm *= dimCap / Math.max(bw, bh)
      bw = Math.ceil((doc.maxX - doc.minX) * ppm)
      bh = Math.ceil((doc.maxY - doc.minY) * ppm)
    }
    const bytes = bw * bh * 4
    if (bytes > MAX_BAKE_BYTES && bw > 0 && bh > 0) {
      ppm *= Math.sqrt(MAX_BAKE_BYTES / bytes)
      bw = Math.ceil((doc.maxX - doc.minX) * ppm)
      bh = Math.ceil((doc.maxY - doc.minY) * ppm)
    }
    return {
      doc,
      texW: Math.max(1, bw),
      texH: Math.max(1, bh),
      ppm,
      lodMinPx: interacting ? LOC_INTERACT_LOD_MIN_PX : LOC_IDLE_LOD_MIN_PX,
      // Interact 降配：无 tip / 无铜皮 earcut / 无丝印（对齐 V5 跟手减顶点）
      skipTips: interacting,
      skipCopper: interacting,
      skipSilk: interacting,
    }
  }

  /**
   * 跟手是否需要重烤 Interact（对齐 V5 workerSnapStretch 优先）。
   * 盖不住视口也先拉伸（边缘留底色），避免缩小/平移时频繁全量重烤。
   * @param {object} cur 视口文档矩形
   * @param {number} screenPpm view.scale * dpr
   */
  function needFollowInteract(cur, screenPpm) {
    if (!present?.bitmap) return true
    void cur // 跟手不因 covers 失败重烤；停手 Steady 再补覆盖
    if (present.pxPerMm > 0 && screenPpm > 0
      && present.pxPerMm + 1e-4 < screenPpm * LOC_FOLLOW_REBAKE_RATIO) {
      return true
    }
    return false
  }

  /**
   * 请求一次离屏 bake。
   * - 样式/几何 invalidate 走 bumpGen（abort 在途）
   * - 对齐 V5 m_locPendingGen：任意在途则不投、不 abort（避免起手 Interact↔Steady 互踢重烤）
   * @param {'Interact'|'Steady'} quality
   * @param {object} cur 当前视口文档矩形
   * @param {object} opts 含 view.scale / gray
   * @param {number} dpr
   * @param {{ force?: boolean }} [flags]
   */
  function request(quality, cur, opts, dpr, flags = {}) {
    if (failed) return false
    const ready = ensureWorker()
    if (!worker) return false
    if (!inited) {
      pendingQuality = quality
      return false
    }
    void ready
    // 在途禁止再投（含换档）：起手缩放若 abort 满配 Steady 再烤 Interact，会卡很久
    if (pendingGen !== 0 && !flags.force) {
      return false
    }
    const now = performance.now()
    if (quality === 'Interact' && !flags.force) {
      if (now - lastFollowInteractMs < LOC_INTERACT_THROTTLE_MS) return false
    }
    if (quality === 'Steady' && !flags.force) {
      if (now - lastSteadyReqMs < LOC_STEADY_THROTTLE_MS) return false
    }
    const plan = planBake(cur, opts.view?.scale || 1, dpr || 1, quality)
    const jobKey = `${quality}|${plan.doc.minX.toFixed(1)}|${plan.doc.maxX.toFixed(1)}|${(opts.view?.scale || 1).toFixed(3)}`
    // force 时抬 gen abort；普通请求无在途才到这里
    const gen = flags.force ? bumpGen() : (++jobGen, jobGen)
    pendingGen = gen
    pendingJobKey = jobKey
    if (quality === 'Interact') lastFollowInteractMs = now
    else lastSteadyReqMs = now
    worker.postMessage({
      type: 'bake',
      liveGen: gen,
      job: {
        gen,
        quality,
        doc: plan.doc,
        texW: plan.texW,
        texH: plan.texH,
        lodMinPx: plan.lodMinPx,
        skipTips: plan.skipTips,
        skipCopper: plan.skipCopper,
        skipSilk: plan.skipSilk,
        gray: !!opts.gray,
      },
    })
    return true
  }

  /** @returns {typeof present} */
  function takePresent() {
    return present
  }

  /** Present 是否覆盖当前视口文档矩形 */
  function covers(cur) {
    const d = present?.doc
    if (!d || !cur) return false
    return cur.minX >= d.minX && cur.maxX <= d.maxX && cur.minY >= d.minY && cur.maxY <= d.maxY
  }

  function mode() {
    if (failed) return 'fallback'
    if (!worker) return 'none'
    if (!inited) return 'init'
    return 'workersnap'
  }

  return {
    supported: locWorkerSupported,
    ensureWorker,
    setScene,
    setOpts,
    invalidate,
    request,
    needFollowInteract,
    takePresent,
    covers,
    bumpGen,
    dispose,
    mode,
    get failed() { return failed },
    get inited() { return inited },
    get pending() { return pendingGen !== 0 },
  }
}
