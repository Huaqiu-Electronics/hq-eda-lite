/**
 * Web HQML 子集渲染（Ruler + LeftPanel + LayerStack）。
 * 不依赖 Qt；hqc / hqa 由宿主注入。支持 tabs / tree-view / picker / qml-loader。
 */

import { renderLayerStackGrid } from './webLayerStack.js'

const TAG_MAP = {
  div: 'div',
  form: 'form',
  button: 'button',
  input: 'input',
  switch: 'input',
  span: 'span',
  p: 'p',
  label: 'label',
  image: 'img',
  img: 'img',
  select: 'select',
  option: 'option',
  picker: 'select',
  'form-item': 'div',
  'button-group': 'div',
  tabs: 'div',
  'tab-pane': 'div',
  'tree-view': 'div',
  'virtual-list': 'div',
  'qml-loader': 'div',
  'virtual-table': 'div',
  'table-column': 'div',
}

/**
 * 极简扁平 YAML（key: "value" / key: value），够吃 Ruler / LeftPanel i18n/*.yaml。
 * @param {string} text
 * @returns {Record<string, string>}
 */
function parseFlatYaml(text) {
  const out = {}
  const lines = String(text || '').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.replace(/^\s+/, '').replace(/\s+#.*$/, '')
    if (!line || line.startsWith('#')) continue
    const m = line.match(/^"?([^":\s]+)"?\s*:\s*(.*)$/)
    if (!m) continue
    let key = m[1]
    let val = m[2].trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    // 跳过嵌套块头（如 i18n:）无标量值
    if (val === '' || val === '|' || val === '>') continue
    out[key] = val
  }
  return out
}

/**
 * 从 pages/<id>/<id>.yaml 顶层 data: 取标量默认值（如 activeTab）。
 * @param {string} text yaml 全文。
 * @returns {Record<string, string|boolean|number>}
 */
function parsePageYamlData(text) {
  const out = {}
  const lines = String(text || '').split(/\r?\n/)
  let inData = false
  let dataIndent = -1
  let fieldIndent = -1
  let listKey = ''
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const indent = raw.match(/^\s*/)[0].length
    const trimmed = raw.trim()
    if (!inData) {
      if (/^data:\s*$/.test(trimmed)) {
        inData = true
        dataIndent = indent
      }
      continue
    }
    if (indent <= dataIndent) break
    if (fieldIndent < 0) fieldIndent = indent
    // 读取 data 的直属标量列表，跳过嵌套对象和更深层的字段。
    if (indent > fieldIndent) {
      const item = listKey && /^-\s+(.+)$/.exec(trimmed)
      if (item) (out[listKey] ||= []).push(item[1].replace(/^(["'])(.*)\1$/, '$2'))
      continue
    }
    const m = trimmed.match(/^([^:]+):\s*(.*)$/)
    if (!m) continue
    const key = m[1].trim()
    let val = m[2].trim()
    listKey = val === '' ? key : ''
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    if (val === 'true') out[key] = true
    else if (val === 'false') out[key] = false
    else if (val === '' || val === '[]' || val === '{}' || val === '|' || val === '>') continue
    else if (/^-?\d+(\.\d+)?$/.test(val)) out[key] = Number(val)
    else out[key] = val
  }
  return out
}

/**
 * 从 pages/<id>/<id>.yaml 的 data.i18n.<locale> 取文案（缩进 2 空格块）。
 * @param {string} text
 * @param {string} locale
 */
function parsePageYamlLocale(text, locale) {
  const lines = String(text || '').split(/\r?\n/)
  let inI18n = false
  let inLocale = false
  let i18nIndent = -1
  let localeIndent = -1
  const out = {}
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const indent = raw.match(/^\s*/)[0].length
    const trimmed = raw.trim()
    if (!inI18n) {
      if (/^i18n:\s*$/.test(trimmed) || /^\s+i18n:\s*$/.test(raw)) {
        inI18n = true
        i18nIndent = indent
      }
      continue
    }
    if (indent <= i18nIndent && !/^\s/.test(raw) && trimmed) {
      break
    }
    if (!inLocale) {
      const loc = trimmed.replace(/:$/, '')
      if (loc === locale || loc === locale.replace('_', '-')) {
        inLocale = true
        localeIndent = indent
      }
      continue
    }
    if (indent <= localeIndent) {
      inLocale = false
      if (trimmed.endsWith(':') && indent > i18nIndent) {
        const loc = trimmed.replace(/:$/, '')
        if (loc === locale || loc === locale.replace('_', '-')) {
          inLocale = true
          localeIndent = indent
        }
      } else if (indent <= i18nIndent) {
        break
      }
      continue
    }
    const m = trimmed.match(/^([^:]+):\s*(.*)$/)
    if (!m) continue
    let val = m[2].trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    out[m[1].trim()] = val
  }
  return out
}

function resolvePanelLocale() {
  const cfg = (typeof window !== 'undefined' && window.__PCBVIEW__) || {}
  if (cfg.lang === 'en' || cfg.locale === 'en-US') return 'en-US'
  const qs = typeof location !== 'undefined' ? new URLSearchParams(location.search || '') : null
  const q = qs && (qs.get('lang') || qs.get('locale'))
  if (q === 'en' || q === 'en-US') return 'en-US'
  return 'zh-CN'
}

/**
 * 求值 HQML `{{ … }}`：支持简单路径与三元 `a ? b : c`（LeftPanel 全选/全可见图标）。
 * @param {string} expr
 * @param {Record<string, unknown>} data
 */
function evalExpr(expr, data) {
  const e = String(expr || '').trim()
  if (!e) return ''
  const tm = e.match(/^([\w.]+)\s*\?\s*([\w.]+)\s*:\s*([\w.]+)$/)
  if (tm) {
    const v = truthy(pathGet(data, tm[1])) ? pathGet(data, tm[2]) : pathGet(data, tm[3])
    return v == null ? '' : String(v)
  }
  const v = pathGet(data, e)
  return v == null ? '' : String(v)
}

/**
 * @param {string} tpl
 * @param {Record<string, unknown>} data
 */
function interpolate(tpl, data) {
  return String(tpl || '').replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => evalExpr(expr, data))
}

/** 解析路径表达式（支持 a.b / a[0]）。 */
function pathGet(data, path) {
  if (!path) return undefined
  const parts = String(path).replace(/\[(\d+)\]/g, '.$1').split('.')
  let cur = data
  for (const p of parts) {
    if (cur == null) return undefined
    cur = cur[p]
  }
  return cur
}

/**
 * 写入路径表达式（支持 a.b）；中间缺失对象时自动建 {}。
 * @param {object} data 根数据对象。
 * @param {string} path 点分路径。
 * @param {*} value 写入值。
 */
function pathSet(data, path, value) {
  if (!data || !path) return
  const parts = String(path).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
  if (!parts.length) return
  let cur = data
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i]
    if (cur[key] == null || typeof cur[key] !== 'object') cur[key] = {}
    cur = cur[key]
  }
  cur[parts[parts.length - 1]] = value
}

function truthy(v) {
  if (v === false || v === 0 || v == null || v === '') return false
  if (typeof v === 'string') {
    const s = v.toLowerCase()
    if (s === 'false' || s === '0' || s === 'off' || s === 'no') return false
  }
  return true
}

/**
 * 纯 `{{ path }}` 时取原值（列表/对象）；否则做字符串插值。
 * @param {string} raw
 * @param {object} data
 */
function attrExpr(raw, data) {
  const m = String(raw || '').match(/^\{\{\s*([\w.]+)\s*\}\}$/)
  if (m) return pathGet(data, m[1])
  return interpolate(raw, data)
}

/**
 * 解析资源 URL：相对路径挂到插件 base；离线单文件优先 blob 表。
 * @param {string} src
 * @param {string} assetBase
 * @param {Record<string, string>} [assetBlobMap] 相对路径或绝对 URL → blob:/data:
 */
function resolveAsset(src, assetBase, assetBlobMap) {
  const s = String(src || '').trim()
  // 未求值的 {{…}} 不得拼进 URL（否则会 404 拉 %7B%7B…）。
  if (!s || s.includes('{{') || s.includes('}}')) return ''
  if (/^(https?:|data:|blob:)/i.test(s)) return s
  const base = assetBase.endsWith('/') ? assetBase : assetBase + '/'
  const rel = s.replace(/^\.\//, '').replace(/^\//, '')
  const full = s.startsWith('/') ? s : base + rel
  if (assetBlobMap) {
    if (assetBlobMap[full]) return assetBlobMap[full]
    if (assetBlobMap[rel]) return assetBlobMap[rel]
    if (assetBlobMap[s]) return assetBlobMap[s]
  }
  return full
}

/**
 * HQSS 会变成内联 style，资源 URL 按插件根解析；单文件导出优先使用嵌入资源。
 * @param {string} cssText 插件原始样式。
 * @param {string} assetBase 插件资源根 URL。
 * @param {Record<string, string>} [assetBlobMap] 嵌入图片的 blob:/data: 地址表。
 * @returns {string} 已重写相对资源 URL 的样式，外部 URL 和片段引用保持原值。
 */
function resolveStyleAssets(cssText, assetBase, assetBlobMap) {
  return String(cssText || '').replace(/url\(\s*(?:(["'])(.*?)\1|([^)]*))\s*\)/gi,
    (match, quote, quoted, unquoted) => {
      const src = String(quote ? quoted : unquoted).trim()
      if (!src || /^(?:#|[a-z][\w+.-]*:|\/\/)/i.test(src)) return match
      return `url(${JSON.stringify(resolveAsset(src, assetBase, assetBlobMap))})`
    })
}

/**
 * tree-view 展开状态由面板实例持有；setData 重建树 DOM 时继续复用。
 * @param {Map} states 当前面板的树状态映射。
 * @param {string} dataKey
 * @returns {{ expanded:Set<string>, userCollapsed:Set<string>, seeded:boolean }}
 */
function getTreeExpandState(states, dataKey) {
  const key = String(dataKey || 'tree')
  let st = states.get(key)
  if (!st) {
    // userCollapsed：用户整行点折叠后，避免 expandAncestorsOf 因旧 currentKey 又强行展开。
    st = { expanded: new Set(), userCollapsed: new Set(), seeded: false }
    states.set(key, st)
  }
  if (!st.userCollapsed) st.userCollapsed = new Set()
  return st
}

/**
 * 确保 currentKey 的祖先节点保持展开（选中叶子时不丢路径）。
 * @param {any[]} nodes
 * @param {string} nodeKey
 * @param {string} childrenField
 * @param {string} currentKey
 * @param {Set<string>} expanded
 * @param {Set<string>} [userCollapsed]
 */
function expandAncestorsOf(nodes, nodeKey, childrenField, currentKey, expanded, userCollapsed) {
  const want = String(currentKey || '')
  if (!want) return
  const walk = (list, trail) => {
    for (const n of Array.isArray(list) ? list : []) {
      if (!n || typeof n !== 'object') continue
      const k = String(n[nodeKey] ?? '')
      const kids = n[childrenField]
      const next = k ? trail.concat([k]) : trail
      if (k && k === want) {
        for (const a of trail) {
          // 选中的就是该节点本身：只展开祖先，不强迫它自己展开。
          if (userCollapsed && userCollapsed.has(a)) continue
          expanded.add(a)
        }
        return true
      }
      if (Array.isArray(kids) && kids.length && walk(kids, next)) {
        // 自动补齐选中路径，但保留用户主动折叠的祖先。
        if (k) {
          if (!userCollapsed || !userCollapsed.has(k)) expanded.add(k)
        }
        return true
      }
    }
    return false
  }
  walk(nodes, [])
}

/** @param {MouseEvent} event 原生鼠标事件；同时提供宿主菜单与页面菜单使用的坐标。 */
function pointerDetail(event) {
  return {
    globalX: event.screenX, globalY: event.screenY,
    clientX: event.clientX, clientY: event.clientY,
    pageX: event.pageX, pageY: event.pageY,
    ctrlKey: event.ctrlKey, shiftKey: event.shiftKey,
    altKey: event.altKey, metaKey: event.metaKey,
  }
}

/**
 * 把 HQML 填充预览绑定为 Web 重复条纹；网格叠加垂直方向的第二组条纹。
 * @param {HTMLElement} el 预览图元，尺寸由页面样式指定。
 * @param {object} attrs 模式及角度、间距、线宽、颜色绑定。
 * @param {object} data 当前页面模型；重绘时重新解析绑定。
 */
function paintFillPatternPreview(el, attrs, data) {
  const read = (key) => pathGet(data, attrs[key]) ?? attrExpr(attrs[key] || '', data)
  const angle = Number(read('angle')) || 0
  const width = Math.max(1, Number(read('line-width')) || 1)
  // 预览至少留出 1px 空隙，让线或网格与实填色块保持可辨识。
  const period = Math.max(width + 1, Number(read('pitch')) || 5)
  const color = read('color') || 'currentColor'
  const stripes = (degrees) =>
    `repeating-linear-gradient(${degrees}deg, ${color} 0 ${width}px, transparent ${width}px ${period}px)`
  el.style.backgroundImage = attrs.mode === 'hatch' || attrs.mode === 'grid'
    ? [stripes(angle), stripes(angle + 90)].join(', ')
    : stripes(angle)
}

/**
 * 转发声明的右键事件；详情为空时让原生事件继续传播。
 * @param {HTMLElement} el 接收原生事件的元素。
 * @param {string} handler HQS 方法名。
 * @param {Function} callHandler 页面方法派发器。
 * @param {Function} describe 返回控件详情或 null。
 * @param {HTMLElement} [currentTarget=el] HQS 事件所属控件。
 */
function bindContextMenu(el, handler, callHandler, describe, currentTarget = el) {
  if (!handler) return
  el.addEventListener('contextmenu', (event) => {
    const detail = describe(event)
    if (!detail) return
    event.preventDefault()
    event.stopPropagation()
    callHandler(handler, {
      currentTarget,
      target: event.target,
      detail: { ...pointerDetail(event), ...detail },
    })
  })
}

/**
 * 给获准编辑的表格单元格绑定就地编辑，返回可在关闭表格前调用的提交函数。
 * @param {HTMLTableCellElement} cell 编辑目标。
 * @param {*} value 原始值。
 * @param {{editorType?: string, editorOptions?: string[]}} column 编辑器配置。
 * @param {(value: string) => void} commit 仅在值有效且改变时向页面提交。
 * @returns {{start: () => void, finish: () => void}} 启动或结束编辑；重复结束无操作。
 */
function bindCellEditor(cell, value, column, commit) {
  const original = String(value ?? '')
  let finish = null
  cell.tabIndex = 0
  cell.style.cursor = 'text'
  const start = () => {
    if (finish) return
    const type = column.editorType || 'text'
    const input = document.createElement(type === 'select' ? 'select' : 'input')
    input.setAttribute('aria-label', column.title || column.field || '')
    input.style.cssText = 'width:100%;box-sizing:border-box;color:inherit;background:var(--hq-input-bg);font:inherit'
    if (type === 'select') {
      const options = [...new Set([original, ...(column.editorOptions || []).map(String)])]
      for (const optionValue of options) {
        const option = document.createElement('option')
        option.value = optionValue
        option.textContent = optionValue
        input.appendChild(option)
      }
    } else {
      input.type = type
      if (type === 'number') input.step = 'any'
    }
    input.value = original
    if (type === 'color' && !original) input.value = '#000000'
    const initial = input.value
    finish = (save, refocus = false) => {
      if (!finish) return
      finish = null
      const next = input.value
      const valid = input.validity.valid && (type !== 'number' || (next !== '' && Number.isFinite(Number(next))))
      cell.textContent = original
      if (refocus && cell.isConnected) cell.focus({ preventScroll: true })
      if (save && valid && next !== initial) commit(next)
    }
    input.addEventListener('click', (event) => event.stopPropagation())
    input.addEventListener('blur', () => finish?.(true))
    if (type === 'select' || type === 'color') input.addEventListener('change', () => finish?.(true))
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
      event.preventDefault()
      event.stopPropagation()
      finish?.(event.key === 'Enter', true)
    })
    cell.replaceChildren(input)
    input.focus()
    if (type === 'text' || type === 'number') input.select()
  }
  cell.addEventListener('dblclick', start)
  cell.addEventListener('keydown', (event) => {
    if (event.target !== cell || (event.key !== 'Enter' && event.key !== 'F2')) return
    event.preventDefault()
    start()
  })
  return { start, finish: () => finish?.(true) }
}

/**
 * 根据当前可见行顺序更新表格选区。过滤隐藏的行不参与范围计算。
 * @param {{keys:Set<string>, anchor:string}} state 表格在多次渲染间保留的选区。
 * @param {string[]} visible 当前可选择的行标识。
 * @param {string} key 本次选择的行标识。
 * @param {boolean} multiple 是否允许多选。
 * @param {MouseEvent} event 鼠标事件，支持 Ctrl、Command 和 Shift。
 */
function selectTableRow(state, visible, key, multiple, event) {
  const additive = multiple && (event.ctrlKey || event.metaKey)
  const anchorIndex = visible.indexOf(state.anchor)
  if (multiple && event.shiftKey && anchorIndex >= 0) {
    const index = visible.indexOf(key)
    if (!additive) state.keys.clear()
    for (const item of visible.slice(Math.min(index, anchorIndex), Math.max(index, anchorIndex) + 1)) {
      state.keys.add(item)
    }
    return
  }
  if (!additive) state.keys.clear()
  if (additive && state.keys.has(key)) state.keys.delete(key)
  else state.keys.add(key)
  state.anchor = key
}

/**
 * 渲染 LeftPanel 风格 tree-view（可见性眼 + 色块 + 可选勾选）。
 * @param {HTMLElement} host
 * @param {object} attrs
 * @param {object} data
 * @param {(name:string, ev:object) => void} callHandler
 * @param {string} assetBase
 * @param {Record<string, string>} [assetBlobMap]
 * @param {Map} treeStates 当前面板持有的树展开状态，跨 setData 复用。
 * @param {HTMLElement} ownerRoot 当前面板根节点，用于旧行事件找到重建后的树。
 */
function renderTreeView(host, attrs, data, callHandler, assetBase, assetBlobMap, treeStates, ownerRoot) {
  host.innerHTML = ''
  host.classList.add('web-hqml-tree')
  const dataKey = attrs.data || 'layerTree'
  const nodes = pathGet(data, dataKey) || []
  const nodeKey = attrs['node-key'] || 'id'
  const labelField = attrs['label-field'] || 'title'
  const childrenField = attrs['children-field'] || 'children'
  const colorField = attrs['color-field'] || 'color'
  const colorFillModeField = attrs['color-fill-mode']
  const toggleField = attrs['toggle-field'] || 'visible'
  // ObjectBrowser 等无眼睛图的树：未显式开 show-toggle 且无 toggle 图标时不画眼睛。
  const hasToggleIcon = !!(attrs['toggle-icon-on-src'] || attrs['toggle-icon-off-src'])
  const showToggleAttr = attrs['show-toggle']
  const showToggle =
    showToggleAttr === 'true' ||
    (showToggleAttr !== 'false' && hasToggleIcon)
  const showCheckbox = attrs['show-checkbox'] === 'true'
  const rowHeightPx = Math.max(18, parseInt(String(attrs['row-height'] || '28'), 10) || 28)
  const onNodeClick = attrs['on-node-click'] || ''
  const onNodeRightClick = attrs['on-node-rightclick']
  const onColorRightClick = attrs['on-color-rightclick']
  const checkedKeys = pathGet(data, attrs['checked-keys'] || '') || []
  const checkedSet = new Set((Array.isArray(checkedKeys) ? checkedKeys : []).map(String))
  const currentKey = String(pathGet(data, attrs['current-key-model'] || '') || data.currentLayerId || '')
  // 离线 file://：blob 表替代 /api/plugins 图标路径。
  const toggleOn = resolveAsset(interpolate(attrs['toggle-icon-on-src'] || '', data), assetBase, assetBlobMap)
  const toggleOff = resolveAsset(interpolate(attrs['toggle-icon-off-src'] || '', data), assetBase, assetBlobMap)
  const checkOn = resolveAsset(interpolate(attrs['checkbox-checked-src'] || '', data), assetBase, assetBlobMap)
  const checkOff = resolveAsset(interpolate(attrs['checkbox-unchecked-src'] || '', data), assetBase, assetBlobMap)
  const expandIcon = resolveAsset(interpolate(attrs['expand-icon-src'] || '', data), assetBase, assetBlobMap)
  const collapseIcon = resolveAsset(interpolate(attrs['collapse-icon-src'] || '', data), assetBase, assetBlobMap)
  const defaultExpandAll = String(attrs['default-expand-all'] || '') === 'true'
  // 默认整行可展开/折叠；仅显式 false/0/off 关闭。middle=只非根层。
  const expandOnRowClickRaw = String(attrs['expand-on-row-click'] || 'true').toLowerCase()
  const expandOnRowClickOff =
    expandOnRowClickRaw === 'false' || expandOnRowClickRaw === '0' || expandOnRowClickRaw === 'off'
  const expandOnRowClickMiddleOnly = expandOnRowClickRaw === 'middle'
  const expandOnRowClick = !expandOnRowClickOff
  const onToggle = attrs['on-toggle'] || ''
  const onSelect = attrs['on-current-change'] || ''
  const onColorClick = attrs['on-color-click'] || ''
  const onCheck = attrs['on-check-change'] || ''
  const onBadge = attrs['on-badge-toggle'] || ''
  const badgesField = attrs['badges-field'] || 'badges'
  // 与桌面 tree-view 使用相同的列契约，业务页面无需为 Web 另写布局。
  const pixels = (name, fallback) => {
    const value = parseInt(attrs[name], 10)
    return Number.isFinite(value) ? Math.max(0, value) : fallback
  }
  const indent = pixels('indent', 18)
  const childLeft = attrs['child-content-left'] != null ? pixels('child-content-left', 0) : -1
  const swatchSize = pixels('color-swatch-size', 12)
  const colorGap = pixels('color-label-gap', 4)
  const toggleLeading = attrs['toggle-position'] === 'leading'
  const toggleLeaves = attrs['toggle-leaves'] !== 'false'
  const badgeLeading = attrs['badge-position'] === 'left'
  const badgeGap = pixels('badge-gap', 6)
  const contentOnly = attrs['highlight-current-content-only'] === 'true'
  const checkboxRight = attrs['checkbox-position'] === 'right'
  const checkboxSize = pixels('checkbox-icon-size', 10)
  const gutter = pixels('scrollbar-gutter-width', 0)
  if (gutter) {
    host.dataset.scrollbarGutter = String(gutter)
    host.style.setProperty('--web-tree-scrollbar-width', `${gutter}px`)
    host.style.scrollbarGutter = 'stable'
  }
  const currentKeyModel = attrs['current-key-model'] || ''

  // setData 会重建 tree host；展开态由当前挂载实例的稳定 Map 持有。
  const ui = getTreeExpandState(treeStates, dataKey)
  const expanded = ui.expanded
  const userCollapsed = ui.userCollapsed
  if (!ui.seeded) {
    ui.seeded = true
    const seed = (list, depth) => {
      for (const n of Array.isArray(list) ? list : []) {
        if (!n || typeof n !== 'object') continue
        const kids0 = n[childrenField]
        const has = Array.isArray(kids0) && kids0.length > 0
        const k0 = String(n[nodeKey] ?? '')
        if (has && k0 && (defaultExpandAll || depth === 0)) expanded.add(k0)
        if (has) seed(kids0, depth + 1)
      }
    }
    seed(nodes, 0)
  }
  expandAncestorsOf(nodes, nodeKey, childrenField, currentKey, expanded, userCollapsed)

  function toggleRowExpand(rowKey, depth) {
    if (!rowKey) return false
    if (expandOnRowClickMiddleOnly && depth < 1) return false
    if (expanded.has(rowKey)) {
      expanded.delete(rowKey)
      userCollapsed.add(rowKey)
    } else {
      expanded.add(rowKey)
      userCollapsed.delete(rowKey)
    }
    return true
  }

  function walk(list, depth, parentVisible = () => true) {
    const arr = Array.isArray(list) ? list : []
    for (const node of arr) {
      if (!node || typeof node !== 'object') continue
      const key = String(node[nodeKey] ?? '')
      const visible = () => parentVisible() && node[toggleField] !== false
      const nodeDetail = () => ({ key, label: node[labelField] ?? key, node, effectiveVisible: visible() })
      const kids = node[childrenField]
      const hasKids = Array.isArray(kids) && kids.length > 0
      const isOpen = hasKids && expanded.has(key)
      const row = document.createElement('div')
      row.className = 'web-hqml-tree-row' + (key && key === currentKey ? ' current' : '') +
        (contentOnly ? ' content-only' : '')
      row.style.display = 'flex'
      row.style.position = 'relative'
      row.style.alignItems = 'center'
      const arrowLeft = (showToggle && toggleLeading ? 24 : 0) + depth * indent
      const naturalLeft = arrowLeft + 20 + (showToggle && !toggleLeading ? 24 : 0)
      const contentLeft = !hasKids && childLeft >= 0 ? Math.min(childLeft, naturalLeft) : naturalLeft
      row.style.paddingLeft = `${contentLeft}px`
      // 右侧 28px 勾选列保留 4px 边距，与滚动条外侧“全部”行的勾选图标对齐。
      row.style.paddingRight = showCheckbox && checkboxRight ? '4px' : '0'
      row.style.minHeight = `${rowHeightPx}px`
      row.style.height = `${rowHeightPx}px`
      row.style.boxSizing = 'border-box'
      row.style.gap = '0'
      row.style.cursor = 'pointer'
      row.style.flexShrink = '0'
      row.style.setProperty('--web-tree-row-bg', hasKids
        ? (attrs['group-background-color'] || 'var(--hq-layer-group-bg, transparent)')
        : (attrs['child-background-color'] || 'transparent'))
      bindContextMenu(row, onNodeRightClick, callHandler, nodeDetail)

      if (hasKids) {
        const exp = document.createElement('img')
        exp.className = 'web-hqml-tree-exp'
        exp.src = (isOpen ? expandIcon : collapseIcon) || expandIcon || ''
        exp.width = 10
        exp.height = 10
        exp.alt = ''
        exp.style.cssText = `position:absolute;left:${arrowLeft + 3}px;width:8px;height:8px`
        exp.style.cursor = 'pointer'
        exp.addEventListener('click', (ev) => {
          ev.stopPropagation()
          // 箭头不受 middle 限制，始终可点。
          if (expanded.has(key)) {
            expanded.delete(key)
            userCollapsed.add(key)
          } else {
            expanded.add(key)
            userCollapsed.delete(key)
          }
          renderTreeView(host, attrs, data, callHandler, assetBase, assetBlobMap, treeStates, ownerRoot)
        })
        row.appendChild(exp)
      }

      // 目录/页/管脚等节点图标（Sch 文件树 / 元件树 / 网络树）
      const iconRaw = node[attrs['node-icon-field'] || 'icon'] || node.iconSrc || ''
      if (iconRaw) {
        const ic = document.createElement('img')
        ic.className = 'web-hqml-tree-icon'
        ic.src = resolveAsset(String(iconRaw), assetBase, assetBlobMap)
        ic.width = pixels('node-icon-width', 14)
        ic.height = pixels('node-icon-height', 14)
        ic.alt = ''
        ic.style.flexShrink = '0'
        ic.style.marginRight = '4px'
        ic.style.objectFit = 'contain'
        row.appendChild(ic)
      }

      if (showToggle && (hasKids || toggleLeaves) && node[toggleField] !== undefined) {
        const eye = document.createElement('img')
        eye.className = 'web-hqml-tree-eye'
        const on = node[toggleField] !== false
        eye.src = on ? toggleOn : toggleOff
        eye.width = pixels('toggle-icon-width', 12)
        eye.height = pixels('toggle-icon-height', 8)
        eye.alt = ''
        eye.title = String(node[labelField] ?? key)
        eye.setAttribute('role', 'switch')
        eye.setAttribute('aria-label', eye.title)
        eye.setAttribute('aria-checked', String(on))
        eye.tabIndex = 0
        eye.addEventListener('keydown', ev => {
          if (ev.key !== 'Enter' && ev.key !== ' ') return
          ev.preventDefault()
          ev.stopPropagation()
          eye.click()
        })
        eye.style.position = 'absolute'
        eye.style.left = `${(toggleLeading ? 0 : arrowLeft + 20) + (20 - eye.width) / 2}px`
        eye.addEventListener('click', (ev) => {
          ev.stopPropagation()
          const next = !(node[toggleField] !== false)
          node[toggleField] = next
          if (onToggle) {
            callHandler(onToggle, {
              detail: { key, on: next, label: node[labelField], node },
            })
          }
          // 眼睛图标就地刷新（HQS 常跳过 setData）
          eye.src = next ? toggleOn : toggleOff
          eye.setAttribute('aria-checked', String(next))
        })
        row.appendChild(eye)
      }

      if (colorField && node[colorField]) {
        const sw = document.createElement('span')
        sw.className = 'web-hqml-tree-swatch'
        sw.style.width = `${swatchSize}px`
        sw.style.height = `${swatchSize}px`
        sw.style.display = 'inline-block'
        const color = String(node[colorField])
        const fill = colorFillModeField ? node[colorFillModeField] : 'solid'
        if (fill === 'outline') {
          sw.style.boxShadow = `inset 0 0 0 1px ${color}`
        } else if (fill === 'line' || fill === 'hatch' || fill === 'grid') {
          paintFillPatternPreview(sw, {
            mode: fill,
            color: colorField,
            angle: attrs['color-fill-angle'],
            pitch: attrs['color-fill-pitch'],
            'line-width': attrs['color-fill-width'],
          }, node)
        } else {
          sw.style.backgroundColor = color
        }
        sw.style.borderRadius = '2px'
        sw.style.flexShrink = '0'
        sw.style.marginRight = `${colorGap}px`
        sw.addEventListener('click', (ev) => {
          ev.stopPropagation()
          if (onColorClick) {
            callHandler(onColorClick, { detail: { key, node, color: node[colorField] } })
          }
        })
        bindContextMenu(sw, onColorRightClick, callHandler, () => ({
          ...nodeDetail(),
          color: node[colorField],
        }))
        row.appendChild(sw)
      }

      // 名称始终先于徽标；right 贴名称列右端，left 紧跟文字并保留 badge-gap。
      const content = document.createElement('div')
      content.className = 'web-hqml-tree-content'
      content.style.cssText = 'display:flex;align-items:center;flex:1;min-width:0;height:100%'
      content.style.gap = `${badgeGap}px`
      if (showCheckbox && checkboxRight) content.style.marginRight = '8px'
      const lab = document.createElement('span')
      lab.className = 'web-hqml-tree-label'
      lab.textContent = String(node[labelField] ?? key)
      lab.style.flex = badgeLeading ? '0 1 auto' : '1'
      lab.style.minWidth = '0'
      lab.style.overflow = 'hidden'
      lab.style.textOverflow = 'ellipsis'
      lab.style.whiteSpace = 'nowrap'
      content.appendChild(lab)
      row.appendChild(content)
      const badgeRow = document.createElement('span')
      badgeRow.className = 'web-hqml-tree-badges'
      badgeRow.style.cssText = 'display:flex;align-items:center;gap:3px;flex:0 0 auto'
      const badges = node[badgesField]
      if (Array.isArray(badges)) {
        for (const [badgeIndex, b] of badges.entries()) {
          if (!b) continue
          const btn = document.createElement('button')
          btn.type = 'button'
          const badgeKey = b[attrs['badge-key-field'] || 'key'] ?? String(badgeIndex)
          const badgeLabel = b[attrs['badge-label-field'] || 'label'] ?? badgeKey
          const activeField = attrs['badge-active-field'] || 'active'
          btn.textContent = String(badgeLabel)
          btn.className = 'web-hqml-badge' + (b[activeField] ? ' active' : '')
          btn.style.fontSize = '10px'
          btn.style.padding = '0 4px'
          btn.style.border = 'none'
          btn.style.borderRadius = '2px'
          btn.style.background = b[activeField]
            ? (attrs['badge-background'] || '#2f8ed8') : (attrs['badge-inactive-background'] || '#5f6874')
          btn.style.color = attrs['badge-color'] || '#fff'
          // 树徽标保持紧凑，不参与页签均分；按钮高度不得撑出当前树行。
          const badgeHeight = Math.min(16, rowHeightPx)
          btn.style.flex = '0 0 auto'
          btn.style.boxSizing = 'border-box'
          btn.style.minWidth = '0'
          btn.style.height = `${badgeHeight}px`
          btn.style.minHeight = '0'
          btn.style.lineHeight = `${badgeHeight}px`
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation()
            b[activeField] = !b[activeField]
            btn.classList.toggle('active', b[activeField])
            btn.style.background = b[activeField]
              ? (attrs['badge-background'] || '#2f8ed8') : (attrs['badge-inactive-background'] || '#5f6874')
            if (onBadge) {
              callHandler(onBadge, {
                detail: { key, label: node[labelField], badgeKey, badgeLabel, badgeIndex,
                  badge: b, active: b[activeField], node },
              })
            }
          })
          badgeRow.appendChild(btn)
        }
      }
      if (badgeRow.childElementCount) content.appendChild(badgeRow)
      // 供调试/宿主读取：节点业务 id（ObjectBrowser selectObject 依赖 rowId）。
      if (node.rowId != null) row.dataset.rowId = String(node.rowId)
      if (node.nodeKind != null) row.dataset.nodeKind = String(node.nodeKind)
      if (node.objectType != null) row.dataset.objectType = String(node.objectType)
      if (hasKids) row.dataset.hasKids = '1'
      row.dataset.treeDepth = String(depth)
      row.dataset.nodeKey = key

      if (showCheckbox) {
        const checkSlot = document.createElement('span')
        checkSlot.className = 'web-hqml-tree-check'
        checkSlot.style.cssText = 'display:flex;align-items:center;justify-content:center;flex:0 0 28px;height:100%'
        const cb = document.createElement('img')
        const checked = checkedSet.has(key)
        cb.src = checked ? checkOn : checkOff
        cb.width = checkboxSize
        cb.height = checkboxSize
        cb.alt = ''
        cb.addEventListener('click', (ev) => {
          ev.stopPropagation()
          const next = !checkedSet.has(key)
          // 分组勾选级联子节点，并发送完整 checkedKeys，供现有 HQS 回写可选状态。
          function updateChecked(item) {
            const itemKey = String(item[nodeKey] ?? '')
            if (next) checkedSet.add(itemKey)
            else checkedSet.delete(itemKey)
            if (attrs['check-strictly'] !== 'true') {
              for (const child of item[childrenField] || []) updateChecked(child)
            }
          }
          updateChecked(node)
          // 非严格模式下父节点由子节点汇总，避免叶子取消后分组仍显示全选。
          function syncParents(items) {
            for (const item of items) {
              const children = item[childrenField] || []
              if (!children.length) continue
              syncParents(children)
              const parentKey = String(item[nodeKey] ?? '')
              if (children.every(child => checkedSet.has(String(child[nodeKey] ?? '')))) checkedSet.add(parentKey)
              else checkedSet.delete(parentKey)
            }
          }
          if (attrs['check-strictly'] !== 'true') syncParents(nodes)
          for (const image of host.querySelectorAll('.web-hqml-tree-check img')) {
            image.src = checkedSet.has(image.dataset.key) ? checkOn : checkOff
          }
          if (onCheck) {
            callHandler(onCheck, {
              detail: { key, label: node[labelField], checked: next, checkedKeys: [...checkedSet], node },
            })
          }
        })
        cb.dataset.key = key
        checkSlot.appendChild(cb)
        if (checkboxRight) row.appendChild(checkSlot)
        else row.insertBefore(checkSlot, content)
      }

      row.addEventListener('click', () => {
        // 有子节点：整行点击即可展开/折叠（不只点最前箭头）。
        let rowExpandedToggled = false
        if (expandOnRowClick && hasKids) {
          rowExpandedToggled = toggleRowExpand(key, depth)
          // 先把 currentKey 切到本行，避免仍指向子节点时 expandAncestorsOf 再次展开。
          if (currentKeyModel) {
            try {
              pathSet(data, currentKeyModel, key)
            } catch {
              /* ignore */
            }
          }
        }
        if (onSelect) {
          callHandler(onSelect, { detail: { key, node } })
        }
        // ObjectBrowser：on-node-click（器件/网络/焊盘树）。
        if (onNodeClick) {
          callHandler(onNodeClick, {
            currentTarget: row,
            detail: {
              key,
              node,
              id: key,
              // 兼容部分 HQS 从 detail 直接读 rowId。
              rowId: node && node.rowId != null ? String(node.rowId) : '',
              objectType: node && node.objectType != null ? String(node.objectType) : '',
            },
          })
        }
        if (!rowExpandedToggled) return
        // setData 会拆掉旧 host；在稳定 root 上找到同源 dataKey 的活 host 再刷。
        const root =
          ownerRoot || (host && host.closest && host.closest('.web-hqml-root')) || host
        const safeKey = String(dataKey || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        const liveHost =
          (root &&
            root.querySelector &&
            root.querySelector(`.web-hqml-tree-host[data-tree-key="${safeKey}"]`)) ||
          (host.isConnected ? host : null)
        if (liveHost) {
          renderTreeView(liveHost, attrs, data, callHandler, assetBase, assetBlobMap, treeStates, ownerRoot)
        }
      })

      host.appendChild(row)
      if (hasKids && isOpen) walk(kids, depth + 1, visible)
    }
  }

  walk(nodes, 0)
}

/**
 * 激活 tabs：按 hq-model 显示对应 tab-pane。
 * 仅认直接子级 pane，避免 Constraints 外层页签吞掉内层 Spacing/Via 等。
 * @param {HTMLElement} tabsEl
 * @param {object} data
 * @param {(name:string, ev:object) => void} callHandler
 * @param {string} onChange
 * @param {string} modelKey
 * @param {{ headerVisible?: boolean, tabWidth?: string, tabHeight?: string, tabGap?: string }} [opts]
 */
function wireTabs(tabsEl, data, callHandler, onChange, modelKey, opts) {
  // 只取本层 tab-pane；嵌套 tabs 各自 wire，禁止 query 子孙。
  const panes = [...tabsEl.querySelectorAll(':scope > .web-hqml-tab-pane')]
  if (!panes.length) return
  const headerVisible = opts && opts.headerVisible === false ? false : true
  const tabWidth = String((opts && opts.tabWidth) || tabsEl.dataset.tabWidth || '').trim()
  const tabHeight = String((opts && opts.tabHeight) || tabsEl.dataset.tabHeight || '').trim()
  const tabGap = String((opts && opts.tabGap) || tabsEl.dataset.tabGap || '').trim()
  let bar = tabsEl.querySelector(':scope > .web-hqml-tab-bar')
  if (!headerVisible) {
    // 外层树控页签：隐藏头，仅切换 pane。
    if (bar) bar.remove()
    bar = null
  } else if (!bar) {
    bar = document.createElement('div')
    bar.className = 'web-hqml-tab-bar'
    tabsEl.insertBefore(bar, tabsEl.firstChild)
  } else {
    bar.innerHTML = ''
  }
  // 应用 HQML tab-width / tab-height，避免页签条缩成一行小点。
  if (bar) {
    if (tabGap) bar.style.gap = /px$/.test(tabGap) ? tabGap : `${tabGap}px`
    bar.style.minHeight = tabHeight
      ? (/px$/.test(tabHeight) ? tabHeight : `${tabHeight}px`)
      : '32px'
  }
  // 默认勿用 'layer'：Property 页签是 select/snap，错误名会导致全部 pane hidden。
  let active = String(
    pathGet(data, modelKey) || data.activeTab || panes[0].dataset.name || '',
  ).trim()
  if (!active || !panes.some((p) => p.dataset.name === active)) {
    active = panes[0].dataset.name || ''
  }
  if (modelKey) pathSet(data, modelKey, active)
  // 仅无显式 model 时回写 activeTab，避免外层页签污染内层。
  if (!modelKey || modelKey === 'activeTab') data.activeTab = active

  function show(name) {
    const target = String(name || '').trim()
    const resolved =
      panes.some((p) => p.dataset.name === target) ? target : (panes[0].dataset.name || '')
    if (modelKey) pathSet(data, modelKey, resolved)
    if (!modelKey || modelKey === 'activeTab') data.activeTab = resolved
    panes.forEach((p) => {
      const on = p.dataset.name === resolved
      // 用 important，避免页面 CSS 的 display:flex !important 盖过隐藏。
      if (on) {
        p.style.removeProperty('display')
        p.hidden = false
      } else {
        p.style.setProperty('display', 'none', 'important')
        p.hidden = true
      }
    })
    if (bar) {
      bar.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', b.dataset.name === resolved)
      })
    }
    // 新活动页在显示后重新建立填充链；隐藏页不能据 display:none 推断布局。
    layoutFillHeight(tabsEl.closest('.web-hqml-root'))
  }

  if (bar) {
    for (const pane of panes) {
      const name = pane.dataset.name || ''
      const title = pane.dataset.title || pane.getAttribute('title') || name || 'Tab'
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = title
      btn.dataset.name = name
      btn.className = 'web-hqml-tab-btn' + (name === active ? ' active' : '')
      // 契约：tab-width/tab-height 来自 <tabs> 属性；缺省仍保持可点尺寸。
      if (tabWidth) {
        const w = /px$/.test(tabWidth) ? tabWidth : `${tabWidth}px`
        btn.style.width = w
        btn.style.minWidth = w
      } else {
        btn.style.minWidth = '72px'
      }
      if (tabHeight) {
        const h = /px$/.test(tabHeight) ? tabHeight : `${tabHeight}px`
        btn.style.minHeight = h
        btn.style.height = h
        // 声明高度包含内边距，避免浏览器默认按钮盒模型把 24px 页签撑高。
        btn.style.paddingTop = '0'
        btn.style.paddingBottom = '0'
      } else {
        btn.style.minHeight = '28px'
      }
      btn.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        show(name)
        if (onChange) callHandler(onChange, { detail: { name, value: name } })
      })
      bar.appendChild(btn)
    }
  }
  show(active)
}

/**
 * @brief 将声明填充高度的组件连接到所属 HQML 根或显式尺寸边界。
 * @param {HTMLElement|null} root 已挂载的 HQML 根；为空或尚未挂载时不处理。
 * @details 只调整填充组件的祖先路径，不依赖业务 id/class；保留横向 Flex、Grid、
 * 固定高度和绝对定位边界。普通兄弟保留内容高度，剩余高度由填充项共享。
 */
function layoutFillHeight(root) {
  if (!root || !root.isConnected) return
  const paths = new Set()
  const containers = new Set()
  const boundaries = new Set()
  for (const leaf of root.querySelectorAll('[data-hqml-fill-height]')) {
    let node = leaf
    while (node && root.contains(node)) {
      paths.add(node)
      if (node !== leaf) containers.add(node)
      const style = getComputedStyle(node)
      // Typed OM 保留 auto/% 语义，避免把浏览器计算后的内容像素高误判为固定高。
      const height = node.computedStyleMap?.().get('height')?.toString() || node.style.height || 'auto'
      const fixed = /^(?:\d*\.)?\d+px$/.test(height) && parseFloat(height) > 0
      if (node === root || fixed || style.position === 'absolute' || style.position === 'fixed') {
        boundaries.add(node)
        break
      }
      node = node.parentElement
    }
  }
  // 先补齐普通块容器，再根据父级轴向分配剩余空间；不覆盖已声明的布局类型。
  for (const node of containers) {
    const style = getComputedStyle(node)
    if (!node.hidden && (style.display === 'block' || style.display === 'inline-block')) {
      node.style.display = 'flex'
      node.style.flexDirection = 'column'
    }
    node.style.minHeight = '0'
    if (style.overflowY === 'visible') node.style.overflow = 'hidden'
  }
  for (const node of paths) {
    node.style.minHeight = '0'
    if (boundaries.has(node)) continue
    const parent = node.parentElement
    const style = parent && getComputedStyle(parent)
    // 横向容器的主轴是宽度，纵向填充只伸展交叉轴，不能改写各列宽度。
    if (style && style.display.includes('flex')) {
      if (style.flexDirection.startsWith('column')) node.style.flex = '1 1 0'
      else node.style.alignSelf = 'stretch'
    }
  }
  for (const parent of containers) {
    const style = getComputedStyle(parent)
    if (!style.display.includes('flex') || !style.flexDirection.startsWith('column')) continue
    for (const child of parent.children) {
      // 工具条和表头不在填充路径中；保留其内容高度，滚动由叶组件承接。
      if (!paths.has(child)) child.style.flexShrink = '0'
    }
  }
}

/**
 * @param {string} hqml
 * @param {object} page
 * @param {HTMLElement} mount
 * @param {object} hqc
 * @param {{ assetBase?: string, hqa?: object, assetBlobMap?: Record<string, string>, bundleId?: string, styleElement?: HTMLStyleElement }} [opts]
 * 页面选项；styleElement 在首次渲染前挂载，以便填充布局读取最终 HQSS 尺寸。
 */
export function mountHqml(hqml, page, mount, hqc, opts) {
  mount.innerHTML = ''
  mount.removeAttribute('data-pcbview-fallback')
  // 样式必须先于 render/layoutFillHeight 生效，同时继续随挂载容器释放。
  if (opts && opts.styleElement) mount.appendChild(opts.styleElement)
  // data 与 api.data 必须始终同一引用；宿主可通过 adoptData 接到 container.data，
  // 避免 ObjectBrowser 异步 reload 用旧副本把 show*/dimEnabled 盖回默认。
  let data = { ...(page.data || {}) }
  const methods = page.methods || {}
  const assetBase = (opts && opts.assetBase) || ''
  const assetBlobMap = (opts && opts.assetBlobMap) || null
  const hqa = (opts && opts.hqa) || page.hqa || null
  const treeStates = new Map()
  const inputControls = new Map()
  const tableStates = new Map()
  const tableCells = new Map()
  let dropdowns = new Map()
  let layerGrid = null
  const root = document.createElement('div')
  root.className = 'web-hqml-root'
  root.dataset.hqmlScope = panelScope(mount)
  if (opts && opts.bundleId) root.dataset.hqmlBundle = opts.bundleId
  root.style.height = '100%'
  root.style.overflow = 'auto'
  // 宿主深浅色写入根节点，供 LayerStack 等 HQSS [data-theme] 选择器。
  const hostTheme = String(data.host_theme || data.hostTheme || 'dark').toLowerCase()
  root.dataset.theme = hostTheme.startsWith('light') ? 'light' : 'dark'
  mount.appendChild(root)

  const api = {
    data,
    setData,
    setViewData: setData,
    adoptData,
    runtime: page.runtime || null,
    hqa,
    hqc: hqc || null,
  }
  // HQS methods 互调（如 enableAllSelectFilters → setSelectPatch）依赖 this 上有齐方法。
  for (const [name, fn] of Object.entries(methods)) {
    if (typeof fn !== 'function') continue
    if (name === 'setData' || name === 'setViewData' || name === 'adoptData') continue
    api[name] = function hqmlMethodProxy(...args) {
      return fn.apply(api, args)
    }
  }

  /**
   * @brief 把 HQML 状态接到宿主传入的对象上（通常是 HqmlBundle container.data）。
   * @param[in] next 宿主持有的可写数据对象；会先合并当前页状态再切换引用。
   * @return 切换后的共享数据对象；next 非法时返回原 data。
   */
  function adoptData(next) {
    if (!next || typeof next !== 'object') return data
    Object.assign(next, data)
    data = next
    api.data = next
    return data
  }

  function setData(patch) {
    const previousGrid = layerGrid
    Object.assign(data, patch || {})
    // 关闭令牌到来时，先把仍聚焦的单元格提交给页面的草稿流程。
    const token = previousGrid?.readToken()
    const closingGrid = token && token !== previousGrid.token ? previousGrid : null
    if (closingGrid) {
      closingGrid.token = token
      closingGrid.finish()
    }
    render()
    if (closingGrid) {
      queueMicrotask(() => {
        if (root.isConnected) callHandler(closingGrid.onFinished, { detail: { nodeId: token } })
      })
    }
  }

  /**
   * @param {HTMLElement} el 绑定控件。
   * @param {string} key data 路径（顶层键或 a.b）。
   * @param {string} type checkbox|text。
   * @param {{ skipChangeListen?: boolean }} [opts] skipChangeListen：已有 on-change 时只灌初值，避免先 setData 再丢 show* 标志。
   */
  function bindModel(el, key, type, opts) {
    if (!key) return
    const skipChange = !!(opts && opts.skipChangeListen)
    const cur = pathGet(data, key)
    if (type === 'checkbox') {
      el.checked = !!cur
      if (!skipChange) {
        el.addEventListener('change', () => {
          setData({ [key]: el.checked })
        })
      }
    } else if (el.tagName === 'SELECT') {
      el.value = cur != null ? String(cur) : ''
      if (!skipChange) {
        el.addEventListener('change', () => {
          setData({ [key]: el.value })
        })
      }
    } else {
      el.value = cur != null ? String(cur) : ''
      if (!skipChange) {
        el.addEventListener('change', () => {
          setData({ [key]: el.value })
        })
      }
      el.addEventListener('input', () => {
        // 顶层键直接写；嵌套路径等 change 时 setData。
        if (key.indexOf('.') < 0) data[key] = el.value
      })
    }
  }

  function bindInput(el, handler, modelKey) {
    if (!el || !handler) return
    el.addEventListener('input', () => {
      const v = el.type === 'checkbox' ? el.checked : el.value
      if (modelKey) {
        if (String(modelKey).indexOf('.') < 0) data[modelKey] = v
        else pathSet(data, modelKey, v)
      }
      callHandler(handler, {
        currentTarget: el,
        detail: { value: v },
      })
    })
  }

  function callHandler(name, arg) {
    const fn = api[name] || methods[name]
    if (typeof fn !== 'function') return
    try {
      fn.call(api, arg)
    } catch (err) {
      console.warn('[webHqml] handler error', name, err)
    }
  }

  function parseAttrs(attrsRaw) {
    const attrs = {}
    const attrRe = /([:@]?[\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
    let am
    while ((am = attrRe.exec(attrsRaw || ''))) {
      const name = am[1]
      const val = am[2] != null ? am[2] : am[3] != null ? am[3] : am[4] != null ? am[4] : ''
      attrs[name] = val
    }
    return attrs
  }

  /**
   * 展开 hq-for / virtual-list：用 item 名注入作用域后渲染内层 HQML。
   * @param {string} inner
   * @param {object} scopeData
   */
  function renderScoped(inner, scopeData) {
    const saved = { ...data }
    Object.assign(data, scopeData)
    const frag = renderNode(inner)
    // 还原外层 data，避免 for 循环污染主状态。
    for (const k of Object.keys(data)) {
      if (!(k in saved)) delete data[k]
    }
    Object.assign(data, saved)
    return frag
  }

  function extractInner(src, startIdx, openTag) {
    const openRe = new RegExp(`<${openTag}(\\s[^>]*)?>`, 'i')
    const closeRe = new RegExp(`</${openTag}>`, 'i')
    let depth = 1
    let i = startIdx
    while (i < src.length && depth > 0) {
      const rest = src.slice(i)
      const om = rest.match(openRe)
      const cm = rest.match(closeRe)
      if (!cm) break
      const oAt = om ? om.index : Infinity
      const cAt = cm.index
      if (oAt < cAt) {
        depth += 1
        i += oAt + om[0].length
      } else {
        depth -= 1
        if (depth === 0) {
          return { inner: src.slice(startIdx, i + cAt), end: i + cAt + cm[0].length }
        }
        i += cAt + cm[0].length
      }
    }
    return { inner: '', end: startIdx }
  }

  /**
   * 渲染一个由页面模型控制的虚拟下拉菜单，使用浏览器的顶层与轻触关闭行为。
   * @param {object} attrs dropdown 属性。
   * @param {string} content dropdown-menu 的 HQML 内容。
   * @returns {HTMLElement} 当前渲染轮次的菜单元素。
   */
  function renderDropdown(attrs, content) {
    const menu = document.createElement('div')
    menu.className = 'web-hqml-dropdown'
    menu.setAttribute('popover', 'auto')
    const model = attrs['open-model']
    const commandHandler = attrs['on-command']
    const visibleHandler = attrs['on-visible-change']
    const record = { menu, attrs, visibleHandler }
    dropdowns.set(model, record)
    menu.appendChild(renderNode(content, commandHandler))
    menu.addEventListener('toggle', (event) => {
      if (event.newState !== 'closed' || dropdowns.get(model) !== record || !menu.isConnected) return
      // 轻触关闭或 Escape 先清模型，业务可在可见性回调中更新相关状态。
      dropdowns.delete(model)
      pathSet(data, model, false)
      callHandler(visibleHandler, { currentTarget: menu, detail: { visible: false } })
    })
    menu.addEventListener('click', (event) => {
      // 普通 HQML 子元素仍用原有 on-click，菜单在命令处理结束后关闭。
      if (event.target.closest('[data-command]') && menu.matches(':popover-open')) menu.hidePopover()
    })
    return menu
  }

  function renderNode(src, dropdownCommand) {
    src = src.replace(/<!--[\s\S]*?-->/g, '')
    const re = /<\/?([a-zA-Z0-9_-]+)([^>]*)\/?>|([^<]+)/g
    const frag = document.createDocumentFragment()
    const stack = [frag]
    const tabsStack = []
    let m
    while ((m = re.exec(src))) {
      if (m[3] != null) {
        const text = interpolate(m[3], data)
        if (text.trim()) stack[stack.length - 1].appendChild(document.createTextNode(text))
        continue
      }
      const tag = m[1]
      const attrsRaw = m[2] || ''
      const closing = m[0].startsWith('</')
      const selfClose =
        m[0].endsWith('/>') ||
        tag === 'input' ||
        tag === 'br' ||
        tag === 'switch' ||
        tag === 'image' ||
        tag === 'img' ||
        tag === 'tree-view' ||
        tag === 'qml-loader' ||
        tag === 'table-column'
      if (closing) {
        if (tag === 'tabs' && tabsStack.length) {
          const meta = tabsStack.pop()
          wireTabs(meta.el, data, callHandler, meta.onChange, meta.model, {
            headerVisible: meta.headerVisible !== false,
            tabWidth: meta.tabWidth || '',
            tabHeight: meta.tabHeight || '',
            tabGap: meta.tabGap || '',
          })
        }
        if (tag === 'virtual-table') {
          /* columns already consumed */
        }
        // option 挂齐后再写 select.value，否则会落回第一项（ObjectBrowser 切类型后看起来“跳回器件”）。
        if (tag === 'select' && stack.length > 1) {
          const sel = stack[stack.length - 1]
          const modelKey = sel && sel.dataset ? sel.dataset.hqModel : ''
          if (sel && sel.tagName === 'SELECT' && modelKey) {
            const cur = pathGet(data, modelKey)
            if (cur != null) sel.value = String(cur)
          }
        }
        if (stack.length > 1) stack.pop()
        continue
      }
      const attrs = parseAttrs(attrsRaw)
      // 与宿主组件契约一致：fill-height/fill 为布尔声明，height="fill" 为尺寸声明。
      const fillHeight = String(attrExpr(attrs.height || '', data)).trim().toLowerCase() === 'fill' ||
        ('fill-height' in attrs && (attrs['fill-height'] === '' || truthy(attrExpr(attrs['fill-height'], data)))) ||
        ('fill' in attrs && (attrs.fill === '' || truthy(attrExpr(attrs.fill, data))))
      // hq-if 假值：整段不入 DOM（含子树），避免 ObjectBrowser 多视图叠层乱版。
      if (attrs['hq-if'] && !truthy(pathGet(data, attrs['hq-if']))) {
        if (selfClose) continue
        const openEnd = m.index + m[0].length
        const extracted = extractInner(src, openEnd, tag)
        re.lastIndex = extracted.end
        continue
      }
      if (tag === 'dropdown' && attrs['virtual-triggering'] === 'true' && attrs['open-model']) {
        const extracted = extractInner(src, re.lastIndex, tag)
        const content = /<dropdown-menu\b[^>]*>([\s\S]*?)<\/dropdown-menu>/.exec(extracted.inner)
        if (content && truthy(pathGet(data, attrs['open-model']))) {
          stack[stack.length - 1].appendChild(renderDropdown(attrs, content[1]))
        }
        re.lastIndex = extracted.end
        continue
      }
      if (tag === 'dropdown-item') {
        const extracted = extractInner(src, re.lastIndex, tag)
        const button = document.createElement('button')
        button.type = 'button'
        button.textContent = interpolate(attrs.label || extracted.inner.trim(), data)
        button.dataset.command = interpolate(attrs.command || '', data)
        button.disabled = 'disabled' in attrs && (attrs.disabled === '' || truthy(attrExpr(attrs.disabled, data)))
        button.addEventListener('click', (event) => {
          callHandler(dropdownCommand, {
            currentTarget: event.currentTarget,
            detail: { command: button.dataset.command },
          })
        })
        stack[stack.length - 1].appendChild(button)
        re.lastIndex = extracted.end
        continue
      }

      // Property / ObjectBrowser virtual-table → HTML 表
      if (tag === 'virtual-table') {
        const el = document.createElement('div')
        el.className = `${attrs.class || ''} web-hqml-vtable`.trim()
        if (fillHeight) el.dataset.hqmlFillHeight = 'true'
        if (attrs.style) el.setAttribute('style', interpolate(attrs.style, data))
        el.style.overflow = el.style.overflow || 'auto'
        el.style.minHeight = el.style.minHeight || '0'
        const itemsPath = attrs.items || 'selectPropertyRows'
        const rows = pathGet(data, itemsPath) || []
        const arr = Array.isArray(rows) ? rows : []
        const rowH = Math.max(18, parseInt(String(attrs['row-height'] || '28'), 10) || 28)
        const headerVisible = String(attrs['header-visible'] ?? 'true').toLowerCase() !== 'false'
        const onSel = attrs['on-selection-change'] || ''
        const onCellClick = attrs['on-cell-click']
        const onCellEdit = attrs['on-cell-edit']
        const onCellRightClick = attrs['on-cell-rightclick']
        const onBodyRightClick = attrs['on-body-rightclick']
        const rowKey = attrs['row-key'] || 'id'
        const selectionMode = attrs['selection-mode'] || (onSel ? 'single' : 'none')
        const tableId = JSON.stringify([attrs.id || '', itemsPath, attrs['data-kind'] || '', onCellClick || ''])
        const state = tableStates.get(tableId) || { keys: new Set(), anchor: '', lastClick: null }
        tableStates.set(tableId, state)
        const entries = arr.map((row, index) => {
          const key = row?.[rowKey] == null ? '' : String(row[rowKey])
          return { row, index, key, id: key || `#row:${index}` }
        })
        const visibleKeys = entries.filter(({ row }) => row?.__selectable !== false).map(({ id }) => id)
        // 页面给出的选区优先；未声明选中的行由渲染器按行键维护。
        for (const { row, id } of entries) {
          if (row?.__selected === true) state.keys.add(id)
          else if (row?.__selected === false) state.keys.delete(id)
        }
        // ObjectBrowser：data-kind=component|footprint|… 供 onTreeTypeSelect 读 currentTarget.dataset
        if (attrs['data-kind']) el.dataset.kind = String(attrs['data-kind'])
        const openEnd = m.index + m[0].length
        const extracted = extractInner(src, openEnd, tag)
        const colRe = /<table-column\s+([^>]*)\/?>/gi
        const staticColumns = []
        let cm
        while ((cm = colRe.exec(extracted.inner || ''))) {
          const ca = parseAttrs(cm[1] || '')
          staticColumns.push({
            field: ca.field || '',
            title: interpolate(ca.title || ca.field || '', data),
            width: ca.width || '',
            align: ca.align || '',
            editable: truthy(attrExpr(ca.editable || '', data)),
            editorType: ca['editor-type'],
            editorOptions: ca['editor-options']?.split(',').map((option) => option.trim()),
          })
        }
        const columnsBinding = attrs['dynamic-columns']
        const dynamicColumns = pathGet(data, columnsBinding) ?? attrExpr(columnsBinding, data)
        const cols = Array.isArray(dynamicColumns) && dynamicColumns.length ? dynamicColumns : staticColumns
        const table = document.createElement('table')
        table.className = 'web-hqml-vtable-table'
        if (!headerVisible) el.classList.add('no-header')
        if (headerVisible) {
          const thead = document.createElement('thead')
          const hr = document.createElement('tr')
          hr.style.height = `${rowH}px`
          for (const c of cols) {
            const th = document.createElement('th')
            th.textContent = c.title
            if (c.width) th.style.width = `${c.width}px`
            th.style.height = `${rowH}px`
            th.style.lineHeight = `${rowH}px`
            hr.appendChild(th)
          }
          thead.appendChild(hr)
          table.appendChild(thead)
        }
        const tbody = document.createElement('tbody')
        entries.forEach(({ row, index, key, id }) => {
          const tr = document.createElement('tr')
          tr.style.height = `${rowH}px`
          if (key) tr.dataset.key = key
          const canSelect = selectionMode !== 'none' && row?.__selectable !== false
          const updateHighlight = () => {
            tr.classList.toggle('selected', state.keys.has(id))
            if (canSelect) tr.setAttribute('aria-selected', String(state.keys.has(id)))
          }
          updateHighlight()
          const cellDetails = new Map()
          if (canSelect || onCellClick) {
            if (canSelect) tr.style.cursor = 'pointer'
            tr.addEventListener('click', (event) => {
              const detail = cellDetails.get(event.target.closest('td'))
              if (canSelect) {
                selectTableRow(state, visibleKeys, id, selectionMode === 'multiple', event)
                for (const child of tbody.children) {
                  const selected = state.keys.has(child.dataset.selectionId)
                  child.classList.toggle('selected', selected)
                  if (child.hasAttribute('aria-selected')) child.setAttribute('aria-selected', String(selected))
                }
                if (onSel) {
                  const selected = entries.filter((entry) => state.keys.has(entry.id))
                  const keys = selected.map((entry) => entry.key).filter(Boolean)
                  callHandler(onSel, {
                    currentTarget: el,
                    detail: { key, row, index, selected: state.keys.has(id), keys, selectedKeys: keys,
                      rows: selected.map((entry) => entry.row) },
                  })
                }
              }
              if (onCellClick && detail) callHandler(onCellClick, {
                currentTarget: el,
                target: event.target,
                detail: { ...pointerDetail(event), ...detail },
              })
            })
          }
          tr.dataset.selectionId = id
          for (const [columnIndex, c] of cols.entries()) {
            const td = document.createElement('td')
            const value = row?.[c.field]
            td.textContent = String(value ?? '')
            td.style.height = `${rowH}px`
            td.style.lineHeight = `${rowH}px`
            if (c.align) td.style.textAlign = c.align
            if (c.width) td.style.width = `${c.width}px`
            const describeCell = () => ({ key, row, index, field: c.field, columnIndex, value })
            if (onCellClick) cellDetails.set(td, describeCell())
            bindContextMenu(td, onCellRightClick, callHandler, describeCell, el)
            const editableFields = row?.__editableFields
            let editor
            if (onCellEdit && truthy(c.editable) && !row?.readOnly &&
                (!Array.isArray(editableFields) || editableFields.includes(c.field))) {
              editor = bindCellEditor(td, value, c, (next) => {
                callHandler(onCellEdit, {
                  currentTarget: el,
                  detail: { ...describeCell(), value: next },
                })
              })
              if (key) {
                const cellId = JSON.stringify([tableId, key, c.field])
                td.dataset.hqmlCell = cellId
                tableCells.set(cellId, td)
              }
            }
            if (onCellClick && !editor) td.style.cursor = 'pointer'
            if (editor) {
              td.addEventListener('click', (event) => {
                const last = state.lastClick
                const cellId = td.dataset.hqmlCell
                const sameCell = cellId && last?.id === cellId &&
                  event.timeStamp - last.time < 450 &&
                  Math.abs(event.clientX - last.x) <= 4 && Math.abs(event.clientY - last.y) <= 4
                if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                  state.lastClick = sameCell ? null : { id: cellId, time: event.timeStamp, x: event.clientX, y: event.clientY }
                  if (event.detail > 1 || sameCell) {
                    state.lastClick = null
                    event.stopPropagation()
                    editor.start()
                    return
                  }
                } else state.lastClick = null
                td.focus({ preventScroll: true })
              })
            }
            tr.appendChild(td)
          }
          tbody.appendChild(tr)
        })
        table.appendChild(tbody)
        el.appendChild(table)
        bindContextMenu(el, onBodyRightClick, callHandler, (event) => (
          event.target.closest('td, th') ? null : {}
        ))
        stack[stack.length - 1].appendChild(el)
        re.lastIndex = extracted.end
        continue
      }

      // hq-for / virtual-list：展开列表项
      if ((tag === 'div' && attrs['hq-for']) || tag === 'virtual-list') {
        const listPath = attrs['hq-for'] || attrs.items || ''
        const itemName = attrs['hq-for-item'] || 'item'
        const list = pathGet(data, listPath) || []
        const arr = Array.isArray(list) ? list : []
        const openEnd = m.index + m[0].length
        let inner = ''
        let skipTo = openEnd
        if (!selfClose) {
          const extracted = extractInner(src, openEnd, tag)
          inner = extracted.inner
          skipTo = extracted.end
        }
        for (const item of arr) {
          const scope = { [itemName]: item }
          stack[stack.length - 1].appendChild(renderScoped(inner, scope))
        }
        re.lastIndex = skipTo
        continue
      }

      if (tag === 'tree-view') {
        const el = document.createElement('div')
        el.className = `${attrs.class || ''} web-hqml-tree-host`.trim()
        el.dataset.treeKey = String(attrs.data || 'layerTree')
        if (fillHeight) el.dataset.hqmlFillHeight = 'true'
        el.style.flex = '1'
        el.style.minHeight = '0'
        el.style.overflow = 'auto'
        renderTreeView(el, attrs, data, callHandler, assetBase, assetBlobMap, treeStates, root)
        stack[stack.length - 1].appendChild(el)
        continue
      }

      if (tag === 'qml-loader') {
        // RulesDialogDrag.qml 是原生标题栏拖动区，不能用层叠表覆盖弹窗。
        if (attrs.source !== 'qml/LayerStackGrid.qml') continue
        const el = document.createElement('div')
        el.className = (attrs.class || '') + ' web-hqml-qml-loader'
        if (fillHeight) el.dataset.hqmlFillHeight = 'true'
        el.style.flex = '1'
        el.style.minHeight = '0'
        el.style.overflow = 'hidden'
        const pageType = String(attrExpr(attrs['prop-string-page-type'] || 'physical', data) || 'physical')
        const colorScheme = String(attrExpr(attrs['prop-string-color-scheme'] || 'dark', data) || 'dark')
        const editEnabled = String(attrExpr(attrs['prop-string-edit-enabled'] || 'false', data) || 'false')
        const rows = attrExpr(attrs['prop-list-rows'] || '', data)
        const selectedNodeIds = attrExpr(attrs['prop-list-selected-node-ids'] || '', data)
        const readToken = () => String(attrExpr(attrs['prop-string-close-edit-token'] || '', data) || '')
        const finish = renderLayerStackGrid(
          el,
          {
            pageType,
            colorScheme,
            editEnabled,
            rows: Array.isArray(rows) ? rows : [],
            selectedNodeIds: Array.isArray(selectedNodeIds) ? selectedNodeIds : [],
            bindCellEditor,
          },
          callHandler,
          {
            onRowSelected: attrs['on-row-selected'] || '',
            onCellEdited: attrs['on-cell-edited'] || '',
          },
        )
        if (attrs['on-close-edit-finished']) {
          layerGrid = { readToken, token: readToken(), finish, onFinished: attrs['on-close-edit-finished'] }
        }
        stack[stack.length - 1].appendChild(el)
        continue
      }

      const htmlTag = TAG_MAP[tag] || 'div'
      const el = document.createElement(htmlTag)
      if (tag === 'fill-pattern-preview') paintFillPatternPreview(el, attrs, data)
      if (tag === 'form-item') el.classList.add('hq-form-item')
      if (tag === 'button-group') el.classList.add('hq-button-group')
      if (tag === 'switch') {
        el.type = 'checkbox'
        el.classList.add('hq-switch')
      }
      if (tag === 'tabs') {
        el.classList.add('web-hqml-tabs')
        el.style.display = 'flex'
        el.style.flexDirection = 'column'
        el.style.height = '100%'
        // header-visible=false：树控页签不画顶栏（Constraints 外层）。
        const hvRaw = String(attrs['header-visible'] ?? attrs.headerVisible ?? 'true').toLowerCase()
        const headerVisible = !(hvRaw === 'false' || hvRaw === '0' || hvRaw === 'off')
        // 记下尺寸属性，供 wireTabs 生成可点大的页签钮。
        const tabWidth = String(attrs['tab-width'] || attrs.tabWidth || '').trim()
        const tabHeight = String(attrs['tab-height'] || attrs.tabHeight || '').trim()
        const tabGap = String(attrs['tab-gap'] || attrs.tabGap || '').trim()
        if (tabWidth) el.dataset.tabWidth = tabWidth
        if (tabHeight) el.dataset.tabHeight = tabHeight
        if (tabGap) el.dataset.tabGap = tabGap
        tabsStack.push({
          el,
          onChange: attrs['on-change'] || '',
          model: attrs['hq-model'] || 'activeTab',
          headerVisible,
          tabWidth,
          tabHeight,
          tabGap,
        })
      }
      if (tag === 'tab-pane') {
        el.classList.add('web-hqml-tab-pane')
        el.dataset.name = interpolate(attrs.name || '', data)
        el.dataset.title = interpolate(attrs.title || '', data)
        el.style.flex = '1'
        el.style.minHeight = '0'
        el.style.overflow = 'auto'
      }
      // hq-if 在 style 属性之后再落实，避免 style="display:flex" 盖掉隐藏。
      const hqIfKey = attrs['hq-if'] || ''
      const hqIfHide = !!(hqIfKey && !truthy(pathGet(data, hqIfKey)))

      let hqModel = ''
      let onClick = ''
      let onRightClick = ''
      let onInput = ''
      let onChange = ''
      let bindChange = ''
      let styleVal = ''
      for (const [name, rawVal] of Object.entries(attrs)) {
        const val = rawVal
        if (name === 'class' || name === 'className') {
          el.className = (el.className ? el.className + ' ' : '') + interpolate(val, data)
        } else if (name === 'hq-model') {
          hqModel = val
        } else if (name === 'on-click' || name === 'bindtap') {
          onClick = val
        } else if (name === 'on-rightclick') {
          onRightClick = val
        } else if (name === 'bindinput') {
          onInput = val
        } else if (name === 'on-change') {
          onChange = val
        } else if (name === 'bindchange') {
          bindChange = val
        } else if (name === 'type' && htmlTag === 'input') {
          el.type = val
        } else if (name === 'value') {
          el.value = interpolate(val, data)
          el.dataset.value = interpolate(val, data)
        } else if (name === 'src') {
          const resolved = resolveAsset(interpolate(val, data), assetBase, assetBlobMap)
          el.setAttribute('src', resolved)
          // 破图时隐藏，避免裂图占位干扰层树。
          el.addEventListener('error', () => {
            el.style.visibility = 'hidden'
          })
        } else if (name === 'style') {
          styleVal = interpolate(val, data)
        } else if (name === 'hq-range' && tag === 'picker') {
          const range = pathGet(data, val) || []
          const arr = Array.isArray(range) ? range : []
          el.innerHTML = ''
          arr.forEach((item, idx) => {
            const opt = document.createElement('option')
            opt.value = String(idx)
            opt.textContent = String(item)
            el.appendChild(opt)
          })
        } else if (name === 'readonly' || name === 'disabled') {
          // disabled="false" 也不得置位；浏览器只要有属性即禁用。
          const dv = val === '' ? true : truthy(attrExpr(val, data))
          if (dv) el.setAttribute(name, 'true')
          else el.removeAttribute(name)
        } else if (name === 'checked' && tag === 'switch') {
          el.checked = truthy(pathGet(data, val) ?? attrExpr(val, data))
        } else if (name === 'selected') {
          // Property 过滤钮：selected=true 时加 class，避免布尔字符串干扰布局。
          const on = truthy(attrExpr(val, data))
          if (on) {
            el.classList.add('selected')
            el.setAttribute('selected', 'true')
          } else {
            el.classList.remove('selected')
            el.removeAttribute('selected')
          }
        } else if (name === 'label') {
          const lab = document.createElement('label')
          lab.textContent = interpolate(val, data)
          lab.className = 'hq-label'
          el.appendChild(lab)
        } else if (
          name.startsWith('label-') ||
          name.startsWith('tab-') ||
          name.startsWith('pane-') ||
          name.startsWith('fill-') ||
          name === 'mode' ||
          name === 'option-height'
        ) {
          /* layout attrs ignored in DOM subset */
        } else if (name !== 'name' && name !== 'title' && name !== 'hq-if') {
          el.setAttribute(name, interpolate(val, data))
        }
      }
      if (styleVal) el.setAttribute('style', (el.getAttribute('style') || '') + ';' + styleVal)
      // 显式填充属性由通用布局阶段消费，普通页面无需约定容器名称。
      if (fillHeight) el.dataset.hqmlFillHeight = 'true'
      // 内联 style 可能含 display:flex；hq-if 假值必须最后强制隐藏。
      if (hqIfHide) {
        el.classList.add('hqml-if-hidden')
        el.style.setProperty('display', 'none', 'important')
        el.hidden = true
      }

      // data-* 供 HQS ds(e) 读取
      for (const [name, val] of Object.entries(attrs)) {
        if (name.startsWith('data-')) {
          const camel = name
            .slice(5)
            .replace(/-([a-z])/g, (_, c) => c.toUpperCase())
          el.dataset[camel] = interpolate(val, data)
        }
      }

      const changeHandler = onChange || bindChange
      // 有 on-change 时由业务 setData（ObjectBrowser 需一并改 show*）；勿先单独 render。
      if (hqModel) {
        // 供 </select> 闭合时回写；option 尚未入 DOM 时提前赋 value 会失效。
        if (htmlTag === 'select') el.dataset.hqModel = hqModel
        bindModel(el, hqModel, el.type === 'checkbox' ? 'checkbox' : 'text', {
          // 约束页的顶层文本框输入时已写回模型。失焦时重绘会吞掉紧随其后的按钮点击。
          skipChangeListen: !!(changeHandler && tag !== 'tabs') ||
            (opts?.bundleId === 'constraints' && tag === 'input' && el.type === 'text' && !hqModel.includes('.')),
        })
      }
      if (onInput) {
        const key = hqModel || onInput
        if (!inputControls.has(key)) inputControls.set(key, [])
        inputControls.get(key).push(el)
        el.addEventListener('input', () => {
          if (hqModel) pathSet(data, hqModel, el.value)
          callHandler(onInput, { currentTarget: el, target: el, detail: { value: el.value } })
        })
      }
      bindContextMenu(el, onRightClick, callHandler, () => ({
        value: el.dataset.value ?? el.value,
      }))
      if (onClick) {
        el.addEventListener('click', (ev) => {
          ev.preventDefault()
          callHandler(onClick, {
            currentTarget: el,
            target: ev.target,
            detail: { value: el.dataset.value != null ? el.dataset.value : el.value },
            ...Object.fromEntries(Object.entries(el.dataset).map(([k, v]) => [k, v])),
          })
        })
      }
      if (changeHandler && tag !== 'tabs') {
        el.addEventListener('change', () => {
          let v = el.type === 'checkbox' ? el.checked : el.value
          if (el.classList.contains('hq-button-group')) return
          // 先写入模型键，再调业务（业务 setData 会带齐派生标志并 render）。
          if (hqModel) pathSet(data, hqModel, v)
          callHandler(changeHandler, { detail: { value: v }, currentTarget: el })
        })
        if (tag === 'button-group') {
          el.addEventListener('click', (ev) => {
            const btn = ev.target && ev.target.closest ? ev.target.closest('button') : null
            if (!btn) return
            const v = btn.dataset.value != null ? btn.dataset.value : btn.value
            if (hqModel) pathSet(data, hqModel, v)
            callHandler(changeHandler, { detail: { value: v } })
          })
        }
      }

      stack[stack.length - 1].appendChild(el)
      if (!selfClose) stack.push(el)
    }
    return frag
  }

  function render() {
    layerGrid = null
    const active = root.ownerDocument.activeElement
    const entry = Array.from(inputControls).find(([, controls]) => controls.includes(active))
    const activeIndex = entry ? entry[1].indexOf(active) : -1
    const selection = entry && typeof active.selectionStart === 'number'
      ? [active.selectionStart, active.selectionEnd, active.selectionDirection]
      : null
    inputControls.clear()
    const activeCellId = active?.dataset?.hqmlCell
    tableCells.clear()
    const previousDropdowns = dropdowns
    dropdowns = new Map()
    const currentDropdowns = dropdowns
    root.innerHTML = ''
    root.appendChild(renderNode(hqml))
    layoutFillHeight(root)
    // 刷新筛选结果会重建 DOM，将焦点和选区恢复到对应的输入框。
    const replacement = entry && inputControls.get(entry[0])?.[activeIndex]
    if (replacement) {
      replacement.focus({ preventScroll: true })
      if (selection && replacement === root.ownerDocument.activeElement) {
        replacement.setSelectionRange(...selection)
      }
    } else if (activeCellId) {
      tableCells.get(activeCellId)?.focus({ preventScroll: true })
    }
    for (const [model, { menu, attrs, visibleHandler }] of currentDropdowns) {
      if (typeof menu.showPopover !== 'function' || !menu.isConnected) continue
      menu.showPopover()
      const x = Number(interpolate(attrs['virtual-x'] || '0', data)) || 0
      const y = Number(interpolate(attrs['virtual-y'] || '0', data)) || 0
      menu.style.left = `${Math.max(0, Math.min(x, window.innerWidth - menu.offsetWidth))}px`
      menu.style.top = `${Math.max(0, Math.min(y, window.innerHeight - menu.offsetHeight))}px`
      if (!previousDropdowns.has(model)) {
        queueMicrotask(() => {
          if (dropdowns.has(model) && root.isConnected) {
            callHandler(visibleHandler, { currentTarget: dropdowns.get(model).menu, detail: { visible: true } })
          }
        })
      }
    }
    for (const [model, { menu, visibleHandler }] of previousDropdowns) {
      if (!currentDropdowns.has(model)) {
        queueMicrotask(() => {
          const replacement = Array.from(dropdowns.values()).some((record) => record.visibleHandler === visibleHandler)
          if (!dropdowns.has(model) && !replacement && root.isConnected) {
            callHandler(visibleHandler, { currentTarget: menu, detail: { visible: false } })
          }
        })
      }
    }
  }

  if (hqc) {
    window.hqc = hqc
  }
  if (page.runtime) {
    window.runtime = page.runtime
  }

  if (typeof page.onLoad === 'function') {
    page.onLoad.call(api)
  }
  render()
  return api
}

/**
 * 把 HQSS 选择器限制在 scopeSel 下，避免 :root / .toolbar / .body / .menu-item
 * 等页面级规则污染主壳 TAB、工具栏与 dock。
 * @param {string} cssText 原始 HQSS 文本。
 * @param {string} [scopeSel='.web-hqml-root'] 作用域选择器，须与挂载根 class 一致。
 * @returns {string} 已加作用域前缀的 CSS。
 */
function scopeHqss(cssText, scopeSel) {
  const scope = String(scopeSel || '.web-hqml-root').trim() || '.web-hqml-root'
  // 去掉块注释，降低花括号配对误判
  const css = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '')

  /**
   * 为逗号分隔的选择器列表加上作用域前缀。
   * @param {string} selectors
   * @returns {string}
   */
  function scopeSelectors(selectors) {
    // 函数伪类与属性值内的逗号不是选择器分隔符，例如 :is(.a, .b)。
    const parts = []
    let start = 0
    let depth = 0
    let quote = ''
    for (let i = 0; i < selectors.length; i++) {
      const c = selectors[i]
      if (c === '\\') { i++; continue }
      if (quote) { if (c === quote) quote = ''; continue }
      if (c === '"' || c === "'") { quote = c; continue }
      if (c === '(' || c === '[') depth++
      else if (c === ')' || c === ']') depth--
      else if (c === ',' && depth === 0) { parts.push(selectors.slice(start, i)); start = i + 1 }
    }
    parts.push(selectors.slice(start))
    return parts
      .map((raw) => {
        const sel = raw.trim().replace(/^(?:(?::root|html|body)\s+)+/, '')
        if (!sel) return ''
        // 页面变量落到挂载根，不再改写全局 :root / html / body
        if (sel.startsWith(scope + ' ') || sel === scope) return sel
        const root = /^(?::root|html|body|\.web-hqml-root)(?=$|[\s.#\[:>+~])/.exec(sel)
        if (root) return scope + sel.slice(root[0].length)
        return `${scope} ${sel}`
      })
      .filter(Boolean)
      .join(', ')
  }

  /**
   * 递归处理普通规则与 @media / @supports 等嵌套块。
   * @param {string} block
   * @returns {string}
   */
  function scopeBlock(block) {
    let out = ''
    let i = 0
    const s = String(block || '')
    while (i < s.length) {
      while (i < s.length && /\s/.test(s[i])) {
        out += s[i]
        i += 1
      }
      if (i >= s.length) break

      if (s[i] === '@') {
        const brace = s.indexOf('{', i)
        if (brace < 0) {
          out += s.slice(i)
          break
        }
        const header = s.slice(i, brace).trim()
        let depth = 0
        let j = brace
        for (; j < s.length; j += 1) {
          if (s[j] === '{') depth += 1
          else if (s[j] === '}') {
            depth -= 1
            if (depth === 0) {
              j += 1
              break
            }
          }
        }
        if (/^@(media|supports|layer)\b/i.test(header)) {
          const inner = s.slice(brace + 1, j - 1)
          out += `${header}{\n${scopeBlock(inner)}\n}`
        } else {
          // @keyframes / @font-face 等保持原样，避免破坏动画名
          out += s.slice(i, j)
        }
        i = j
        continue
      }

      const brace = s.indexOf('{', i)
      if (brace < 0) {
        out += s.slice(i)
        break
      }
      const selectors = s.slice(i, brace).trim()
      let depth = 0
      let j = brace
      for (; j < s.length; j += 1) {
        if (s[j] === '{') depth += 1
        else if (s[j] === '}') {
          depth -= 1
          if (depth === 0) {
            j += 1
            break
          }
        }
      }
      const decls = s.slice(brace, j)
      if (selectors) out += `${scopeSelectors(selectors)}${decls}`
      i = j
    }
    return out
  }

  return scopeBlock(css)
}

/**
 * 为挂载容器保留稳定的样式标识；重开同一面板复用，同一 bundle 的不同实例互相隔离。
 * @param {HTMLElement} mount 页面挂载容器，标识随该 DOM 容器存活。
 * @returns {string} 仅含字母、数字和连字符的实例标识，可安全插入 CSS 属性选择器。
 */
function panelScope(mount) {
  if (!mount.dataset.hqmlScope) {
    const words = crypto.getRandomValues(new Uint32Array(2))
    mount.dataset.hqmlScope = `panel-${words[0].toString(16)}-${words[1].toString(16)}`
  }
  return mount.dataset.hqmlScope
}

/**
 * 从插件包 URL 拉取 HQML + HQS 并挂载。
 * @param {string} base `/api/plugins/sample.leftpanel.demo/`
 * @param {string} bundleId `left_panel`
 * @param {HTMLElement} mount
 * @param {object} hqc
 * @param {object} [i18n]
 * @param {(url: string, required?: boolean) => Promise<string>} [loadText]
 * @param {{ hqa?: object, initialData?: object, loadBothLocales?: boolean, assetBlobMap?: Record<string, string> }} [extra]
 */
export async function openPluginPanel(base, bundleId, mount, hqc, i18n, loadText, extra) {
  const prefix = base.endsWith('/') ? base : base + '/'
  const scopeId = panelScope(mount)
  const locale = resolvePanelLocale()
  const hqmlUrl = `${prefix}pages/${bundleId}/${bundleId}.hqml`
  const hqsUrl = `${prefix}pages/${bundleId}/${bundleId}.hqs`
  const hqssUrl = `${prefix}pages/${bundleId}/${bundleId}.hqss`
  const i18nUrl = `${prefix}i18n/${locale}.yaml`
  const pageYamlUrl = `${prefix}pages/${bundleId}/${bundleId}.yaml`
  const otherLocale = locale === 'en-US' ? 'zh-CN' : 'en-US'
  const otherI18nUrl = `${prefix}i18n/${otherLocale}.yaml`
  const getText =
    typeof loadText === 'function'
      ? loadText
      : async (url, required) => {
          const r = await fetch(url)
          if (r.ok) return r.text()
          if (required) {
            throw new Error(
              `HQML ${r.status} ${url} (rebuild/redeploy hqpcb-web with /api/plugins)`,
            )
          }
          return ''
        }
  const loadBoth = !!(extra && extra.loadBothLocales)
  const [hqml, hqsText, hqss, i18nText, pageYamlText, otherI18nText] = await Promise.all([
    getText(hqmlUrl, true),
    getText(hqsUrl, false),
    getText(hqssUrl, false),
    getText(i18nUrl, false),
    getText(pageYamlUrl, false),
    loadBoth ? getText(otherI18nUrl, false) : Promise.resolve(''),
  ])

  let panelStyle
  {
    // 清掉历史无作用域全局 style，避免旧会话残留继续污染主壳
    const legacy = document.getElementById('web-hqml-style')
    if (legacy && legacy.parentNode) legacy.parentNode.removeChild(legacy)
    // 样式属于挂载实例；同名 bundle 可同时打开，且重开空样式页会清除旧规则。
    const styleId = `web-hqml-style-${scopeId}`
    let style = document.getElementById(styleId)
    if (!style) {
      style = document.createElement('style')
      style.id = styleId
      style.setAttribute('data-web-hqml-bundle', String(bundleId || ''))
    }
    // :where 不增加选择器优先级，保持 HQSS 与公共组件样式原有的覆盖关系。
    const resolvedHqss = resolveStyleAssets(hqss, prefix, extra && extra.assetBlobMap)
    style.textContent = scopeHqss(resolvedHqss, `.web-hqml-root:where([data-hqml-scope="${scopeId}"])`)
    panelStyle = style
  }

  const fromFile = i18nText ? parseFlatYaml(i18nText) : {}
  const fromPage = pageYamlText ? parsePageYamlLocale(pageYamlText, locale) : {}
  const strings = { ...fromPage, ...fromFile, ...(i18n || {}) }
  // 双 locale 表供 LeftPanel applyI18nToData / 主题切换时换文案
  const i18nTable = {
    [locale]: { ...fromPage, ...fromFile },
  }
  if (loadBoth && otherI18nText) {
    const otherPage = pageYamlText ? parsePageYamlLocale(pageYamlText, otherLocale) : {}
    i18nTable[otherLocale] = { ...otherPage, ...parseFlatYaml(otherI18nText) }
  }

  const dataBus = new Map()
  const runtime = {
    subscribeDataEvent(topic, cb) {
      if (!dataBus.has(topic)) dataBus.set(topic, [])
      dataBus.get(topic).push(cb)
    },
    publish(topic, payload) {
      const list = dataBus.get(topic) || []
      const json = typeof payload === 'string' ? payload : JSON.stringify(payload || {})
      for (const cb of list) {
        try {
          cb(topic, json)
        } catch (e) {
          console.warn('webHqml dataBus', e)
        }
      }
    },
  }

  let page = { data: { ...strings }, methods: {} }
  if (hqsText.trim()) {
    const factory = new Function(
      'Page',
      'runtime',
      'hqc',
      `${hqsText}\n;return typeof __page !== "undefined" ? __page : null;`,
    )
    let captured = null
    factory(
      (def) => {
        captured = def
      },
      runtime,
      hqc,
    )
    if (captured) {
      page = {
        data: { ...strings, ...(captured.data || {}) },
        methods: captured.methods || {},
        onLoad: captured.onLoad,
        runtime,
      }
    }
  } else {
    page.runtime = runtime
  }

  const runtimeDefaults = {
    measureType: 'two_points',
    fontSize: '1',
    autoClear: true,
    distanceText: '',
    xText: '',
    yText: '',
    manhattanText: '',
    // 勿默认 activeTab:'layer'——会污染 Property(select/snap) 导致全部 tab-pane hidden。
    layerSets: ['Default'],
    selectedLayerSetIndex: '0',
    layerTree: [],
    viewTree: [],
    allVisible: true,
    allSelectable: true,
    selectableLayerIds: [],
  }
  // pages/<id>.yaml 的 data: 段（如 Property.activeTab=select）须高于 runtimeDefaults。
  const pageYamlData = pageYamlText ? parsePageYamlData(pageYamlText) : {}
  // 文案优先级：runtime 缺省 < page.yaml data < HQS data < hostCtx < i18n 文件
  page.data = {
    ...runtimeDefaults,
    ...pageYamlData,
    ...(page.data || {}),
    ...((extra && extra.initialData) || {}),
    ...strings,
    i18n: { ...i18nTable, ...(((extra && extra.initialData) || {}).i18n || {}) },
  }
  // 主题图标：按当前宿主主题覆盖 yaml 里写死的 light 路径
  const hostTheme = String(
    (extra && extra.initialData && extra.initialData.host_theme) ||
      ((typeof window !== 'undefined' && window.__PCBVIEW__ && window.__PCBVIEW__.theme) ||
        'dark'),
  )
  const dark = !String(hostTheme).toLowerCase().startsWith('light')
  Object.assign(page.data, {
    host_theme: dark ? 'dark' : 'light',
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
    viewGrayIcon: dark ? 'icons/black/unchecked.png' : 'icons/light/unchecked.png',
  })
  page.hqa = (extra && extra.hqa) || null

  const markup = extra?.adaptMarkup ? extra.adaptMarkup(hqml) : hqml
  const api = mountHqml(markup, page, mount, hqc, {
    bundleId,
    styleElement: panelStyle,
    assetBase: prefix,
    hqa: page.hqa,
    assetBlobMap: (extra && extra.assetBlobMap) || null,
  })
  api.runtime = runtime
  api.locale = locale
  api.hqa = page.hqa
  return api
}
