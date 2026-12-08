/**
 * Offline PCBView boot — Canvas/WebGL via vendored pcb-webview (Cloud architecture).
 * Loads stream.ndjson(.gz), paints with createRnView, picks with select.js, 3D via board3dFrom2d.
 */
import { createRnView, wheelZoomFactor } from './webview/rnView.js'
import {
  pickAtPoint,
  pickInRect,
  pickTolMm,
  expandSelection,
  BoxMode,
  boxModeFromDrag,
  DRAG_THRESH_PX,
} from './webview/select.js'
import { extrudeBoard3DFrom2D } from './webview/board3dFrom2d.js'
import { createBoard3DView } from './webview/board3dView.js'
import { stepBytesFromCfg, stepDefIdsFromCfg, ensureOcctScript } from './webview/board3dStep.js'
import { VIEW_TREE, MENU_BAR, defaultLayerVisible } from './webview/pcbViewConstants.js?v=copper-area-menu-1'
import {
  buildPropertyRows,
  propertySelectionCountText,
  propertyTypeLabel,
} from './webview/property.js'
import { createPanels } from './panels.js'
import { createAddLineAction } from './webview/addLine.js'
import { createWebGoWasmHost } from './webview/webGoWasm.js'
import { createWebJsPluginHost } from './webview/webJsPlugin.js?v=prop-filter-1'

const I18N = {
  zh: {
    brand: '华秋EDA',
    fit: '适应',
    theme: '浅色',
    themeAlt: '深色',
    flip: '翻转显示',
    tabLayers: '层',
    tabView: '显示项',
    tabBrowser: '对象浏览器',
    tabSelect: '选择',
    tabSnap: '捕捉',
    unit: '单位',
    unitHint: '单位 mm · Y 向上',
    flipTop: '翻转显示：顶面',
    flipBot: '翻转显示：底面',
  },
  en: {
    brand: 'Huaqiu EDA',
    fit: 'Fit',
    theme: 'Light',
    themeAlt: 'Dark',
    flip: 'Flip View',
    tabLayers: 'Layers',
    tabView: 'Display',
    tabBrowser: 'Browser',
    tabSelect: 'Select',
    tabSnap: 'Snap',
    unit: 'Unit',
    unitHint: 'Unit mm · Y up',
    flipTop: 'Flip: top face',
    flipBot: 'Flip: bottom face',
  },
}

const UNIT_FROM_MM = { mm: 1, cm: 0.1, inch: 1 / 25.4, mil: 1000 / 25.4 }
const UNIT_DIGITS = { mm: 3, cm: 4, inch: 4, mil: 1 }

// 系统文字（管脚号/网络名）默认关，避免 WebView 上焊盘被巨大 tip 糊成一片。
const VIEW_OFF_DEFAULT = new Set([
  'dimension',
  'holesym',
  'holechar',
  'rats',
  'lock',
  'drc',
  'pinnum',
  'pinname',
  'net_pin',
  'net_track',
  'net_via',
  'net_cu',
])

function initViewOn() {
  const on = {}
  for (const g of VIEW_TREE) {
    for (const n of g.children || []) {
      on[n.id] = !VIEW_OFF_DEFAULT.has(n.id)
    }
  }
  return on
}

const $ = (sel) => document.querySelector(sel)

function emptyScene() {
  return {
    fmt: 0,
    unit: 'mm',
    bounds: { min_x: 0, min_y: 0, max_x: 1, max_y: 1 },
    layers: [],
    components: [],
    vias: [],
    traces: [],
    coppers: [],
    pads: [],
    paths: [],
    outlines: [],
    texts: [],
    barcodes: [],
    browser: { components: [], packages: [], nets: [], padstacks: [] },
    stats: {},
  }
}

/** 把 pack5 行表或 n 下标展开成渲染用对象（net 字符串）。 */
function expandPack5(scene, chunk) {
  const names = scene.net_names || []
  const p = chunk.part
  const rows = chunk.data
  if (!Array.isArray(rows)) return false
  if (p === 'traces') {
    const out = new Array(rows.length)
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      out[i] = {
        layer_id: r[0],
        x1: r[1],
        y1: r[2],
        x2: r[3],
        y2: r[4],
        width: r[5],
        net: names[r[6]] || '',
      }
    }
    scene.traces = out
    return true
  }
  if (p === 'vias') {
    const out = new Array(rows.length)
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      out[i] = {
        x: r[0],
        y: r[1],
        r: r[2],
        net: names[r[3]] || '',
        blind_buried: !!r[4],
      }
    }
    scene.vias = out
    return true
  }
  if (p === 'pads') {
    const out = new Array(rows.length)
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      out[i] = {
        x: r[0],
        y: r[1],
        w: r[2],
        h: r[3],
        rot: r[4],
        layer_id: r[5],
        shape: r[6] || '',
        net: names[r[7]] || '',
        refdes: r[8] || '',
        pin_num: r[9] || '',
        pin_name: r[10] || '',
        root_id: r[11] || 0,
      }
    }
    scene.pads = out
    return true
  }
  if (p === 'paths') {
    const out = new Array(rows.length)
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      out[i] = {
        layer_id: r[0],
        x1: r[1],
        y1: r[2],
        x2: r[3],
        y2: r[4],
        width: r[5],
      }
    }
    scene.paths = out
    return true
  }
  return false
}

/** 铜皮等瘦对象：n → net。 */
function resolveNetIndex(scene, arr) {
  if (!Array.isArray(arr) || !arr.length) return arr
  const names = scene.net_names || []
  if (!names.length) return arr
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i]
    if (!it || typeof it !== 'object') continue
    if (it.net == null && it.n != null) {
      it.net = names[it.n] || ''
      delete it.n
    }
  }
  return arr
}

function mergeChunk(scene, chunk) {
  if (!chunk || !chunk.part) return
  const p = chunk.part
  if (p === 'done' || p === 'progress' || p === 'commit' || p === 'error') return
  if (p === 'full') {
    Object.assign(scene, chunk.scene || {})
    return
  }
  if (p === 'meta') {
    scene.fmt = chunk.fmt || scene.fmt
    scene.unit = chunk.unit || scene.unit
    scene.bounds = chunk.bounds || scene.bounds
    scene.layers = chunk.layers || []
    scene.stats = chunk.stats || {}
    scene.truncated = !!chunk.truncated
    scene.message = chunk.message || ''
    // pack 侧网络名表；后续 pack5 / 铜皮 n 下标靠它还原。
    if (Array.isArray(chunk.net_names)) scene.net_names = chunk.net_names
    scene.components = []
    scene.vias = []
    scene.traces = []
    scene.coppers = []
    scene.pads = []
    scene.paths = []
    scene.outlines = []
    scene.texts = []
    scene.barcodes = []
    scene.browser = {}
    return
  }
  if (p === 'browser') {
    scene.browser = chunk.browser || {}
    return
  }
  if (p === 'layer_stack') {
    scene.layer_stack = chunk.layer_stack || null
    return
  }
  if (p === 'constraints') {
    scene.constraints = chunk.constraints || null
    return
  }
  // 紧凑 pack5 行表（pack_single compact_scene_gz）。
  if (chunk.fmt === 'pack5' && expandPack5(scene, chunk)) return
  if (p === 'coppers') {
    const arr = resolveNetIndex(scene, chunk.coppers || [])
    if (chunk.append) scene.coppers = (scene.coppers || []).concat(arr)
    else scene.coppers = arr
    return
  }
  if (Array.isArray(chunk[p])) {
    scene[p] = chunk[p]
  }
}

async function inflateIfNeeded(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Browser lacks DecompressionStream; use a modern Chrome/Safari/Firefox')
    }
    const ds = new DecompressionStream('gzip')
    const stream = new Blob([u8]).stream().pipeThrough(ds)
    return new Uint8Array(await new Response(stream).arrayBuffer())
  }
  return u8
}

async function loadNdjson(url, onProgress) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`)
  const raw = new Uint8Array(await res.arrayBuffer())
  onProgress?.(`recv ${(raw.byteLength / 1048576).toFixed(1)} MB`)
  const plain = await inflateIfNeeded(raw)
  onProgress?.('parse NDJSON…')
  const text = new TextDecoder().decode(plain)
  const scene = emptyScene()
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    let chunk
    try {
      chunk = JSON.parse(s)
    } catch {
      continue
    }
    mergeChunk(scene, chunk)
  }
  if (!scene.bounds) scene.bounds = { min_x: 0, min_y: 0, max_x: 1, max_y: 1 }
  scene.syncRevision = res.headers.get('X-PCB-Revision')
  return scene
}

function parseNdjsonText(text) {
  const scene = emptyScene()
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try {
      mergeChunk(scene, JSON.parse(s))
    } catch {
      /* ignore */
    }
  }
  return scene
}

/** 大体积 NDJSON 分片解析，避免主线程长时间卡死。 */
async function parseNdjsonTextAsync(text, onProgress) {
  const scene = emptyScene()
  const lines = text.split('\n')
  const n = lines.length
  const yieldEvery = 4
  for (let i = 0; i < n; i++) {
    const s = lines[i].trim()
    if (s) {
      try {
        mergeChunk(scene, JSON.parse(s))
      } catch {
        /* ignore */
      }
    }
    if (i > 0 && i % yieldEvery === 0) {
      onProgress?.(`parse ${i}/${n}…`)
      await new Promise((r) => setTimeout(r, 0))
    }
  }
  return scene
}

/** atob → Uint8Array；分块写入，降低超大 base64 的卡顿。 */
function b64ToU8(b64) {
  const bin = atob(b64)
  const n = bin.length
  const u8 = new Uint8Array(n)
  const step = 0x8000
  for (let i = 0; i < n; i += step) {
    const end = i + step > n ? n : i + step
    for (let j = i; j < end; j++) u8[j] = bin.charCodeAt(j)
  }
  return u8
}

async function main() {
  const root = $('#pcbview-root')
  const canvas = $('#pcb-canvas')
  const host3d = $('#pcb-3d')
  const status = $('#pcb-status')
  let pinnedStatus = ''
  let pinnedUntil = 0
  const setStatus = (t) => {
    if (pinnedStatus && Date.now() < pinnedUntil && t !== pinnedStatus) return
    if (Date.now() >= pinnedUntil) pinnedStatus = ''
    if (status) status.textContent = t
  }
  /** 打开结果不能被随后的「LeftPanel HQML ready」冲掉。 */
  function pinStatus(message) {
    pinnedStatus = String(message || '')
    pinnedUntil = Date.now() + 5000
    if (status) status.textContent = pinnedStatus
  }

  /** 打开过程写进度条，并让出一帧，避免大文件把状态栏卡住不刷新。 */
  function showOpenProgress(pct, text, kind) {
    pinnedStatus = ''
    pinnedUntil = 0
    const box = $('#pcb-open-progress')
    const fill = box && box.querySelector('.open-progress-fill')
    const label = box && box.querySelector('.open-progress-text')
    if (box) {
      box.hidden = false
      box.dataset.kind = kind || 'run'
      box.querySelectorAll('.open-saveas').forEach((node) => node.remove())
    }
    if (fill) fill.style.width = Math.max(0, Math.min(100, Number(pct) || 0)) + '%'
    if (label) label.textContent = text
    setStatus(text)
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }

  const cfg = window.__PCBVIEW__ || {}
  let sceneUrl = cfg.sceneUrl || './stream.ndjson.gz'
  const title = cfg.title || 'PCBView'
  let readonly = cfg.readonly === true
  document.title = title
  const titleEl = $('#pcb-title')
  if (titleEl) titleEl.textContent = title
  const roEl = $('#pcb-readonly')
  const isEn = cfg.lang === 'en'
  if (roEl && readonly) {
    roEl.style.display = ''
    roEl.textContent = isEn ? 'Read-only' : '只读'
  }
  const rulerBtn = $('#btn-ruler')
  if (rulerBtn && readonly) {
    rulerBtn.style.display = 'none'
  }

  let pluginHost = null
  let jsPluginHost = null
  let rulerActive = false
  let pluginCurrentLayerId = null
  let sessionClosed = false

  function enterFrozenReadonly() {
    sessionClosed = true
    addLine.clear()
    if (roEl) {
      roEl.style.display = ''
      roEl.textContent = isEn ? 'Read-only · closed' : '只读 · 已关闭'
    }
    setStatus(isEn ? 'Session closed (read-only)' : '会话已关闭（只读）')
    rulerActive = false
    try {
      pluginHost?.freeze?.()
    } catch {
      /* ignore */
    }
    try {
      jsPluginHost?.freeze?.()
    } catch {
      /* ignore */
    }
    if (rulerBtn) rulerBtn.disabled = true
  }

  let lang = cfg.lang === 'en' ? 'en' : 'zh'
  let theme = cfg.theme === 'light' ? 'light' : 'dark'
  // Packaged HTML always embeds unit (default mm). Only fall back to localStorage when cfg omits it.
  let unit = UNIT_FROM_MM[cfg.unit] ? cfg.unit : null
  if (!unit) {
    try {
      const saved = localStorage.getItem('pcbview.unit')
      if (UNIT_FROM_MM[saved]) unit = saved
    } catch {
      /* ignore */
    }
  }
  if (!unit) unit = 'mm'
  let viewMirror = false
  const viewOn = initViewOn()

  function fmtLen(mm, digits) {
    const d = digits != null ? digits : UNIT_DIGITS[unit] ?? 3
    return `${(Number(mm) * (UNIT_FROM_MM[unit] || 1)).toFixed(d)} ${unit}`
  }

  let scene = null
  let requestReload = reloadFromUrl
  let mode = '2d'
  let selectedKeys = new Set()
  let selectionHits = []
  let hoverKey = ''
  let highlightNet = ''
  const layerOn = {}
  const layerSel = {}
  const layerColor = {}
  const layerFill = {}
  const layerFillStyle = {}

  /** 首屏写入 layerOn，供 LeftPanel 合成与 2D 绘制共用（禁布/组件区默认关）。 */
  function ensureDefaultLayerOn(sc) {
    for (const l of sc?.layers || []) {
      layerFill[l.id] ??= l.fill_method || l.fillMethod || 'solid'
      layerFillStyle[l.id] ??= {
        angle: Number(l.fill_angle ?? 45),
        pitch: Number(l.fill_pitch) || 5,
        width: Number(l.fill_width) || 1,
      }
      if (layerOn[l.id] !== undefined) continue
      layerOn[l.id] = defaultLayerVisible(l)
      if (layerSel[l.id] === undefined) layerSel[l.id] = true
      if (l.color && layerColor[l.id] === undefined) layerColor[l.id] = l.color
    }
  }
  const sel = {
    track: true,
    via: true,
    pin: true,
    pad: true,
    copper: true,
    component: true,
    text: true,
    area: true,
    line: true,
    mechanical: true,
  }
  const view = {
    scale: 1,
    ox: 0,
    oy: 0,
    dragging: false,
    lastX: 0,
    lastY: 0,
    moved: false,
    mode: '',
    pressX: 0,
    pressY: 0,
  }
  // 框选橡皮筋（屏幕像素）
  const band = { kind: '', x: 0, y: 0, w: 0, h: 0, contain: false }
  let spacePan = false
  let interacting = false
  let interactTimer = 0
  let paintRaf = 0
  let lastPickStack = []
  let lastPickIndex = 0
  const rn = createRnView()
  let view3d = null
  let scene3d = null
  let panels = null
  let ctxMenuEl = null
  let cancelCtxMenu = null

  const viewColors = {
    background: theme === 'light' ? '#ffffff' : '#050607',
    selected: '#3d8bfd',
    preselected: '#7aa2f7',
    highlight: '#ffcc00',
    highlight_net: '#ff3333',
  }

  function viewVisible(id) {
    return viewOn[id] !== false
  }

  function syncViewColorsFromTree() {
    for (const g of VIEW_TREE) {
      if (g.id !== 'system_color') continue
      for (const n of g.children || []) {
        if (n.color) viewColors[n.id] = n.color
      }
    }
    if (theme === 'light' && (!viewColors.background || viewColors.background === '#050607')) {
      viewColors.background = '#ffffff'
    }
  }
  syncViewColorsFromTree()

  function applyChrome() {
    if (root) {
      root.setAttribute('data-theme', theme)
      root.setAttribute('data-lang', lang)
    }
    document.documentElement.setAttribute('lang', lang)
    document.documentElement.setAttribute('data-pcb-theme', theme)
    // 同步给 HQML resolvePanelLocale / webJsPlugin
    try {
      const c = window.__PCBVIEW__ || {}
      c.theme = theme
      c.lang = lang
      c.locale = lang === 'en' ? 'en-US' : 'zh-CN'
      window.__PCBVIEW__ = c
    } catch {
      /* ignore */
    }
    const t = I18N[lang] || I18N.zh
    root?.querySelectorAll('[data-i18n]').forEach((node) => {
      const key = node.getAttribute('data-i18n')
      if (key === 'theme') {
        node.textContent = theme === 'dark' ? t.theme : t.themeAlt
      } else if (t[key] != null) {
        node.textContent = t[key]
      }
    })
    const langBtn = $('#btn-lang')
    if (langBtn) langBtn.textContent = lang === 'zh' ? 'EN' : '中文'
    const brand = $('#pcb-brand')
    if (brand) brand.textContent = t.brand
    const cmdEmpty = $('#pcb-command-empty')
    if (cmdEmpty && !rulerActive) {
      cmdEmpty.textContent = lang === 'zh' ? 'Ruler / 命令面板' : 'Ruler / Command'
    }
    const flipBtn = $('#btn-flip')
    if (flipBtn) flipBtn.classList.toggle('on', !!viewMirror)
    const unitSel = $('#sel-unit')
    if (unitSel && unitSel.value !== unit) unitSel.value = unit
    const hint = $('#unit-hint')
    if (hint) hint.textContent = lang === 'zh' ? `单位 ${unit} · Y 向上` : `Unit ${unit} · Y up`
    const sbUnit = $('#sb-unit')
    if (sbUnit) sbUnit.textContent = `Unit: ${unit}`
    document.querySelectorAll('#left-dock-tabs [data-left-tab]').forEach((b) => {
      const id = b.getAttribute('data-left-tab')
      if (id === 'layers') b.textContent = lang === 'zh' ? '层' : 'Layer'
      else if (id === 'browser') b.textContent = lang === 'zh' ? '对象浏览器' : 'Browser'
    })
    document.querySelectorAll('#right-dock-tabs [data-dock-right]').forEach((b) => {
      const id = b.getAttribute('data-dock-right')
      if (id === 'command') b.textContent = lang === 'zh' ? '命令' : 'Command'
      else if (id === 'property') b.textContent = lang === 'zh' ? '属性' : 'Property'
    })
    if (canvas) canvas.style.background = viewColors.background || (theme === 'light' ? '#fff' : '#050607')
    // 3D 宿主背景随主题
    if (host3d) host3d.style.background = theme === 'light' ? '#ffffff' : '#1f2226'
    // Ruler HQSS 原跟 prefers-color-scheme；改为跟页面 data-pcb-theme
    applyHqThemeVars(theme)
    jsPluginHost?.notifyChrome?.({ theme, lang })
    pluginHost?.notifyChrome?.({ theme, lang })
  }

  /**
   * 按页面主题按钮写入 HQ 语义色（对齐 global.hqss），不依赖 OS prefers-color-scheme。
   * @param {string} th 'light' | 'dark'
   */
  function applyHqThemeVars(th) {
    const rootEl = document.documentElement
    const light = th === 'light'
    // 与 Runtime/App/resources/hqml/global.hqss 深/浅令牌对齐，供 LeftPanel/Property HQSS 消费。
    const map = light
      ? {
          '--hq-color-scheme': 'light',
          '--hq-bg': '#E7EBF4',
          '--hq-surface': '#f3f4f6',
          '--hq-surface-elevated': '#ffffff',
          '--hq-text': '#111827',
          '--hq-text-secondary': '#6b7280',
          '--hq-border': '#C5C5C5',
          '--hq-table-header-bg': '#f3f4f6',
          '--hq-table-border': '#C5C5C5',
          '--hq-input-bg': '#ffffff',
          '--hq-input-border-color': '#C5C5C5',
          '--hq-slider-track-bg': '#A6A6A6',
          '--hq-switch-on': '#3295E6',
          '--hq-switch-off': '#E9E9EB',
          '--hq-select-bg': 'transparent',
          '--hq-select-hover-bg': '#E4E4E4',
          '--hq-select-popup-bg': '#F4F4F4',
          '--hq-select-popup-border': '#E0E0E0',
          '--hq-accent': '#3295E6',
          '--hq-accent-hover': '#4aa3eb',
          '--hq-accent-text': '#ffffff',
          '--hqml-button-background': '#D1D8E8',
          '--hqml-button-color': '#202020',
          '--hqml-button-selected-color': '#ffffff',
          '--hq-control-bg': '#ffffff',
          '--hq-control-hover-bg': '#B6D7F2',
          '--hq-tab-bg': '#D1D8E8',
          '--hq-tab-text': '#202020',
          '--hq-tab-selected-bg': '#3295E6',
          '--hq-tab-selected-text': '#ffffff',
          '--hq-panel-bg': 'rgb(222, 228, 240)',
          '--hq-layer-group-bg': '#e7edf8',
          '--hq-layer-child-bg': '#f4f4f4',
          '--hq-scrollbar-bg': 'rgb(248, 248, 248)',
          '--hq-scrollbar-border': 'rgb(216, 216, 216)',
          '--hq-danger': '#dc2626',
          '--hq-success': '#16a34a',
          '--hq-page-background': '#E7EBF4',
          '--ruler-bg': '#E7EBF4',
          '--ruler-text': '#111827',
          '--ruler-muted': '#6b7280',
          '--ruler-border': '#C5C5C5',
          '--ruler-input-bg': '#ffffff',
        }
      : {
          '--hq-color-scheme': 'dark',
          '--hq-bg': '#000000',
          '--hq-surface': '#121212',
          '--hq-surface-elevated': '#1a1a1a',
          '--hq-text': '#ffffff',
          '--hq-text-secondary': '#b0b0b0',
          '--hq-border': '#2a2a2a',
          '--hq-table-header-bg': '#1a1a1a',
          '--hq-table-border': '#2a2a2a',
          '--hq-input-bg': '#000000',
          '--hq-input-border-color': '#2a2a2a',
          '--hq-slider-track-bg': '#808080',
          '--hq-switch-on': '#3295E6',
          '--hq-switch-off': '#39393D',
          '--hq-select-bg': 'transparent',
          '--hq-select-hover-bg': '#3A3A3C',
          '--hq-select-popup-bg': '#2C2C2E',
          '--hq-select-popup-border': '#3A3A3C',
          '--hq-accent': '#3295E6',
          '--hq-accent-hover': '#4aa3eb',
          '--hq-accent-text': '#ffffff',
          '--hqml-button-background': '#4E4E4E',
          '--hqml-button-color': '#000000',
          '--hqml-button-selected-color': '#ffffff',
          '--hq-control-bg': '#1a1a1a',
          '--hq-control-hover-bg': '#5a5a5a',
          '--hq-tab-bg': '#4E4E4E',
          '--hq-tab-text': '#000000',
          '--hq-tab-selected-bg': '#3295E6',
          '--hq-tab-selected-text': '#ffffff',
          '--hq-panel-bg': '#000000',
          '--hq-layer-group-bg': '#121212',
          '--hq-layer-child-bg': '#0a0a0a',
          '--hq-scrollbar-bg': 'rgb(0, 0, 0)',
          '--hq-scrollbar-border': 'rgb(42, 42, 42)',
          '--hq-danger': '#f87171',
          '--hq-success': '#4ade80',
          '--hq-page-background': '#000000',
          '--ruler-bg': '#141a22',
          '--ruler-text': '#e8eef6',
          '--ruler-muted': '#8b9bb0',
          '--ruler-border': '#243041',
          '--ruler-input-bg': '#1a222d',
        }
    for (const [k, v] of Object.entries(map)) {
      rootEl.style.setProperty(k, v)
    }
    // 壳 CSS 变量（titlebar/menu/dock/status）跟 data-theme 一起翻。
    if (root) {
      root.style.setProperty('--bg', light ? '#f4f6f8' : '#1a1d21')
      root.style.setProperty('--panel', light ? '#ffffff' : '#22262c')
      root.style.setProperty('--panel-2', light ? '#eef2f7' : '#2a2f36')
      root.style.setProperty('--line', light ? '#d5dde8' : '#343a43')
      root.style.setProperty('--text', light ? '#1a2332' : '#d7dee6')
      root.style.setProperty('--muted', light ? '#5a6a7e' : '#8b96a5')
      root.style.setProperty('--accent', light ? '#2f6fed' : '#3d8bfd')
    }
    const pluginPanel = $('#pcb-plugin-panel')
    if (pluginPanel) {
      pluginPanel.style.background = light ? 'var(--hq-panel-bg)' : 'var(--hq-panel-bg)'
      pluginPanel.style.color = 'var(--hq-text)'
    }
    // HQML 根节点 data-theme，供 [data-theme] 选择器。
    document.querySelectorAll('.web-hqml-root').forEach((el) => {
      el.dataset.theme = light ? 'light' : 'dark'
    })
  }

  function markInteract() {
    interacting = true
    if (interactTimer) clearTimeout(interactTimer)
    interactTimer = setTimeout(() => {
      interacting = false
      schedulePaint()
    }, 450)
  }

  function schedulePaint() {
    if (paintRaf) return
    paintRaf = requestAnimationFrame(() => {
      paintRaf = 0
      paint()
      paintCopperOutline()
    })
  }

  function focusWorld(x, y, radiusMm) {
    if (!scene?.bounds || !canvas) return
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    const r = Math.max(2, Number(radiusMm) || 8)
    view.scale = Math.min(w / (r * 2.5), h / (r * 2.5), 80)
    view.ox = w / 2 - (x - scene.bounds.min_x) * view.scale
    view.oy = h / 2 - (scene.bounds.max_y - y) * view.scale
    schedulePaint()
  }

  function fit() {
    if (!scene?.bounds || !canvas) return
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    const bw = Math.max(1e-6, scene.bounds.max_x - scene.bounds.min_x)
    const bh = Math.max(1e-6, scene.bounds.max_y - scene.bounds.min_y)
    const pad = 24
    // Align with PCB_Cloud PcbViewWindow / rnView: ox/oy are screen origin of bounds corner,
    // NOT world-origin. screen = ox + (x - min_x)*scale, oy + (max_y - y)*scale.
    view.scale = Math.min((w - pad * 2) / bw, (h - pad * 2) / bh)
    view.ox = (w - bw * view.scale) / 2
    view.oy = (h - bh * view.scale) / 2
    schedulePaint()
  }

  function screenToWorld(sx, sy) {
    // Match PcbViewWindow.screenToWorld (Y-up doc ↔ Y-down canvas); optional horizontal flip.
    const b = scene?.bounds
    if (!b || !(view.scale > 0)) return { x: 0, y: 0 }
    let sxEff = sx
    if (viewMirror && canvas) sxEff = canvas.clientWidth - sx
    return {
      x: b.min_x + (sxEff - view.ox) / view.scale,
      y: b.max_y - (sy - view.oy) / view.scale,
    }
  }

  const addLine = createAddLineAction({
    canvas,
    getSession: () => !sessionClosed && cfg.readonly === false ? cfg.session : null,
    getLayer: () => {
      const layers = (scene?.layers || []).filter(layer => Number.isInteger(layer.id) && layer.id > 0)
      const current = panelsHost.pluginLayers ? pluginCurrentLayerId : panels.state.currentLayerId
      return layers.find(layer => layer.id === Number(current)) ||
        layers.find(layer => layer.id === 1004 && layerOn[layer.id] !== false) ||
        layers.find(layer => layerOn[layer.id] !== false)
    },
    getLang: () => lang,
    getScale: () => view.scale,
    project: ([x, y]) => {
      const sx = view.ox + (x - scene.bounds.min_x) * view.scale
      return {
        x: viewMirror ? canvas.clientWidth - sx : sx,
        y: view.oy + (scene.bounds.max_y - y) * view.scale,
      }
    },
    setStatus: pinStatus,
  })

  /** 层显示「灰度显示」：boot 侧缓存，避免仅依赖插件闭包 / __PCBVIEW__ 时漏刷。 */
  let viewGrayPaint = false

  function readViewGray() {
    if (viewGrayPaint) return true
    try {
      if (jsPluginHost?.getViewGray?.()) return true
    } catch {
      /* ignore */
    }
    try {
      if (typeof window !== 'undefined' && window.__PCBVIEW__ && window.__PCBVIEW__.viewGray) return true
    } catch {
      /* ignore */
    }
    return false
  }

  function paint() {
    if (mode !== '2d' || !canvas || !scene) return
    addLine.paint()
    const gray = readViewGray()
    // CSS 滤镜兜底：WebGL uniform 漏传时画布仍立刻变灰，效果与桌面灰度一致可感知。
    try {
      canvas.style.filter = gray ? 'grayscale(1)' : 'none'
    } catch {
      /* ignore */
    }
    rn.draw({
      canvas,
      scene,
      view,
      interacting,
      onLocReady: () => schedulePaint(),
      showCopper: viewVisible('area'),
      showTrace: viewVisible('track'),
      showVia: viewVisible('via'),
      showPad: viewVisible('pin'),
      showSilk: true,
      showBoard: true,
      showComp: viewVisible('refdes'),
      showText: viewVisible('text'),
      showRefDes: viewVisible('refdes'),
      showPinNum: viewVisible('pinnum'),
      showPinName: viewVisible('pinname'),
      showNetPin: viewVisible('net_pin'),
      showNetTrack: viewVisible('net_track'),
      showNetVia: viewVisible('net_via'),
      showNetCu: viewVisible('net_cu'),
      viewMirror,
      layerOn,
      layerColor,
      layerFill,
      layerFillStyle,
      viewColors,
      selectedKeys,
      hoverKey,
      highlightNet,
      gray,
      // 变暗：有高亮网络或已选对象时压暗其余（对齐桌面 setDimUnselected）。
      dim: !!panels?.state?.ob?.dim && (selectedKeys.size > 0 || !!highlightNet),
    })
    try {
      pluginHost?.paintOverlay?.()
    } catch {
      /* ignore */
    }
  }

  function pickCtx() {
    // ppm=0 disables LOD culling in select.js so thin traces stay pickable when zoomed out.
    return {
      sel,
      layerOn,
      layerSel,
      viewVisible,
      viewMirror,
      ppm: 0,
    }
  }

  /** Prefer ~8px screen hit pad so thin traces stay clickable on large boards. */
  function hitTolMm() {
    const base = pickTolMm(view.scale)
    const px = view.scale > 1e-9 ? 8 / view.scale : base
    return Math.max(base, px)
  }

  function applySelection(keys, hits) {
    selectedKeys = keys instanceof Set ? keys : new Set(keys || [])
    selectionHits = hits || []
    const sb = $('#sb-sel')
    if (sb) sb.textContent = `Sel: ${selectedKeys.size}`
    panels?.onSelectionChanged(selectionHits)
    jsPluginHost?.notifySelectionChanged?.()
    schedulePaint()
  }

  /** Property 插件 WebView 行表（无 SQL 虚拟表）。 */
  function buildPropertyWebPayload() {
    const hits = selectionHits || []
    const rows = buildPropertyRows(scene, hits, {}, sel, lang === 'en' ? 'en' : 'zh')
    const selectPropertyRows = (rows || []).map((r, i) => ({
      property: String(r.k ?? r.property ?? ''),
      value: String(r.v ?? r.value ?? ''),
      attrKey: String(r.k ?? r.attrKey ?? i),
      rowKey: String(r.k ?? r.rowKey ?? `row_${i}`),
      __editableFields: [],
    }))
    return {
      web_mode: true,
      selectSummaryPrimary: propertySelectionCountText(hits.length, lang === 'en' ? 'en' : 'zh'),
      selectSummarySecondary: propertyTypeLabel(hits, sel, scene, lang === 'en' ? 'en' : 'zh'),
      selectPropertyRows,
    }
  }

  function onPick(sx, sy) {
    if (!scene) return
    const w = screenToWorld(sx, sy)
    const hits = pickAtPoint(scene, pickCtx(), w.x, w.y, hitTolMm())
    lastPickStack = hits || []
    lastPickIndex = 0
    const top = hits[0] || null
    const keys = new Set()
    let outHits = []
    if (top?.key) {
      const itemCount =
        (scene.traces?.length || 0) + (scene.vias?.length || 0) + (scene.pads?.length || 0)
      if (itemCount > 20000) {
        keys.add(top.key)
        outHits = [top]
      } else {
        const expanded = expandSelection(scene, [top], pickCtx().sel, BoxMode.Intersect) || [top]
        for (const h of expanded) if (h?.key) keys.add(h.key)
        if (!keys.size) keys.add(top.key)
        outHits = expanded
      }
      if (top.net) highlightNet = top.net
    } else {
      highlightNet = ''
    }
    applySelection(keys, outHits)
    setStatus(
      top
        ? `选中 ${top.kind} ${top.label || top.key} @ ${fmtLen(w.x)},${fmtLen(w.y)}`
        : `未命中 @ ${fmtLen(w.x)},${fmtLen(w.y)}`
    )
  }

  function zoomAt(factor, cx, cy) {
    // 对齐 V5 zoomAtScreenPixel：缩放前后光标下文档点不变（含翻转显示）。
    const before = screenToWorld(cx, cy)
    view.scale = Math.min(500, Math.max(0.05, view.scale * factor))
    const b = scene?.bounds
    if (b && view.scale > 0) {
      let sxEff = cx
      if (viewMirror && canvas) sxEff = canvas.clientWidth - cx
      view.ox = sxEff - (before.x - b.min_x) * view.scale
      view.oy = cy - (b.max_y - before.y) * view.scale
    }
    markInteract()
    schedulePaint()
  }

  /** 从 sceneUrl 解析板路径（hqpcb-web 在线 STEP 入口）。 */
  function boardPathOf() {
    const u = String((window.__PCBVIEW__ || cfg).sceneUrl || cfg.sceneUrl || '')
    try {
      const q = new URL(u, location.origin).searchParams.get('path')
      if (q) return q
    } catch {
      /* ignore */
    }
    return String(cfg.boardPath || cfg.path || '')
  }

  async function stepBlobUrlOf(defId) {
    try {
      const bin = await stepBytesFromCfg(defId)
      if (!bin?.length) return ''
      return URL.createObjectURL(new Blob([bin], { type: 'application/octet-stream' }))
    } catch {
      return ''
    }
  }

  /** 在线：/api/pcb/step；离线：cfg 内嵌 blob URL。 */
  async function stepUrlOf(defId) {
    const path = boardPathOf()
    if (path) {
      return `/api/pcb/step?path=${encodeURIComponent(path)}&def=${encodeURIComponent(String(defId))}`
    }
    return stepBlobUrlOf(defId)
  }

  let rebuilding3d = null
  let refresh3d = false
  function rebuild3d() {
    refresh3d = true
    if (!rebuilding3d) {
      rebuilding3d = (async () => {
        while (refresh3d && mode === '3d') {
          refresh3d = false
          await buildCurrent3d()
        }
      })().catch(e => setStatus('3D error: ' + (e?.message || e)))
        .finally(() => { rebuilding3d = null })
    }
    return rebuilding3d
  }

  async function buildCurrent3d() {
    if (!scene || !host3d) return
    setStatus('Building 3D from 2D…')
    const cfgAll = window.__PCBVIEW__ || cfg
    const hasBaked = Object.keys(cfgAll.meshByDefGzip || {}).length > 0
    const livePath = !!boardPathOf()
    // 在线 WebView：预拉 occt；有 path 即走真 STEP API。
    if (livePath || !hasBaked) {
      try {
        await ensureOcctScript()
      } catch (e) {
        console.warn('[boot] occt script', e)
      }
    }
    const stepDefIds = stepDefIdsFromCfg()
    // 场景 has_step（fmt≥21）或 live API：按真 STEP 贴装，不画方块占位。
    const liveStep = livePath
    scene3d = extrudeBoard3DFrom2D(scene, { stepDefIds, liveStep })
    if (!view3d) view3d = createBoard3DView({ el: host3d, log: setStatus })
    const nStep = (scene3d.steps || []).filter((s) => s.has_step).length
    const loadSteps = nStep > 0 && (hasBaked || livePath || typeof globalThis.occtimportjs === 'function')
    await view3d.setScene(scene3d, {
      loadSteps,
      urlOf: loadSteps && !hasBaked ? stepUrlOf : undefined,
      firstWaveDefs: 24,
      maxDefs: 512,
    })
    view3d.setActive?.(true)
    view3d.resize?.()
    setStatus(
      loadSteps
        ? `3D ready · STEP n=${nStep}${hasBaked ? ' (baked)' : livePath ? ' (api)' : ''}`
        : nStep
          ? '3D ready (STEP marked, occt missing)'
          : '3D ready (From2D)'
    )
  }

  function setMode(m) {
    mode = m === '3d' ? '3d' : '2d'
    if (mode === '3d') addLine.clear()
    canvas.style.display = mode === '2d' ? 'block' : 'none'
    // 用 board3d-host.view-off，避免 display:block 破坏 absolute 铺满导致滚动条。
    if (host3d) {
      host3d.classList.toggle('view-off', mode !== '3d')
      // offline.css 曾写死 #pcb-3d{display:none}；显式同步避免 class 未覆盖。
      host3d.style.display = mode === '3d' ? 'block' : 'none'
      host3d.style.background = theme === 'light' ? '#ffffff' : '#1f2226'
    }
    root.querySelectorAll('[data-mode]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-mode') === mode)
    })
    if (mode === '3d') {
      void rebuild3d().then(() => {
        // 从隐藏到可见后需下一帧再量尺寸，否则 clientWidth=0。
        requestAnimationFrame(() => {
          view3d?.resize?.()
          requestAnimationFrame(() => view3d?.resize?.())
        })
      })
    } else schedulePaint()
  }

  const bandSvg = document.getElementById('pcb-select-band')
  const bandRect = document.getElementById('pcb-select-band-rect')
  const bandX1 = document.getElementById('pcb-select-band-x1')
  const bandX2 = document.getElementById('pcb-select-band-x2')

  function syncBandSvg() {
    if (!bandSvg || !bandRect) return
    if (band.kind !== 'rect' || band.w < 2 || band.h < 2) {
      bandSvg.style.display = 'none'
      return
    }
    bandSvg.style.display = 'block'
    bandRect.setAttribute('x', String(band.x))
    bandRect.setAttribute('y', String(band.y))
    bandRect.setAttribute('width', String(band.w))
    bandRect.setAttribute('height', String(band.h))
    bandRect.classList.toggle('contain', !!band.contain)
    if (bandX1) {
      bandX1.setAttribute('x1', String(band.x))
      bandX1.setAttribute('y1', String(band.y))
      bandX1.setAttribute('x2', String(band.x + band.w))
      bandX1.setAttribute('y2', String(band.y + band.h))
    }
    if (bandX2) {
      bandX2.setAttribute('x1', String(band.x + band.w))
      bandX2.setAttribute('y1', String(band.y))
      bandX2.setAttribute('x2', String(band.x))
      bandX2.setAttribute('y2', String(band.y + band.h))
    }
  }

  function hideCtxMenu() {
    if (ctxMenuEl) {
      ctxMenuEl.style.display = 'none'
      ctxMenuEl.setAttribute('aria-hidden', 'true')
    }
    const cancel = cancelCtxMenu
    cancelCtxMenu = null
    cancel?.()
  }

  function showCtxMenu(clientX, clientY) {
    if (!ctxMenuEl) {
      ctxMenuEl = document.getElementById('pcb-ctx-menu')
    }
    if (!ctxMenuEl) return
    const zh = lang !== 'en'
    const items = [
      { label: zh ? '选择重叠对象' : 'Select overlapped', action: 'select-overlapped' },
      { label: zh ? '选择下一个' : 'Select next', action: 'select-next' },
      { sep: true },
      { label: zh ? '适应窗口' : 'Fit', action: 'fit' },
      { label: zh ? '放大' : 'Zoom in', action: 'zoomin' },
      { label: zh ? '缩小' : 'Zoom out', action: 'zoomout' },
      { sep: true },
      { label: mode === '3d' ? (zh ? '切到 2D' : '2D view') : (zh ? '切到 3D' : '3D view'), action: 'toggle-mode' },
      { label: zh ? '翻转显示' : 'Flip view', action: 'flip' },
      { sep: true },
      { label: zh ? '清除选择' : 'Clear selection', action: 'deselect-all' },
    ]
    renderCtxMenu(items, clientX, clientY, (it) => runCtxAction(it.action))
  }

  // 画布和插件共用菜单容器，打开新菜单时取消旧菜单的等待结果。
  function renderCtxMenu(items, clientX, clientY, select) {
    hideCtxMenu()
    ctxMenuEl ||= document.getElementById('pcb-ctx-menu')
    if (!ctxMenuEl || !items.length) return false
    ctxMenuEl.innerHTML = ''
    for (const it of items) {
      if (it.sep) {
        const s = document.createElement('div')
        s.className = 'pcb-ctx-sep'
        ctxMenuEl.appendChild(s)
        continue
      }
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'pcb-ctx-item'
      b.textContent = it.label
      b.addEventListener('click', () => {
        cancelCtxMenu = null
        hideCtxMenu()
        select(it)
      })
      ctxMenuEl.appendChild(b)
    }
    ctxMenuEl.style.display = 'block'
    ctxMenuEl.setAttribute('aria-hidden', 'false')
    const vw = window.innerWidth || 800
    const vh = window.innerHeight || 600
    const mw = ctxMenuEl.offsetWidth || 160
    const mh = ctxMenuEl.offsetHeight || 200
    ctxMenuEl.style.left = `${Math.max(0, Math.min(clientX, vw - mw - 8))}px`
    ctxMenuEl.style.top = `${Math.max(0, Math.min(clientY, vh - mh - 8))}px`
    return true
  }

  /** @param {{items?: string[], x?: number, y?: number}} request 插件菜单项及视口坐标。 */
  function showPluginContextMenu(request) {
    const cancel = { ok: false, cancel: true, tapIndex: -1, label: '' }
    const items = (request.items || []).map((label, tapIndex) => ({ label, tapIndex }))
    return new Promise((resolve) => {
      const shown = renderCtxMenu(items, request.x ?? 0, request.y ?? 0, (item) => {
        resolve({ ok: true, cancel: false, ...item })
      })
      if (!shown) resolve(cancel)
      else cancelCtxMenu = () => resolve(cancel)
    })
  }

  function runCtxAction(action) {
    if (action === 'fit') return fit()
    if (action === 'zoomin') return zoomAt(1.25, canvas.clientWidth / 2, canvas.clientHeight / 2)
    if (action === 'zoomout') return zoomAt(1 / 1.25, canvas.clientWidth / 2, canvas.clientHeight / 2)
    if (action === 'toggle-mode') return setMode(mode === '3d' ? '2d' : '3d')
    if (action === 'flip') {
      viewMirror = !viewMirror
      applyChrome()
      rn.invalidate()
      schedulePaint()
      if (mode === '3d') view3d?.setBotFaceUp?.(viewMirror)
      return
    }
    if (action === 'deselect-all') {
      applySelection(new Set(), [])
      highlightNet = ''
      setStatus(lang === 'en' ? 'Selection cleared' : '已清除选择')
      return
    }
    if (action === 'setup-layer-stack') {
      void openLayerStack()
      return
    }
    if (action === 'setup-constraints') {
      void openConstraints()
      return
    }
    if (action === 'select-overlapped' || action === 'select-next') {
      if (!lastPickStack.length) {
        setStatus(lang === 'en' ? 'No stacked hits' : '无叠放命中')
        return
      }
      if (action === 'select-overlapped') {
        const keys = new Set()
        for (const h of lastPickStack) if (h?.key) keys.add(h.key)
        applySelection(keys, lastPickStack)
        setStatus((lang === 'en' ? 'Stacked: ' : '叠放: ') + lastPickStack.length)
        return
      }
      lastPickIndex = (lastPickIndex + 1) % lastPickStack.length
      const top = lastPickStack[lastPickIndex]
      applySelection(new Set([top.key]), [top])
      setStatus((lang === 'en' ? 'Next: ' : '下一个: ') + (top.label || top.key))
    }
  }

  /** 打开 LayerStack 插件（WebView 直接跑 builtin.layer_stack）。 */
  async function openLayerStack() {
    try {
      if (!jsPluginHost) {
        await tryStartPlugins()
      }
      if (!jsPluginHost?.startLayerStack) {
        setStatus(lang === 'en' ? 'LayerStack host unavailable' : 'LayerStack 宿主不可用')
        return
      }
      setStatus(lang === 'en' ? 'Opening Layer Stack…' : '正在打开层叠…')
      await jsPluginHost.startLayerStack()
    } catch (e) {
      console.warn('[boot] LayerStack', e)
      setStatus('LayerStack: ' + (e?.message || e))
    }
  }

  /** 打开 ConstraintsDemo 约束模态（真插件 HQML）。 */
  async function openConstraints() {
    try {
      if (!jsPluginHost) {
        await tryStartPlugins()
      }
      if (!jsPluginHost?.startConstraints) {
        setStatus(lang === 'en' ? 'Constraints host unavailable' : '约束宿主不可用')
        return
      }
      setStatus(lang === 'en' ? 'Opening Constraints…' : '正在打开约束…')
      await jsPluginHost.startConstraints()
    } catch (e) {
      console.warn('[boot] Constraints', e)
      setStatus('Constraints: ' + (e?.message || e))
    }
  }

  /** 打开当前 Lite 工程的重铺铜面板。 */
  async function openCopperRepour() {
    try {
      if (!cfg.session || cfg.readonly !== false) {
        setStatus(lang === 'en' ? 'Open an editable PCB project first' : '请先打开可编辑的 PCB 工程')
        return
      }
      if (!jsPluginHost) await tryStartPlugins()
      if (!jsPluginHost?.startCopperRepour) throw new Error('重铺铜插件不可用')
      await jsPluginHost.startCopperRepour()
    } catch (error) {
      setStatus(String(error?.message || error))
    }
  }

  const copperControls = $('#pcb-copper-draw-controls')
  const copperFinish = $('#pcb-copper-draw-finish')
  const copperUndo = $('#pcb-copper-draw-undo')
  const copperStatus = $('#pcb-copper-draw-status')
  let copperDraft = null

  function paintCopperOutline() {
    const shape = $('#pcb-copper-outline')
    if (!shape) return
    const points = copperDraft?.outline || []
    const bounds = scene?.bounds
    shape.setAttribute('points', bounds && mode === '2d' ? points.map(({ x, y }) => {
      const px = view.ox + (x - bounds.min_x) * view.scale
      return `${viewMirror ? canvas.clientWidth - px : px},${view.oy + (bounds.max_y - y) * view.scale}`
    }).join(' ') : '')
  }

  function clearCopperDraft() {
    copperDraft = null
    if (copperControls) copperControls.hidden = true
    canvas.style.cursor = ''
    paintCopperOutline()
  }

  function syncCopperControls(message = '') {
    if (!copperDraft) return
    const { outline, busy } = copperDraft
    copperFinish.disabled = !!busy || outline.length < 3
    copperUndo.disabled = !!busy || !outline.length
    copperStatus.textContent = message || `已添加 ${outline.length} 个顶点${outline.length < 3 ? '，至少需要 3 个' : ''}`
  }

  function undoCopperVertex() {
    if (!copperDraft || copperDraft.busy) return
    copperDraft.outline.pop()
    syncCopperControls()
    paintCopperOutline()
  }

  async function submitCopperDraft() {
    const draft = copperDraft
    if (!draft || draft.busy || draft.outline.length < 3) return
    if (draft.session !== cfg.session) {
      clearCopperDraft()
      setStatus('工程已切换，请重新绘制铜区')
      return
    }
    draft.busy = true
    syncCopperControls('正在计算铜面…')
    try {
      const response = await fetch(draft.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ layer: draft.layer, netId: draft.netId, outline: draft.outline }),
      })
      const result = await response.json()
      if (!response.ok || !result.ok) throw new Error(result.error || '新建铜区失败')
      clearCopperDraft()
      pinStatus(`铺铜完成，${result.islands} 个铜岛，${result.holes} 个孔`)
    } catch (error) {
      draft.busy = false
      syncCopperControls(`铺铜失败：${String(error?.message || error)}`)
    }
  }

  async function startCopperCreate() {
    if (!cfg.session || cfg.readonly !== false || !scene?.bounds) {
      setStatus('请先打开可编辑的 PCB 工程')
      return
    }
    if (copperDraft || $('#pcb-copper-create-options')) return
    const session = cfg.session
    const endpoint = '/api/pcb/copper/create?' + new URLSearchParams({ session })
    try {
      const response = await fetch(endpoint)
      const result = await response.json()
      if (!response.ok || !result.ok) throw new Error(result.error || '无法读取铜区选项')
      if (session !== cfg.session || $('#pcb-copper-create-options')) return
      const dialog = document.createElement('dialog')
      dialog.id = 'pcb-copper-create-options'
      dialog.innerHTML = '<form method="dialog"><h2>新建实心铜区</h2><p><label>铜层 <select name="layer"></select></label></p><p><label>网络 <select name="net"></select></label></p><p role="status"></p><button value="cancel">取消</button> <button value="draw">开始绘制</button></form>'
      const layer = dialog.querySelector('[name=layer]')
      const net = dialog.querySelector('[name=net]')
      for (const row of result.layers) {
        const name = row.name || `层 ${row.id}`
        const option = new Option(row.occupied ? `${name}（已有铜区）` : name, row.id)
        option.disabled = !!row.occupied
        layer.add(option)
      }
      layer.selectedIndex = result.layers.findIndex(row => !row.occupied)
      net.add(new Option('无网络', '0'))
      for (const row of result.nets) net.add(new Option(row.name, row.id))
      dialog.querySelector('[value=draw]').disabled = layer.selectedIndex < 0
      if (layer.selectedIndex < 0) dialog.querySelector('[role=status]').textContent = '没有可用铜层。已有铜区可通过「面 → 重铺」更新。'
      dialog.addEventListener('close', () => {
        dialog.remove()
        if (dialog.returnValue !== 'draw' || session !== cfg.session) return
        setMode('2d')
        addLine.clear()
        copperDraft = { session, endpoint, outline: [], layer: Number(layer.value), netId: net.value }
        copperControls.hidden = false
        syncCopperControls()
        canvas.style.cursor = 'crosshair'
      }, { once: true })
      document.body.append(dialog)
      dialog.showModal()
    } catch (error) {
      setStatus(String(error?.message || error))
    }
  }

  copperFinish?.addEventListener('click', () => void submitCopperDraft())
  copperUndo?.addEventListener('click', undoCopperVertex)
  $('#pcb-copper-draw-cancel')?.addEventListener('click', () => { if (!copperDraft?.busy) clearCopperDraft() })

  // Pointer wiring：左键框选/点选；中键拖动画布；空格/Alt+左键平移；右键菜单
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      zoomAt(wheelZoomFactor(e, canvas.clientHeight), e.offsetX, e.offsetY)
    },
    { passive: false }
  )
  // 禁止中键自动滚动/默认手势，保证中键只用于平移。
  canvas.addEventListener('auxclick', (e) => {
    if (e.button === 1) e.preventDefault()
  })
  canvas.addEventListener('mousedown', (e) => {
    if (e.button === 1) e.preventDefault()
  })
  window.addEventListener('keydown', (e) => {
    const typing = e.target?.closest?.('input, textarea, select, dialog, [contenteditable]')
    if (!e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey && !typing && copperDraft &&
        ['Escape', 'Enter', 'Backspace'].includes(e.key) && !(e.key === 'Enter' && e.target.tagName === 'BUTTON')) {
      e.preventDefault()
      if (!copperDraft.busy) {
        if (e.key === 'Escape') clearCopperDraft()
        else if (e.key === 'Enter') void submitCopperDraft()
        else undoCopperVertex()
      }
      return
    }
    if (!e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey &&
        !typing && addLine.key(e.key)) {
      e.preventDefault()
      return
    }
    if (e.key === 'Escape') hideCtxMenu()
    if (e.code === 'Space') spacePan = true
  })
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') spacePan = false
  })
  canvas.addEventListener('pointerdown', (e) => {
    hideCtxMenu()
    const r = canvas.getBoundingClientRect()
    const sx = e.clientX - r.left
    const sy = e.clientY - r.top
    if (copperDraft && e.button === 0 && !spacePan && !e.altKey) {
      if (copperDraft.busy) return
      if (copperDraft.outline.length === 256) {
        syncCopperControls('铜区最多支持 256 个顶点')
        return
      }
      copperDraft.outline.push(screenToWorld(sx, sy))
      syncCopperControls()
      paintCopperOutline()
      return
    }
    view.dragging = true
    view.moved = false
    view.lastX = e.clientX
    view.lastY = e.clientY
    view.pressX = sx
    view.pressY = sy
    band.kind = ''
    syncBandSvg()
    // 中键（button===1）专门拖动画布；空格/Alt+左键亦可平移。
    const panBtn =
      e.button === 1 || (e.button === 0 && (spacePan || e.altKey))
    if (panBtn) {
      if (e.button === 1) e.preventDefault()
      view.mode = 'pan'
      canvas.style.cursor = 'grabbing'
      canvas.setPointerCapture?.(e.pointerId)
      return
    }
    if (e.button === 2) {
      // 右键：短按菜单；拖动则平移
      view.mode = 'rmb'
      canvas.setPointerCapture?.(e.pointerId)
      return
    }
    if (e.button !== 0) {
      view.dragging = false
      return
    }
    if (addLine.active) {
      view.mode = 'add-line'
      canvas.setPointerCapture?.(e.pointerId)
      return
    }
    view.mode = 'box'
    band.kind = 'rect'
    band.x = sx
    band.y = sy
    band.w = 0
    band.h = 0
    band.contain = false
    canvas.setPointerCapture?.(e.pointerId)
  })
  canvas.addEventListener('pointermove', (e) => {
    const r = canvas.getBoundingClientRect()
    const sx = e.clientX - r.left
    const sy = e.clientY - r.top
    if (addLine.active && (!view.dragging || view.mode === 'add-line')) {
      addLine.move(screenToWorld(sx, sy))
    }
    if (rulerActive && pluginHost && !view.dragging) {
      pluginHost.onCanvasMove(screenToWorld(sx, sy))
    }
    if (!view.dragging) return
    const dx = e.clientX - view.lastX
    const dy = e.clientY - view.lastY
    if (Math.hypot(sx - view.pressX, sy - view.pressY) >= DRAG_THRESH_PX) view.moved = true
    view.lastX = e.clientX
    view.lastY = e.clientY
    if (view.mode === 'pan' || (view.mode === 'rmb' && view.moved)) {
      if (view.mode === 'rmb') view.mode = 'pan'
      view.ox += viewMirror ? -dx : dx
      view.oy += dy
      markInteract()
      schedulePaint()
      return
    }
    if (view.mode === 'box') {
      band.x = Math.min(view.pressX, sx)
      band.y = Math.min(view.pressY, sy)
      band.w = Math.abs(sx - view.pressX)
      band.h = Math.abs(sy - view.pressY)
      band.contain = sx < view.pressX
      syncBandSvg()
    }
  })
  function endDrag(e) {
    if (!view.dragging) return
    const mode0 = view.mode
    const moved = view.moved
    const pressX = view.pressX
    const pressY = view.pressY
    view.dragging = false
    view.mode = ''
    band.kind = ''
    canvas.style.cursor = addLine.active ? 'crosshair' : ''
    syncBandSvg()
    try {
      canvas.releasePointerCapture?.(e.pointerId)
    } catch {
      /* ignore */
    }
    const r = canvas.getBoundingClientRect()
    const sx = e.clientX != null ? e.clientX - r.left : pressX
    const sy = e.clientY != null ? e.clientY - r.top : pressY
    if (e.type === 'pointercancel' || mode0 === 'pan') return
    if (mode0 === 'add-line') {
      if (!moved) addLine.click(screenToWorld(sx, sy))
      return
    }
    if (mode0 === 'rmb') {
      if (!moved) showCtxMenu(e.clientX, e.clientY)
      return
    }
    if (rulerActive && pluginHost && !moved) {
      pluginHost.onCanvasClick(screenToWorld(sx, sy), e.buttons || 0)
      schedulePaint()
      return
    }
    if (mode0 === 'box') {
      if (!moved || Math.hypot(sx - pressX, sy - pressY) < DRAG_THRESH_PX) {
        onPick(sx, sy)
        return
      }
      const a = screenToWorld(pressX, pressY)
      const b = screenToWorld(sx, sy)
      const boxMode = boxModeFromDrag(pressX, sx)
      const hits = pickInRect(scene, pickCtx(), { x1: a.x, y1: a.y, x2: b.x, y2: b.y }, boxMode)
      const keys = new Set()
      for (const h of hits) if (h?.key) keys.add(h.key)
      applySelection(keys, hits)
      const tag = boxMode === BoxMode.Contain ? (lang === 'en' ? 'Contain' : '包含') : lang === 'en' ? 'Intersect' : '触及'
      setStatus(`${tag}: ${hits.length}`)
      return
    }
    if (!moved) onPick(sx, sy)
  }
  canvas.addEventListener('pointerleave', () => addLine.move(null))
  canvas.addEventListener('pointerup', endDrag)
  canvas.addEventListener('pointercancel', endDrag)
  // 屏蔽浏览器默认右键；自定义菜单走 showCtxMenu
  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault()
  })
  host3d?.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    if (!view.moved) showCtxMenu(e.clientX, e.clientY)
  })
  document.addEventListener('contextmenu', (e) => {
    // HQML / 面板内也禁系统菜单；插件若自绘菜单可 stopPropagation
    e.preventDefault()
  })
  document.addEventListener('pointerdown', (e) => {
    if (ctxMenuEl && ctxMenuEl.style.display !== 'none' && !ctxMenuEl.contains(e.target)) {
      hideCtxMenu()
    }
  })

  root.querySelectorAll('[data-mode]').forEach((b) => {
    b.addEventListener('click', () => setMode(b.getAttribute('data-mode')))
  })
  $('#btn-fit')?.addEventListener('click', fit)
  $('#btn-zin')?.addEventListener('click', () =>
    zoomAt(1.25, canvas.clientWidth / 2, canvas.clientHeight / 2)
  )
  $('#btn-zout')?.addEventListener('click', () =>
    zoomAt(1 / 1.25, canvas.clientWidth / 2, canvas.clientHeight / 2)
  )
  const pluginPanel = $('#pcb-plugin-panel')
  if (!readonly && rulerBtn && pluginPanel) {
    pluginHost = createWebGoWasmHost({
      panelMount: pluginPanel,
      canvas,
      getView: () => ({
        scale: view.scale,
        ox: view.ox,
        oy: view.oy,
        bounds: scene?.bounds || { min_x: 0, min_y: 0, max_x: 0, max_y: 0 },
      }),
      onStatus: setStatus,
      onInvalidate: () => schedulePaint(),
    })
    function stopRulerUi() {
      pluginHost?.stopRuler?.()
      rulerActive = false
      rulerBtn.classList.remove('active')
      applyChrome()
    }
    rulerBtn.addEventListener('click', () => {
      void (async () => {
        try {
          if (rulerActive || pluginHost?.isRulerActive?.()) {
            stopRulerUi()
            setStatus(lang === 'en' ? 'Ruler exited' : '已退出尺子')
            return
          }
          addLine.clear()
          await pluginHost.startRuler()
          rulerActive = true
          rulerBtn.classList.add('active')
          setRightDockTab('command')
          setStatus(lang === 'en' ? 'Ruler: click two points (Esc to exit)' : '尺子：点击两点（Esc 退出）')
        } catch (e) {
          setStatus('Ruler error: ' + (e?.message || e))
          console.error(e)
        }
      })()
    })
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && (rulerActive || pluginHost?.isRulerActive?.())) {
        e.preventDefault()
        stopRulerUi()
        setStatus(lang === 'en' ? 'Ruler exited' : '已退出尺子')
      }
    })
  }
  $('#btn-layer-stack')?.addEventListener('click', () => {
    void openLayerStack()
  })
  $('#btn-theme')?.addEventListener('click', () => {
    theme = theme === 'dark' ? 'light' : 'dark'
    viewColors.background = theme === 'light' ? '#ffffff' : '#050607'
    // Keep VIEW_TREE background swatch in sync for display panel.
    for (const g of VIEW_TREE) {
      if (g.id !== 'system_color') continue
      for (const n of g.children || []) {
        if (n.id === 'background') n.color = viewColors.background
      }
    }
    applyChrome()
    panels?.renderViewOptions?.()
    rn.invalidate()
    schedulePaint()
    if (mode === '3d') view3d?.resize?.()
  })
  $('#btn-lang')?.addEventListener('click', () => {
    lang = lang === 'zh' ? 'en' : 'zh'
    applyChrome()
    panels?.applyI18n?.()
    panels?.refresh?.()
  })
  $('#btn-flip')?.addEventListener('click', () => {
    viewMirror = !viewMirror
    applyChrome()
    const t = I18N[lang] || I18N.zh
    setStatus(viewMirror ? t.flipBot : t.flipTop)
    rn.invalidate()
    schedulePaint()
    if (mode === '3d') view3d?.setBotFaceUp?.(viewMirror)
  })
  $('#sel-unit')?.addEventListener('change', (e) => {
    const next = e?.target?.value
    if (!UNIT_FROM_MM[next]) return
    unit = next
    try {
      localStorage.setItem('pcbview.unit', unit)
    } catch {
      /* ignore */
    }
    applyChrome()
    panels?.refresh?.()
  })
  const bodyEl = $('#pcb-body') || root?.querySelector('.body')
  function wireDrawer(btnId, collapsedClass, openGlyph, closeGlyph) {
    const btn = $(btnId)
    if (!btn || !bodyEl) return
    btn.addEventListener('click', () => {
      const on = bodyEl.classList.toggle(collapsedClass)
      btn.textContent = on ? openGlyph : closeGlyph
      btn.title = on ? (lang === 'zh' ? '展开面板' : 'Expand') : lang === 'zh' ? '折叠面板' : 'Collapse'
      rn.invalidate()
      schedulePaint()
      if (mode === '3d') view3d?.resize?.()
    })
  }
  wireDrawer('#btn-drawer-left', 'left-collapsed', '›', '‹')
  wireDrawer('#btn-drawer-right', 'right-collapsed', '‹', '›')

  /** 右侧底栏：命令 / 属性（对齐 PCB_V5 右侧 dock 切换）。 */
  function setRightDockTab(tab) {
    const id = String(tab || 'property')
    document.querySelectorAll('#right-dock-tabs [data-dock-right]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-dock-right') === id)
    })
    // 只切换右侧 dock 栈内 pane，勿动 LayerStack 等 HQML 内部的 .right-pane。
    document.querySelectorAll('.right-stack > .right-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.getAttribute('data-right-pane') === id)
    })
  }
  document.querySelectorAll('#right-dock-tabs [data-dock-right]').forEach((b) => {
    b.addEventListener('click', () => setRightDockTab(b.getAttribute('data-dock-right')))
  })
  setRightDockTab('property')

  /** 顶栏菜单（MENU_BAR → 下拉）。 */
  function buildMenubar() {
    const bar = $('#pcb-menubar')
    if (!bar) return
    bar.innerHTML = ''
    const closeAll = () => {
      bar.querySelectorAll('.menu-root.open').forEach((n) => n.classList.remove('open'))
      bar.querySelectorAll('.menu-popup').forEach((p) => {
        p.hidden = true
        if (p.classList.contains('nested')) p.style.display = 'none'
      })
    }
    for (const menu of MENU_BAR) {
      const rootMenu = document.createElement('div')
      rootMenu.className = 'menu-root'
      const label = document.createElement('button')
      label.type = 'button'
      label.className = 'menu-label'
      label.textContent = menu.label
      label.addEventListener('click', (e) => {
        e.stopPropagation()
        const open = rootMenu.classList.contains('open')
        closeAll()
        bar.querySelectorAll('.menu-popup').forEach((p) => {
          p.hidden = true
        })
        if (!open) {
          rootMenu.classList.add('open')
          popup.hidden = false
        }
      })
      const popup = document.createElement('div')
      popup.className = 'menu-popup'
      // 默认隐藏；仅 .menu-root.open 时由 CSS 显示，避免菜单全展开。
      popup.hidden = true
      for (const item of menu.items || []) {
        if (item.sep) {
          popup.appendChild(Object.assign(document.createElement('div'), { className: 'menu-sep' }))
          continue
        }
        if (item.children) {
          const sub = document.createElement('div')
          sub.className = 'menu-sub'
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'menu-item has-sub'
          btn.innerHTML = `<span>${item.label}</span><span class="menu-caret">›</span>`
          const nested = document.createElement('div')
          nested.className = 'menu-popup nested'
          nested.hidden = true
          nested.style.display = 'none'
          for (const child of item.children) {
            if (child.sep) {
              nested.appendChild(Object.assign(document.createElement('div'), { className: 'menu-sep' }))
              continue
            }
            const cb = document.createElement('button')
            cb.type = 'button'
            cb.className = 'menu-item'
            cb.textContent = child.label
            cb.disabled = !!child.disabled
            cb.addEventListener('click', () => {
              closeAll()
              if (child.action) runMenuAction(child.action)
            })
            nested.appendChild(cb)
          }
          sub.addEventListener('mouseenter', () => {
            nested.hidden = false
            nested.style.display = 'block'
          })
          sub.addEventListener('mouseleave', () => {
            nested.hidden = true
            nested.style.display = 'none'
          })
          sub.appendChild(btn)
          sub.appendChild(nested)
          popup.appendChild(sub)
          continue
        }
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'menu-item'
        btn.textContent = item.label
        btn.disabled = !!item.disabled
        btn.addEventListener('click', () => {
          closeAll()
          if (item.action) runMenuAction(item.action)
        })
        popup.appendChild(btn)
      }
      rootMenu.appendChild(label)
      rootMenu.appendChild(popup)
      bar.appendChild(rootMenu)
    }
    document.addEventListener('click', closeAll)
  }

  /** 导出 Gerber zip（无对话框；走 /api/pcb/gerber）。 */
  async function exportGerberZip() {
    const u = new URL(String(sceneUrl || ''), location.origin)
    const session = u.searchParams.get('session') || ''
    const boardPath = boardPathOf()
    if (!session && !boardPath) {
      setStatus(lang === 'en' ? 'No board for Gerber export' : '无板文件，无法导出 Gerber')
      return
    }
    setStatus(lang === 'en' ? 'Exporting Gerber…' : '正在导出 Gerber…')
    try {
      const q = new URLSearchParams()
      if (session) q.set('session', session)
      else if (boardPath) q.set('path', boardPath)
      // 按工程启发式选 KiCad/Altium/Allegro 导出参数集
      q.set('vendor', 'auto')
      const res = await fetch('/api/pcb/gerber?' + q.toString(), { method: 'GET' })
      if (!res.ok) {
        let msg = 'HTTP ' + res.status
        try {
          const j = await res.json()
          if (j && j.error) msg = String(j.error)
        } catch {
          try {
            msg = await res.text()
          } catch {
            /* ignore */
          }
        }
        throw new Error(msg)
      }
      const blob = await res.blob()
      const name =
        (boardPath ? String(boardPath).split(/[/\\]/).pop() : 'board')
          .replace(/\.(hqpcbx?|pcb)$/i, '') + '.gerbers.zip'
      const a = document.createElement('a')
      const href = URL.createObjectURL(blob)
      a.href = href
      a.download = name
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(href), 2000)
      setStatus(lang === 'en' ? 'Gerber zip downloaded' : 'Gerber 已下载')
    } catch (e) {
      setStatus(
        (lang === 'en' ? 'Gerber export failed: ' : 'Gerber 导出失败: ') +
          (e && e.message ? e.message : String(e))
      )
    }
  }

  let projectFileInput = null
  let choosingProject = false
  /** 菜单打开的源文件。handle 可写回同一文件；input 回退时没有句柄。 */
  let openedSource = null

  function suggestedSaveName(name) {
    const base = String(name || 'project').replace(/\.hqpcbx$/i, '') || 'project'
    return base + '_另存.hqpcbx'
  }

  function readonlySaveMessage(name) {
    return `源文件为只读，不能保存。可以另存为 ${suggestedSaveName(name)}。`
  }

  function pickProjectSource() {
    if (typeof window.showOpenFilePicker === 'function') {
      return window.showOpenFilePicker({
        multiple: false,
        types: [{ description: 'HQPCB', accept: { 'application/octet-stream': ['.hqpcbx'] } }],
      }).then(async (handles) => {
        const handle = handles && handles[0]
        if (!handle) return null
        const file = await handle.getFile()
        return { file, handle }
      }).catch((error) => {
        if (error && error.name === 'AbortError') return null
        throw error
      })
    }
    return chooseProjectFile().then((file) => (file ? { file, handle: null } : null))
  }

  async function writeProjectFile(handle, text) {
    const writable = await handle.createWritable()
    await writable.write(text)
    await writable.close()
  }

  function downloadHqpcbx(name, text) {
    const blob = new Blob([text], { type: 'application/octet-stream' })
    const a = document.createElement('a')
    const href = URL.createObjectURL(blob)
    a.href = href
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(href), 2000)
  }

  function rememberSavedSource(name, handle, detached) {
    openedSource = { name, handle: handle || null, detached: !!detached }
    cfg.title = name
    document.title = name
    const titleEl = $('#pcb-title')
    if (titleEl) titleEl.textContent = name
  }

  function currentSession() {
    return cfg.session || new URLSearchParams(location.search).get('session') || ''
  }

  function currentProjectName() {
    return (openedSource && openedSource.name) || cfg.title || 'project.hqpcbx'
  }

  function hqpcbxFileTypes() {
    return [{ description: 'HQPCB', accept: { 'application/octet-stream': ['.hqpcbx'] } }]
  }

  /** 必须在点击当次同步调用，否则浏览器会丢掉用户手势。 */
  function pickSaveTarget(suggested) {
    if (typeof window.showSaveFilePicker !== 'function') return Promise.resolve({ missing: true })
    try {
      return window.showSaveFilePicker({
        suggestedName: suggested,
        types: hqpcbxFileTypes(),
      }).then((handle) => ({ handle })).catch((error) => {
        if (error && error.name === 'AbortError') return { cancelled: true }
        return { missing: true }
      })
    } catch {
      return Promise.resolve({ missing: true })
    }
  }

  async function requestProjectText(session, exportOnly) {
    const res = await fetch('/api/pcb/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ session, returnText: true, exportOnly: !!exportOnly }),
    })
    const body = await res.json().catch(() => null)
    const text = body && typeof body.text === 'string' ? body.text : ''
    return { res, body, text }
  }

  /** 只读或无法写回时，提示另存为给定的 .hqpcbx 名称。按钮点击才写文件。 */
  function askSaveAs(message, suggested, text) {
    pinStatus(message)
    const box = $('#pcb-open-progress')
    const label = box && box.querySelector('.open-progress-text')
    const fill = box && box.querySelector('.open-progress-fill')
    if (box) {
      box.hidden = false
      box.dataset.kind = 'fail'
    }
    if (fill) fill.style.width = '100%'
    if (label) label.textContent = message
    if (!box || !text) return
    box.querySelectorAll('.open-saveas').forEach((node) => node.remove())
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'open-saveas'
    button.textContent = '另存为 ' + suggested
    button.style.cssText = 'flex:0 0 auto;height:18px;padding:0 8px;font-size:11px;cursor:pointer'
    button.addEventListener('click', async () => {
      button.disabled = true
      try {
        if (typeof window.showSaveFilePicker === 'function') {
          const handle = await window.showSaveFilePicker({
            suggestedName: suggested,
            types: [{ description: 'HQPCB', accept: { 'application/octet-stream': ['.hqpcbx'] } }],
          })
          await writeProjectFile(handle, text)
          rememberSavedSource(handle.name || suggested, handle, true)
          pinStatus('已另存为 ' + (handle.name || suggested))
          if (label) label.textContent = '已另存为 ' + (handle.name || suggested)
          button.remove()
          return
        }
      } catch (error) {
        if (error && error.name === 'AbortError') {
          button.disabled = false
          return
        }
      }
      downloadHqpcbx(suggested, text)
      pinStatus('已另存为 ' + suggested)
      if (label) label.textContent = '已另存为 ' + suggested
      button.remove()
    })
    box.appendChild(button)
  }

  /** 同一个文件框重复使用。每次新建 display:none 的 input，第二次选择经常不触发 change。 */
  function chooseProjectFile() {
    if (!projectFileInput) {
      projectFileInput = document.createElement('input')
      projectFileInput.type = 'file'
      projectFileInput.accept = '.hqpcbx,.HQPCBX'
      projectFileInput.tabIndex = -1
      projectFileInput.setAttribute('aria-hidden', 'true')
      projectFileInput.style.cssText = 'position:fixed;left:-1000px;top:0;width:32px;height:32px;opacity:0.01'
      document.body.appendChild(projectFileInput)
    }
    const input = projectFileInput
    return new Promise((resolve) => {
      let settled = false
      const finish = (file) => {
        if (settled) return
        settled = true
        input.removeEventListener('change', onChange)
        input.removeEventListener('cancel', onCancel)
        resolve(file || null)
      }
      const onChange = () => {
        const file = input.files && input.files[0]
        input.value = ''
        finish(file || null)
      }
      // cancel 有时会紧挨着 change 先到。延后一拍，避免把刚选中的文件丢掉。
      const onCancel = () => setTimeout(() => finish(null), 0)
      input.addEventListener('change', onChange)
      input.addEventListener('cancel', onCancel)
      input.value = ''
      input.click()
    })
  }

  async function bindSceneEvents() {
    if (typeof requestReload?.close === 'function') {
      try { requestReload.close() } catch { /* previous session */ }
    }
    if (!String(sceneUrl).startsWith('/api/pcb/scene')) return
    const { connectSceneEvents } = await import('/sceneSync.js')
    let patchFrame = 0
    requestReload = connectSceneEvents(cfg.session || '', () => scene, (next) => {
      view.ox += (next.bounds.min_x - scene.bounds.min_x) * view.scale
      view.oy += (scene.bounds.max_y - next.bounds.max_y) * view.scale
      if (selectionHits.length && ['vias', 'traces', 'pads', 'paths', 'texts', 'coppers', 'outlines']
        .some((key) => next[key]?.length !== scene[key]?.length)) applySelection([], [])
      lastPickStack = []
      scene = next
      if (!patchFrame) patchFrame = requestAnimationFrame(() => {
        patchFrame = 0
        ensureDefaultLayerOn(scene)
        rn.invalidate()
        panels.refresh()
        jsPluginHost?.notifySelectionChanged?.()
        displaySceneStatus()
        paint()
        if (mode === '3d') void rebuild3d()
      })
    }, reloadFromUrl, enterFrozenReadonly)
  }

  /** 文件 → 打开：选择 .hqpcbx，交给 /api/pcb/open 做完整性、建表、导入和 RTree。 */
  function openHqpcbxFromMenu() {
    if (choosingProject) return
    choosingProject = true
    const pending = pickProjectSource()
    void (async () => {
      try {
        const picked = await pending
        const file = picked && picked.file
        if (!file) return
        openedSource = { name: file.name, handle: picked.handle || null }
        const sizeLabel = !file.size
          ? ''
          : file.size < 1048576
            ? Math.max(1, Math.round(file.size / 1024)) + ' KB'
            : (file.size / 1048576).toFixed(1) + ' MB'
        await showOpenProgress(12, `正在读取 ${file.name}${sizeLabel ? '（' + sizeLabel + '）' : ''}…`)
        const text = await file.text()
        await showOpenProgress(36, `正在检查并导入 ${file.name}…`)
        const res = await fetch('/api/pcb/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ name: file.name, text }),
        })
        const body = await res.json().catch(() => null)
        const message = body && body.message ? String(body.message) : '打开工程文件失败。'
        const detail = body && body.detail ? String(body.detail) : ''
        if (!(body && body.ok && body.session && body.session.viewUrl)) {
          await showOpenProgress(100, detail ? message + ' ' + detail : message, 'fail')
          pinStatus(detail ? message + ' ' + detail : message)
          return
        }
        const viewUrl = new URL(body.session.viewUrl, location.origin)
        const session = viewUrl.searchParams.get('session') || ''
        cfg.sceneUrl = '/api/pcb/scene?session=' + encodeURIComponent(session)
        addLine.clear()
        pluginCurrentLayerId = null
        panels.state.currentLayerId = null
        sessionClosed = false
        cfg.session = session
        readonly = body.session.readonly === true || viewUrl.searchParams.get('readonly') === '1'
        cfg.readonly = readonly
        if (roEl) {
          roEl.style.display = readonly ? '' : 'none'
          if (readonly) roEl.textContent = isEn ? 'Read-only' : '只读'
        }
        if (rulerBtn) rulerBtn.style.display = readonly ? 'none' : ''
        cfg.title = file.name
        sceneUrl = cfg.sceneUrl
        window.__PCBVIEW__ = cfg
        const titleEl = $('#pcb-title')
        if (titleEl) titleEl.textContent = file.name
        document.title = file.name
        try { history.pushState(null, '', viewUrl.pathname + viewUrl.search) } catch { /* ignore */ }
        if (typeof requestReload?.close === 'function') {
          try { requestReload.close() } catch { /* previous session */ }
        }
        await showOpenProgress(68, `正在加载画面 ${file.name}…`)
        const next = await loadNdjson(sceneUrl, (msg) => {
          const s = String(msg || '')
          if (s.startsWith('parse')) void showOpenProgress(90, `正在解析画面 ${file.name}…`)
          else if (s.startsWith('recv')) void showOpenProgress(80, `正在接收画面 ${s.slice(5)}…`)
        })
        openNotice = message
        await applyLoadedScene(next)
        const rows = body.rowCount != null ? ` · ${body.rowCount} 行` : ''
        const index = body.rtreeCount != null ? ` · 索引 ${body.rtreeCount}` : ''
        await showOpenProgress(100, message + rows + index, 'ok')
        pinStatus(message + rows + index)
        await bindSceneEvents()
      } catch {
        await showOpenProgress(100, '打开工程文件失败。', 'fail')
        pinStatus('打开工程文件失败。')
      } finally {
        choosingProject = false
      }
    })()
  }

  /** 文件 → 另存为：把当前工程写到用户选定的另一个 .hqpcbx，不改源文件。 */
  function saveAsHqpcbxFromMenu() {
    const session = currentSession()
    if (!session) {
      pinStatus('没有打开的工程，不能另存为。')
      return
    }
    const suggested = suggestedSaveName(currentProjectName())
    const pending = pickSaveTarget(suggested)
    void (async () => {
      try {
        const picked = await pending
        if (picked && picked.cancelled) return
        await showOpenProgress(40, '正在另存为…')
        const { text } = await requestProjectText(session, true)
        if (!text.includes('file:finish')) {
          await showOpenProgress(100, '另存为失败。', 'fail')
          pinStatus('另存为失败。')
          return
        }
        const handle = picked && picked.handle
        const name = (handle && handle.name) || suggested
        if (handle) {
          await writeProjectFile(handle, text)
          rememberSavedSource(name, handle, true)
        } else {
          downloadHqpcbx(name, text)
        }
        await showOpenProgress(100, '已另存为 ' + name, 'ok')
        pinStatus('已另存为 ' + name)
      } catch (error) {
        if (error && error.name === 'AbortError') return
        await showOpenProgress(100, '另存为失败。', 'fail')
        pinStatus('另存为失败。')
      }
    })()
  }

  /** 文件 → 保存：写回打开时的同一 .hqpcbx。只读则提示另存为给定名称。 */
  function saveHqpcbxFromMenu() {
    const session = currentSession()
    if (!session) {
      pinStatus('没有打开的工程，不能保存。')
      return
    }
    void (async () => {
      try {
        const detached = !!(openedSource && openedSource.detached && openedSource.handle)
        await showOpenProgress(40, '正在保存…')
        if (detached) {
          const { text } = await requestProjectText(session, true)
          if (!text.includes('file:finish')) {
            await showOpenProgress(100, '保存失败。', 'fail')
            pinStatus('保存失败。')
            return
          }
          try {
            await writeProjectFile(openedSource.handle, text)
            await showOpenProgress(100, '已保存 ' + openedSource.name, 'ok')
            pinStatus('已保存 ' + openedSource.name)
          } catch (error) {
            if (error && error.name === 'AbortError') return
            askSaveAs(readonlySaveMessage(openedSource.name), suggestedSaveName(openedSource.name), text)
          }
          return
        }
        const { res, body, text } = await requestProjectText(session, false)
        const sourceName = currentProjectName()
        if (body && body.readonly) {
          askSaveAs(
            body.message || readonlySaveMessage(sourceName),
            body.suggestedName || suggestedSaveName(sourceName),
            body.text || '',
          )
          return
        }
        if (!res.ok || !body || body.ok === false) {
          const message = (body && (body.message || body.error)) || '保存失败。'
          await showOpenProgress(100, message, 'fail')
          pinStatus(message)
          return
        }
        if (!text.includes('file:finish')) {
          await showOpenProgress(100, '保存失败。', 'fail')
          pinStatus('保存失败。')
          return
        }
        if (openedSource && openedSource.handle) {
          try {
            await writeProjectFile(openedSource.handle, text)
            await showOpenProgress(100, '已保存 ' + sourceName, 'ok')
            pinStatus('已保存 ' + sourceName)
            return
          } catch (error) {
            if (error && error.name === 'AbortError') return
            askSaveAs(readonlySaveMessage(sourceName), suggestedSaveName(sourceName), text)
            return
          }
        }
        if (openedSource && !openedSource.handle) {
          askSaveAs(
            `不能写回源文件。可以另存为 ${suggestedSaveName(sourceName)}。`,
            suggestedSaveName(sourceName),
            text,
          )
          return
        }
        const savedPath = body.saved && body.saved.path ? String(body.saved.path) : sourceName
        const savedName = savedPath.split(/[/\\]/).pop() || sourceName
        await showOpenProgress(100, '已保存 ' + savedName, 'ok')
        pinStatus('已保存 ' + savedName)
      } catch {
        await showOpenProgress(100, '保存失败。', 'fail')
        pinStatus('保存失败。')
      }
    })()
  }

  function runMenuAction(action) {
    if (action === 'open-hqpcbx') return void openHqpcbxFromMenu()
    if (action === 'save-hqpcbx') return void saveHqpcbxFromMenu()
    if (action === 'save-as-hqpcbx') return void saveAsHqpcbxFromMenu()
    if (action === 'reload') return void requestReload()
    if (action === 'exit') {
      try {
        window.close()
      } catch {
        /* ignore */
      }
      return
    }
    if (action === 'export-gerber') return void exportGerberZip()
    if (action === 'setup-layer-stack') return void openLayerStack()
    if (action === 'setup-constraints') return void openConstraints()
    if (action === 'copper-repour') return void openCopperRepour()
    if (action === 'copper-create') return void startCopperCreate()
    if (action === 'add-line') {
      if (copperDraft) return setStatus(lang === 'en' ? 'Finish or cancel the copper outline first' : '请先完成或取消铜区绘制')
      if (mode !== '2d') setMode('2d')
      if (rulerActive || pluginHost?.isRulerActive?.()) {
        pluginHost?.stopRuler?.()
        rulerActive = false
        rulerBtn?.classList.remove('active')
      }
      return addLine.start()
    }
    if (action === 'view-3d') return setMode(mode === '3d' ? '2d' : '3d')
    if (action === 'flip-view') {
      viewMirror = !viewMirror
      applyChrome()
      rn.invalidate()
      schedulePaint()
      if (mode === '3d') view3d?.setBotFaceUp?.(viewMirror)
      return
    }
    if (action === 'zoomall' || action === 'zoomcenter') return fit()
    if (action === 'zoomin') return zoomAt(1.25, canvas.clientWidth / 2, canvas.clientHeight / 2)
    if (action === 'zoomout') return zoomAt(1 / 1.25, canvas.clientWidth / 2, canvas.clientHeight / 2)
    runCtxAction(action)
  }
  buildMenubar()

  /** 指针坐标 → 状态栏。 */
  function updateStatusXy(sx, sy) {
    const el = $('#sb-xy')
    if (!el || !scene) return
    const w = screenToWorld(sx, sy)
    const fx = (Number(w.x) * (UNIT_FROM_MM[unit] || 1)).toFixed(UNIT_DIGITS[unit] ?? 3)
    const fy = (Number(w.y) * (UNIT_FROM_MM[unit] || 1)).toFixed(UNIT_DIGITS[unit] ?? 3)
    el.textContent = `X: ${fx}  Y: ${fy}`
  }
  canvas.addEventListener('pointermove', (e) => {
    const r = canvas.getBoundingClientRect()
    updateStatusXy(e.clientX - r.left, e.clientY - r.top)
  })

  applyChrome()
  applyHqThemeVars(theme)

  new ResizeObserver(() => {
    rn.invalidate()
    schedulePaint()
  }).observe(canvas)

  async function loadEmbeddedGzBase64(b64) {
    setStatus('decode scene…')
    const u8 = b64ToU8(b64)
    // 标记离线包并释放 cfg 里的巨大 base64，避免与解压缓冲双份常驻。
    try {
      cfg.offlineEmbedded = true
      if (cfg.sceneGzBase64) cfg.sceneGzBase64 = ''
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 0))
    setStatus('inflate scene…')
    const plain = await inflateIfNeeded(u8)
    setStatus('parse NDJSON…')
    const text = new TextDecoder().decode(plain)
    return parseNdjsonTextAsync(text, setStatus)
  }

  const panelsHost = {
    getScene: () => scene,
    layerOn,
    layerSel,
    layerColor,
    sel,
    viewOn,
    viewColors,
    pluginLayers: false,
    getLang: () => lang,
    getTheme: () => theme,
    getUnit: () => unit,
    fmtLen,
    invalidate: () => {
      rn.invalidate()
      schedulePaint()
      if (mode === '3d') rebuild3d()
    },
    getSelectedKeys: () => selectedKeys,
    setSelection: (keys, hits) => applySelection(keys, hits),
    focusWorld,
    highlightNet: (net) => {
      highlightNet = net || ''
      schedulePaint()
    },
  }
  // 层/显示项 + 属性均走插件 HQML；panels.js 仅作离线回退。
  panelsHost.pluginLayers = true
  panelsHost.pluginProps = true
  panels = createPanels(panelsHost)

  async function tryStartPlugins() {
    const mount = $('#panel-layers') || $('#pcb-layers')
    const propMount = $('#pcb-props') || $('#panel-props')
    const browserMount = $('#panel-browser')
    if (!mount) return false
    // 单文件：有 jsPluginStaticGzip 则走嵌入插件；否则回退 panels.js。
    const offlinePack = !!(
      cfg.offlineEmbedded || cfg.sceneGzBase64 || cfg.sceneText || cfg.meshByDefGzip
    )
    const hasEmbed =
      !!(cfg.jsPluginStaticGzip && typeof cfg.jsPluginStaticGzip === 'object' &&
        Object.keys(cfg.jsPluginStaticGzip).length)
    if (offlinePack && !hasEmbed) {
      panelsHost.pluginLayers = false
      panelsHost.pluginProps = false
      panelsHost.pluginBrowser = false
      return false
    }
    try {
      panelsHost.pluginLayers = true
      panelsHost.pluginProps = true
      panelsHost.pluginBrowser = true
      mount.innerHTML = ''
      jsPluginHost = createWebJsPluginHost({
        panelMount: mount,
        commandMount: pluginPanel,
        onOpenCommandPanel: () => {
          if (rulerActive || pluginHost?.isRulerActive?.()) {
            pluginHost?.stopRuler?.()
            rulerActive = false
            rulerBtn?.classList.remove('active')
          }
          if (bodyEl?.classList.contains('right-collapsed')) $('#btn-drawer-right')?.click()
          setRightDockTab('command')
        },
        onCloseCommandPanel: () => setRightDockTab('property'),
        propertyMount: propMount,
        browserMount,
        showContextMenu: showPluginContextMenu,
        getScene: () => scene,
        layerOn,
        layerSel,
        layerColor,
        layerFill,
        layerFillStyle,
        viewOn,
        viewColors,
        getSelectionHits: () => selectionHits,
        buildPropertyWebPayload,
        getTheme: () => theme,
        getLang: () => lang,
        onInvalidate: () => {
          rn.invalidate()
          schedulePaint()
          if (mode === '3d') rebuild3d()
        },
        onBackgroundColor: (hex) => {
          viewColors.background = hex
          if (canvas) canvas.style.background = hex
          applyChrome()
        },
        onViewGray: (on) => {
          viewGrayPaint = !!on
          try {
            if (typeof window !== 'undefined') {
              window.__PCBVIEW__ = Object.assign({}, window.__PCBVIEW__ || {}, { viewGray: !!on })
            }
          } catch {
            /* ignore */
          }
          schedulePaint()
        },
        onCurrentLayer: (id) => {
          pluginCurrentLayerId = id
          setStatus((lang === 'en' ? 'Current layer: ' : '当前层: ') + id)
        },
        onStatus: setStatus,
        // ObjectBrowser 页内开关 → panels.state.ob（画布 dim 读这里）。
        onObOptions: (next) => {
          if (!panels?.state?.ob || !next) return
          if (next.dim != null) panels.state.ob.dim = !!next.dim
          if (next.select != null) panels.state.ob.select = !!next.select
          if (next.zoom != null) panels.state.ob.zoom = !!next.zoom
          if (next.clear != null) panels.state.ob.clear = !!next.clear
          schedulePaint()
        },
        // ObjectBrowser 选中/定位：写 selection + 可选缩放。
        onObSelect: (req) => {
          if (!req) return
          const mode = String(req.mode || 'replace')
          if (mode !== 'none') {
            const nextKeys =
              mode === 'append'
                ? new Set([...(selectedKeys || []), ...(req.keys || [])])
                : new Set(req.keys || [])
            const nextHits =
              mode === 'append'
                ? [...(selectionHits || []), ...(req.hits || [])]
                : req.hits || []
            applySelection(nextKeys, nextHits)
            const netHit = (req.hits || []).find((h) => h && h.net)
            if (netHit && netHit.net) highlightNet = String(netHit.net)
          }
          if (req.dim === true && panels?.state?.ob) panels.state.ob.dim = true
          if (req.dim === false && panels?.state?.ob) panels.state.ob.dim = false
          if (req.zoom && req.hits && req.hits[0] && typeof focusWorld === 'function') {
            const h = req.hits[0]
            if (h.x != null && h.y != null) focusWorld(h.x, h.y, 8)
          }
          schedulePaint()
        },
      })
      await jsPluginHost.startLeftPanel()
      try {
        await jsPluginHost.startProperty()
      } catch (pe) {
        console.warn('[boot] Property plugin', pe)
        setStatus('Property: ' + (pe?.message || pe))
        // 超时后 HQML 仍可能异步挂上；勿立刻回退 HTML，否则会盖掉 .web-hqml-root。
        const propEl = $('#pcb-props') || $('#panel-props')
        const hqmlOk = !!(propEl && propEl.querySelector('.web-hqml-root'))
        if (hqmlOk || jsPluginHost?.isPropertyStarted?.()) {
          panelsHost.pluginProps = true
        } else {
          panelsHost.pluginProps = false
        }
      }
      const hasObEmbed = !!(
        cfg.jsPluginStaticGzip &&
        cfg.jsPluginStaticGzip['builtin.object_browser']
      )
      if (browserMount && (!offlinePack || hasObEmbed)) {
        try {
          await jsPluginHost.startObjectBrowser()
        } catch (be) {
          console.warn('[boot] ObjectBrowser plugin', be)
          if (!offlinePack) {
            setStatus('ObjectBrowser: ' + (be?.message || be))
          }
          const hqmlOk = !!(browserMount && browserMount.querySelector('.web-hqml-root'))
          panelsHost.pluginBrowser = !!(hqmlOk || jsPluginHost?.isObjectBrowserStarted?.())
        }
      }
      jsPluginHost.notifyChrome?.({ theme, lang })
      return true
    } catch (e) {
      console.warn('[boot] LeftPanel JS plugin unavailable', e)
      setStatus('LeftPanel: ' + (e?.message || e))
      jsPluginHost = null
      if (offlinePack && !hasEmbed) {
        panelsHost.pluginLayers = false
        panelsHost.pluginProps = false
        panelsHost.pluginBrowser = false
      } else if (offlinePack) {
        // 嵌入加载失败：回退 panels.js，避免空白层树。
        panelsHost.pluginLayers = false
        panelsHost.pluginProps = false
        panelsHost.pluginBrowser = false
      } else {
        panelsHost.pluginLayers = true
        mount.innerHTML = `<div class="muted" style="padding:12px">${
          lang === 'en' ? 'LeftPanel plugin failed to load' : 'LeftPanel 插件加载失败'
        }<br/><code style="font-size:11px">${String(e?.message || e)}</code></div>`
      }
      return false
    }
  }

  let openNotice = new URLSearchParams(location.search).get('openNotice') || ''

  function displaySceneStatus() {
    const st = scene.stats || {}
    const stepN = (scene.components || []).filter((c) => c.has_step).length
    setStatus(
      `OK · traces=${st.traces ?? scene.traces?.length ?? 0} vias=${st.vias ?? scene.vias?.length ?? 0} pads=${st.pads ?? scene.pads?.length ?? 0}` +
        (stepN ? ` · step=${stepN}` : '')
    )
  }

  async function applyLoadedScene(next) {
    scene = next
    if (scene && !scene.browser) scene.browser = {}
    // 须在插件 query 前写入默认显隐，否则 LeftPanel 会把 Component Area 等全打开成杂框。
    ensureDefaultLayerOn(scene)
    // 大板优先首帧：先 fit+paint，再挂插件，缩短“白屏/卡死”体感。
    fit()
    displaySceneStatus()
    schedulePaint()
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

    // 首帧后再挂 LeftPanel / Property / ObjectBrowser。
    if (!jsPluginHost?.isStarted?.()) {
      await tryStartPlugins()
    } else if (jsPluginHost && !jsPluginHost.isPropertyStarted?.()) {
      try {
        panelsHost.pluginProps = true
        await jsPluginHost.startProperty()
      } catch (pe) {
        console.warn('[boot] Property retry', pe)
        const propEl = $('#pcb-props') || $('#panel-props')
        panelsHost.pluginProps = !!(
          jsPluginHost.isPropertyStarted?.()
          || (propEl && propEl.querySelector('.web-hqml-root'))
        )
      }
    }
    const offlinePack = !!(
      cfg.offlineEmbedded || cfg.sceneGzBase64 || cfg.sceneText || cfg.meshByDefGzip
    )
    const pluginOk = !!(jsPluginHost?.isStarted?.())
    panelsHost.pluginLayers = pluginOk
    if (jsPluginHost?.isPropertyStarted?.()) {
      panelsHost.pluginProps = true
    } else if (offlinePack && !pluginOk) {
      panelsHost.pluginProps = false
    }
    const hasObEmbed = !!(
      cfg.jsPluginStaticGzip &&
      cfg.jsPluginStaticGzip['builtin.object_browser']
    )
    if (
      jsPluginHost &&
      !jsPluginHost.isObjectBrowserStarted?.() &&
      ($('#panel-browser') || document.getElementById('panel-browser')) &&
      (!offlinePack || hasObEmbed)
    ) {
      try {
        await jsPluginHost.startObjectBrowser()
      } catch (be) {
        console.warn('[boot] ObjectBrowser retry', be)
      }
    }
    if (jsPluginHost?.isObjectBrowserStarted?.()) {
      panelsHost.pluginBrowser = true
    } else if (offlinePack && !pluginOk) {
      panelsHost.pluginBrowser = false
    }
    panels.refresh()
    jsPluginHost?.notifySelectionChanged?.()
    schedulePaint()
    if (openNotice) {
      const notice = openNotice
      openNotice = ''
      setStatus(notice)
    }
  }

  async function reloadFromUrl() {
    if (cfg.offlineEmbedded || cfg.sceneGzBase64 || cfg.sceneText) return
    try {
      setStatus('Reloading scene…')
      const next = await loadNdjson(sceneUrl, setStatus)
      await applyLoadedScene(next)
    } catch (e) {
      setStatus('Reload error: ' + (e?.message || e))
      console.error(e)
      throw e
    }
  }

  try {
    setStatus('Loading scene…')
    let next
    if (cfg.sceneGzBase64) {
      next = await loadEmbeddedGzBase64(cfg.sceneGzBase64)
    } else if (cfg.sceneText) {
      next = parseNdjsonText(cfg.sceneText)
    } else {
      next = await loadNdjson(sceneUrl, setStatus)
    }
    await applyLoadedScene(next)
    if (String(sceneUrl).startsWith('/api/pcb/scene')) {
      const { connectSceneEvents } = await import('/sceneSync.js')
      let patchFrame = 0
      requestReload = connectSceneEvents(cfg.session || '', () => scene, next => {
        // The renderer uses the bounds corner as its origin. Preserve the user's camera.
        view.ox += (next.bounds.min_x - scene.bounds.min_x) * view.scale
        view.oy += (scene.bounds.max_y - next.bounds.max_y) * view.scale
        // Index-based picks no longer identify the same objects after insertions/deletions.
        if (selectionHits.length && ['vias', 'traces', 'pads', 'paths', 'texts', 'coppers', 'outlines']
          .some(key => next[key]?.length !== scene[key]?.length)) applySelection([], [])
        lastPickStack = []
        scene = next
        if (!patchFrame) patchFrame = requestAnimationFrame(() => {
          patchFrame = 0
          ensureDefaultLayerOn(scene)
          rn.invalidate()
          panels.refresh()
          jsPluginHost?.notifySelectionChanged?.()
          displaySceneStatus()
          paint()
          if (mode === '3d') void rebuild3d()
        })
      }, reloadFromUrl, enterFrozenReadonly)
    }
  } catch (e) {
    setStatus('Error: ' + (e?.message || e))
    console.error(e)
  }
}

main()
