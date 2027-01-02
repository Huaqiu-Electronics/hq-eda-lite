/**
 * Offline PCBView boot — Canvas/WebGL via vendored pcb-webview (Cloud architecture).
 * Loads stream.ndjson(.gz), paints with createRnView, picks with select.js, 3D via board3dFrom2d.
 */
import { drcStatus } from './drcStatus.mjs'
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
import { VIEW_TREE, MENU_BAR, defaultLayerVisible } from './webview/pcbViewConstants.js'
import { createBoardSaver } from './webview/boardSave.js'
import {
  buildPropertyRows,
  propertySelectionCountText,
  propertyTypeLabel,
} from './webview/property.js'
import { createPanels } from './panels.js'
import { createWebGoWasmHost } from './webview/webGoWasm.js'
import { createWebJsPluginHost } from './webview/webJsPlugin.js'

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
  const setStatus = (t) => {
    if (status) status.textContent = t
  }

  const cfg = window.__PCBVIEW__ || {}
  const sceneUrl = cfg.sceneUrl || './stream.ndjson.gz'
  const title = cfg.title || 'PCBView'
  const readonly = cfg.readonly !== false
  document.title = title
  const titleEl = $('#pcb-title')
  if (titleEl) titleEl.textContent = title
  const roEl = $('#pcb-readonly')
  const isEn = cfg.lang === 'en'
  const saver = createBoardSaver(cfg, setStatus, titleEl)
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

  function enterFrozenReadonly() {
    saver.freeze()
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
    updateFontFallbacks()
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
    updateDrawer('left')
    updateDrawer('right')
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
    if (mode === '3d') return view3d?.fit?.()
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
    renderDrcMarks()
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
    try {
      const pagePath = new URLSearchParams(location.search || '').get('path')
      if (pagePath) return pagePath
    } catch {
      /* ignore */
    }
    const u = String((window.__PCBVIEW__ || cfg).sceneUrl || cfg.sceneUrl || '')
    try {
      const q = new URL(u, location.origin).searchParams.get('path')
      if (q) return q
    } catch {
      /* ignore */
    }
    return String(cfg.boardPath || cfg.path || '')
  }


  function bindBoardSession(session) {
    if (!session?.id) return
    cfg.session = String(session.id)
    cfg.sceneUrl = '/api/pcb/scene?session=' + encodeURIComponent(cfg.session)
    if (session.board) cfg.path = String(session.board)
    window.__PCBVIEW__ = Object.assign({}, window.__PCBVIEW__ || {}, {
      session: cfg.session,
      sceneUrl: cfg.sceneUrl,
      path: cfg.path || boardPathOf(),
    })
    try {
      const u = new URL(location.href)
      u.searchParams.set('session', cfg.session)
      const board = session.board || boardPathOf()
      if (board) u.searchParams.set('path', board)
      history.replaceState(null, '', u.pathname + u.search)
    } catch {
      /* ignore */
    }
  }

  /** 网页用 path= 打开时补建会话，否则 DRC / 设置没有 session。 */
  async function ensureBoardSession() {
    if (drcSessionId()) return drcSessionId()
    const board = boardPathOf()
    if (!board) return ''
    const res = await fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ board, readonly: cfg.readonly === true }),
    })
    const j = await res.json().catch(() => null)
    if (!res.ok || !j?.session?.id) {
      throw new Error((j && (j.error || j.message)) || 'HTTP ' + res.status)
    }
    bindBoardSession(j.session)
    return String(j.session.id)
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
    // 使用与当前 2D 场景相同的会话，支持仅有 session 的未保存工程。
    const query = drcApiQuery()
    if (query) return '/api/pcb/step?' + query + '&def=' + encodeURIComponent(String(defId))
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
    const livePath = !cfgAll.offlineEmbedded && !!drcApiQuery()
    // 在线 WebView：预拉 occt；有 path 即走真 STEP API。
    // 单文件预览只使用随 HTML 内嵌的资源，不从离线脚本 URL 加载 OCCT。
    if (!cfgAll.offlineEmbedded && (livePath || !hasBaked)) {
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
    if (mode !== '2d') renderDrcMarks()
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

  // ───────────── DRC（检查 → DRC / 查看 / 设置）─────────────
  // 对应 PCB_V5 check.drc / check.view / DRC Settings：按勾选条目执行，结果弹表格 + 画布标记。
  const drc = {
    rows: [],
    meta: null,
    sel: -1,
    running: false,
    dlg: null,
    settingsDlg: null,
    svg: null,
    busy: null,
    error: '',
    settings: null,
    settingsDraft: null,
    settingsTab: 'conductor',
    settingsSel: { conductor: 0, nonConductor: 0 },
    layerFilter: 'all',
    colFilters: null,
    colMenu: null,
    colWidths: null,
    viewGeom: null,
  }
  const DRC_COL_DEFAULT_WIDTHS = [44, 130, 190, 70, 70, 60, 60, 80, 80, 80, 60, 210, 80]
  const DRC_COL_MIN_WIDTH = 28
  const DRC_IMPLEMENTED = new Set([
    'Different net clearance',
    'Same net clearance',
    'Isolated copper',
    'Route keepin',
    'Route keepout',
    'Board cutout',
    'Cavity',
    'Hole',
  ])
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const escHtml = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

  function drcSessionId() {
    if (cfg.session) return String(cfg.session)
    try {
      const pageSid = new URLSearchParams(location.search || '').get('session')
      if (pageSid) return pageSid
    } catch {
      /* ignore */
    }
    try {
      return new URL(String(sceneUrl || ''), location.origin).searchParams.get('session') || ''
    } catch {
      return ''
    }
  }

  function drcApiQuery() {
    const q = new URLSearchParams()
    const session = drcSessionId()
    if (session) q.set('session', session)
    const board = boardPathOf()
    if (board) q.set('path', board)
    return q.toString()
  }

  function drcDisplayLabel(name) {
    const map = {
      Silksceen: 'Silkscreen',
      'Silksceen solder': 'Silkscreen-solder',
      'Silksceen paste': 'Silkscreen-paste',
      'Silksceen Hole': 'Silkscreen-hole',
      'Route keepin': 'Route Keepin',
      'Route keepout': 'Route Keepout',
    }
    return map[name] || name
  }

  async function fetchDrcSettings() {
    await ensureBoardSession().catch(() => '')
    const query = drcApiQuery()
    if (!query) throw new Error(lang === 'en' ? 'No project session' : '无工程会话')
    const res = await fetch('/api/pcb/drc/settings?' + query)
    const j = await res.json().catch(() => null)
    if (!res.ok || !j || j.ok === false) throw new Error((j && (j.error || j.message)) || 'HTTP ' + res.status)
    if (j.session) bindBoardSession({ id: j.session, board: boardPathOf() })
    drc.settings = j.settings
    drc.settingsDraft = JSON.parse(JSON.stringify(j.settings))
    return j.settings
  }

  async function saveDrcSettings(settings) {
    await ensureBoardSession().catch(() => '')
    const query = drcApiQuery()
    if (!query) throw new Error(lang === 'en' ? 'No project session' : '无工程会话')
    const res = await fetch('/api/pcb/drc/settings?' + query, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings }),
    })
    const j = await res.json().catch(() => null)
    if (!res.ok || !j || j.ok === false) throw new Error((j && (j.error || j.message)) || 'HTTP ' + res.status)
    if (j.session) bindBoardSession({ id: j.session, board: boardPathOf() })
    drc.settings = j.settings
    drc.settingsDraft = JSON.parse(JSON.stringify(j.settings))
    return j.settings
  }

  function closeDrcSettingsDialog() {
    if (drc.settingsDlg) {
      drc.settingsDlg.remove()
      drc.settingsDlg = null
    }
  }

  function currentSettingsGroup() {
    const draft = drc.settingsDraft
    if (!draft) return []
    return drc.settingsTab === 'non-conductor' ? draft.m_vecNonConductorsInfos : draft.m_vecConductorsInfos
  }

  /** 勾选/取消整组规则（含子项），对齐 V5 All 行。 */
  function setGroupEnabled(group, enabled) {
    for (const row of group) {
      row.bEnable = !!enabled
      if (Array.isArray(row.vecSubInfos)) {
        for (const sub of row.vecSubInfos) sub.strValue = enabled ? 'true' : 'false'
      }
    }
  }

  function groupAllChecked(group) {
    return group.length > 0 && group.every((row) => !!row.bEnable)
  }

  function renderDrcSettingsBody(body) {
    const en = lang === 'en'
    const draft = drc.settingsDraft
    if (!draft) {
      body.innerHTML = '<p class="drc-empty soft">' + escHtml(en ? 'Loading…' : '加载中…') + '</p>'
      return
    }
    const group = currentSettingsGroup()
    const key = drc.settingsTab === 'non-conductor' ? 'nonConductor' : 'conductor'
    // UI 索引：0 = All，其后为实际规则（对齐 V5 isAll 首行）。
    const uiCount = group.length + 1
    let sel = Number(drc.settingsSel[key])
    if (!Number.isFinite(sel) || sel < 0 || sel >= uiCount) sel = 0
    drc.settingsSel[key] = sel
    const isAllSel = sel === 0
    const rule = isAllSel ? null : group[sel - 1]
    const subs = rule && Array.isArray(rule.vecSubInfos) ? rule.vecSubInfos : []
    const allOn = groupAllChecked(group)

    body.innerHTML = ''
    const tabs = document.createElement('div')
    tabs.className = 'drc-tabs'
    const mkTab = (id, label) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = label
      if (drc.settingsTab === id) b.classList.add('on')
      b.addEventListener('click', () => {
        drc.settingsTab = id
        renderDrcSettingsBody(body)
      })
      tabs.appendChild(b)
    }
    mkTab('conductor', en ? 'Conductor' : '导体')
    mkTab('non-conductor', en ? 'Non-conductor' : '非导体')
    const levelBtn = document.createElement('button')
    levelBtn.type = 'button'
    levelBtn.className = 'level-btn'
    levelBtn.textContent = en ? 'Levels' : '等级'
    levelBtn.addEventListener('click', () => openDrcLevelSettings(body))
    tabs.appendChild(levelBtn)
    body.appendChild(tabs)

    const pane = document.createElement('div')
    pane.className = 'settings-pane'
    const left = document.createElement('div')
    left.className = 'rule-list'

    const appendRuleRow = (opts) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'rule-row' + (opts.sel ? ' sel' : '') + (opts.isAll ? ' all-row' : '')
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = !!opts.checked
      cb.addEventListener('click', (e) => e.stopPropagation())
      cb.addEventListener('change', () => {
        opts.onCheck(cb.checked)
        renderDrcSettingsBody(body)
      })
      const lab = document.createElement('span')
      lab.className = 'rule-label' + (opts.na ? ' na' : '')
      lab.textContent = opts.label
      btn.append(cb, lab)
      btn.addEventListener('click', () => {
        drc.settingsSel[key] = opts.index
        renderDrcSettingsBody(body)
      })
      left.appendChild(btn)
    }

    appendRuleRow({
      index: 0,
      sel: isAllSel,
      isAll: true,
      checked: allOn,
      label: 'All',
      onCheck: (checked) => setGroupEnabled(group, checked),
    })
    group.forEach((row, i) => {
      const implemented = DRC_IMPLEMENTED.has(row.strName)
      appendRuleRow({
        index: i + 1,
        sel: sel === i + 1,
        checked: !!row.bEnable,
        na: !implemented,
        label: drcDisplayLabel(row.strName) + (implemented ? '' : en ? ' (N/A)' : ' (未实现)'),
        onCheck: (checked) => {
          row.bEnable = checked
          if (Array.isArray(row.vecSubInfos)) {
            for (const sub of row.vecSubInfos) sub.strValue = checked ? 'true' : 'false'
          }
        },
      })
    })

    const right = document.createElement('div')
    right.className = 'mapping-box'
    const title = document.createElement('p')
    title.className = 'mapping-title'
    title.textContent = isAllSel
      ? en
        ? 'Layer mapping'
        : '层映射'
      : rule
        ? drcDisplayLabel(rule.strName)
        : en
          ? 'Sub items'
          : '子项'
    right.appendChild(title)
    const mapList = document.createElement('div')
    mapList.className = 'mapping-list'
    if (isAllSel) {
      const note = document.createElement('p')
      note.className = 'drc-empty soft'
      note.textContent = en
        ? 'Select All to enable or disable every rule in this tab.'
        : '勾选 All 可一键启用/关闭本页全部检查项。'
      mapList.appendChild(note)
    } else if (!subs.length) {
      const note = document.createElement('p')
      note.className = 'drc-empty soft'
      note.textContent = en ? 'No sub-items for this rule.' : '该规则无子项。'
      mapList.appendChild(note)
    } else {
      subs.forEach((sub) => {
        const rowEl = document.createElement('label')
        rowEl.className = 'map-row'
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.checked = sub.strValue === 'true' || sub.strValue === '1'
        cb.disabled = !rule?.bEnable
        cb.addEventListener('change', () => {
          sub.strValue = cb.checked ? 'true' : 'false'
          if (rule && Array.isArray(rule.vecSubInfos)) {
            rule.bEnable = rule.vecSubInfos.some((s) => s.strValue === 'true' || s.strValue === '1')
            renderDrcSettingsBody(body)
          }
        })
        const lab = document.createElement('span')
        lab.className = 'rule-label'
        lab.textContent = drcDisplayLabel(sub.strName)
        rowEl.append(cb, lab)
        mapList.appendChild(rowEl)
      })
    }
    right.appendChild(mapList)
    pane.append(left, right)
    body.appendChild(pane)
  }

  function openDrcLevelSettings(parentBody) {
    const en = lang === 'en'
    const draft = drc.settingsDraft
    if (!draft) return
    const mask = document.createElement('div')
    mask.className = 'level-mask'
    const dlg = document.createElement('div')
    dlg.className = 'level-dlg'
    const head = document.createElement('div')
    head.className = 'drc-head'
    head.innerHTML = `<span class="drc-title">${escHtml(en ? 'DRC Levels' : 'DRC 等级阈值')}</span>`
    const body = document.createElement('div')
    body.className = 'level-body'
    const row = document.createElement('div')
    row.className = 'level-row'
    const mk = (badge, cls, key) => {
      const b = document.createElement('span')
      b.className = 'badge ' + cls
      b.textContent = badge
      const inp = document.createElement('input')
      inp.type = 'number'
      inp.value = String(draft[key] ?? 0)
      inp.addEventListener('change', () => {
        draft[key] = Number(inp.value) || 0
      })
      return [b, inp]
    }
    const [b1, i1] = mk('H', 'b1', 'm_nHighLevel')
    const [b2, i2] = mk('M', 'b2', 'm_nMediumLevel')
    const [b3, i3] = mk('L', 'b3', 'm_nLowLevel')
    const sym1 = document.createElement('span')
    sym1.className = 'sym'
    sym1.textContent = '≥'
    const sym2 = document.createElement('span')
    sym2.className = 'sym'
    sym2.textContent = '>'
    const sym3 = document.createElement('span')
    sym3.className = 'sym'
    sym3.textContent = '≥'
    row.append(b1, sym1, i1, b2, sym2, i2, b3, sym3, i3)
    body.appendChild(row)
    const foot = document.createElement('div')
    foot.className = 'drc-foot'
    const ok = document.createElement('button')
    ok.type = 'button'
    ok.className = 'chip'
    ok.textContent = en ? 'OK' : '确定'
    ok.addEventListener('click', () => {
      mask.remove()
      renderDrcSettingsBody(parentBody)
    })
    foot.appendChild(ok)
    dlg.append(head, body, foot)
    mask.appendChild(dlg)
    mask.addEventListener('click', (e) => {
      if (e.target === mask) mask.remove()
    })
    ;(drc.settingsDlg || document.body).appendChild(mask)
  }

  /** 打开 DRC Settings（对齐 V5 导体/非导体勾选页）。 */
  async function openDrcSettings() {
    const en = lang === 'en'
    closeDrcSettingsDialog()
    try {
      await ensureBoardSession()
    } catch (e) {
      setStatus((en ? 'DRC settings: ' : 'DRC 设置：') + (e?.message || e))
    }
    if (!drcSessionId() && !boardPathOf()) {
      setStatus(en ? 'DRC settings need a .hqpcbx session' : '无工程会话，无法打开 DRC 设置')
      return
    }
    const mask = document.createElement('div')
    mask.className = 'drc-mask'
    mask.style.cssText = 'background:rgba(0,0,0,.45);pointer-events:auto;align-items:center;justify-content:center;z-index:9998'
    const dlg = document.createElement('div')
    dlg.className = 'drc-dlg drc-settings-dlg'
    dlg.style.cssText = 'pointer-events:auto'
    const head = document.createElement('div')
    head.className = 'drc-head'
    head.innerHTML = `<span class="drc-title">${escHtml(en ? 'DRC Settings' : 'DRC 设置')}</span>`
    const x = document.createElement('button')
    x.type = 'button'
    x.className = 'drc-x'
    x.textContent = '×'
    x.addEventListener('click', closeDrcSettingsDialog)
    head.appendChild(x)
    const body = document.createElement('div')
    body.className = 'drc-body settings-body'
    body.textContent = en ? 'Loading…' : '加载中…'
    const foot = document.createElement('div')
    foot.className = 'drc-foot'
    const mk = (label, fn) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'chip'
      b.textContent = label
      b.addEventListener('click', fn)
      foot.appendChild(b)
      return b
    }
    mk(en ? 'Check' : '检查', async () => {
      try {
        await saveDrcSettings(drc.settingsDraft)
        closeDrcSettingsDialog()
        await runDrc()
      } catch (e) {
        setStatus('DRC settings: ' + (e?.message || e))
      }
    })
    mk(en ? 'Import' : '导入', () => {
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = 'application/json,.json'
      input.addEventListener('change', async () => {
        const file = input.files && input.files[0]
        if (!file) return
        try {
          const text = await file.text()
          const obj = JSON.parse(text)
          await saveDrcSettings(obj.settings || obj)
          renderDrcSettingsBody(body)
          setStatus(en ? 'DRC settings imported' : '已导入 DRC 设置')
        } catch (e) {
          setStatus('DRC import: ' + (e?.message || e))
        }
      })
      input.click()
    })
    mk(en ? 'Export' : '导出', () => {
      const blob = new Blob([JSON.stringify(drc.settingsDraft || {}, null, 4)], { type: 'application/json' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = 'drc_settings.json'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 2000)
    })
    mk(en ? 'Save' : '保存', async () => {
      try {
        await saveDrcSettings(drc.settingsDraft)
        setStatus(en ? 'DRC settings saved' : 'DRC 设置已保存')
      } catch (e) {
        setStatus('DRC save: ' + (e?.message || e))
      }
    })
    mk(en ? 'Cancel' : '取消', closeDrcSettingsDialog)
    dlg.append(head, body, foot)
    mask.appendChild(dlg)
    mask.addEventListener('click', (e) => {
      if (e.target === mask) closeDrcSettingsDialog()
    })
    document.body.appendChild(mask)
    drc.settingsDlg = mask
    try {
      await fetchDrcSettings()
      renderDrcSettingsBody(body)
    } catch (e) {
      body.textContent = (en ? 'Failed: ' : '加载失败：') + (e?.message || e)
    }
  }

  function ensureDrcSvg() {
    if (drc.svg) return drc.svg
    const host = canvas.parentElement
    if (!host) return null
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.id = 'pcb-drc-marks'
    svg.setAttribute('aria-hidden', 'true')
    svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:3;overflow:hidden;display:none'
    const highlights = document.createElementNS(SVG_NS, 'g')
    highlights.id = 'pcb-drc-highlights'
    const markers = document.createElementNS(SVG_NS, 'g')
    markers.id = 'pcb-drc-markers'
    svg.append(highlights, markers)
    host.appendChild(svg)
    drc.svg = svg
    return svg
  }

  /** 世界坐标(mm) → 画布屏幕像素（与 screenToWorld 互逆，含镜像翻转）。 */
  function worldToScreen(x, y) {
    const b = scene?.bounds
    if (!b) return null
    let sx = view.ox + (x - b.min_x) * view.scale
    if (viewMirror) sx = canvas.clientWidth - sx
    const sy = view.oy + (b.max_y - y) * view.scale
    return { x: sx, y: sy }
  }

  /** 在画布上重绘全部 DRC 标记（每次 paint 后调用）。 */
  function renderDrcMarks() {
    const svg = ensureDrcSvg()
    if (!svg) return
    if (mode !== '2d' || !drc.rows.length || !viewVisible('drc') || !scene) {
      svg.style.display = 'none'
      return
    }
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    const color = viewColors.drc || '#e74c3c'
    let out = ''
    drc.rows.forEach((row, i) => {
      if (!drcRowMatchesFilters(row)) return
      if (layerOn[row.layerId] === false) return
      const a = worldToScreen(row.ax, row.ay)
      const b = worldToScreen(row.bx, row.by)
      if (!a || !b) return
      const mx = (a.x + b.x) / 2
      const my = (a.y + b.y) / 2
      if (mx < -30 || my < -30 || mx > w + 30 || my > h + 30) return
      const sel = i === drc.sel
      const sw = sel ? 2.4 : 1.4
      const col = sel ? '#ffd400' : color
      const r = sel ? 13 : 9
      // 两最近点连线（缩放到可见时），圆圈标出违例位置，十字便于瞄准。
      if (Math.hypot(a.x - b.x, a.y - b.y) > 2) {
        out += `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${col}" stroke-width="${sw}"/>`
      }
      out += `<circle cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="${r}" fill="${sel ? 'rgba(255,212,0,0.18)' : 'rgba(231,76,60,0.12)'}" stroke="${col}" stroke-width="${sw}"/>`
      out += `<path d="M${(mx - r - 3).toFixed(1)} ${my.toFixed(1)}H${(mx + r + 3).toFixed(1)}M${mx.toFixed(1)} ${(my - r - 3).toFixed(1)}V${(my + r + 3).toFixed(1)}" stroke="${col}" stroke-width="1"/>`
    })
    svg.querySelector('#pcb-drc-markers').innerHTML = out
    renderDrcHighlight()
    svg.style.display = 'block'
  }

  function closeDrcColMenu() {
    if (drc.colMenu) {
      drc.colMenu.remove()
      drc.colMenu = null
    }
  }

  function closeDrcDialog() {
    closeDrcColMenu()
    if (drc.dlg) {
      drc.dlg.remove()
      drc.dlg = null
    }
  }

  const drcHighlightCache = new WeakMap()

  function drcNumber(v) {
    return String(Math.round(Number(v) * 1e6) / 1e6)
  }

  function drcRingPath(ring) {
    if (!ring || ring.length < 3) return ''
    return ring.map((p, i) => `${i ? 'L' : 'M'}${drcNumber(p[0])} ${drcNumber(p[1])}`).join('') + 'Z'
  }

  function drcCapsulePath(p) {
    const r = Math.max(0, Number(p.r) || 0)
    const n = drcNumber
    const dx = p.bx - p.ax
    const dy = p.by - p.ay
    const len = Math.hypot(dx, dy)
    if (len < 1e-9) {
      return `M${n(p.ax - r)} ${n(p.ay)}A${n(r)} ${n(r)} 0 1 0 ${n(p.ax + r)} ${n(p.ay)}A${n(r)} ${n(r)} 0 1 0 ${n(p.ax - r)} ${n(p.ay)}Z`
    }
    const nx = (-dy / len) * r
    const ny = (dx / len) * r
    return `M${n(p.ax + nx)} ${n(p.ay + ny)}L${n(p.bx + nx)} ${n(p.by + ny)}` +
      `A${n(r)} ${n(r)} 0 0 0 ${n(p.bx - nx)} ${n(p.by - ny)}` +
      `L${n(p.ax - nx)} ${n(p.ay - ny)}` +
      `A${n(r)} ${n(r)} 0 0 0 ${n(p.ax + nx)} ${n(p.ay + ny)}Z`
  }

  function buildDrcHighlight(objects) {
    const group = ensureDrcSvg()?.querySelector('#pcb-drc-highlights')
    if (!group) return
    const prepared = objects.filter((o) => o.parts && o.parts.length).map((obj) => {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      const add = (x, y, r = 0) => {
        minX = Math.min(minX, x - r)
        minY = Math.min(minY, y - r)
        maxX = Math.max(maxX, x + r)
        maxY = Math.max(maxY, y + r)
      }
      const paths = []
      for (const p of obj.parts) {
        if (p.t === 'cap') {
          add(p.ax, p.ay, p.r)
          add(p.bx, p.by, p.r)
          paths.push({ d: drcCapsulePath(p), poly: false })
        } else if (p.t === 'poly') {
          for (const ring of [...(p.rings || []), ...(p.holes || [])]) {
            for (const pt of ring) add(pt[0], pt[1])
          }
          paths.push({
            d: [...(p.rings || []), ...(p.holes || [])].map(drcRingPath).join(''),
            poly: true,
            part: p,
          })
        }
      }
      return { obj, paths, minX, minY, maxX, maxY, area: (maxX - minX) * (maxY - minY) }
    })
    // 大面积对象先绘制，避免遮住另一个较小的对象。
    prepared.sort((a, b) => b.area - a.area)

    let defs = ''
    let body = ''
    for (const item of prepared) {
      const side = item.obj.side === 'B' ? 'B' : 'A'
      const color = side === 'A' ? '#ff4df0' : '#00e5ff'
      const pattern = `pcb-drc-grid-${side}`
      const mask = `pcb-drc-mask-${side}`
      const outside = `pcb-drc-outside-${side}`
      const n = drcNumber
      const pad = 0.001
      const box = `x="${n(item.minX - pad)}" y="${n(item.minY - pad)}" width="${n(Math.max(0, item.maxX - item.minX) + pad * 2)}" height="${n(Math.max(0, item.maxY - item.minY) + pad * 2)}"`

      let shapes = ''
      let inverseShapes = ''
      let outlines = ''
      item.paths.forEach((p, i) => {
        const pathId = `pcb-drc-path-${side}-${i}`
        defs += `<path id="${pathId}" d="${p.d}"/>`
        outlines += `<use class="pcb-drc-outline" href="#${pathId}" fill="none" stroke="${color}" stroke-width="${3 / view.scale}" stroke-linejoin="round"/>`
        if (p.poly && p.part.rings.length > 1) {
          const sub = `pcb-drc-sub-${side}-${i}`
          const holes = (p.part.holes || []).map(drcRingPath).join('')
          defs += `<mask id="${sub}" maskUnits="userSpaceOnUse" ${box}>` +
            p.part.rings.map((r) => `<path d="${drcRingPath(r)}" fill="white" fill-rule="evenodd"/>`).join('') +
            (holes ? `<path d="${holes}" fill="black" fill-rule="evenodd"/>` : '') +
            `</mask>`
          shapes += `<rect ${box} fill="white" mask="url(#${sub})"/>`
          inverseShapes += `<rect ${box} fill="black" mask="url(#${sub})"/>`
        } else {
          shapes += `<use href="#${pathId}" fill="white" fill-rule="evenodd"/>`
          inverseShapes += `<use href="#${pathId}" fill="black" fill-rule="evenodd"/>`
        }
      })
      defs += `<pattern id="${pattern}" patternUnits="userSpaceOnUse" width="6" height="6">` +
        `<rect width="6" height="6" fill="${color}" fill-opacity="0.12"/>` +
        `<path d="M0 3H6M3 0V6" fill="none" stroke="${color}" stroke-width="1.25" stroke-opacity="0.65"/>` +
        `</pattern>` +
        `<mask id="${mask}" class="pcb-drc-viewport" maskUnits="userSpaceOnUse"><g class="pcb-drc-world">${shapes}</g></mask>` +
        `<mask id="${outside}" class="pcb-drc-viewport" maskUnits="userSpaceOnUse"><rect class="pcb-drc-viewport" fill="white"/><g class="pcb-drc-world">${inverseShapes}</g></mask>`
      body += `<g data-drc-side="${side}" data-drc-type="${escHtml(item.obj.type)}">` +
        `<rect class="pcb-drc-viewport" fill="url(#${pattern})" mask="url(#${mask})"/>` +
        `<g mask="url(#${outside})" opacity="0.85"><g class="pcb-drc-world">${outlines}</g></g>` +
        `</g>`
    }
    group.innerHTML = prepared.length ? `<defs>${defs}</defs>${body}` : ''
  }

  function renderDrcHighlight() {
    const group = drc.svg?.querySelector('#pcb-drc-highlights')
    if (!group) return
    const row = drc.rows[drc.sel]
    const h = drc.highlight
    if (!row || !h || h.row !== row || !drcRowMatchesFilters(row) || layerOn[row.layerId] === false) {
      group.style.display = 'none'
      return
    }
    if (group._drcHighlight !== h) {
      buildDrcHighlight(h.objects)
      group._drcHighlight = h
    }
    const b = scene?.bounds
    if (!b || !(view.scale > 0)) {
      group.style.display = 'none'
      return
    }
    const a = viewMirror ? -view.scale : view.scale
    const d = -view.scale
    const e = viewMirror ? canvas.clientWidth - view.ox + b.min_x * view.scale : view.ox - b.min_x * view.scale
    const f = view.oy + b.max_y * view.scale
    const transform = `matrix(${a} 0 0 ${d} ${e} ${f})`
    group.querySelectorAll('.pcb-drc-world').forEach((g) => g.setAttribute('transform', transform))
    group.querySelectorAll('.pcb-drc-outline').forEach((el) => el.setAttribute('stroke-width', String(3 / view.scale)))
    group.querySelectorAll('.pcb-drc-viewport').forEach((el) => {
      el.setAttribute('x', '0')
      el.setAttribute('y', '0')
      el.setAttribute('width', String(canvas.clientWidth))
      el.setAttribute('height', String(canvas.clientHeight))
    })
    group.style.display = ''
  }

  /** 选中 DRC 行，获取并高亮该违例涉及的两个对象。 */
  async function highlightDrcRow(row) {
    const token = (drc.highlightToken || 0) + 1
    drc.highlightToken = token
    drc.highlight = null
    if (!row || !scene) {
      schedulePaint()
      return
    }
    if (selectedKeys.size) applySelection(new Set(), [])
    const meta = drc.meta
    const cached = drcHighlightCache.get(row)
    if (cached) {
      drc.highlight = { row, objects: cached }
      schedulePaint()
      return
    }
    schedulePaint()
    try {
      const res = await fetch('/api/pcb/drc/highlight?' + drcApiQuery(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          highlightId: meta?.highlightId || '',
          row: {
            type: row.type,
            layerId: row.layerId,
            objectTypeA: row.objectTypeA,
            objectIdA: row.objectIdA,
            objectTypeB: row.objectTypeB,
            objectIdB: row.objectIdB,
          },
        }),
      })
      const j = await res.json().catch(() => null)
      if (!res.ok || !j || j.ok === false) throw new Error((j && (j.error || j.message)) || 'HTTP ' + res.status)
      const objects = Array.isArray(j.objects) ? j.objects : []
      drcHighlightCache.set(row, objects)
      if (meta && j.highlightId) meta.highlightId = j.highlightId
      if (token !== drc.highlightToken || drc.rows[drc.sel] !== row) return
      drc.highlight = { row, objects }
      if (objects.some((o) => !o.parts?.length)) {
        setStatus(lang === 'en' ? 'Some DRC object geometry is unavailable' : '部分 DRC 对象无法获取几何图形')
      }
      schedulePaint()
    } catch (e) {
      if (token !== drc.highlightToken) return
      console.warn('[boot] DRC highlight', e)
      setStatus((lang === 'en' ? 'DRC highlight failed: ' : 'DRC 高亮失败：') + String(e?.message || e))
    }
  }

  function selectDrcRow(i, focus) {
    drc.sel = i
    const row = drc.rows[i]
    if (drc.dlg) {
      drc.dlg.querySelectorAll('tbody tr').forEach((tr) => {
        tr.classList.toggle('sel', Number(tr.dataset.i) === i)
      })
      const cur = drc.dlg.querySelector('tbody tr.sel')
      if (cur && focus) cur.scrollIntoView({ block: 'nearest' })
    }
    highlightDrcRow(row)
    if (row && focus && Number.isFinite(row.ax) && Number.isFinite(row.ay)) {
      const bx = Number.isFinite(row.bx) ? row.bx : row.ax
      const by = Number.isFinite(row.by) ? row.by : row.ay
      focusWorld((row.ax + bx) / 2, (row.ay + by) / 2, 4)
    } else {
      schedulePaint()
    }
  }

  function clearDrcMarks() {
    drc.rows = []
    drc.meta = null
    drc.error = ''
    drc.sel = -1
    drc.highlight = null
    drc.highlightToken = (drc.highlightToken || 0) + 1
    closeDrcDialog()
    schedulePaint()
    setStatus(lang === 'en' ? 'DRC marks cleared' : '已清除 DRC 标记')
  }

  function drcSceneLayerName(id) {
    const n = Number(id)
    const L = (scene?.layers || []).find((x) => Number(x.id) === n)
    return L?.name || L?.title || (Number.isFinite(n) ? String(n) : '')
  }

  function drcRowLayerId(row) {
    if (row?.layerId != null && row.layerId !== '' && Number.isFinite(Number(row.layerId))) return Number(row.layerId)
    const name = String(row?.layer ?? '').trim()
    if (!name) return null
    const hit = (scene?.layers || []).find((x) => String(x.name || x.title || '') === name)
    if (hit && Number.isFinite(Number(hit.id))) return Number(hit.id)
    const asNum = Number(name)
    return Number.isFinite(asNum) ? asNum : null
  }

  function drcRowLayerLabel(row) {
    const id = drcRowLayerId(row)
    if (id != null) {
      const named = drcSceneLayerName(id)
      if (named) return named
    }
    return String(row?.layer ?? '').trim()
  }

  function drcLayerFilterKey(row) {
    const id = drcRowLayerId(row)
    if (id != null) return String(id)
    const label = drcRowLayerLabel(row)
    return label ? 'name:' + label : ''
  }

  function drcObjectLabel(row) {
    if (row.objectTypeA) {
      return [row.objectTypeA, row.objectTypeB].filter(Boolean).join(' / ')
    }
    return String(row.object ?? '').replace(/:-?\d+(?=\s*\/|$)/g, '')
  }

  const DRC_COL_FILTERS = [
    { idx: 1, key: 'type', value: (r) => String(r.type ?? '') },
    { idx: 2, key: 'object', value: (r) => drcObjectLabel(r) },
    { idx: 3, key: 'netA', value: (r) => String(r.netA ?? '') },
    { idx: 4, key: 'netB', value: (r) => String(r.netB ?? '') },
    { idx: 7, key: 'layer', value: (r) => drcLayerFilterKey(r), label: (r) => drcRowLayerLabel(r) || String(r.layer ?? '') },
    { idx: 8, key: 'actual', value: (r) => String(r.actualValue ?? '') },
    { idx: 9, key: 'rule', value: (r) => String(r.ruleValue ?? '') },
    { idx: 10, key: 'level', value: (r) => String(r.level ?? '') },
    { idx: 12, key: 'status', value: (r) => String(r.status ?? '') },
  ]

  function resetDrcColFilters() {
    drc.layerFilter = 'all'
    drc.colFilters = { type: 'all', object: 'all', netA: 'all', netB: 'all', layer: 'all', actual: 'all', rule: 'all', level: 'all', status: 'all' }
  }

  function drcColFilterDef(key) {
    return DRC_COL_FILTERS.find((c) => c.key === key)
  }

  function drcColFilterValue(row, key) {
    const def = drcColFilterDef(key)
    return def ? def.value(row) : ''
  }

  function drcColFilterLabel(row, key) {
    const def = drcColFilterDef(key)
    if (!def) return ''
    return def.label ? def.label(row) : def.value(row)
  }

  function drcFiltersActive() {
    const filters = drc.colFilters || {}
    return DRC_COL_FILTERS.some((c) => (filters[c.key] || 'all') !== 'all')
  }

  function drcRowMatchesFilters(row) {
    const filters = drc.colFilters || {}
    for (const col of DRC_COL_FILTERS) {
      const want = filters[col.key] || 'all'
      if (want === 'all') continue
      if (drcColFilterValue(row, col.key) !== want) return false
    }
    return true
  }

  function drcColFilterOptions(key) {
    const map = new Map()
    for (const row of drc.rows) {
      const value = drcColFilterValue(row, key)
      if (!value || map.has(value)) continue
      map.set(value, drcColFilterLabel(row, key) || value)
    }
    return [...map.entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1]), 'zh', { numeric: true }))
  }

  function drcLayerOptions() {
    const map = new Map()
    for (const row of drc.rows) {
      const key = drcLayerFilterKey(row)
      if (!key || map.has(key)) continue
      map.set(key, drcRowLayerLabel(row) || key)
    }
    return [...map.entries()].sort((a, b) => {
      const na = Number(a[0])
      const nb = Number(b[0])
      if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb
      return String(a[1]).localeCompare(String(b[1]), 'zh')
    })
  }

  function drcVisibleRows() {
    return drc.rows.map((row, i) => ({ row, i })).filter(({ row }) => drcRowMatchesFilters(row))
  }

  function drcReportTitle(en) {
    const type = drc.meta?.type || 'DRC'
    if (drc.error) return (en ? 'DRC Report' : 'DRC 检查结果') + ' — ' + type
    const vis = drcVisibleRows().length
    const total = drc.rows.length
    const count = !drcFiltersActive() || vis === total ? String(total) : vis + ' / ' + total
    return (en ? 'DRC Report' : 'DRC 检查结果') + ' — ' + type + ' (' + count + ')'
  }

  function clampDrcViewGeom(geom) {
    const minW = 480
    const minH = 220
    const maxW = Math.max(minW, window.innerWidth - 16)
    const maxH = Math.max(minH, window.innerHeight - 16)
    const w = Math.min(maxW, Math.max(minW, geom.w))
    const h = Math.min(maxH, Math.max(minH, geom.h))
    const left = Math.min(Math.max(8, geom.left), Math.max(8, window.innerWidth - w - 8))
    const top = Math.min(Math.max(8, geom.top), Math.max(8, window.innerHeight - h - 8))
    return { left, top, w, h }
  }

  function applyDrcViewGeom(dlg, geom) {
    const g = clampDrcViewGeom(geom)
    dlg.style.position = 'fixed'
    dlg.style.left = g.left + 'px'
    dlg.style.top = g.top + 'px'
    dlg.style.width = g.w + 'px'
    dlg.style.height = g.h + 'px'
    dlg.style.margin = '0'
    drc.viewGeom = g
    return g
  }

  /** 报告窗口可拖边缩放，也可拖标题栏移动。 */
  function enableDrcViewResize(dlg, head) {
    const edges = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']
    for (const edge of edges) {
      const handle = document.createElement('div')
      handle.className = 'drc-resize drc-resize-' + edge
      handle.dataset.edge = edge
      dlg.appendChild(handle)
    }
    const startDrag = (mode, edge, ev) => {
      if (ev.button != null && ev.button !== 0) return
      ev.preventDefault()
      ev.stopPropagation()
      const start = dlg.getBoundingClientRect()
      const ox = ev.clientX
      const oy = ev.clientY
      const onMove = (e) => {
        const dx = e.clientX - ox
        const dy = e.clientY - oy
        let left = start.left
        let top = start.top
        let w = start.width
        let h = start.height
        if (mode === 'move') {
          left += dx
          top += dy
        } else {
          if (edge.includes('e')) w = start.width + dx
          if (edge.includes('s')) h = start.height + dy
          if (edge.includes('w')) {
            w = start.width - dx
            left = start.left + dx
          }
          if (edge.includes('n')) {
            h = start.height - dy
            top = start.top + dy
          }
          if (w < 480) {
            if (edge.includes('w')) left = start.right - 480
            w = 480
          }
          if (h < 220) {
            if (edge.includes('n')) top = start.bottom - 220
            h = 220
          }
        }
        applyDrcViewGeom(dlg, { left, top, w, h })
      }
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    }
    dlg.querySelectorAll('.drc-resize').forEach((handle) => {
      handle.addEventListener('mousedown', (e) => startDrag('resize', handle.dataset.edge || '', e))
    })
    head.addEventListener('mousedown', (e) => {
      if (e.target?.closest?.('.drc-x')) return
      startDrag('move', '', e)
    })
    requestAnimationFrame(() => {
      if (drc.viewGeom) {
        applyDrcViewGeom(dlg, drc.viewGeom)
        return
      }
      const r = dlg.getBoundingClientRect()
      applyDrcViewGeom(dlg, { left: r.left, top: r.top, w: r.width, h: r.height })
    })
  }

  function openDrcColMenu(btn, key, wrap, titleEl) {
    closeDrcColMenu()
    const menu = document.createElement('div')
    menu.className = 'drc-col-menu'
    const current = (drc.colFilters && drc.colFilters[key]) || 'all'
    const addItem = (value, label) => {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'drc-col-menu-item' + (value === current ? ' on' : '')
      item.textContent = label
      item.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        if (!drc.colFilters) resetDrcColFilters()
        drc.colFilters[key] = value
        if (key === 'layer') drc.layerFilter = value
        closeDrcColMenu()
        renderDrcReportTable(wrap, titleEl)
        schedulePaint()
      })
      menu.appendChild(item)
    }
    addItem('all', 'All')
    for (const [value, label] of drcColFilterOptions(key)) addItem(value, label)
    document.body.appendChild(menu)
    const r = btn.getBoundingClientRect()
    const mw = Math.max(r.width, 128)
    let left = r.left
    let top = r.bottom
    if (left + mw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - mw - 8)
    menu.style.minWidth = mw + 'px'
    menu.style.left = left + 'px'
    menu.style.top = top + 'px'
    const mh = menu.getBoundingClientRect().height
    if (top + mh > window.innerHeight - 8) menu.style.top = Math.max(8, r.top - mh) + 'px'
    drc.colMenu = menu
    const onDoc = (e) => {
      if (menu.contains(e.target) || btn.contains(e.target)) return
      closeDrcColMenu()
      document.removeEventListener('mousedown', onDoc, true)
    }
    document.addEventListener('mousedown', onDoc, true)
  }

  function drcColWidths() {
    if (!Array.isArray(drc.colWidths) || drc.colWidths.length !== DRC_COL_DEFAULT_WIDTHS.length) {
      drc.colWidths = DRC_COL_DEFAULT_WIDTHS.slice()
    }
    return drc.colWidths
  }

  function applyDrcColWidths(table) {
    if (!table) return
    const widths = drcColWidths()
    const cols = table.querySelectorAll('colgroup col')
    let total = 0
    widths.forEach((wd, i) => {
      total += wd
      if (cols[i]) cols[i].style.width = wd + 'px'
    })
    table.style.width = total + 'px'
  }

  /** 表头右侧拖拽调节列宽，筛选刷新后仍保留用户宽度。 */
  function bindDrcColResize(wrap) {
    wrap.querySelectorAll('.drc-col-resizer').forEach((handle) => {
      handle.addEventListener('mousedown', (e) => {
        if (e.button != null && e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        closeDrcColMenu()
        const idx = Number(handle.dataset.idx)
        const table = wrap.querySelector('.drc-table')
        const widths = drcColWidths()
        if (!Number.isFinite(idx) || idx < 0 || idx >= widths.length) return
        const startX = e.clientX
        const startW = widths[idx]
        document.body.classList.add('drc-col-resizing')
        const onMove = (ev) => {
          widths[idx] = Math.max(DRC_COL_MIN_WIDTH, Math.round(startW + (ev.clientX - startX)))
          applyDrcColWidths(table)
        }
        const onUp = () => {
          document.body.classList.remove('drc-col-resizing')
          window.removeEventListener('mousemove', onMove)
          window.removeEventListener('mouseup', onUp)
        }
        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', onUp)
      })
      handle.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
      })
    })
  }

  function bindDrcColFilters(wrap, titleEl) {
    wrap.querySelectorAll('.drc-col-filter').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        const key = btn.dataset.key || ''
        if (drc.colMenu && drc.colMenu.dataset.key === key) {
          closeDrcColMenu()
          return
        }
        openDrcColMenu(btn, key, wrap, titleEl)
        if (drc.colMenu) drc.colMenu.dataset.key = key
      })
    })
    if (!wrap.dataset.drcFilterScroll) {
      wrap.dataset.drcFilterScroll = '1'
      wrap.addEventListener('scroll', closeDrcColMenu, { passive: true })
    }
  }

  function renderDrcReportTable(wrap, titleEl) {
    closeDrcColMenu()
    const en = lang === 'en'
    const cols = en
      ? ['#', 'Type', 'Object', 'Net A', 'Net B', 'RefDes A', 'RefDes B', 'Layer', 'Actual', 'Rule', 'Level', 'Coordinate', 'Status']
      : ['序号', '类型', '对象', '网络A', '网络B', '位号A', '位号B', '层', '实际值(mm)', '规则值(mm)', '等级', '坐标(mm)', '状态']
    const widths = drcColWidths()
    const tableW = widths.reduce((sum, wd) => sum + wd, 0)
    if (titleEl) titleEl.textContent = drcReportTitle(en)
    if (drc.error) {
      wrap.innerHTML = ''
      const err = document.createElement('p')
      err.className = 'drc-empty'
      err.style.cssText = 'position:static;padding:16px;color:#e74c3c;white-space:pre-wrap;word-break:break-all'
      err.textContent = (en ? 'DRC failed: ' : 'DRC 检查失败：') + drc.error
      wrap.appendChild(err)
      return
    }
    const visible = drcVisibleRows()
    if (!drc.rows.length) {
      wrap.innerHTML = ''
      const empty = document.createElement('p')
      empty.className = 'drc-empty'
      empty.style.cssText = 'position:static;padding:16px'
      empty.textContent = drcStatus(drc.meta, en).empty
      wrap.appendChild(empty)
      return
    }
    const filterByIdx = new Map(DRC_COL_FILTERS.map((c) => [c.idx, c]))
    let html =
      `<table class="drc-table" style="width:${tableW}px"><colgroup>` +
      widths.map((wd) => `<col style="width:${wd}px">`).join('') +
      '</colgroup><thead><tr class="drc-head-row">' +
      cols.map((c, idx) => `<th>${escHtml(c)}<span class="drc-col-resizer" data-idx="${idx}"></span></th>`).join('') +
      '</tr><tr class="drc-filter-row">' +
      cols.map((_, idx) => {
        const col = filterByIdx.get(idx)
        const resizer = `<span class="drc-col-resizer" data-idx="${idx}"></span>`
        if (!col) return `<th>${resizer}</th>`
        const cur = (drc.colFilters && drc.colFilters[col.key]) || 'all'
        const shown = cur === 'all' ? '' : (drcColFilterOptions(col.key).find(([v]) => v === cur)?.[1] || cur)
        return (
          `<th><button type="button" class="drc-col-filter" data-key="${escHtml(col.key)}" title="${escHtml(shown || 'All')}">` +
          `<span class="drc-col-filter-val">${escHtml(shown)}</span>` +
          `<span class="drc-col-filter-arrow" aria-hidden="true"></span>` +
          `</button>${resizer}</th>`
        )
      }).join('') +
      '</tr></thead><tbody>'
    for (const { row: r, i } of visible) {
      const cells = [
        i + 1, r.type, drcObjectLabel(r), r.netA, r.netB, r.refDesA, r.refDesB, drcRowLayerLabel(r) || r.layer, r.actualValue, r.ruleValue, r.level, r.coordinate, r.status,
      ]
      html +=
        `<tr data-i="${i}"${i === drc.sel ? ' class="sel"' : ''}>` +
        cells.map((c) => `<td title="${escHtml(c)}">${escHtml(c)}</td>`).join('') +
        '</tr>'
    }
    html += '</tbody></table>'
    wrap.innerHTML = html
    bindDrcColFilters(wrap, titleEl)
    bindDrcColResize(wrap)
    if (!visible.length) {
      const empty = document.createElement('p')
      empty.className = 'drc-empty'
      empty.style.cssText = 'position:static;padding:16px'
      empty.textContent = en ? 'No matching DRC violations.' : '没有符合筛选条件的 DRC 错误。'
      wrap.appendChild(empty)
    }
  }

  /** 弹出 DRC 结果表格（不遮挡画布，可点行定位）。 */
  function openDrcDialog() {
    closeDrcDialog()
    const en = lang === 'en'
    if (!drc.colFilters) resetDrcColFilters()
    const mask = document.createElement('div')
    mask.className = 'drc-mask'
    // 不压暗/不拦截画布，便于边看表边看板上标记。
    mask.style.cssText = 'background:transparent;pointer-events:none;align-items:flex-end;padding-bottom:28px;'
    const dlg = document.createElement('div')
    dlg.className = 'drc-dlg drc-view-dlg'
    dlg.style.cssText = 'pointer-events:auto;height:min(340px,60vh);'
    const head = document.createElement('div')
    head.className = 'drc-head'
    const title = document.createElement('span')
    title.className = 'drc-title'
    title.textContent = drcReportTitle(en)
    head.appendChild(title)
    const x = document.createElement('button')
    x.type = 'button'
    x.className = 'drc-x'
    x.textContent = '×'
    x.addEventListener('click', closeDrcDialog)
    head.appendChild(x)
    const body = document.createElement('div')
    body.className = 'drc-body'
    const meta = drc.meta
    if (meta && !drc.error) {
      const status = drcStatus(meta, en)
      if (status.state !== 'complete') {
        const notice = document.createElement(status.details.length ? 'details' : 'div')
        notice.className = 'drc-notice'
        notice.style.cssText = 'flex:0 0 auto;max-height:40%;overflow:auto;overflow-wrap:anywhere;margin-bottom:8px;padding:7px 10px;background:#f59e0b22;border-left:3px solid #d97706;line-height:1.5'
        const label = document.createElement(status.details.length ? 'summary' : 'strong')
        label.textContent = status.title
        notice.appendChild(label)
        if (status.details.length) {
          label.style.cursor = 'pointer'
          label.textContent += en ? ' · Details' : ' · 查看详情'
          const text = document.createElement('div')
          text.style.cssText = 'white-space:pre-wrap;user-select:text;cursor:text'
          text.textContent = status.details.join('\n')
          notice.appendChild(text)
          notice.open = true
        }
        body.appendChild(notice)
      }
    }
    const wrap = document.createElement('div')
    wrap.className = 'drc-table-wrap'
    renderDrcReportTable(wrap, title)
    wrap.addEventListener('click', (e) => {
      const tr = e.target?.closest?.('tbody tr')
      if (tr) selectDrcRow(Number(tr.dataset.i), true)
    })
    body.appendChild(wrap)
    const foot = document.createElement('div')
    foot.className = 'drc-foot'
    const info = document.createElement('span')
    info.style.cssText = 'margin-right:auto;font-size:11px;opacity:.7;align-self:center'
    if (meta) {
      info.textContent = [
        [en ? 'Enabled rules' : '已启用', meta.enabledCount],
        [en ? 'Conductors' : '导体', meta.conductors],
        [en ? 'Pairs' : '检查对', meta.pairs],
        [en ? 'Time' : '耗时', meta.elapsedMs, ' ms'],
      ].filter(([, value]) => value != null)
        .map(([label, value, unit]) => label + ' ' + value + (unit || '')).join(' · ')
    }
    foot.appendChild(info)
    const mk = (label, fn) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'chip'
      b.textContent = label
      b.addEventListener('click', fn)
      foot.appendChild(b)
    }
    mk(en ? 'Re-run' : '重新检查', () => void runDrc())
    mk(en ? 'Clear marks' : '清除标记', clearDrcMarks)
    mk(en ? 'Close' : '关闭', closeDrcDialog)
    dlg.append(head, body, foot)
    mask.appendChild(dlg)
    ;(root || document.body).appendChild(mask)
    drc.dlg = mask
    enableDrcViewResize(dlg, head)
  }

  /** 检查进行中的遮罩：检查完成前一直显示，结束后关闭并弹出结果。 */
  function showDrcBusy() {
    hideDrcBusy()
    const en = lang === 'en'
    const mask = document.createElement('div')
    mask.className = 'drc-mask'
    mask.style.cssText = 'background:rgba(0,0,0,.35);pointer-events:auto;align-items:center;justify-content:center;z-index:9999'
    const box = document.createElement('div')
    box.style.cssText =
      'padding:18px 28px;border-radius:8px;background:#1f2430;color:#fff;font-size:14px;box-shadow:0 6px 24px rgba(0,0,0,.45);display:flex;align-items:center;gap:12px'
    const spin = document.createElement('span')
    spin.style.cssText =
      'width:16px;height:16px;border:2px solid rgba(255,255,255,.3);border-top-color:#fff;border-radius:50%;display:inline-block;animation:drcspin .8s linear infinite'
    const msg = document.createElement('span')
    msg.textContent = en ? 'DRC running, please wait…' : 'DRC 检查中，请稍候…'
    if (!document.getElementById('drc-spin-style')) {
      const st = document.createElement('style')
      st.id = 'drc-spin-style'
      st.textContent = '@keyframes drcspin{to{transform:rotate(360deg)}}'
      document.head.appendChild(st)
    }
    box.append(spin, msg)
    mask.appendChild(box)
    ;(root || document.body).appendChild(mask)
    drc.busy = mask
  }

  function hideDrcBusy() {
    if (drc.busy) {
      drc.busy.remove()
      drc.busy = null
    }
  }

  /** 检查 → DRC：请求服务端检查，检查完毕后无论有无违例、成功与否都弹出结果窗口。 */
  async function runDrc() {
    if (drc.running) return
    const en = lang === 'en'
    try {
      await ensureBoardSession()
    } catch (e) {
      drc.rows = []
      drc.meta = null
      drc.sel = -1
      drc.error = String(e?.message || e)
      openDrcDialog()
      setStatus('DRC: ' + drc.error)
      return
    }
    if (!drcSessionId() && !boardPathOf()) {
      drc.rows = []
      drc.meta = null
      drc.sel = -1
      drc.error = en ? 'No project session; open a .hqpcbx board first.' : '无工程会话，请先打开 .hqpcbx 工程。'
      openDrcDialog()
      setStatus(en ? 'DRC needs a session-backed .hqpcbx board' : '无工程会话，无法执行 DRC')
      return
    }
    drc.running = true
    setStatus(en ? 'DRC running…' : 'DRC 检查中…')
    showDrcBusy()
    // 先让等待遮罩绘制出来，再发起请求。
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))
    try {
      const res = await fetch('/api/pcb/drc/run?' + drcApiQuery(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ highlight: true }),
      })
      let j = null
      let raw = ''
      try {
        raw = await res.text()
        j = JSON.parse(raw)
      } catch {
        /* ignore */
      }
      if (!res.ok || !j || j.ok === false) {
        throw new Error((j && (j.error || j.message)) || 'HTTP ' + res.status + (raw && !j ? ' ' + raw.slice(0, 200) : ''))
      }
      drc.error = ''
      drc.rows = Array.isArray(j.rows) ? j.rows : []
      drc.meta = j
      if (j.session) bindBoardSession({ id: j.session, board: boardPathOf() })
      if (j.settings) {
        drc.settings = j.settings
        drc.settingsDraft = JSON.parse(JSON.stringify(j.settings))
      }
      drc.sel = -1
      resetDrcColFilters()
      viewOn.drc = true
      hideDrcBusy()
      openDrcDialog()
      schedulePaint()
      setStatus(drcStatus(j, en).title)
    } catch (e) {
      console.warn('[boot] DRC', e)
      hideDrcBusy()
      drc.rows = []
      drc.meta = null
      drc.sel = -1
      drc.error = String(e?.message || e)
      openDrcDialog()
      schedulePaint()
      setStatus('DRC: ' + drc.error)
    } finally {
      hideDrcBusy()
      drc.running = false
    }
  }

  /** 检查 → 查看：重新打开上一次 DRC 结果。 */
  function viewDrc() {
    if (!drc.meta && !drc.error) {
      setStatus(lang === 'en' ? 'No DRC result yet — run Check → DRC first' : '尚无 DRC 结果，请先执行 检查 → DRC')
      return
    }
    viewOn.drc = true
    resetDrcColFilters()
    openDrcDialog()
    schedulePaint()
  }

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
    canvas.style.cursor = ''
    syncBandSvg()
    try {
      canvas.releasePointerCapture?.(e.pointerId)
    } catch {
      /* ignore */
    }
    const r = canvas.getBoundingClientRect()
    const sx = e.clientX != null ? e.clientX - r.left : pressX
    const sy = e.clientY != null ? e.clientY - r.top : pressY
    if (mode0 === 'pan') return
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
          await pluginHost.startRuler()
          rulerActive = true
          rulerBtn.classList.add('active')
          bodyEl?.classList.remove('right-collapsed')
          updateDrawer('right')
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
  function updateDrawer(side) {
    const btn = $('#btn-drawer-' + side)
    if (!btn || !bodyEl) return
    const collapsed = bodyEl.classList.contains(side + '-collapsed')
    const left = side === 'left'
    btn.textContent = collapsed === left ? '›' : '‹'
    btn.setAttribute('aria-expanded', String(!collapsed))
    btn.title = lang === 'zh'
      ? (collapsed ? '展开' : '收起') + (left ? '左侧面板' : '右侧面板')
      : (collapsed ? 'Expand ' : 'Collapse ') + side + ' panel'
    btn.setAttribute('aria-label', btn.title)
  }
  for (const side of ['left', 'right']) {
    $('#btn-drawer-' + side)?.addEventListener('click', () => {
      bodyEl.classList.toggle(side + '-collapsed')
      updateDrawer(side)
      rn.invalidate()
      schedulePaint()
      if (mode === '3d') view3d?.resize?.()
    })
  }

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
        if (cfg.offlineEmbedded && item.action === 'open-gerber') continue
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
        if (item.action === 'pcb-save' || item.action === 'pcb-save-as') saver.bind(btn)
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

  function runMenuAction(action) {
    if (action === 'reload') return void requestReload()
    if (action === 'exit') {
      try {
        window.close()
      } catch {
        /* ignore */
      }
      return
    }
    if (action === 'pcb-save' || action === 'pcb-save-as') return void saver.save(action === 'pcb-save-as')
    // 新窗口保留当前板的未保存编辑，光绘查看器独立管理自己的图层。
    if (action === 'open-gerber') return void window.open('/gerberview?' + new URLSearchParams({ theme, lang }), '_blank', 'noopener')
    if (action === 'export-gerber') return void exportGerberZip()
    if (action === 'setup-layer-stack') return void openLayerStack()
    if (action === 'setup-constraints') return void openConstraints()
    if (action === 'drc-run') return void runDrc()
    if (action === 'drc-view') return viewDrc()
    if (action === 'drc-settings') return void openDrcSettings()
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

  // 窗口/侧栏导致画布尺寸变化时自动 fit（online + 单一 HTML offline）
  let resizeFitRaf = 0
  new ResizeObserver(() => {
    if (resizeFitRaf) cancelAnimationFrame(resizeFitRaf)
    resizeFitRaf = requestAnimationFrame(() => {
      resizeFitRaf = 0
      if (mode === '3d') {
        view3d?.resize?.()
        view3d?.fit?.()
      } else {
        fit()
      }
    })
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

  // 插件、选择和测量共用临时状态消息。字体替代数量随场景更新，单独保留。
  function updateFontFallbacks() {
    const count = scene?.stats?.fontFallbacks
    let note = $('#pcb-font-fallbacks')
    if (!count) return note?.remove()
    if (!note && status) {
      note = document.createElement('span')
      note.id = 'pcb-font-fallbacks'
      status.before(note)
    }
    if (note) note.textContent = lang === 'zh' ? `${count} 条文字使用默认字体` : `Font fallbacks: ${count}`
  }

  function displaySceneStatus() {
    updateFontFallbacks()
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
  }

  async function reloadFromUrl() {
    if (cfg.offlineEmbedded || cfg.sceneGzBase64 || cfg.sceneText) return
    try {
      setStatus('Reloading scene…')
      const next = await loadNdjson(cfg.sceneUrl || sceneUrl, setStatus)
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
