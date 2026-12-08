/**
 * Web 端 javascript 插件宿主：同包加载 main.js + HQML（LeftPanel / Property / LayerStack）。
 * 提供 App / HqmlBundle / runtime.query / executeCmdlet / startMiniProgram 浏览器侧子集。
 */
import { openPluginPanel } from './webHqml.js?v=aot-tabs-1'
import { TOP_LAYER_TITLE, VIEW_TREE } from './pcbViewConstants.js'
import { sceneToLayerStackSnap } from './webLayerStack.js'

const LEFT_PANEL_ID = 'sample.leftpanel.demo'
const LEFT_PANEL_CMD = 'left_panel_demo'
const LEFT_PANEL_BUNDLE = 'left_panel'
const PROPERTY_ID = 'builtin.property'
const PROPERTY_CMD = 'property'
const PROPERTY_BUNDLE = 'property'
const OBJECT_BROWSER_ID = 'builtin.object_browser'
const OBJECT_BROWSER_CMD = 'builtin.object_browser.open'
const OBJECT_BROWSER_BUNDLE = 'object_browser'
const LAYER_STACK_ID = 'builtin.layer_stack'
const LAYER_STACK_CMD = 'builtin.layer_stack.open'
const LAYER_STACK_BUNDLE = 'layer_stack'
const CONSTRAINTS_ID = 'sample.constraints.demo'
const CONSTRAINTS_CMD = 'constraints_demo'
const CONSTRAINTS_BUNDLE = 'constraints'
const TOPIC_LAYER_SCHEMA_SNAPSHOT = 'pcb.data.layer_schema.snapshot'
const TOPIC_LAYER_VISIBILITY = 'pcb.data.layer_schema.layer_visibility_changed'
const TOPIC_PROPERTY_SELECTION = 'pcb.data.property.selection.changed'
const TOPIC_PROPERTY_FILTER = 'pcb.data.property.filter.changed'
const TOPIC_LAYER_STACK_SNAP = 'pcb.data.action.layer_stack.snapshot'

/** Property 选择过滤器字段（对齐桌面 PropertyFilter::fields / BoardIdleAction）。 */
const PROPERTY_SELECT_FILTER_KEYS = [
  'selectTrack',
  'selectTrackSegment',
  'selectLine',
  'selectVia',
  'selectMechanical',
  'selectTestpoint',
  'selectArea',
  'selectTeardrop',
  'selectComponent',
  'selectPin',
  'selectPad',
  'selectComponentSymbol',
  'selectDrillHole',
  'selectSlotHole',
  'selectHoleSymbol',
  'selectHoleCharacter',
  'selectRats',
  'selectText',
  'selectDimension',
]

/** BoardIdle 默认可勾选（defaults）；其余 allowed 可选手动打开。 */
const PROPERTY_SELECT_FILTER_DEFAULTS = new Set([
  'selectTrack',
  'selectLine',
  'selectVia',
  'selectMechanical',
  'selectTestpoint',
  'selectArea',
  'selectTeardrop',
  'selectComponent',
  'selectRats',
  'selectText',
  'selectDimension',
])

/** 单项互斥（与 Property property.hqs exclusions 对齐）。 */
const PROPERTY_SELECT_FILTER_EXCLUSIONS = {
  selectTrack: ['selectTrackSegment'],
  selectTrackSegment: ['selectTrack'],
  selectComponent: ['selectComponentSymbol', 'selectPin', 'selectPad'],
  selectComponentSymbol: ['selectComponent'],
  selectPin: ['selectComponent', 'selectPad'],
  selectPad: ['selectPin', 'selectComponent', 'selectVia', 'selectMechanical', 'selectTestpoint'],
  selectDrillHole: ['selectPin', 'selectVia', 'selectMechanical', 'selectTestpoint'],
  selectSlotHole: ['selectPin', 'selectVia', 'selectMechanical', 'selectTestpoint'],
  selectHoleSymbol: ['selectPin', 'selectVia', 'selectMechanical', 'selectTestpoint'],
  selectHoleCharacter: ['selectPin', 'selectVia', 'selectMechanical', 'selectTestpoint'],
  selectVia: ['selectPad'],
  selectMechanical: ['selectPad'],
  selectTestpoint: ['selectPad'],
}

const PROPERTY_SNAP_FILTER_KEYS = [
  'snapSegmentVertex',
  'snapSegmentMidpoint',
  'snapSegmentIntersection',
  'snapSegmentEdge',
  'snapSegmentCenterLine',
  'snapArcEnd',
  'snapArcMidpoint',
  'snapArcCenterPoint',
  'snapArcCornerPoint',
  'snapArcEdge',
  'snapArcCenterLine',
  'snapPadCenterPoint',
  'snapPadEdge',
  'snapShapeCenterPoint',
  'snapFootprintCenterPoint',
  'snapFootprintOrigin',
]

/** 离线单文件：各插件入口脚本顺序（与 pack_single._JS_PLUGIN_SPECS 对齐）。 */
const PLUGIN_ENTRY_FILES = {
  [LEFT_PANEL_ID]: ['main.js'],
  [PROPERTY_ID]: ['property_i18n.js', 'main.js'],
  [OBJECT_BROWSER_ID]: [
    'object_browser_components.js',
    'object_browser_nets.js',
    'object_browser_padstacks.js',
    'object_browser_query.js',
    'object_browser_host.js',
    'main.js',
  ],
  [LAYER_STACK_ID]: ['main.js'],
  [CONSTRAINTS_ID]: ['main.js'],
}

/**
 * @returns {Record<string, unknown>}
 */
function pcbCfg() {
  return (typeof window !== 'undefined' && window.__PCBVIEW__) || {}
}

/**
 * gzip+base64 → ArrayBuffer（单文件 HTML 嵌入插件静态）。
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
 * 单文件：jsPluginStaticGzip[pluginId] 文本加载器（HQML/HQS/入口 JS）。
 * @param {string} pluginId
 * @returns {null | ((url: string, required?: boolean) => Promise<string>)}
 */
function makeJsPluginStaticLoader(pluginId) {
  const table = (pcbCfg().jsPluginStaticGzip || {})[pluginId]
  if (!table || typeof table !== 'object') return null
  const prefix = `/api/plugins/${pluginId}/`
  return async (url, required) => {
    let rel = String(url || '')
    if (rel.startsWith(prefix)) rel = rel.slice(prefix.length)
    else {
      const marker = `/api/plugins/${pluginId}/`
      const i = rel.indexOf(marker)
      if (i >= 0) rel = rel.slice(i + marker.length)
      else {
        const any = '/api/plugins/'
        const j = rel.indexOf(any)
        if (j >= 0) {
          const rest = rel.slice(j + any.length)
          const slash = rest.indexOf('/')
          rel = slash >= 0 ? rest.slice(slash + 1) : rest
        }
      }
    }
    rel = rel.replace(/^\.\//, '')
    const b64 = table[rel]
    if (!b64) {
      if (required) throw new Error('jsPluginStaticGzip missing: ' + pluginId + '/' + rel)
      return ''
    }
    const ab = await gunzipB64(String(b64))
    return new TextDecoder().decode(ab)
  }
}

/**
 * 为图标等二进制建 blob URL 表（相对路径 + /api/plugins/... 全路径）。
 * @param {string} pluginId
 * @returns {Promise<Record<string, string>>}
 */
async function buildAssetBlobMap(pluginId) {
  const table = (pcbCfg().jsPluginStaticGzip || {})[pluginId]
  if (!table || typeof table !== 'object') return {}
  const prefix = `/api/plugins/${pluginId}/`
  /** @type {Record<string, string>} */
  const map = {}
  for (const [rel, b64] of Object.entries(table)) {
    if (!/\.(png|svg|jpe?g|gif|webp)$/i.test(rel)) continue
    try {
      const ab = await gunzipB64(String(b64))
      const ext = rel.split('.').pop().toLowerCase()
      const mime =
        ext === 'svg'
          ? 'image/svg+xml'
          : ext === 'jpg' || ext === 'jpeg'
            ? 'image/jpeg'
            : ext === 'gif'
              ? 'image/gif'
              : ext === 'webp'
                ? 'image/webp'
                : 'image/png'
      const url = URL.createObjectURL(new Blob([ab], { type: mime }))
      map[rel] = url
      map[prefix + rel] = url
    } catch (e) {
      console.warn('[webJsPlugin] asset blob', pluginId, rel, e)
    }
  }
  return map
}

/**
 * 从 scene 合成 ObjectBrowser 虚拟表（离线无 runtime.* 真表）。
 * @param {object|null} scene
 * @param {string} sql
 */
function synthesizeObjectBrowserQuery(scene, sql) {
  const s = String(sql || '')
  const empty = { columns: [], rows: [], ok: true }
  const comps = (scene && scene.components) || []
  const pads = (scene && scene.pads) || []
  const vias = (scene && scene.vias) || []
  const traces = (scene && scene.traces) || []
  const browser = (scene && scene.browser) || {}

  if (s.indexOf('object_browser_components') >= 0) {
    const columns = [
      'component_id',
      'reference',
      'instance_name',
      'package_name',
      'footprint_name',
      'placed_flag',
      'revision',
      'symbol_def_id',
    ]
    const rows = comps.map((c) => [
      String(c.id || c.refdes || ''),
      String(c.refdes || ''),
      String(c.refdes || ''),
      String(c.package || c.package_name || ''),
      String(c.package || c.footprint || c.footprint_name || ''),
      c.placed === false ? '0' : '1',
      '0',
      String(c.com_def_id || c.symbol_def_id || '0'),
    ])
    return { columns, rows, ok: true }
  }
  if (s.indexOf('object_browser_component_pins') >= 0) {
    const columns = [
      'pin_id',
      'component_id',
      'pin_number',
      'pin_name',
      'net_name',
      'net_id',
    ]
    // 场景 pad 无 component_id 时按 refdes 文本 / 邻近匹配困难：用 pin 列表挂到同层最近器件（弱）；否则空。
    const rows = []
    for (const p of pads) {
      const ref = String(p.refdes || p.component || p.comp || '')
      let compId = String(p.component_id || '')
      if (!compId && ref) {
        const hit = comps.find((c) => String(c.refdes) === ref)
        if (hit) compId = String(hit.id || hit.refdes || '')
      }
      if (!compId && comps.length === 1) compId = String(comps[0].id || comps[0].refdes || '')
      if (!compId) continue
      rows.push([
        String(p.id != null ? p.id : `${compId}_${p.pin_num || rows.length}`),
        compId,
        String(p.pin_num || p.pin_number || ''),
        String(p.pin_name || ''),
        String(p.net || p.net_name || ''),
        '0',
      ])
    }
    return { columns, rows, ok: true }
  }
  if (s.indexOf('constraints_nets') >= 0) {
    const columns = ['net_id', 'net_name']
    const names = new Set()
    for (const n of browser.nets || []) {
      if (n && n.name) names.add(String(n.name))
    }
    for (const t of traces) if (t && t.net) names.add(String(t.net))
    for (const v of vias) if (v && v.net) names.add(String(v.net))
    for (const p of pads) if (p && p.net) names.add(String(p.net))
    const rows = [...names].sort().map((name, i) => [String(i + 1), name])
    return { columns, rows, ok: true }
  }
  if (s.indexOf('property_component_pin') >= 0) {
    return { columns: ['row_id', 'net_row_id', 'pin_number', 'component_reference', 'source_net_name'], rows: [], ok: true }
  }
  if (s.indexOf('property_track_segment') >= 0) {
    const columns = ['row_id', 'net_row_id', 'net_name']
    const rows = traces.map((t, i) => [String(i), '0', String(t.net || '')])
    return { columns, rows, ok: true }
  }
  if (s.indexOf('property_track_arc') >= 0) {
    return { columns: ['row_id', 'net_id'], rows: [], ok: true }
  }
  if (s.indexOf('property_via') >= 0) {
    const columns = [
      'row_id',
      'net_row_id',
      'net_name',
      'definition_row_id',
      'via_name',
      'is_mechanical',
      'is_test_point',
      'padstack_name',
    ]
    const rows = vias.map((v, i) => [
      String(v.id != null ? v.id : i),
      '0',
      String(v.net || ''),
      '0',
      '',
      '0',
      '0',
      '',
    ])
    return { columns, rows, ok: true }
  }
  if (s.indexOf('property_region') >= 0) {
    return { columns: ['row_id', 'net_row_id', 'net_name'], rows: [], ok: true }
  }
  if (s.indexOf('property_padstack_def') >= 0) {
    return { columns: ['id', 'padstack_name', 'usage_raw', 'object_type'], rows: [], ok: true }
  }
  if (s.indexOf('object_browser_group_relations') >= 0) {
    return {
      columns: [
        'ordinal',
        'source_id',
        'target_id',
        'kind',
        'role',
        'payload_version',
        'payload_codec',
        'blob_size',
        'payload_json',
      ],
      rows: [],
      ok: true,
    }
  }
  return empty
}

/**
 * 把 thenable 做成既像 Promise 又兼容 QJS 桥（仅 then）。
 * @param {*} value
 */
function thenableResolve(value) {
  return {
    then(onFulfilled, onRejected) {
      try {
        const r = typeof onFulfilled === 'function' ? onFulfilled(value) : value
        return thenableResolve(r)
      } catch (e) {
        if (typeof onRejected === 'function') return thenableResolve(onRejected(e))
        throw e
      }
    },
  }
}

/**
 * 从 PCBView scene.layers 合成 runtime.layer_schema_layers 行。
 * @param {object|null} scene
 * @param {Record<string|number, boolean>} layerOn
 * @param {Record<string|number, boolean>} layerSel
 * @param {string|number|null} currentId
 * @param {object} layerColor 当前颜色覆盖。
 * @param {object} layerFill 当前填充模式覆盖。
 * @param {object} layerFillStyle 当前填充角度和像素参数覆盖。
 */
function synthesizeLayerSchema(scene, layerOn, layerSel, currentId, layerColor, layerFill, layerFillStyle) {
  const columns = [
    'top_layer_type',
    'top_layer_id',
    'top_layer_title',
    'ordinal',
    'layer_type',
    'layer_id',
    'title',
    'visible',
    'selectable',
    'color',
    'alpha',
    'fill_method',
    'fill_angle',
    'fill_pitch',
    'fill_width',
    'is_current',
  ]
  const layers = (scene && scene.layers) || []
  const rows = []
  let ordinal = 0
  for (const l of layers) {
    const id = Number(l.id)
    const top = Math.min(7, Math.max(0, Math.floor(id / 1000)))
    const visible = layerOn[id] !== false && layerOn[String(id)] !== false
    const selectable = layerSel[id] !== false && layerSel[String(id)] !== false
    const isCur =
      currentId != null && (String(currentId) === String(id) || Number(currentId) === id)
    const col =
      (layerColor && (layerColor[id] || layerColor[String(id)])) || l.color || '#888888'
    const style = layerFillStyle?.[id]
    rows.push([
      String(top),
      `group_${top}`,
      TOP_LAYER_TITLE[top] || 'Other',
      String(ordinal++),
      String(id),
      String(id),
      String(l.name || l.title || id),
      visible ? '1' : '0',
      selectable ? '1' : '0',
      String(col),
      String(l.alpha != null ? l.alpha : 255),
      String(layerFill?.[id] || l.fill_method || l.fillMethod || 'solid'),
      String(style?.angle ?? l.fill_angle ?? 45),
      String(style?.pitch ?? l.fill_pitch ?? 5),
      String(style?.width ?? l.fill_width ?? 1),
      isCur ? '1' : '0',
    ])
  }
  return { columns, rows }
}

/** 规范化 #RRGGBB。 */
function normHexColor(c, fallback = '#888888') {
  let s = String(c || '').trim()
  if (!s) return fallback
  if (s[0] !== '#') s = `#${s}`
  if (/^#[0-9a-fA-F]{8}$/.test(s)) s = `#${s.slice(3)}`
  if (!/^#[0-9a-fA-F]{6}$/.test(s)) return fallback
  return s.toLowerCase()
}

/**
 * 从 VIEW_TREE + viewOn 合成 runtime.view_options。
 * @param {Record<string, boolean>} viewOn
 * @param {Record<string, string>} viewColors
 */
function synthesizeViewOptions(viewOn, viewColors) {
  const columns = [
    'top_view_type',
    'top_view_id',
    'top_view_title',
    'ordinal',
    'view_type',
    'view_id',
    'title',
    'visible',
    'color',
    'alpha',
    'fill_method',
    'fill_angle',
    'fill_pitch',
    'fill_width',
  ]
  const rows = []
  let ordinal = 0
  VIEW_TREE.forEach((g, gi) => {
    for (const n of g.children || []) {
      rows.push([
        String(gi),
        String(g.id),
        String(g.title || g.id),
        String(ordinal++),
        String(n.id),
        String(n.id),
        String(n.title || n.id),
        viewOn[n.id] !== false ? '1' : '0',
        String((viewColors && viewColors[n.id]) || n.color || '#888888'),
        '1',
        'solid',
        '45',
        '5',
        '1',
      ])
    }
  })
  return { columns, rows }
}

/**
 * @param {object} opts
 * @param {HTMLElement} opts.panelMount 左侧层面板挂载点
 * @param {HTMLElement} [opts.propertyMount] 右侧 Property 挂载点
 * @param {() => object|null} opts.getScene
 * @param {Record<string|number, boolean>} opts.layerOn
 * @param {Record<string|number, boolean>} opts.layerSel
 * @param {Record<string|number, string>} [opts.layerColor]
 * @param {Record<string|number, string>} [opts.layerFill]
 * @param {Record<string|number, {angle: number, pitch: number, width: number}>} [opts.layerFillStyle] 角度为度，间距和线宽为像素。
 * @param {Record<string, boolean>} [opts.viewOn]
 * @param {Record<string, string>} [opts.viewColors]
 * @param {() => object[]} [opts.getSelectionHits]
 * @param {() => object|null} [opts.buildPropertyWebPayload]
 * @param {() => string} opts.getTheme
 * @param {() => string} opts.getLang
 * @param {() => void} opts.onInvalidate
 * @param {(t:string) => void} [opts.onStatus]
 * @param {HTMLElement} [opts.browserMount] ObjectBrowser 挂载点（#panel-browser）
 * @param {(url:string, required?:boolean) => Promise<string>} [opts.loadText]
 * @param {boolean} [opts.forwardHost] 是否把 cmdlet/query 转发桌面 /api/plugin/host
 */
export function createWebJsPluginHost(opts) {
  const commandCbs = new Map()
  const controlBus = new Map()
  const dataBus = new Map()
  let frozen = false
  let panelApi = null
  let propertyApi = null
  let objectBrowserApi = null
  let layerStackApi = null
  let constraintsApi = null
  let activeContainer = null
  let propertyContainer = null
  let objectBrowserContainer = null
  let appDef = null
  let dialogSeq = 1
  let currentLayerId = null
  let viewGray = false
  /** @type {Record<string, boolean>} */
  const propertySelectFilters = Object.create(null)
  for (const k of PROPERTY_SELECT_FILTER_KEYS) {
    propertySelectFilters[k] = PROPERTY_SELECT_FILTER_DEFAULTS.has(k)
  }
  /** @type {Record<string, boolean>} */
  const propertySnapFilters = Object.create(null)
  for (const k of PROPERTY_SNAP_FILTER_KEYS) propertySnapFilters[k] = false
  let started = false
  let propertyStarted = false
  let objectBrowserStarted = false
  let layerStackStarted = false
  let constraintsStarted = false
  let layerStackRuntime = null
  /** @type {Record<string, Record<string, string>>} */
  const assetBlobByPlugin = {}
  if (!opts.layerColor) opts.layerColor = {}
  if (!opts.viewOn) opts.viewOn = {}
  if (!opts.viewColors) opts.viewColors = {}

  /**
   * 最小 hq.EDAAction 桩（对齐 LayerStack 单测），供 registerActionCommand 绑定。
   * @param {(app: object, runtime: object) => object} factory
   */
  function makeEdaAction(factory) {
    return {
      __hqEdaAction: true,
      __bindApp(app) {
        const rt = app && app.runtime != null ? app.runtime : null
        const spec = factory(app, rt)
        const data = Object.assign({}, (spec && spec.data) || {})
        const api = {
          data,
          runtime: rt,
          setData(patch) {
            Object.assign(data, patch || {})
            return thenableResolve()
          },
          postApply() {
            return thenableResolve()
          },
          postReload() {
            return thenableResolve()
          },
          stopCurrentAction() {
            const lc = (spec && spec.lifecycles) || {}
            if (typeof lc.onEnd === 'function') lc.onEnd.call(api)
          },
        }
        const lc = (spec && spec.lifecycles) || {}
        return {
          onEvent(type) {
            if (type === 'Start' && typeof lc.onStart === 'function') {
              lc.onStart.call(api)
            }
            return false
          },
          onStop() {
            if (typeof lc.onEnd === 'function') lc.onEnd.call(api)
          },
        }
      },
    }
  }

  function status(msg) {
    try {
      opts.onStatus?.(msg)
    } catch {
      /* ignore */
    }
  }

  function publishDataEvent(topic, payload) {
    const key = String(topic || '')
    const list = dataBus.get(key) || []
    const json = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {})
    for (const cb of list) {
      try {
        cb(key, json)
      } catch (e) {
        console.warn('[webJsPlugin] dataBus', e)
      }
    }
  }

  /**
   * 组装 Property 选择/捕捉过滤器权威状态（离线对齐 BoardIdleAction）。
   * @returns {Record<string, boolean|string>}
   */
  function buildPropertyFilterState() {
    /** @type {Record<string, boolean|string>} */
    const state = {
      actionAvailable: true,
      actionName: 'BoardIdleAction',
      selectAllDisabled: false,
    }
    let checkedCount = 0
    for (const key of PROPERTY_SELECT_FILTER_KEYS) {
      const on = !!propertySelectFilters[key]
      state[key] = on
      state[key + 'Disabled'] = false
      if (on) checkedCount += 1
    }
    state.selectAllOn =
      checkedCount === PROPERTY_SELECT_FILTER_DEFAULTS.size &&
      PROPERTY_SELECT_FILTER_KEYS.every(
        (k) => !!propertySelectFilters[k] === PROPERTY_SELECT_FILTER_DEFAULTS.has(k),
      )
    state.selectAllOff = checkedCount === 0
    let snapOn = 0
    for (const key of PROPERTY_SNAP_FILTER_KEYS) {
      const on = !!propertySnapFilters[key]
      state[key] = on
      if (on) snapOn += 1
    }
    state.snapAllOn = snapOn === PROPERTY_SNAP_FILTER_KEYS.length
    state.snapAllOff = snapOn === 0
    return state
  }

  function publishPropertyFilterState() {
    publishDataEvent(TOPIC_PROPERTY_FILTER, buildPropertyFilterState())
  }

  /**
   * 应用 property.filter.set（全开/全关/单项 + 互斥）。
   * @param {string} filterKey
   * @param {boolean} selected
   */
  function applyPropertyFilterSet(filterKey, selected) {
    const key = String(filterKey || '')
    const on = !!selected
    if (key === 'selectAll') {
      for (const k of PROPERTY_SELECT_FILTER_KEYS) {
        propertySelectFilters[k] = on ? PROPERTY_SELECT_FILTER_DEFAULTS.has(k) : false
      }
      return
    }
    if (key === 'snapAll') {
      for (const k of PROPERTY_SNAP_FILTER_KEYS) propertySnapFilters[k] = on
      return
    }
    if (Object.prototype.hasOwnProperty.call(propertySnapFilters, key)) {
      propertySnapFilters[key] = on
      return
    }
    if (!PROPERTY_SELECT_FILTER_KEYS.includes(key)) return
    propertySelectFilters[key] = on
    if (on) {
      const excluded = PROPERTY_SELECT_FILTER_EXCLUSIONS[key] || []
      for (const other of excluded) {
        if (Object.prototype.hasOwnProperty.call(propertySelectFilters, other)) {
          propertySelectFilters[other] = false
        }
      }
    }
  }

  function bumpLayerSchema(extra) {
    publishDataEvent(TOPIC_LAYER_SCHEMA_SNAPSHOT, extra || {})
    publishDataEvent(TOPIC_LAYER_VISIBILITY, extra || {})
  }

  function setViewOn(id, vis) {
    if (!id) return
    opts.viewOn[id] = !!vis
    // 分组：翻转子项
    for (const g of VIEW_TREE) {
      if (g.id !== id) continue
      for (const n of g.children || []) opts.viewOn[n.id] = !!vis
    }
  }

  function makeRuntime(pluginId, base) {
    const runtime = {
      registerCommandCallback(name, fn, title, desc) {
        commandCbs.set(String(name), { fn, title, desc })
      },
      hostLang() {
        return opts.getLang?.() === 'en' ? 'en-US' : 'zh-CN'
      },
      async openCommandPage(bundleId, hostMethods, initialData) {
        if (!opts.commandMount) throw new Error('Command panel unavailable')
        opts.onOpenCommandPanel?.()
        const mount = document.createElement('section')
        mount.className = 'pcb-command-hqml'
        mount.style.cssText = 'width:100%;min-width:0;min-height:0;overflow:auto'
        opts.commandMount.replaceChildren(mount)
        const hqa = {
          ...hostMethods,
          closeCommandPage: () => {
            if (!mount.isConnected) return
            mount.remove()
            opts.onCloseCommandPanel?.()
          },
        }
        try {
          return await openPluginPanel(base, bundleId, mount, {}, undefined,
            makeJsPluginStaticLoader(pluginId) || opts.loadText, {
              hqa,
              initialData: { ...initialData, host_theme: runtime.hostTheme(), host_lang: runtime.hostLang() },
            })
        } catch (error) {
          mount.remove()
          throw error
        }
      },
      selectedCopperIds() {
        const coppers = opts.getScene?.()?.coppers || []
        const ids = new Set()
        for (const hit of opts.getSelectionHits?.() || []) {
          const key = /^copper:(\d+)$/.exec(hit.key || '')
          const id = key && coppers[Number(key[1])]?.pour_id
          if (id) ids.add(String(id))
        }
        return [...ids]
      },
      hostTheme() {
        return opts.getTheme?.() === 'light' ? 'light' : 'dark'
      },
      pluginId() {
        return pluginId
      },
      subscribeDataEvent(topic, cb) {
        const key = String(topic || '')
        if (!dataBus.has(key)) dataBus.set(key, [])
        dataBus.get(key).push(cb)
        return dataBus.get(key).length
      },
      unsubscribeDataEvent() {},
      postDataBus(topic, payload) {
        publishDataEvent(topic, payload)
      },
      showMessage(title, message) {
        status(`${title || ''}: ${message || ''}`)
      },
      logInfo(msg) {
        try {
          console.log('[plugin]', msg)
        } catch {
          /* ignore */
        }
      },
      // LeftPanel 主题/语言：TOPIC_THEME_APPLY / TOPIC_LANGUAGE_APPLY
      subscribeControlEvent(topic, cb) {
        const key = String(topic || '')
        if (!controlBus.has(key)) controlBus.set(key, [])
        controlBus.get(key).push(cb)
        return controlBus.get(key).length
      },
      unsubscribeControlEvent() {},
      publishControlEvent(topic, payload) {
        const list = controlBus.get(String(topic || '')) || []
        const json = typeof payload === 'string' ? payload : JSON.stringify(payload || {})
        for (const cb of list) {
          try {
            cb(topic, json)
          } catch (e) {
            console.warn('[webJsPlugin] controlBus', e)
          }
        }
      },
      /**
       * 本地合成 query；interactive 且 forwardHost 时可扩展为桌面真源。
       */
      query(sql) {
        const s = String(sql || '')
        if (s.indexOf('layer_schema_layers') >= 0) {
          return thenableResolve(
            synthesizeLayerSchema(
              opts.getScene?.(),
              opts.layerOn || {},
              opts.layerSel || {},
              currentLayerId,
              opts.layerColor || {},
              opts.layerFill,
              opts.layerFillStyle,
            ),
          )
        }
        if (s.indexOf('view_options') >= 0) {
          return thenableResolve(synthesizeViewOptions(opts.viewOn || {}, opts.viewColors || {}))
        }
        if (s.indexOf('view_gray') >= 0) {
          return thenableResolve({ columns: ['grayscale'], rows: [[viewGray ? '1' : '0']] })
        }
        // ObjectBrowser / Property 离线表：从 scene 合成。
        if (
          s.indexOf('object_browser_') >= 0 ||
          s.indexOf('constraints_nets') >= 0 ||
          s.indexOf('property_component_pin') >= 0 ||
          s.indexOf('property_track_') >= 0 ||
          s.indexOf('property_via') >= 0 ||
          s.indexOf('property_region') >= 0 ||
          s.indexOf('property_padstack_def') >= 0
        ) {
          return thenableResolve(synthesizeObjectBrowserQuery(opts.getScene?.(), s))
        }
        return thenableResolve({ columns: [], rows: [] })
      },
      /**
       * 执行 cmdlet；WebView 侧拦截 workspace.request，立即回 workspace.response，
       * 否则 ConstraintsDemo 会一直等桌面绑定，模态永远打不开。
       * @param {string} cmd 完整 cmdlet 行。
       * @returns {{ then: function }} thenable，rc 语义与桌面一致。
       */
      executeCmdlet(cmd) {
        const s = String(cmd || '').trim()
        const wm = s.match(/^workspace\.request\s+(\S+)\s+(.+)$/)
        if (wm) {
          const requestId = wm[1]
          let req = {}
          try {
            req = JSON.parse(decodeURIComponent(wm[2]))
          } catch (_e1) {
            try {
              req = JSON.parse(wm[2])
            } catch (_e2) {
              req = {}
            }
          }
          const cfg = (typeof window !== 'undefined' && window.__PCBVIEW__) || {}
          const docKey = String(cfg.title || cfg.sceneUrl || 'pcbweb-doc')
          const workspaceId = 'pcbweb-workspace'
          const respond = (result) => publishDataEvent('pcb.data.workspace.response', {
              requestId,
              resource: String(req.resource || 'workspace'),
              operation: String(req.operation || 'scope'),
              workspaceId,
              documentKey: docKey,
              ok: true,
              error: null,
              context: {
                targetWorkspaceId: workspaceId,
                targetWindowId: 1,
                targetDocumentKey: docKey,
              },
              ...result,
          })
          // 约束查询和线宽读写走当前 Lite 会话。
          queueMicrotask(async () => {
            if (pluginId !== CONSTRAINTS_ID || req.resource === 'workspace') {
              respond({})
              return
            }
            const query = req.resource === 'query' && req.operation === 'read' &&
              ['nets', 'netClass', 'netClassClass', 'diffPair', 'netGroup', 'pinPair', 'matchGroup', 'part', 'ruleArea'].includes(req.constraintSection)
            const section = String(req.resource || '').match(/^constraints\.(nets|netClass|netClassClass|diffPair|netGroup|matchGroup|pinPair)$/)?.[1]
            const constraint = section && ['read', 'apply'].includes(req.operation)
            const designRule = ['rules.width', 'rules.diff', 'rules.spacing', 'rules.via', 'rules.board',
              'rules.component', 'rules.smd', 'rules.length'].includes(req.resource) &&
              (req.operation === 'read' || (req.operation === 'apply' && req.resource !== 'rules.length'))
            const psk = req.resource === 'rules.via' && req.operation === 'psk'
            const objectRule = req.resource === 'rules.object' && req.operation === 'read'
            if (!query && !constraint && !designRule && !psk && !objectRule) {
              respond({ ok: false, error: 'Lite 暂未接入该约束资源' })
              return
            }
            if (!cfg.session || req.documentKey !== docKey || req.workspaceId !== workspaceId) {
              respond({ ok: false, error: '原工程会话不可用，请重新打开约束窗口' })
              return
            }
            try {
              const apply = req.operation === 'apply' || psk
              const params = new URLSearchParams({ session: cfg.session })
              if (query) params.set('section', req.constraintSection)
              if (constraint) params.set('section', section)
              if (objectRule) {
                for (const key of ['operation', 'first', 'second', 'layer']) {
                  if (typeof req.query?.[key] === 'string') params.set(key, req.query[key])
                }
              }
              const endpoint = psk ? '/api/pcb/rules/via/psk' : (designRule || objectRule) ?
                '/api/pcb/rules/' + req.resource.slice('rules.'.length) : '/api/pcb/constraints'
              const response = await fetch(endpoint + '?' + params, apply ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(req.payload),
              } : undefined)
              const snapshot = await response.json()
              if (!response.ok || !snapshot.ok) throw new Error(snapshot.error || '工程约束请求失败')
              respond(constraint ? snapshot.edit : snapshot)
            } catch (error) {
              respond({ ok: false, error: String(error?.message || error) })
            }
          })
          return thenableResolve(0)
        }
        return thenableResolve(applyCmdletLocal(s))
      },
      showCommandPanel(_qml, context) {
        // 实际挂载由 HqmlBundle.openWithHost 完成；此处只回 dialogId。
        const id = dialogSeq++
        context = context || {}
        context.__web_dialog_id = id
        return id
      },
      /**
       * 小程序入口：返回带 showMPModal 的句柄（LayerStack / ConstraintsDemo）。
       * @param {{ methods?: object }} config
       */
      startMiniProgram(config) {
        const methods = (config && config.methods) || {}
        return {
          showMPModal(bundleId, _pageOpts, winOpts) {
            const id = String(bundleId || LAYER_STACK_BUNDLE)
            const modalDomId =
              id === CONSTRAINTS_BUNDLE || id === 'clearance_priority'
                ? 'pcb-constraints-modal'
                : 'pcb-layer-stack-modal'
            const title =
              id === CONSTRAINTS_BUNDLE || id === 'clearance_priority' ? 'Constraints' : 'Layer Stack'
            return openPluginModal(runtime, id, methods, winOpts || {}, {
              modalDomId,
              title,
              onApi(api) {
                if (modalDomId === 'pcb-layer-stack-modal') layerStackApi = api
                if (modalDomId === 'pcb-constraints-modal') constraintsApi = api
              },
            })
          },
        }
      },
      showMPModal(bundleId, pageOpts, winOpts) {
        if (bundleId === 'fill_style') {
          return openPluginModal(runtime, bundleId, pageOpts || {}, {
            window_width: 520,
            window_height: Number(winOpts?.dialogPageHeight),
          }, {
            modalDomId: 'pcb-fill-style-modal',
            title: runtime.hostLang() === 'en' ? 'Fill Style' : '填充样式',
            initialData: winOpts,
          })
        }
        const mp = runtime.startMiniProgram({ methods: (pageOpts && pageOpts.hostMethods) || {} })
        return mp.showMPModal(bundleId, pageOpts, winOpts)
      },
      showContextMenu(request) {
        return opts.showContextMenu?.(request)
      },
      closeCommandPanel() {
        return 0
      },
      /**
       * 浏览器取色：返回 thenable `{ok,color}`，供 LeftPanel openColorPickDialog。
       * @param {{ color?: string, title?: string }} [cfg]
       */
      chooseColor(cfg) {
        const initial = normHexColor(cfg?.color, '#ffffff')
        return {
          then(onFulfilled, onRejected) {
            const input = document.createElement('input')
            input.type = 'color'
            input.value = initial
            let done = false
            const finish = (result) => {
              if (done) return
              done = true
              try {
                const r = typeof onFulfilled === 'function' ? onFulfilled(result) : result
                return thenableResolve(r)
              } catch (e) {
                if (typeof onRejected === 'function') return thenableResolve(onRejected(e))
                throw e
              }
            }
            input.addEventListener('change', () => {
              finish({ ok: true, color: input.value, cancel: false })
              try {
                input.remove()
              } catch {
                /* ignore */
              }
            })
            input.addEventListener('cancel', () => {
              finish({ ok: false, cancel: true, color: '' })
              try {
                input.remove()
              } catch {
                /* ignore */
              }
            })
            input.style.position = 'fixed'
            input.style.left = '-1000px'
            document.body.appendChild(input)
            input.click()
            return thenableResolve(undefined)
          },
        }
      },
    }
    runtime._pluginId = pluginId
    runtime._base = base
    // LayerStack WebView 只读 formal 路径开关。
    if (pluginId === LAYER_STACK_ID) {
      runtime.__pcbWebLayerStack = true
    }
    return runtime
  }

  /**
   * 打开 LayerStack HQML 模态（跑插件 pages/layer_stack，不另写 UI）。
   * @param {object} runtime
   * @param {string} bundleId
   * @param {object} methods hqc 宿主方法
   * @param {{ window_width?: number, window_height?: number }} winOpts
   */
  /**
   * 打开插件 HQML 模态（LayerStack / ConstraintsDemo 等同包 pages）。
   * @param {object} runtime
   * @param {string} bundleId
   * @param {object} methods hqc 宿主方法
   * @param {{ window_width?: number, window_height?: number }} winOpts
   * @param {{ modalDomId?: string, title?: string, onApi?: function, initialData?: object }} [modalOpts]
   */
  function openPluginModal(runtime, bundleId, methods, winOpts, modalOpts) {
    const dialogId = dialogSeq++
    const id = String(bundleId || '')
    // Constraints.yaml window 1060x779；默认层叠仍用 951x566。
    const isConstraints =
      id === CONSTRAINTS_BUNDLE || id === 'clearance_priority' ||
      (modalOpts && modalOpts.modalDomId === 'pcb-constraints-modal')
    const width =
      Number(winOpts && winOpts.window_width) || (isConstraints ? 1060 : 951)
    const height =
      Number(winOpts && winOpts.window_height) || (isConstraints ? 779 : 566)
    const modalDomId = (modalOpts && modalOpts.modalDomId) || 'pcb-layer-stack-modal'
    const title = (modalOpts && modalOpts.title) || 'Plugin'
    document.getElementById(modalDomId)?.remove()
    const overlay = document.createElement('div')
    overlay.id = modalDomId
    overlay.className = 'pcb-mp-modal-overlay'
    overlay.setAttribute('role', 'dialog')
    overlay.innerHTML = `
      <div class="pcb-mp-modal" style="width:${width}px;max-width:96vw;height:${height}px;max-height:92vh">
        <div class="pcb-mp-modal-title">
          <span>${title}</span>
          <button type="button" class="pcb-mp-modal-close" aria-label="close">×</button>
        </div>
        <div class="pcb-mp-modal-body"></div>
      </div>`
    document.body.appendChild(overlay)
    const body = overlay.querySelector('.pcb-mp-modal-body')
    const closeBtn = overlay.querySelector('.pcb-mp-modal-close')
    let closed = false
    const dlg = {
      dialogId() {
        return dialogId
      },
      close() {
        if (closed) return
        closed = true
        try {
          if (typeof methods.pageUnloaded === 'function') {
            methods.pageUnloaded({ reason: 'modal-close' })
          }
          if (typeof methods.closeSession === 'function') {
            methods.closeSession()
          }
        } catch (e) {
          console.warn('[webJsPlugin] modal close hook', e)
        }
        if (modalDomId === 'pcb-layer-stack-modal') layerStackApi = null
        if (modalDomId === 'pcb-constraints-modal') constraintsApi = null
        overlay.remove()
      },
    }
    closeBtn?.addEventListener('click', () => dlg.close())
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) dlg.close()
    })
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        dlg.close()
      }
    }
    window.addEventListener('keydown', onKey)
    const prevClose = dlg.close.bind(dlg)
    dlg.close = () => {
      window.removeEventListener('keydown', onKey)
      prevClose()
    }
    const base = runtime._base || `/api/plugins/${runtime._pluginId || LAYER_STACK_ID}/`
    // LayerStack：首屏就把 scene snap 塞进 initialData，避免先空表再等 onLoad。
    const bootSnap =
      modalDomId === 'pcb-layer-stack-modal' && runtime.__pcbWebLayerStackSnap
        ? runtime.__pcbWebLayerStackSnap.snapshot || null
        : null
    void openPluginPanel(base, bundleId || LAYER_STACK_BUNDLE, body, methods, undefined, opts.loadText, {
      hqa: methods,
      initialData: {
        loading: !bootSnap,
        host_theme: runtime.hostTheme(),
        host_lang: runtime.hostLang(),
        hostLang: runtime.hostLang(),
        ...modalOpts?.initialData,
        ...(bootSnap
          ? {
              ...bootSnap,
              loading: false,
              loadError: '',
            }
          : {}),
      },
      loadBothLocales: true,
    })
      .then((api) => {
        if (typeof modalOpts?.onApi === 'function') modalOpts.onApi(api)
        if (api) {
          api.dlg = dlg
          api.hqc = methods
          api.hqa = methods
          if (api.data) api.data.loading = api.data.loading !== false
          try {
            const result = typeof methods.readInitialState === 'function' ? methods.readInitialState() : null
            const apply = (r) => {
              if (!r || !r.snapshot || typeof api.setData !== 'function') return
              const snap = r.snapshot
              // 无行时再强制灌 scene snap，避免「有板厚/层数却空表」。
              let pageSnap = snap
              if (
                !(snap.activeGridRows && snap.activeGridRows.length) &&
                runtime.__pcbWebLayerStackSnap &&
                runtime.__pcbWebLayerStackSnap.snapshot
              ) {
                pageSnap = {
                  ...runtime.__pcbWebLayerStackSnap.snapshot,
                  loading: false,
                  loadError: '',
                }
              }
              api.setData({ ...pageSnap, loading: false, loadError: pageSnap.loadError || '' })
            }
            if (result && typeof result.then === 'function') result.then(apply).catch(() => {})
            else apply(result)
          } catch (e) {
            console.warn('[webJsPlugin] modal re-read', e)
          }
        }
        status(title + ' HQML ready')
      })
      .catch((e) => {
        console.error('[webJsPlugin] modal', e)
        status(title + ' error: ' + (e?.message || e))
        closed = true
        overlay.remove()
      })
    return { ok: true, dialogId, error: '' }
  }

  function applyCmdletLocal(cmd) {
    const parts = cmd.trim().split(/\s+/)
    const name = parts[0] || ''
    if (name === 'layer_schema.visible') {
      const id = parts[1]
      const vis = parts[2] === '1' || parts[2] === 'true'
      if (id) {
        const num = Number(id)
        opts.layerOn[id] = vis
        if (!Number.isNaN(num)) opts.layerOn[num] = vis
        // 分组 key（非纯数字）时翻转子层
        if (Number.isNaN(num) || String(num) !== String(id)) {
          const scene = opts.getScene?.()
          const layers = (scene && scene.layers) || []
          for (const l of layers) {
            const top = Math.floor(Number(l.id) / 1000)
            if (`group_${top}` === id || String(top) === id) {
              opts.layerOn[l.id] = vis
              opts.layerOn[String(l.id)] = vis
            }
          }
        }
        opts.onInvalidate?.()
        bumpLayerSchema({ id, visible: vis })
      }
      return 0
    }
    if (name === 'layer_schema.selectable') {
      const id = parts[1]
      const sel = parts[2] === '1' || parts[2] === 'true'
      if (id) {
        opts.layerSel[id] = sel
        const num = Number(id)
        if (!Number.isNaN(num)) opts.layerSel[num] = sel
        opts.onInvalidate?.()
        bumpLayerSchema({ id, selectable: sel })
      }
      return 0
    }
    if (name === 'layer_schema.only_this') {
      const ids = new Set(parts.slice(1).filter((p) => p !== 'temp' && p !== 'perm'))
      const scene = opts.getScene?.()
      for (const l of (scene && scene.layers) || []) {
        const on = ids.has(String(l.id))
        opts.layerOn[l.id] = on
        opts.layerOn[String(l.id)] = on
      }
      opts.onInvalidate?.()
      bumpLayerSchema({ only: [...ids] })
      return 0
    }
    if (name === 'layer_schema.current' || name === 'layer_schema.select') {
      currentLayerId = parts[1] || currentLayerId
      opts.onCurrentLayer?.(currentLayerId)
      opts.onInvalidate?.()
      bumpLayerSchema({ current: currentLayerId })
      return 0
    }
    if (name === 'layer_schema.display') {
      // layer_schema.display id color alpha mode angle pitch width
      const id = parts[1]
      const color = normHexColor(parts[2])
      if (id && opts.layerColor) {
        const mode = parts[4]
        if (opts.layerFill && ['outline', 'solid', 'line', 'hatch'].includes(mode)) {
          opts.layerFill[id] = mode
          if (opts.layerFillStyle) {
            opts.layerFillStyle[id] = {
              angle: Number(parts[5]) || 0,
              pitch: Math.max(1, Number(parts[6]) || 5),
              width: Math.max(1, Number(parts[7]) || 1),
            }
          }
        }
        opts.layerColor[id] = color
        const num = Number(id)
        if (!Number.isNaN(num)) opts.layerColor[num] = color
        const scene = opts.getScene?.()
        const layer = (scene?.layers || []).find((l) => String(l.id) === String(id))
        if (layer) layer.color = color
        opts.onInvalidate?.()
        bumpLayerSchema({ id, color })
      }
      return 0
    }
    if (name === 'layer_schema.view_visible') {
      const id = parts[1]
      const vis = parts[2] === '1' || parts[2] === 'true'
      setViewOn(id, vis)
      opts.onInvalidate?.()
      bumpLayerSchema({ view: id, visible: vis })
      return 0
    }
    if (name === 'layer_schema.view_display') {
      // layer_schema.view_display id color alpha mode angle pitch width
      const id = parts[1]
      const color = normHexColor(parts[2])
      if (id && opts.viewColors) {
        opts.viewColors[id] = color
        if (id === 'background') {
          opts.onBackgroundColor?.(color)
        }
        opts.onInvalidate?.()
        bumpLayerSchema({ view: id, color })
      }
      return 0
    }
    if (name.indexOf('view_gray') >= 0 || name === 'view.gray' || name === 'layer_schema.view_gray') {
      viewGray = parts[1] === '1' || parts[1] === 'true' || parts.includes('1')
      try {
        const cfg = pcbCfg()
        cfg.viewGray = viewGray
        if (typeof window !== 'undefined') window.__PCBVIEW__ = cfg
      } catch (_e) {
        /* ignore */
      }
      try {
        opts.onViewGray?.(viewGray)
      } catch (_e) {
        /* ignore */
      }
      opts.onInvalidate?.()
      return 0
    }
    if (name === 'property.selection.sync') {
      const payload =
        typeof opts.buildPropertyWebPayload === 'function'
          ? opts.buildPropertyWebPayload()
          : { web_mode: true, selection: [], selectPropertyRows: [] }
      publishDataEvent(TOPIC_PROPERTY_SELECTION, payload)
      return 0
    }
    if (name === 'property.filter.sync') {
      publishPropertyFilterState()
      return 0
    }
    if (name === 'property.filter.set') {
      const filterKey = String(parts[1] || '')
      const selected = parts[2] === '1' || parts[2] === 'true'
      applyPropertyFilterSet(filterKey, selected)
      publishPropertyFilterState()
      return 0
    }
    // ObjectBrowser：选择 / 变暗 / 缩放到画布（离线无桌面 RasterNext）。
    if (name === 'objectbrowser.view.objects') {
      const ids = String(parts[1] || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
      const zoom = parts[2] === 'true'
      const dimArg = String(parts[3] || 'keep').toLowerCase()
      const mode = String(parts[4] || (dimArg === 'keep' ? 'none' : 'replace')).toLowerCase()
      applyObjectBrowserView(ids, { zoom, dimArg, mode })
      return 0
    }
    if (name === 'objectbrowser.selection.object') {
      const rowId = String(parts[1] || '').trim()
      const objectType = String(parts[2] || '').toLowerCase()
      const mode = String(parts[3] || 'replace').toLowerCase()
      const zoom = parts[4] === 'true'
      applyObjectBrowserSelection(rowId, objectType, { mode, zoom })
      return 0
    }
    console.warn('[webJsPlugin] ignore cmdlet', cmd)
    return 0
  }

  /**
   * @brief 把 ObjectBrowser 页内 dim/select/zoom 开关同步到壳层 panels.state.ob。
   * @param[in] api HQML mount 句柄。
   */
  function wireObjectBrowserUi(api) {
    if (!api || typeof api.setData !== 'function') return
    const prev = api.setData.bind(api)
    api.setData = function obSetData(patch) {
      prev(patch)
      syncObOptionsFromData(api.data)
    }
    api.setViewData = api.setData
    // 确保 HQS browserCallHost 能打到宿主方法（偶发 hqa 未挂上）。
    if (api.hqa && typeof api.hqa === 'object') {
      api.hqc = api.hqa
    }
    syncObOptionsFromData(api.data)
  }

  /**
   * @param[in] pageData ObjectBrowser 页面 data。
   */
  function syncObOptionsFromData(pageData) {
    if (!pageData || typeof opts.onObOptions !== 'function') return
    opts.onObOptions({
      dim: !!pageData.dimEnabled,
      select: pageData.selectEnabled !== false,
      zoom: pageData.zoomEnabled !== false,
      clear: !!pageData.clearSelectionEnabled,
    })
  }

  /**
   * @param[in] rowId 行 id（场景 component.id / refdes / 索引）。
   * @param[in] objectType component|pin|track|via|copper|…
   * @param[in] flags mode/zoom。
   */
  function applyObjectBrowserSelection(rowId, objectType, flags) {
    const hit = resolveObHit(rowId, objectType)
    if (!hit) {
      opts.onInvalidate?.()
      return
    }
    const mode = flags && flags.mode
    const zoom = !!(flags && flags.zoom)
    const dimEnabled = !!(objectBrowserApi && objectBrowserApi.data && objectBrowserApi.data.dimEnabled)
    if (dimEnabled) opts.onObOptions?.({ dim: true })
    opts.onObSelect?.({
      keys: [hit.key],
      hits: [hit],
      mode: mode === 'append' ? 'append' : mode === 'none' ? 'none' : 'replace',
      zoom,
      dim: dimEnabled,
    })
  }

  /**
   * @param[in] ids row id 列表。
   * @param[in] flags zoom/dimArg/mode。
   */
  function applyObjectBrowserView(ids, flags) {
    const dimArg = String((flags && flags.dimArg) || 'keep').toLowerCase()
    if (dimArg === 'on') opts.onObOptions?.({ dim: true })
    if (dimArg === 'off') opts.onObOptions?.({ dim: false })
    const hits = []
    const keys = []
    for (const id of ids || []) {
      const hit =
        resolveObHit(id, 'component') ||
        resolveObHit(id, 'via') ||
        resolveObHit(id, 'track') ||
        resolveObHit(id, 'pin')
      if (!hit) continue
      keys.push(hit.key)
      hits.push(hit)
    }
    const mode = String((flags && flags.mode) || 'none').toLowerCase()
    opts.onObSelect?.({
      keys,
      hits,
      mode: mode === 'append' ? 'append' : mode === 'replace' ? 'replace' : 'none',
      zoom: !!(flags && flags.zoom),
      dim: dimArg === 'on' ? true : dimArg === 'off' ? false : undefined,
    })
  }

  /**
   * @param[in] rowId
   * @param[in] objectType
   * @returns {{key:string, kind:string, label:string, x:number, y:number, net:string, layerId:*}|null}
   */
  function resolveObHit(rowId, objectType) {
    const scene = opts.getScene?.()
    if (!scene || !rowId) return null
    const id = String(rowId)
    const type = String(objectType || 'component').toLowerCase()
    if (type === 'component') {
      const comps = scene.components || []
      const c =
        comps.find((x) => String(x.id) === id || String(x.refdes) === id) ||
        comps[Number(id)] ||
        null
      if (!c) return null
      const ref = String(c.refdes || c.id || id)
      return {
        kind: '器件',
        key: `comp:${ref}`,
        label: ref,
        x: Number(c.x) || 0,
        y: Number(c.y) || 0,
        net: '',
        layerId: c.layer_id,
      }
    }
    if (type === 'via') {
      const vias = scene.vias || []
      let idx = vias.findIndex((v) => String(v.id) === id)
      if (idx < 0) idx = Number(id)
      const v = vias[idx]
      if (!v) return null
      return {
        kind: '过孔',
        key: `via:${idx}`,
        label: String(v.net || 'via'),
        x: Number(v.x) || 0,
        y: Number(v.y) || 0,
        net: String(v.net || ''),
        layerId: v.layer_id,
      }
    }
    if (type === 'track' || type === 'track_arc') {
      const traces = scene.traces || []
      let idx = traces.findIndex((t) => String(t.id) === id)
      if (idx < 0) idx = Number(id)
      const t = traces[idx]
      if (!t) return null
      return {
        kind: '走线',
        key: `trace:${idx}`,
        label: String(t.net || 'track'),
        x: (Number(t.x1) + Number(t.x2)) / 2 || 0,
        y: (Number(t.y1) + Number(t.y2)) / 2 || 0,
        net: String(t.net || ''),
        layerId: t.layer_id,
      }
    }
    if (type === 'pin') {
      const pads = scene.pads || []
      const p =
        pads.find((x) => String(x.id) === id) ||
        pads[Number(id)] ||
        null
      if (!p) return null
      const ref = String(p.refdes || p.component || '')
      return {
        kind: '引脚',
        key: ref ? `comp:${ref}` : `pad:${id}`,
        label: ref || String(p.pin_num || id),
        x: Number(p.x) || 0,
        y: Number(p.y) || 0,
        net: String(p.net || ''),
        layerId: p.layer_id,
      }
    }
    return null
  }

  function makeHqmlBundle(runtime) {
    return {
      createContainer(_rt, bundleId, _pageOpts, containerOpts) {
        const hostCtx = (containerOpts && containerOpts.hostCtx) || {}
        const hostMethods = (containerOpts && containerOpts.hostMethods) || {}
        const data = { ...hostCtx }
        let dlgId = 0
        const isProperty = String(bundleId) === PROPERTY_BUNDLE
        const isObjectBrowser = String(bundleId) === OBJECT_BROWSER_BUNDLE
        const container = {
          data,
          closed: false,
          dlg: null,
          setData(patch) {
            Object.assign(data, patch || {})
            const api = isProperty
              ? propertyApi
              : isObjectBrowser
                ? objectBrowserApi
                : panelApi
            if (api && typeof api.setData === 'function') {
              api.setData({ ...data, ...(patch || {}) })
            }
          },
          // 桌面路径走 QML；Web 侧用整表 setData 重绘 HQML。
          pushStateToQml() {
            const api = isProperty
              ? propertyApi
              : isObjectBrowser
                ? objectBrowserApi
                : panelApi
            if (api && typeof api.setData === 'function') {
              api.setData({ ...data })
            }
          },
          setTitle() {},
          openWithHost(fn) {
            dlgId = dialogSeq++
            container.dlg = {
              dialogId() {
                return dlgId
              },
            }
            const context = { ...hostCtx }
            try {
              fn?.(null, context)
            } catch (e) {
              console.warn('[webJsPlugin] openWithHost callback', e)
            }
            const slot = String(
              context.__pcb_command_panel_slot ||
                (isProperty ? 'property' : isObjectBrowser ? 'project' : 'left'),
            )
            let mount = opts.panelMount
            if (slot === 'property' || isProperty) mount = opts.propertyMount || opts.panelMount
            else if (slot === 'project' || isObjectBrowser) {
              mount = opts.browserMount || document.getElementById('panel-browser') || opts.panelMount
            }
            if (!mount) {
              console.warn('[webJsPlugin] panelMount missing')
              return dlgId
            }
            if (isProperty) propertyContainer = container
            else if (isObjectBrowser) objectBrowserContainer = container
            else activeContainer = container
            mount.innerHTML = ''
            const base = runtime._base
            const pluginId = runtime._pluginId || ''
            const embeddedLoader = makeJsPluginStaticLoader(pluginId)
            const loadText = embeddedLoader || opts.loadText
            const openPanel = async () => {
              if (!assetBlobByPlugin[pluginId] && (pcbCfg().jsPluginStaticGzip || {})[pluginId]) {
                assetBlobByPlugin[pluginId] = await buildAssetBlobMap(pluginId)
              }
              return openPluginPanel(base, bundleId, mount, {}, undefined, loadText, {
                hqa: hostMethods,
                initialData: {
                  ...hostCtx,
                  host_theme: runtime.hostTheme(),
                  host_lang: runtime.hostLang(),
                  hostLang: runtime.hostLang(),
                },
                loadBothLocales: true,
                assetBlobMap: assetBlobByPlugin[pluginId] || null,
              })
            }
            void openPanel()
              .then((api) => {
                if (isProperty) propertyApi = api
                else if (isObjectBrowser) objectBrowserApi = api
                else panelApi = api
                // 保证 hqa 挂到 page this
                if (api && hostMethods) {
                  api.hqa = hostMethods
                }
                // hostCtx 已在 initialData；若 HQS onLoad 覆盖了树，再推一次
                if (api && typeof api.setData === 'function' && Object.keys(hostCtx).length) {
                  api.setData({ ...hostCtx })
                }
                // 必须与 HQML setData 闭包共用同一 data 对象，否则异步 reloadObjects
                // 会用 container 旧副本盖掉 objectType/show*/dimEnabled。
                if (api && api.data) {
                  if (typeof api.adoptData === 'function') {
                    api.adoptData(data)
                  } else {
                    Object.assign(data, api.data)
                    api.data = data
                  }
                }
                if (isObjectBrowser && api) {
                  wireObjectBrowserUi(api)
                }
                const label = isProperty
                  ? 'Property'
                  : isObjectBrowser
                    ? 'ObjectBrowser'
                    : 'LeftPanel'
                status(label + ' HQML ready')
              })
              .catch((e) => {
                console.error('[webJsPlugin] openPluginPanel', e)
                const label = isProperty
                  ? 'Property'
                  : isObjectBrowser
                    ? 'ObjectBrowser'
                    : 'LeftPanel'
                status(label + ' error: ' + (e?.message || e))
                container.closed = true
              })
            return dlgId
          },
          // ConstraintsDemo：createContainer 后 openDialog 打开 HQML 模态。
          openDialog() {
            const id = String(bundleId || CONSTRAINTS_BUNDLE)
            const modalDomId =
              id === CONSTRAINTS_BUNDLE || id === 'clearance_priority'
                ? 'pcb-constraints-modal'
                : 'pcb-mp-modal'
            const title =
              id === 'clearance_priority' ? 'Clearance Priority' : 'Constraints'
            const result = openPluginModal(runtime, id, hostMethods, {}, {
              modalDomId,
              title,
              onApi(api) {
                if (modalDomId === 'pcb-constraints-modal') constraintsApi = api
                if (api && api.data) Object.assign(data, api.data)
              },
            })
            dlgId = Number(result && result.dialogId) || dialogSeq
            container.dlg = {
              dialogId() {
                return dlgId
              },
            }
            return dlgId
          },
        }
        return container
      },
    }
  }

  /**
   * 主题/语言切换后通知插件（控制总线 + 兜底 pushState）。
   * @param {{ theme?: string, lang?: string }} chrome
   */
  function notifyChrome(chrome) {
    const theme = chrome?.theme || opts.getTheme?.() || 'dark'
    const lang = chrome?.lang || opts.getLang?.() || 'zh'
    const locale = lang === 'en' ? 'en-US' : 'zh-CN'
    // 同步 __PCBVIEW__ 供 HQML resolvePanelLocale
    try {
      const cfg = (typeof window !== 'undefined' && window.__PCBVIEW__) || {}
      cfg.theme = theme
      cfg.lang = lang === 'en' ? 'en' : 'zh'
      cfg.locale = locale
      if (typeof window !== 'undefined') window.__PCBVIEW__ = cfg
    } catch {
      /* ignore */
    }
    // 触发 LeftPanel subscribeControlEvent（与桌面 TOPIC_* 同名）
    const themeTopic = 'pcb.ctrl.config.theme.apply'
    const langTopic = 'pcb.ctrl.config.language.apply'
    const listTheme = controlBus.get(themeTopic) || []
    for (const cb of listTheme) {
      try {
        cb(themeTopic, JSON.stringify({ theme }))
      } catch (e) {
        console.warn('[webJsPlugin] theme notify', e)
      }
    }
    const listLang = controlBus.get(langTopic) || []
    for (const cb of listLang) {
      try {
        cb(langTopic, JSON.stringify({ language: locale, lang: locale }))
      } catch (e) {
        console.warn('[webJsPlugin] lang notify', e)
      }
    }
    // 兜底：polling 未装上时直接推图标/文案（LeftPanel + Property 都跟主题）。
    const dark = theme !== 'light'
    const themePatch = {
      host_theme: dark ? 'dark' : 'light',
      host_lang: locale,
      hostLang: locale,
      lang: locale,
      layerCheckboxCheckedIcon: dark ? 'icons/black/checked.png' : 'icons/light/checked.png',
      layerCheckboxUncheckedIcon: dark ? 'icons/black/unchecked.png' : 'icons/light/unchecked.png',
      layerVisibilityOpenIcon: dark
        ? 'icons/black/LayerDisPlayOpen.png'
        : 'icons/light/LayerDisPlayOpenLight.png',
      layerVisibilityCloseIcon: dark
        ? 'icons/black/LayerDisPlayClose.png'
        : 'icons/light/LayerDisPlayCloseLight.png',
      layerTreeExpandIcon: dark
        ? 'icons/black/LayerDisPlayDownArrow.png'
        : 'icons/light/LayerDisPlayDownArrowLight.png',
      layerTreeCollapseIcon: dark
        ? 'icons/black/LayerDisPlayRightArrow.png'
        : 'icons/light/LayerDisPlayRightArrowLight.png',
    }
    const pushChrome = (container) => {
      if (!container || container.closed) return
      Object.assign(container.data, themePatch)
      const i18n = container.data.i18n
      if (i18n && typeof i18n === 'object') {
        const bundle = i18n[locale] || i18n[lang] || null
        if (bundle && typeof bundle === 'object') Object.assign(container.data, bundle)
      }
      if (typeof container.pushStateToQml === 'function') container.pushStateToQml()
    }
    pushChrome(activeContainer)
    pushChrome(propertyContainer)
    pushChrome(objectBrowserContainer)
    // 已挂载的 HQML 根节点同步 data-theme。
    document.querySelectorAll('.web-hqml-root').forEach((el) => {
      el.dataset.theme = dark ? 'dark' : 'light'
    })
  }

  /**
   * 解析入口 URL：嵌入表优先；HTTP 有 AOT 时优先 main.bundle.js。
   * @param {string} pluginId
   * @param {string} base
   */
  async function resolveEntryUrl(pluginId, base) {
    const embedTable = (pcbCfg().jsPluginStaticGzip || {})[pluginId]
    if (embedTable && typeof embedTable === 'object') {
      if (embedTable['main.js']) return base + 'main.js'
      if (embedTable['main.bundle.js']) return base + 'main.bundle.js'
    }
    let preferBundle = false
    try {
      const list = await fetch('/api/plugins').then((r) => r.json())
      const plug = (list.plugins || []).find((p) => p.id === pluginId)
      if (plug?.aot || plug?.aotRoot) preferBundle = true
      // 清单已声明 entry 且（无 AOT 或 entry 已是 bundle）时直接用。
      if (plug?.entry) {
        const ent = String(plug.entry).replace(/^\//, '')
        if (preferBundle && ent === 'main.js') {
          /* 旧服务仍回 main.js：改探 bundle */
        } else {
          return base + ent
        }
      }
    } catch {
      /* ignore */
    }
    // 有预编译时先试 bundle；否则 main.js → bundle。
    const order = preferBundle
      ? ['main.bundle.js', 'main.js']
      : ['main.bundle.js', 'main.js']
    // 不用 HEAD：部分旧 lib 只允许 GET。
    for (const name of order) {
      const url = base + name
      try {
        const r = await fetch(url)
        if (r.ok) {
          // 消费 body 避免泄漏；入口不大
          await r.text()
          return url
        }
      } catch {
        /* try next */
      }
    }
    return base + 'main.js'
  }

  /**
   * @param {string} url
   * @param {string} pluginId
   */
  async function fetchText(url, pluginId) {
    const embedded = makeJsPluginStaticLoader(pluginId)
    if (embedded) return embedded(url, true)
    if (typeof opts.loadText === 'function') return opts.loadText(url, true)
    const r = await fetch(url)
    if (!r.ok) throw new Error(`plugin entry ${r.status} ${url}`)
    return r.text()
  }

  /**
   * 拉取并执行插件入口脚本（注入 App / HqmlBundle / hq.EDAAction）。
   * Property / ObjectBrowser 按 PLUGIN_ENTRY_FILES 多文件串联。
   */
  async function loadJsPlugin(pluginId) {
    const base = `/api/plugins/${pluginId}/`
    const embedTable = (pcbCfg().jsPluginStaticGzip || {})[pluginId]
    const listed = PLUGIN_ENTRY_FILES[pluginId]
    const urls = []
    if (embedTable && embedTable['main.bundle.js']) {
      // 离线 Release 包已经合并全部入口，只执行 bundle，避免再次执行源入口及辅助模块。
      urls.push(base + 'main.bundle.js')
    } else if (listed && listed.length) {
      for (const name of listed) {
        // 嵌入表缺可选文件时跳过（如 property_i18n）。
        if (embedTable && !embedTable[name] && name !== 'main.js' && name !== 'main.bundle.js') {
          continue
        }
        urls.push(base + name)
      }
      if (!urls.length || !urls.some((u) => u.endsWith('main.js') || u.endsWith('main.bundle.js'))) {
        urls.push(await resolveEntryUrl(pluginId, base))
      }
    } else {
      urls.push(await resolveEntryUrl(pluginId, base))
    }
    const chunks = []
    for (const url of urls) {
      try {
        chunks.push(await fetchText(url, pluginId))
      } catch (e) {
        if (
          (pluginId === PROPERTY_ID && String(url).endsWith('property_i18n.js')) ||
          (!String(url).endsWith('main.js') && !String(url).endsWith('main.bundle.js'))
        ) {
          console.warn('[webJsPlugin] optional entry skipped', url, e?.message || e)
          continue
        }
        throw e
      }
    }
    if (!chunks.length) {
      throw new Error(`plugin entry empty ${pluginId}`)
    }
    const text = chunks.join('\n;\n')
    const runtime = makeRuntime(pluginId, base)
    const HqmlBundle = makeHqmlBundle(runtime)
    appDef = null
    const App = (def) => {
      appDef = def
    }
    // 插件脚本期望全局 App / HqmlBundle / hq
    const prevApp = globalThis.App
    const prevHb = globalThis.HqmlBundle
    const prevHq = globalThis.hq
    globalThis.App = App
    globalThis.HqmlBundle = HqmlBundle
    globalThis.hq = {
      EDAAction: makeEdaAction,
    }
    globalThis.hq.EDAAction.registerBase = function () {}
    globalThis.hq.EDAAction.lookupBase = function () {
      return null
    }
    try {
      // eslint-disable-next-line no-new-func
      const run = new Function('App', 'HqmlBundle', 'runtime', 'hq', `${text}\n;`)
      run(App, HqmlBundle, runtime, globalThis.hq)
    } finally {
      if (prevApp === undefined) delete globalThis.App
      else globalThis.App = prevApp
      if (prevHb === undefined) delete globalThis.HqmlBundle
      else globalThis.HqmlBundle = prevHb
      if (prevHq === undefined) delete globalThis.hq
      else globalThis.hq = prevHq
    }
    const ctx = { runtime }
    if (appDef && typeof appDef.onAppInit === 'function') {
      appDef.onAppInit.call(ctx)
    }
    if (appDef && typeof appDef.onWndInit === 'function') {
      appDef.onWndInit.call(ctx)
    }
    // LayerStack：registerActionCommand 在 onWorkspaceInit。
    if (appDef && appDef.lifecycles && typeof appDef.lifecycles.onWorkspaceInit === 'function') {
      appDef.lifecycles.onWorkspaceInit.call({
        runtime,
        registerActionCommand(name, handlers, title, desc) {
          const bound =
            handlers && typeof handlers.__bindApp === 'function'
              ? handlers.__bindApp({ runtime })
              : handlers
          commandCbs.set(String(name), {
            fn() {
              if (bound && typeof bound.onEvent === 'function') bound.onEvent('Start', {})
              return 0
            },
            title,
            desc,
            bound,
          })
        },
      })
    }
    if (pluginId === LAYER_STACK_ID) {
      layerStackRuntime = runtime
    }
    return { runtime, HqmlBundle }
  }

  async function startLeftPanel() {
    if (frozen) throw new Error('webJsPlugin frozen')
    panelApi = null
    await loadJsPlugin(LEFT_PANEL_ID)
    const cb = commandCbs.get(LEFT_PANEL_CMD)
    if (!cb || typeof cb.fn !== 'function') {
      throw new Error(`command ${LEFT_PANEL_CMD} not registered`)
    }
    // openLeftPanel 异步查表再 mount；等 HQML 真正挂上再标 started。
    cb.fn([])
    const deadline = Date.now() + 8000
    while (!panelApi && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40))
    }
    if (!panelApi) {
      throw new Error('LeftPanel HQML mount timeout (check /api/plugins pages+icons)')
    }
    started = true
    return 0
  }

  async function startProperty() {
    if (frozen) throw new Error('webJsPlugin frozen')
    if (!opts.propertyMount) throw new Error('propertyMount missing')
    propertyApi = null
    await loadJsPlugin(PROPERTY_ID)
    const cb = commandCbs.get(PROPERTY_CMD)
    if (!cb || typeof cb.fn !== 'function') {
      throw new Error(`command ${PROPERTY_CMD} not registered`)
    }
    cb.fn([])
    // Property HQML 体积大，与 LeftPanel/scene 并发时常超过 8s；DOM 已挂上即视为成功。
    const deadline = Date.now() + 20000
    while (!propertyApi && Date.now() < deadline) {
      if (opts.propertyMount.querySelector('.web-hqml-root')) break
      await new Promise((r) => setTimeout(r, 40))
    }
    if (!propertyApi && !opts.propertyMount.querySelector('.web-hqml-root')) {
      throw new Error('Property HQML mount timeout')
    }
    propertyStarted = true
    // 首刷空选 / 当前选中
    applyCmdletLocal('property.selection.sync')
    return 0
  }

  /**
   * 加载 ObjectBrowser 并挂到 #panel-browser（slot=project）。
   */
  async function startObjectBrowser() {
    if (frozen) throw new Error('webJsPlugin frozen')
    const mount =
      opts.browserMount || document.getElementById('panel-browser')
    if (!mount) throw new Error('browserMount missing')
    opts.browserMount = mount
    objectBrowserApi = null
    await loadJsPlugin(OBJECT_BROWSER_ID)
    const cb = commandCbs.get(OBJECT_BROWSER_CMD)
    if (!cb || typeof cb.fn !== 'function') {
      throw new Error(`command ${OBJECT_BROWSER_CMD} not registered`)
    }
    cb.fn([])
    const deadline = Date.now() + 15000
    while (!objectBrowserApi && Date.now() < deadline) {
      if (mount.querySelector('.web-hqml-root')) break
      await new Promise((r) => setTimeout(r, 40))
    }
    if (!objectBrowserApi && !mount.querySelector('.web-hqml-root')) {
      throw new Error('ObjectBrowser HQML mount timeout')
    }
    objectBrowserStarted = true
    return 0
  }

  /** 画布选中变化 → Property 插件。 */
  function notifySelectionChanged() {
    if (!propertyStarted) return
    applyCmdletLocal('property.selection.sync')
  }

  /**
   * 加载并打开 LayerStack 插件模态（真插件 HQML，不另写层叠页）。
   */
  async function startLayerStack() {
    if (frozen) throw new Error('webJsPlugin frozen')
    // 已打开则聚焦既有模态。
    if (document.getElementById('pcb-layer-stack-modal')) {
      status('Layer Stack already open')
      return 0
    }
    layerStackApi = null
    if (!layerStackStarted || !commandCbs.has(LAYER_STACK_CMD)) {
      await loadJsPlugin(LAYER_STACK_ID)
      layerStackStarted = true
    }
    const cb = commandCbs.get(LAYER_STACK_CMD)
    if (!cb || typeof cb.fn !== 'function') {
      throw new Error(`command ${LAYER_STACK_CMD} not registered`)
    }
    const scene = opts.getScene?.()
    const snap = sceneToLayerStackSnap(scene)
    const physN = (snap?.current?.physicalNodes || []).length
    const sysN = (snap?.current?.systemNodes || []).length
    if (!scene?.layer_stack) {
      console.warn('[webJsPlugin] LayerStack: scene.layer_stack missing')
      status('LayerStack: 场景无层叠数据')
    } else {
      status(`LayerStack snap phys=${physN} sys=${sysN}`)
    }
    // 直挂 runtime，避免「先 publish 后订阅」丢首包；插件 open 时同步 ingest。
    if (layerStackRuntime) {
      layerStackRuntime.__pcbWebLayerStack = true
      layerStackRuntime.__pcbWebLayerStackSnap = snap
    }
    publishDataEvent(TOPIC_LAYER_STACK_SNAP, snap)
    cb.fn([])
    // 再推：覆盖 Start 内建会话之后、HQML onLoad 异步拉取完成时。
    publishDataEvent(TOPIC_LAYER_STACK_SNAP, snap)
    const deadline = Date.now() + 10000
    while (!layerStackApi && !document.getElementById('pcb-layer-stack-modal') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40))
    }
    // 模态 DOM 已出即视为打开成功（HQML 可能仍在拉取）。
    if (!document.getElementById('pcb-layer-stack-modal') && !layerStackApi) {
      throw new Error('LayerStack modal timeout')
    }
    // HQML 异步 mount 后再推一次，确保 onLoad/readInitialState 能吃到行数据。
    const pushSnap = () => {
      publishDataEvent(TOPIC_LAYER_STACK_SNAP, snap)
      // 直接灌入 HQML data，避免总线/onState 时序导致空表。
      const pageSnap = snap && snap.snapshot
      if (layerStackApi && pageSnap && typeof layerStackApi.setData === 'function') {
        layerStackApi.setData({
          ...pageSnap,
          loading: false,
          loadError: pageSnap.activeGridRows && pageSnap.activeGridRows.length
            ? ''
            : (scene?.layer_stack ? '' : '场景无 layer_stack 分片'),
        })
      }
    }
    pushSnap()
    setTimeout(pushSnap, 120)
    setTimeout(pushSnap, 400)
    setTimeout(pushSnap, 900)
    status(
      'Layer Stack opened · rows=' +
        String((snap?.snapshot?.activeGridRows || snap?.current?.physicalNodes || []).length),
    )
    return 0
  }

  function freeze() {
    frozen = true
  }

  function isStarted() {
    return started
  }

  function isPropertyStarted() {
    return propertyStarted
  }

  function isObjectBrowserStarted() {
    return objectBrowserStarted
  }

  function isLayerStackStarted() {
    return layerStackStarted
  }

  /**
   * 加载并打开 ConstraintsDemo 约束模态（真插件 HQML）。
   */
  async function startConstraints() {
    if (frozen) throw new Error('webJsPlugin frozen')
    if (document.getElementById('pcb-constraints-modal')) {
      status('Constraints already open')
      return 0
    }
    constraintsApi = null
    // 每次重载入口，避免上次 scope 卡住占用 sessions[0] 导致「点了没反应」。
    constraintsStarted = false
    commandCbs.delete(CONSTRAINTS_CMD)
    await loadJsPlugin(CONSTRAINTS_ID)
    constraintsStarted = true
    const cb = commandCbs.get(CONSTRAINTS_CMD)
    if (!cb || typeof cb.fn !== 'function') {
      throw new Error(`command ${CONSTRAINTS_CMD} not registered`)
    }
    cb.fn([])
    const deadline = Date.now() + 20000
    while (!constraintsApi && !document.getElementById('pcb-constraints-modal') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40))
    }
    if (!document.getElementById('pcb-constraints-modal') && !constraintsApi) {
      throw new Error('Constraints modal timeout')
    }
    status('Constraints opened')
    return 0
  }

  function isConstraintsStarted() {
    return constraintsStarted
  }

  async function startCopperRepour() {
    if (frozen) throw new Error('webJsPlugin frozen')
    const command = 'builtin.area_figure.repour'
    if (!commandCbs.has(command)) await loadJsPlugin('builtin.area_figure')
    const callback = commandCbs.get(command)
    if (typeof callback?.fn !== 'function') throw new Error('Copper repour command is unavailable')
    return callback.fn([])
  }

  function getViewGray() {
    return !!viewGray
  }

  return {
    startLeftPanel,
    startProperty,
    startObjectBrowser,
    startLayerStack,
    startConstraints,
    startCopperRepour,
    freeze,
    isStarted,
    isPropertyStarted,
    isObjectBrowserStarted,
    isLayerStackStarted,
    isConstraintsStarted,
    getViewGray,
    loadJsPlugin,
    notifyChrome,
    notifySelectionChanged,
    publishDataEvent,
  }
}

export {
  LEFT_PANEL_ID,
  LEFT_PANEL_CMD,
  LEFT_PANEL_BUNDLE,
  PROPERTY_ID,
  PROPERTY_CMD,
  PROPERTY_BUNDLE,
  OBJECT_BROWSER_ID,
  OBJECT_BROWSER_CMD,
  OBJECT_BROWSER_BUNDLE,
  LAYER_STACK_ID,
  LAYER_STACK_CMD,
  LAYER_STACK_BUNDLE,
  CONSTRAINTS_ID,
  CONSTRAINTS_CMD,
  CONSTRAINTS_BUNDLE,
}
