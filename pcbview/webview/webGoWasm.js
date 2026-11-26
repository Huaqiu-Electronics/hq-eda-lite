/**
 * 浏览器 Go WASM 宿主：HQML 面板 + 测量叠加；可选 Worker 跑 plugin.wasm。
 * 主线程禁止调用 Guest _start（会卡死 UI）；无 SAB/Worker 时走本地 Ruler 兜底。
 */
import { openPluginPanel } from './webHqml.js'
import { createMeasureOverlay } from './webMeasureOverlay.js'

const SAB_BYTES = 65536
const OFF = {
  HOST_STATE: 0, // 0 idle, 1 req, 2 resp
  WAKE: 1,
  HOST_LEN: 2,
  INBOX_W: 3,
  INBOX_R: 4,
  PAYLOAD: 256,
  INBOX: 8192,
  INBOX_END: SAB_BYTES,
}

/** @returns {Record<string, unknown>} */
function pcbCfg() {
  return (typeof window !== 'undefined' && window.__PCBVIEW__) || {}
}

/**
 * gzip+base64 → ArrayBuffer（Export HTML 嵌入 jco / Worker）。
 * @param {string} b64
 * @returns {Promise<ArrayBuffer>}
 */
async function gunzipB64(b64) {
  const bin = Uint8Array.from(atob(String(b64 || '')), (c) => c.charCodeAt(0))
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream unavailable')
  }
  return new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
}

/**
 * 创建 Go WASM Worker：优先嵌入 bundle；IIFE 无 import.meta 时不可用相对路径。
 * @returns {Promise<Worker>}
 */
async function createGoWasmWorker() {
  const cfg = pcbCfg()
  // 单文件 HTML：pack_single --embed-jco 写入 goWasmWorkerJsGzipB64。
  if (cfg.goWasmWorkerJsGzipB64) {
    const ab = await gunzipB64(String(cfg.goWasmWorkerJsGzipB64))
    const url = URL.createObjectURL(new Blob([ab], { type: 'text/javascript' }))
    return new Worker(url, { type: 'module' })
  }
  try {
    // 在线 ESM / Vite：相对 webGoWasmWorker.js。
    return new Worker(new URL('./webGoWasmWorker.js', import.meta.url), { type: 'module' })
  } catch (e) {
    throw new Error(
      'Go WASM Worker URL unavailable (rebuild viewer with ESM or pack --embed-jco): ' +
        (e && e.message ? e.message : e),
    )
  }
}

/**
 * 解析插件清单：嵌入表优先，否则 GET /api/plugins。
 * @param {string} pluginId
 */
async function resolvePlugin(pluginId) {
  const cfg = pcbCfg()
  const embedded = cfg.plugins
  if (Array.isArray(embedded) && embedded.length) {
    const plug = embedded.find((p) => p && p.id === pluginId)
    if (plug) return plug
  }
  const list = await fetch('/api/plugins').then((r) => r.json())
  const plug = (list.plugins || []).find((p) => p.id === pluginId)
  if (!plug) throw new Error('plugin not found: ' + pluginId)
  return plug
}

/**
 * 从 cfg.jcoFilesGzip 解压 core；返回 { jcoJsUrl, jcoFiles }。
 * @returns {Promise<{ jcoJsUrl: string, jcoFiles: Record<string, ArrayBuffer> } | null>}
 */
async function materializeJcoEmbed() {
  const cfg = pcbCfg()
  const table = cfg.jcoFilesGzip
  if (!table || typeof table !== 'object') return null
  /** @type {Record<string, ArrayBuffer>} */
  const jcoFiles = {}
  let jsText = ''
  for (const [name, b64] of Object.entries(table)) {
    const ab = await gunzipB64(String(b64))
    if (name === 'plugin.wasip2.js') {
      jsText = new TextDecoder().decode(ab)
    } else {
      jcoFiles[name] = ab
    }
  }
  if (!jsText) throw new Error('jcoFilesGzip missing plugin.wasip2.js')
  const jcoJsUrl = URL.createObjectURL(new Blob([jsText], { type: 'text/javascript' }))
  return { jcoJsUrl, jcoFiles }
}

/**
 * Export HTML：读插件静态 gzip 表。
 * @param {string} base
 * @returns {null | ((url: string, required?: boolean) => Promise<string>)}
 */
function makePluginStaticLoader(base) {
  const cfg = pcbCfg()
  const table = cfg.pluginStaticGzip
  if (!table || typeof table !== 'object') return null
  const prefix = base.endsWith('/') ? base : base + '/'
  return async (url, required) => {
    let rel = String(url || '')
    if (rel.startsWith(prefix)) rel = rel.slice(prefix.length)
    else {
      const marker = '/api/plugins/'
      const i = rel.indexOf(marker)
      if (i >= 0) {
        const rest = rel.slice(i + marker.length)
        const slash = rest.indexOf('/')
        rel = slash >= 0 ? rest.slice(slash + 1) : rest
      }
    }
    const b64 = table[rel]
    if (!b64) {
      if (required) throw new Error('pluginStaticGzip missing: ' + rel)
      return ''
    }
    const ab = await gunzipB64(String(b64))
    return new TextDecoder().decode(ab)
  }
}

/**
 * @param {object} opts
 * @param {HTMLElement} opts.panelMount
 * @param {HTMLCanvasElement} opts.canvas
 * @param {() => ({scale:number,ox:number,oy:number,bounds?:object})} opts.getView
 * @param {(msg:string) => void} [opts.onStatus]
 * @param {() => void} [opts.onInvalidate]
 */
export function createWebGoWasmHost(opts) {
  const panelMount = opts.panelMount
  const canvas = opts.canvas
  const getView = opts.getView
  const measure = createMeasureOverlay(canvas)
  let panelApi = null
  let wasmRunning = false
  let activeAction = ''
  let frozen = false
  let localMode = false
  let localPts = []
  let localOpts = { measureType: 'two_points', fontSize: 1, autoClear: true }
  let inboxSeq = 1
  /** @type {ReturnType<typeof setTimeout> | 0} */
  let mouseMoveFlushTimer = 0
  /** @type {{ x: number, y: number } | null} */
  let pendingMouseMoveMm = null
  let lastMousePushMs = 0
  /** @type {Worker | null} */
  let worker = null
  /** @type {SharedArrayBuffer | null} */
  let sab = null
  /** @type {Int32Array | null} */
  let i32 = null
  /** @type {Uint8Array | null} */
  let u8 = null
  let hostPollTimer = 0
  let hostBusy = false

  function status(msg) {
    if (opts.onStatus) opts.onStatus(msg)
  }

  function invalidate() {
    if (opts.onInvalidate) opts.onInvalidate()
  }

  function makeHqcBridge() {
    return new Proxy(
      {},
      {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined
          return (args) => {
            // WASM 在跑时始终投递 Guest；本地测距兜底仍同步处理面板状态。
            if (wasmRunning) pushInbox('hqc.' + prop, args || {})
            if (localMode || !wasmRunning) handleLocalHqc(prop, args || {})
          }
        },
      },
    )
  }

  function handleLocalHqc(method, args) {
    if (method === 'applyOptions') {
      if (args.measureType != null) localOpts.measureType = String(args.measureType)
      if (args.fontSize != null && Number(args.fontSize) > 0) localOpts.fontSize = Number(args.fontSize)
      if (args.autoClear != null) localOpts.autoClear = !!args.autoClear
      return
    }
    if (method === 'clearResults') {
      localPts = []
      measure.clear()
      if (panelApi) {
        panelApi.setData({
          distanceText: '',
          xText: '',
          yText: '',
          manhattanText: '',
        })
      }
      invalidate()
    }
  }

  async function handleHostOp(op, args) {
    if (frozen && op !== 'log') {
      return { ok: false, error: 'session frozen readonly' }
    }
    switch (op) {
      case 'log': {
        const msg = (args && args.message) || ''
        console.log('[plugin]', msg)
        status(String(msg).slice(0, 120))
        return { ok: true, result: '' }
      }
      case 'show_mp_panel': {
        const bundleId = String((args && (args.bundleId || args.page || args.id)) || 'ruler')
        const pluginId = String((args && args.pluginId) || 'builtin.ruler')
        const base = `/api/plugins/${pluginId}/`
        const hqc = makeHqcBridge()
        // 单文件 HTML：pluginStaticGzip 覆盖 fetch。
        const loadText = makePluginStaticLoader(base)
        panelApi = await openPluginPanel(
          base,
          bundleId,
          panelMount,
          hqc,
          undefined,
          loadText || undefined,
          { loadBothLocales: true },
        )
        panelMount.style.display = ''
        return { ok: true, result: 'web-panel-' + bundleId }
      }
      case 'close_mp_panel': {
        if (panelMount) {
          panelMount.innerHTML = ''
          panelMount.style.display = 'none'
        }
        panelApi = null
        return { ok: true, result: '' }
      }
      case 'apply_measure_prev': {
        const outline = (args && args.outline) || []
        const labels = (args && args.labels) || []
        const font = (args && (args.fontSizeMm || args.font_size_mm)) || localOpts.fontSize || 1
        measure.setMeasure(outline, labels, font)
        // Guest 已能驱动叠加 → 后续点击改走 inbox，避免双重测距。
        if (wasmRunning) localMode = false
        invalidate()
        return { ok: true, result: '' }
      }
      case 'clear_measure_prev': {
        measure.clear()
        localPts = []
        invalidate()
        return { ok: true, result: '' }
      }
      case 'register_command':
      case 'register_action':
      case 'subscribe_render_patch':
        return { ok: true, result: '' }
      case 'show_message': {
        const text = (args && (args.text || args.message)) || ''
        status(String(text).slice(0, 160))
        return { ok: true, result: '' }
      }
      case 'execute_cmdlet': {
        // Web 页内 Ruler：Guest 已 HandleAction("ruler")，无需桌面 ActionEngine。
        const line = String((args && args.line) || '').trim()
        if (line === 'ruler' || line.startsWith('ruler ')) {
          activeAction = 'ruler'
          return { ok: true, result: 'ok' }
        }
        return forwardDesktopHost('execute_cmdlet', args)
      }
      case 'post_data': {
        const topic = String((args && (args.topic || args.channel)) || '')
        const payload = (args && (args.payload != null ? args.payload : args.data)) || {}
        if (panelApi && panelApi.runtime && topic) {
          panelApi.runtime.publish(topic, payload)
        }
        return { ok: true, result: '' }
      }
      case 'project_path': {
        const qs = new URLSearchParams(location.search || '')
        return { ok: true, result: qs.get('path') || '' }
      }
      case 'cmdlet':
      case 'query':
      case 'command_push':
      case 'execute_cmdlet_line':
        return forwardDesktopHost(op, args)
      default:
        // 未知 op：勿阻塞等桌面（否则 Worker Atomics.wait 拖死 UI / 与 V5 Ruler 抢主线程）。
        console.warn('[webGoWasm] ignore host op', op)
        return { ok: true, result: '' }
    }
  }

  async function forwardDesktopHost(op, args) {
    try {
      const r = await fetch('/api/plugin/host', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, args: args || {} }),
      })
      const j = await r.json()
      if (j && j.ok) return { ok: true, result: j.result || '' }
      return { ok: false, result: '', error: (j && j.error) || 'host bridge failed' }
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) }
    }
  }

  /** 对齐桌面 Ruler postPreview：肘点直角折线 + ΔX/ΔY/斜边三标注。 */
  function fmtMm(v) {
    if (!Number.isFinite(v)) return ''
    return v.toFixed(3)
  }

  function buildRightTriangleMeasure(a, b, withLabels) {
    const elbow = { x: b.x, y: a.y }
    const outline = [a, elbow, b]
    if (!withLabels) return { outline, labels: [] }
    const dx = Math.abs(b.x - a.x)
    const dy = Math.abs(b.y - a.y)
    const dist = Math.hypot(b.x - a.x, b.y - a.y)
    const labels = []
    const xText = fmtMm(dx)
    const yText = fmtMm(dy)
    const distText = fmtMm(dist)
    if (xText) labels.push({ x: (a.x + elbow.x) * 0.5, y: a.y, text: xText })
    if (yText) labels.push({ x: b.x, y: (elbow.y + b.y) * 0.5, text: yText })
    if (distText) labels.push({ x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5, text: distText })
    return { outline, labels, dx, dy, dist, manh: dx + dy, xText, yText, distText }
  }

  function sabWriteJson(offset, obj) {
    const enc = new TextEncoder().encode(JSON.stringify(obj))
    if (offset + 4 + enc.length >= SAB_BYTES) throw new Error('sab overflow')
    u8[offset] = enc.length & 255
    u8[offset + 1] = (enc.length >> 8) & 255
    u8[offset + 2] = (enc.length >> 16) & 255
    u8[offset + 3] = (enc.length >> 24) & 255
    u8.set(enc, offset + 4)
    return enc.length
  }

  function sabReadJson(offset, len) {
    const slice = u8.subarray(offset, offset + len)
    return JSON.parse(new TextDecoder().decode(slice))
  }

  function pushInbox(op, args) {
    if (frozen) return
    if (worker && sab && i32 && u8) {
      const id = String(inboxSeq++)
      const body = { id, op, args: args || {} }
      const enc = new TextEncoder().encode(JSON.stringify(body))
      let w = Atomics.load(i32, OFF.INBOX_W)
      const need = 4 + enc.length
      if (OFF.INBOX + w + need >= OFF.INBOX_END) {
        w = 0
      }
      if (OFF.INBOX + w + need >= OFF.INBOX_END) {
        console.warn('[webGoWasm] inbox ring full')
        return
      }
      const base = OFF.INBOX + w
      u8[base] = enc.length & 255
      u8[base + 1] = (enc.length >> 8) & 255
      u8[base + 2] = (enc.length >> 16) & 255
      u8[base + 3] = (enc.length >> 24) & 255
      u8.set(enc, base + 4)
      Atomics.store(i32, OFF.INBOX_W, w + need)
      Atomics.add(i32, OFF.WAKE, 1)
      Atomics.notify(i32, OFF.WAKE)
      return
    }
  }

  function startHostPoll() {
    if (hostPollTimer) return
    hostPollTimer = setInterval(() => {
      void pollHostSab()
    }, 5)
  }

  async function pollHostSab() {
    if (!i32 || !u8 || hostBusy || frozen) return
    if (Atomics.load(i32, OFF.HOST_STATE) !== 1) return
    hostBusy = true
    try {
      const len = Atomics.load(i32, OFF.HOST_LEN)
      const req = sabReadJson(OFF.PAYLOAD, len)
      const res = await handleHostOp(String(req.op || ''), req.args || {})
      const n = sabWriteJson(OFF.PAYLOAD, {
        ok: !!res.ok,
        result: res.result != null ? String(res.result) : '',
        error: res.error != null ? String(res.error) : '',
      })
      Atomics.store(i32, OFF.HOST_LEN, n)
      Atomics.store(i32, OFF.HOST_STATE, 2)
      Atomics.notify(i32, OFF.HOST_STATE)
    } catch (e) {
      try {
        const n = sabWriteJson(OFF.PAYLOAD, { ok: false, result: '', error: String(e) })
        Atomics.store(i32, OFF.HOST_LEN, n)
        Atomics.store(i32, OFF.HOST_STATE, 2)
        Atomics.notify(i32, OFF.HOST_STATE)
      } catch {
        /* ignore */
      }
    } finally {
      hostBusy = false
    }
  }

  function canUseWorkerWasm() {
    return typeof SharedArrayBuffer === 'function' && typeof Worker === 'function'
  }

  async function tryStartWasmWorker(pluginId) {
    if (!canUseWorkerWasm()) {
      throw new Error('SharedArrayBuffer unavailable (need COOP/COEP)')
    }
    const plug = await resolvePlugin(pluginId)

    const qs = new URLSearchParams(location.search || '')
    const cfg = pcbCfg()
    // M6：有 jco / 嵌入表时默认 wasip2；?wasip1=1 强制回落 MemFS。
    const forceWasip1 = qs.get('wasip1') === '1' || cfg.rulerWasip1 === true
    const forceWasip2 = qs.get('wasip2') === '1' || cfg.rulerWasip2 === true
    const jcoEmbed = await materializeJcoEmbed()
    const wantWasip2 = !forceWasip1 && (forceWasip2 || !!plug.jco || !!jcoEmbed)

    sab = new SharedArrayBuffer(SAB_BYTES)
    i32 = new Int32Array(sab)
    u8 = new Uint8Array(sab)
    Atomics.store(i32, OFF.HOST_STATE, 0)
    Atomics.store(i32, OFF.WAKE, 0)
    Atomics.store(i32, OFF.INBOX_W, 0)
    Atomics.store(i32, OFF.INBOX_R, 0)

    worker = await createGoWasmWorker()
    worker.onmessage = (ev) => {
      const msg = ev.data || {}
      if (msg.type === 'log') status(String(msg.message || '').slice(0, 120))
      if (msg.type === 'exit') {
        wasmRunning = false
        localMode = true
        status('plugin exit ' + msg.code)
      }
      if (msg.type === 'error') {
        console.error('[webGoWasm worker]', msg.error)
        status('WASM error: ' + msg.error)
      }
      if (msg.type === 'tick') void pollHostSab()
    }
    worker.onerror = (e) => {
      console.error('[webGoWasm worker]', e)
      status('WASM worker error')
    }

    startHostPoll()
    if (wantWasip2) {
      if (jcoEmbed) {
        // Export HTML：内存 jco，绕过 import.meta / HTTP。
        const transfer = Object.values(jcoEmbed.jcoFiles)
        worker.postMessage(
          {
            type: 'start',
            mode: 'wasip2',
            sab,
            pluginId,
            jcoJsUrl: jcoEmbed.jcoJsUrl,
            jcoFiles: jcoEmbed.jcoFiles,
          },
          transfer,
        )
        status('WASM wasip2 embed: ' + pluginId)
      } else {
        if (!plug.jco) {
          throw new Error('wasip2 requested but jco/ missing (rebuild BuiltinRulerWasm)')
        }
        const jcoBase = plug.base + 'jco/'
        worker.postMessage({ type: 'start', mode: 'wasip2', sab, jcoBase, pluginId })
        status('WASM wasip2 worker: ' + pluginId)
      }
    } else {
      const entry = String(plug.entry || '')
      if (!entry.endsWith('.wasm')) {
        throw new Error('wasip1 fallback needs plugin.wasm (M6 default is jco wasip2)')
      }
      const wasmUrl = plug.base + entry
      const wasmBuf = await fetch(wasmUrl).then((r) => {
        if (!r.ok) throw new Error('fetch wasm ' + r.status)
        return r.arrayBuffer()
      })
      worker.postMessage({ type: 'start', sab, wasmBuf, pluginId }, [wasmBuf])
      status('WASM wasip1 worker: ' + pluginId)
    }
    wasmRunning = true
    localMode = false
    setTimeout(() => {
      pushInbox('lifecycle.onLoad', {})
      pushInbox('lifecycle.onWndInit', {})
      pushInbox('lifecycle.onWorkspaceInit', {})
      setTimeout(() => {
        pushInbox('command.invoke', { name: 'builtin.ruler.open', argv: [] })
      }, 100)
    }, 80)
  }

  async function enableLocalRuler() {
    localMode = true
    activeAction = 'ruler'
    localPts = []
    await handleHostOp('show_mp_panel', { bundleId: 'ruler', pluginId: 'builtin.ruler' })
    status('Ruler (HQML' + (wasmRunning ? '+WASM' : '') + ')')
  }

  async function startRuler() {
    if (frozen) return
    panelMount.style.display = ''
    // 画布测距走本地直角三边（对齐 V5）；不默认拉起第二份 Ruler WASM，避免与桌面 Ruler 抢 CPU。
    await enableLocalRuler()
    localMode = true
    activeAction = 'ruler'
    const qs = new URLSearchParams(location.search || '')
    const wantWasm =
      qs.get('wasm') === '1' ||
      qs.get('wasip2') === '1' ||
      (window.__PCBVIEW__ &&
        (window.__PCBVIEW__.rulerWasm === true || window.__PCBVIEW__.rulerWasip2 === true))
    if (!wantWasm || wasmRunning) return
    try {
      await tryStartWasmWorker('builtin.ruler')
      localMode = true
      status('Ruler HQML + WASM (?wasm=1; auto wasip2 if jco, ?wasip1=1 fallback)')
    } catch (e) {
      console.warn('[webGoWasm] WASM worker unavailable, HQML-only', e)
      status('Ruler HQML-only: ' + (e && e.message ? e.message : e))
    }
  }

  function publishLocalSnap(a, b) {
    const m = buildRightTriangleMeasure(a, b, true)
    const hint =
      (panelApi && panelApi.data && panelApi.data.statusHint) ||
      '点击两点进行测量（Esc 退出）'
    const payload = {
      measureType: localOpts.measureType,
      fontSize: String(localOpts.fontSize),
      autoClear: localOpts.autoClear,
      distanceText: m.distText,
      xText: m.xText,
      yText: m.yText,
      manhattanText: fmtMm(m.manh),
      statusHint: hint,
    }
    if (panelApi) {
      if (panelApi.runtime) panelApi.runtime.publish('pcb.data.action.ruler.snapshot', payload)
      else panelApi.setData(payload)
    }
    measure.setMeasure(m.outline, m.labels, localOpts.fontSize)
  }

  function pushActionEvent(type, worldMm, extra) {
    // 对齐桌面 GoWasmPlugin：name + type + payload.paper_x/paper_y。
    pushInbox('action.event', {
      name: 'ruler',
      type,
      payload: {
        paper_x: worldMm.x,
        paper_y: worldMm.y,
        button: extra && extra.button != null ? extra.button : 0,
        modifiers: extra && extra.modifiers != null ? extra.modifiers : 0,
      },
    })
  }

  function flushPendingMouseMove() {
    mouseMoveFlushTimer = 0
    if (!pendingMouseMoveMm) return
    const mm = pendingMouseMoveMm
    pendingMouseMoveMm = null
    lastMousePushMs = Date.now()
    pushActionEvent('MouseMove', mm, { button: 0 })
  }

  function scheduleMouseMove(worldMm) {
    // 对齐桌面 ≤125Hz：同帧/过密 MouseMove 合并，避免 ApplyMeasurePrev RPC 打崩。
    pendingMouseMoveMm = { x: worldMm.x, y: worldMm.y }
    if (mouseMoveFlushTimer) return
    const elapsed = Date.now() - lastMousePushMs
    const delay = lastMousePushMs > 0 && elapsed < 8 ? 8 - elapsed : 0
    mouseMoveFlushTimer = setTimeout(flushPendingMouseMove, delay)
  }

  function onCanvasClick(worldMm, mods) {
    if (frozen || activeAction !== 'ruler') return false
    if (wasmRunning && !localMode) {
      pushActionEvent('MousePress', worldMm, { button: 1, modifiers: mods || 0 })
      return true
    }
    if (localOpts.autoClear && localPts.length === 0) {
      measure.clear()
    }
    localPts.push({ x: worldMm.x, y: worldMm.y })
    if (localPts.length === 1) {
      const m = buildRightTriangleMeasure(localPts[0], localPts[0], false)
      measure.setMeasure(m.outline, [], localOpts.fontSize)
    } else if (localPts.length >= 2) {
      const a = localPts[0]
      const b = localPts[1]
      localPts = []
      publishLocalSnap(a, b)
    }
    invalidate()
    return true
  }

  function onCanvasMove(worldMm) {
    if (frozen || activeAction !== 'ruler') return
    if (wasmRunning && !localMode) {
      scheduleMouseMove(worldMm)
      return
    }
    if (localPts.length === 1) {
      // 橡皮筋：直角三边 + 三边实时读数（对齐 V5 postPreview）。
      const m = buildRightTriangleMeasure(localPts[0], worldMm, true)
      measure.setMeasure(m.outline, m.labels, localOpts.fontSize)
      invalidate()
    }
  }

  function paintOverlay() {
    measure.paint(null, getView())
  }

  function freeze() {
    frozen = true
    stopRuler()
    if (worker) {
      try {
        worker.postMessage({ type: 'shutdown' })
        worker.terminate()
      } catch {
        /* ignore */
      }
      worker = null
    }
    if (hostPollTimer) {
      clearInterval(hostPollTimer)
      hostPollTimer = 0
    }
    wasmRunning = false
  }

  /** 退出尺子动作：清测量、收面板；可再次 startRuler。 */
  function stopRuler() {
    activeAction = ''
    localPts = []
    localMode = false
    measure.clear()
    if (mouseMoveFlushTimer) {
      clearTimeout(mouseMoveFlushTimer)
      mouseMoveFlushTimer = 0
    }
    pendingMouseMoveMm = null
    if (panelApi && typeof panelApi.setData === 'function') {
      try {
        panelApi.setData({ statusHint: '' })
      } catch {
        /* ignore */
      }
    }
    panelApi = null
    if (panelMount) {
      panelMount.innerHTML =
        '<div class="muted" id="pcb-command-empty" style="padding:8px">Ruler / 命令面板</div>'
    }
    invalidate()
    status('Ruler stopped')
  }

  function isRulerActive() {
    return activeAction === 'ruler'
  }

  /**
   * 主题/语言切换：刷新 Ruler HQML 文案与面板底色（跟 data-pcb-theme，非系统 prefers）。
   * @param {{ theme?: string, lang?: string }} chrome
   */
  function notifyChrome(chrome) {
    const th = chrome?.theme || (pcbCfg().theme === 'light' ? 'light' : 'dark')
    const lg = chrome?.lang || (pcbCfg().lang === 'en' ? 'en' : 'zh')
    const locale = lg === 'en' ? 'en-US' : 'zh-CN'
    try {
      const cfg = pcbCfg()
      cfg.theme = th
      cfg.lang = lg === 'en' ? 'en' : 'zh'
      cfg.locale = locale
      if (typeof window !== 'undefined') window.__PCBVIEW__ = cfg
    } catch {
      /* ignore */
    }
    if (!panelApi || typeof panelApi.setData !== 'function') return
    const patch = { host_theme: th, host_lang: locale, lang: locale }
    const table = panelApi.data && panelApi.data.i18n
    if (table && typeof table === 'object') {
      const bundle = table[locale] || table[lg] || null
      if (bundle && typeof bundle === 'object') Object.assign(patch, bundle)
    }
    panelApi.setData(patch)
  }

  return {
    startRuler,
    stopRuler,
    isRulerActive,
    onCanvasClick,
    onCanvasMove,
    paintOverlay,
    freeze,
    notifyChrome,
    get measure() {
      return measure
    },
  }
}
