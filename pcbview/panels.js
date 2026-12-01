/**
 * Offline PCBView panels — layer tree / object browser / property dock
 * Layout & behavior aligned with PCB_Cloud pcb-webview (PcbLayerPanel / PcbObjectBrowser / PcbPropertyDock).
 */
import { TOP_LAYER_TITLE, VIEW_TREE, defaultLayerVisible } from './webview/pcbViewConstants.js'
import {
  buildPropertyRows,
  propertySelectionCountText,
  propertyTypeLabel,
} from './webview/property.js'

const VIEW_TITLE_ZH = {
  all_objects: '全部对象',
  system_color: '系统颜色',
  system_text: '系统文字',
  track: '走线',
  pin: '焊盘',
  via: '过孔',
  area: '铺铜',
  mech: '机械焊盘',
  testpoint: '测试点',
  text: '文字',
  line: '线段',
  refdes: '位号',
  dimension: '尺寸',
  holesym: '孔符号',
  holechar: '孔字符',
  rats: '飞线',
  highlight: '高亮',
  highlight_net: '高亮网络',
  background: '背景',
  lock: '锁定',
  selected: '选中',
  preselected: '预选',
  pinnum: '管脚号',
  pinname: '管脚名',
  net_pin: '焊盘网络名',
  net_track: '走线网络名',
  net_via: '过孔网络名',
  net_cu: '铺铜网络名',
  drc: 'DRC 错误',
}

function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

function q(s, k) {
  return !k || String(s || '').toLowerCase().includes(String(k).toLowerCase())
}

function viewTitle(id, fallback, lang) {
  if (lang === 'zh' && VIEW_TITLE_ZH[id]) return VIEW_TITLE_ZH[id]
  return fallback || id
}

export function buildLayerGroups(layers, layerOn) {
  const map = {}
  for (const l of layers || []) {
    const top = Math.min(7, Math.max(0, Math.floor(Number(l.id) / 1000)))
    const key = String(top)
    if (!map[key]) map[key] = { id: key, title: TOP_LAYER_TITLE[top] || 'Other', children: [] }
    map[key].children.push(l)
  }
  return Object.keys(map)
    .sort((a, b) => Number(a) - Number(b))
    .map((k) => {
      const g = map[k]
      g.children.sort((a, b) => a.id - b.id)
      g.visible = g.children.some((l) => layerOn[l.id] !== false)
      return g
    })
}

/**
 * @param {object} host
 * @param {() => object|null} host.getScene
 * @param {object} host.layerOn
 * @param {object} host.layerSel
 * @param {object} host.sel
 * @param {() => Set} host.getSelectedKeys
 * @param {(keys: Set, hits?: object[]) => void} host.setSelection
 * @param {() => void} host.invalidate
 * @param {(x:number,y:number,r?:number) => void} [host.focusWorld]
 * @param {(net:string) => void} [host.highlightNet]
 */
export function createPanels(host) {
  // WebView 壳用 #pcb-props；旧壳用 #panel-props。插件模式不画 #panel-layers。
  const leftLayers = document.getElementById('panel-layers')
  const leftView = document.getElementById('panel-view')
  const leftBrowser = document.getElementById('panel-browser')
  const rightProps =
    document.getElementById('panel-props') || document.getElementById('pcb-props')
  const leftTabs = document.querySelectorAll('[data-left-tab]')
  const rightTabs = document.querySelectorAll('[data-right-tab]')
  if (!host.viewOn) host.viewOn = {}
  if (!host.viewColors) host.viewColors = {}

  const state = {
    leftTab: 'layers',
    rightTab: 'select',
    layerSet: 'Default',
    collapsed: {},
    viewCollapsed: {},
    currentLayerId: null,
    objectType: 'components',
    search: { compType: '', compName: '', fpType: '', fpName: '', netType: '', netName: '', padKind: '', padName: '' },
    selectedType: '<全部器件>',
    selectedFpType: '<全部封装>',
    selectedComp: '',
    selectedNet: '',
    selectedPad: '',
    expanded: {},
    ob: { dim: true, select: true, zoom: true, clear: false },
    selectionHits: [],
  }

  function scene() {
    return host.getScene?.() || null
  }
  function browser() {
    return scene()?.browser || {}
  }
  function lang() {
    return host.getLang?.() === 'en' ? 'en' : 'zh'
  }

  function applyI18n() {
    /* chrome labels owned by boot.applyChrome; panels re-render on lang change via refresh */
  }

  function setLeftTab(tab) {
    // 壳层仅「层 / 对象浏览器」；显示项在 LeftPanel HQML 内，不再有壳层 view Tab。
    const next = tab === 'view' ? 'layers' : tab
    state.leftTab = next
    leftTabs.forEach((b) => b.classList.toggle('active', b.getAttribute('data-left-tab') === next))
    if (leftLayers) leftLayers.style.display = next === 'layers' ? 'flex' : 'none'
    if (leftView) leftView.style.display = 'none'
    if (leftBrowser) leftBrowser.style.display = next === 'browser' ? 'flex' : 'none'
  }
  function setRightTab(tab) {
    // 选择/捕捉已迁入 Property HQML；壳层若仍残留 data-right-tab 则仅同步样式。
    state.rightTab = tab
    rightTabs.forEach((b) => b.classList.toggle('active', b.getAttribute('data-right-tab') === tab))
    if (!host.pluginProps) renderProps()
  }

  leftTabs.forEach((b) => b.addEventListener('click', () => setLeftTab(b.getAttribute('data-left-tab'))))
  rightTabs.forEach((b) => b.addEventListener('click', () => setRightTab(b.getAttribute('data-right-tab'))))

  function ensureViewDefaults() {
    for (const g of VIEW_TREE) {
      for (const n of g.children || []) {
        if (host.viewOn[n.id] === undefined) {
          host.viewOn[n.id] = ![
            'dimension', 'holesym', 'holechar', 'rats', 'lock', 'drc',
            'pinnum', 'pinname', 'net_pin', 'net_track', 'net_via', 'net_cu',
          ].includes(n.id)
        }
        if (g.id === 'system_color' && n.color && !host.viewColors[n.id]) {
          host.viewColors[n.id] = n.color
        }
      }
    }
  }

  function toggleView(id) {
    host.viewOn[id] = !(host.viewOn[id] !== false)
    host.invalidate()
    renderViewOptions()
  }

  function toggleViewGroup(g) {
    const next = !(g.children || []).some((n) => host.viewOn[n.id] !== false)
    for (const n of g.children || []) host.viewOn[n.id] = next
    host.invalidate()
    renderViewOptions()
  }

  function renderViewOptions() {
    if (!leftView) return
    ensureViewDefaults()
    leftView.setAttribute('data-pcbview-fallback', '')
    leftView.innerHTML = ''
    const tree = el('div', 'tree-table')
    const L = lang()

    const allOn = VIEW_TREE.every((g) => (g.children || []).every((n) => host.viewOn[n.id] !== false))
    const allRow = el('div', 'tree-row all-row')
    const eyeAll = el('button', 'eye' + (allOn ? '' : ' off'), '●')
    eyeAll.type = 'button'
    eyeAll.title = L === 'zh' ? '全部显示项' : 'All display items'
    eyeAll.addEventListener('click', () => {
      const next = !allOn
      for (const g of VIEW_TREE) for (const n of g.children || []) host.viewOn[n.id] = next
      host.invalidate()
      renderViewOptions()
    })
    allRow.appendChild(eyeAll)
    allRow.appendChild(el('span', 'all-label wide', L === 'zh' ? '全部显示项' : 'All Objects'))
    tree.appendChild(allRow)

    for (const g of VIEW_TREE) {
      const kids = g.children || []
      const gOn = kids.some((n) => host.viewOn[n.id] !== false)
      const wrap = el('div', 'tree-group')
      const grow = el('div', 'tree-row group-row')
      const twisty = el('span', 'twisty', state.viewCollapsed[g.id] ? '▸' : '▾')
      twisty.addEventListener('click', () => {
        state.viewCollapsed[g.id] = !state.viewCollapsed[g.id]
        renderViewOptions()
      })
      const eyeG = el('button', 'eye' + (gOn ? '' : ' off'), '●')
      eyeG.type = 'button'
      eyeG.addEventListener('click', (e) => {
        e.stopPropagation()
        toggleViewGroup(g)
      })
      grow.appendChild(twisty)
      grow.appendChild(eyeG)
      grow.appendChild(el('span', 'name', viewTitle(g.id, g.title, L)))
      wrap.appendChild(grow)

      if (!state.viewCollapsed[g.id]) {
        for (const n of kids) {
          const on = host.viewOn[n.id] !== false
          const row = el('div', 'tree-row child-row' + (on ? ' on' : ''))
          const eye = el('button', 'eye' + (on ? '' : ' off'), '●')
          eye.type = 'button'
          eye.addEventListener('click', () => toggleView(n.id))
          row.appendChild(eye)
          if (n.color != null || g.id === 'system_color' || g.id === 'system_text') {
            const sw = document.createElement('input')
            sw.type = 'color'
            sw.className = 'swatch'
            const col = host.viewColors[n.id] || n.color || '#c8c8c8'
            sw.value = /^#[0-9a-fA-F]{6}$/.test(col) ? col : '#c8c8c8'
            sw.title = n.id
            sw.addEventListener('input', () => {
              const v = sw.value
              if (n.color != null) n.color = v
              host.viewColors[n.id] = v
              host.invalidate()
            })
            row.appendChild(sw)
          }
          row.appendChild(el('span', 'name', viewTitle(n.id, n.title, L)))
          wrap.appendChild(row)
        }
      }
      tree.appendChild(wrap)
    }
    leftView.appendChild(tree)
  }

  function applyLayerSet(set) {
    state.layerSet = set
    const sc = scene()
    if (!sc?.layers) return
    for (const l of sc.layers) {
      const g = String(l.group || '').toLowerCase()
      // Default/方案：禁布与未贴装 Component/Assembly 轮廓默认关。
      const baseOn = defaultLayerVisible(l)
      if (set === 'Assembly') {
        host.layerOn[l.id] = baseOn && (g === 'silkscreen' || g === 'component' || g === 'board')
      } else if (set === 'Review') {
        host.layerOn[l.id] = baseOn && (g === 'conductor' || g === 'board')
      } else {
        // Default：导体/丝印/板框开；Component Area / Assembly / Keepout 关。
        host.layerOn[l.id] = baseOn
      }
    }
    host.invalidate()
    renderLayers()
  }

  function renderLayers() {
    // WebView 已挂 LeftPanel HQML 时勿覆盖 #panel-layers。
    if (host.pluginLayers) return
    if (!leftLayers) return
    leftLayers.setAttribute('data-pcbview-fallback', '')
    leftLayers.innerHTML = ''
    const sc = scene()
    const layers = sc?.layers || []
    const groups = buildLayerGroups(layers, host.layerOn)

    const toolbar = el('div', 'scheme-toolbar')
    // 对齐桌面 LeftPanel / pcbEdit：显示方案（勿写「层集」）。
    toolbar.appendChild(el('span', 'scheme-label', lang() === 'zh' ? '显示方案' : 'Display scheme'))
    const sel = document.createElement('select')
    ;['Default', 'Assembly', 'Review'].forEach((v) => {
      const o = document.createElement('option')
      o.value = v
      o.textContent = v
      if (v === state.layerSet) o.selected = true
      sel.appendChild(o)
    })
    sel.addEventListener('change', () => applyLayerSet(sel.value))
    toolbar.appendChild(sel)
    leftLayers.appendChild(toolbar)

    const tree = el('div', 'tree-table')
    const allVis = layers.every((l) => host.layerOn[l.id] !== false)
    const allSel = layers.every((l) => host.layerSel[l.id] !== false)

    const allRow = el('div', 'tree-row all-row')
    const eyeAll = el('button', 'eye' + (allVis ? '' : ' off'), '●')
    eyeAll.type = 'button'
    eyeAll.title = '全部可见'
    eyeAll.addEventListener('click', () => {
      const next = !allVis
      for (const l of layers) host.layerOn[l.id] = next
      host.invalidate()
      renderLayers()
    })
    allRow.appendChild(eyeAll)
    allRow.appendChild(el('span', 'all-label', '全部'))
    const fills = el('span', 'fill-actions')
    ;[
      ['outline', '□'],
      ['solid', '■'],
    ].forEach(([mode, glyph]) => {
      const b = el('button', 'fill-btn', glyph)
      b.type = 'button'
      b.title = mode
      b.addEventListener('click', () => {
        /* display mode reserved — visibility already covered */
      })
      fills.appendChild(b)
    })
    allRow.appendChild(fills)
    allRow.appendChild(el('span', 'selectable-label', '可选'))
    const cbAll = document.createElement('input')
    cbAll.type = 'checkbox'
    cbAll.checked = allSel
    cbAll.addEventListener('change', () => {
      for (const l of layers) host.layerSel[l.id] = cbAll.checked
      renderLayers()
    })
    allRow.appendChild(cbAll)
    tree.appendChild(allRow)

    for (const g of groups) {
      const wrap = el('div', 'tree-group')
      const grow = el('div', 'tree-row group-row')
      const twisty = el('span', 'twisty', state.collapsed[g.id] ? '▸' : '▾')
      twisty.addEventListener('click', () => {
        state.collapsed[g.id] = !state.collapsed[g.id]
        renderLayers()
      })
      const eyeG = el('button', 'eye' + (g.visible ? '' : ' off'), '●')
      eyeG.type = 'button'
      eyeG.addEventListener('click', (e) => {
        e.stopPropagation()
        const next = !g.visible
        for (const l of g.children) host.layerOn[l.id] = next
        host.invalidate()
        renderLayers()
      })
      grow.appendChild(twisty)
      grow.appendChild(eyeG)
      grow.appendChild(el('span', 'name', g.title))
      const gSel = g.children.every((l) => host.layerSel[l.id] !== false)
      const cbG = document.createElement('input')
      cbG.type = 'checkbox'
      cbG.checked = gSel
      cbG.addEventListener('change', (e) => {
        e.stopPropagation()
        for (const l of g.children) host.layerSel[l.id] = cbG.checked
        renderLayers()
      })
      grow.appendChild(cbG)
      wrap.appendChild(grow)

      if (!state.collapsed[g.id]) {
        for (const l of g.children) {
          const row = el(
            'div',
            'tree-row child-row' +
              (host.layerOn[l.id] !== false ? ' on' : '') +
              (state.currentLayerId === l.id ? ' current' : '')
          )
          const eye = el('button', 'eye' + (host.layerOn[l.id] !== false ? '' : ' off'), '●')
          eye.type = 'button'
          eye.addEventListener('click', (e) => {
            e.stopPropagation()
            host.layerOn[l.id] = !(host.layerOn[l.id] !== false)
            host.invalidate()
            renderLayers()
          })
          const sw = document.createElement('input')
          sw.type = 'color'
          sw.className = 'swatch'
          const curCol = (host.layerColor && host.layerColor[l.id]) || l.color || '#888888'
          sw.value = /^#[0-9a-fA-F]{6}$/.test(curCol) ? curCol : '#888888'
          sw.title = (lang() === 'zh' ? '层颜色: ' : 'Layer color: ') + (l.name || l.id)
          sw.addEventListener('click', (e) => e.stopPropagation())
          sw.addEventListener('input', (e) => {
            e.stopPropagation()
            const v = sw.value
            if (!host.layerColor) host.layerColor = {}
            host.layerColor[l.id] = v
            l.color = v
            host.invalidate()
          })
          const name = el('span', 'name', l.name)
          const cb = document.createElement('input')
          cb.type = 'checkbox'
          cb.checked = host.layerSel[l.id] !== false
          cb.addEventListener('change', (e) => {
            e.stopPropagation()
            host.layerSel[l.id] = cb.checked
          })
          row.appendChild(eye)
          row.appendChild(sw)
          row.appendChild(name)
          row.appendChild(cb)
          row.addEventListener('click', () => {
            state.currentLayerId = l.id
            renderLayers()
          })
          row.addEventListener('contextmenu', (e) => {
            e.preventDefault()
            for (const x of layers) host.layerOn[x.id] = x.id === l.id
            host.invalidate()
            renderLayers()
          })
          wrap.appendChild(row)
        }
      }
      tree.appendChild(wrap)
    }
    leftLayers.appendChild(tree)
  }

  function focusComp(c) {
    if (!c) return
    state.selectedComp = c.refdes
    if (state.ob.select) {
      const keys = new Set([`comp:${c.refdes}`])
      host.setSelection(keys, [{ kind: '器件', key: `comp:${c.refdes}`, label: c.refdes, x: c.x, y: c.y, net: '', layerId: c.layer_id }])
    }
    if (state.ob.zoom && host.focusWorld && c.x != null) host.focusWorld(c.x, c.y, 8)
    renderBrowser()
    renderProps()
  }

  function focusNet(n) {
    if (!n) return
    state.selectedNet = n.name
    host.highlightNet?.(n.name)
    if (state.ob.select) {
      const sc = scene()
      const keys = new Set()
      const hits = []
      ;(sc?.traces || []).forEach((t, i) => {
        if (t.net === n.name) {
          keys.add(`trace:${i}`)
          if (hits.length < 64) {
            hits.push({
              kind: '走线',
              key: `trace:${i}`,
              label: t.net || 'track',
              x: (t.x1 + t.x2) / 2,
              y: (t.y1 + t.y2) / 2,
              net: t.net,
              layerId: t.layer_id,
            })
          }
        }
      })
      ;(sc?.vias || []).forEach((v, i) => {
        if (v.net === n.name) keys.add(`via:${i}`)
      })
      host.setSelection(keys, hits)
      if (state.ob.zoom && hits[0] && host.focusWorld) host.focusWorld(hits[0].x, hits[0].y, 12)
    }
    renderBrowser()
    renderProps()
  }

  function renderBrowser() {
    if (!leftBrowser) return
    // 真插件 ObjectBrowser 已挂 HQML 时勿用 panels.js 覆盖。
    if (host.pluginBrowser && leftBrowser.querySelector('.web-hqml-root')) return
    leftBrowser.setAttribute('data-pcbview-fallback', '')
    leftBrowser.innerHTML = ''
    const br = browser()

    const typeRow = el('div', 'ob-type-row')
    typeRow.appendChild(el('span', 'ob-type-label', '对象类型'))
    const typeSel = document.createElement('select')
    typeSel.className = 'ob-type-select'
    ;[
      ['components', '器件'],
      ['footprints', '封装'],
      ['nets', '网络'],
      ['padstacks', '焊盘栈'],
      ['groups', '组'],
    ].forEach(([v, lab]) => {
      const o = document.createElement('option')
      o.value = v
      o.textContent = lab
      if (v === state.objectType) o.selected = true
      typeSel.appendChild(o)
    })
    typeSel.addEventListener('change', () => {
      state.objectType = typeSel.value
      renderBrowser()
    })
    typeRow.appendChild(typeSel)
    leftBrowser.appendChild(typeRow)

    const opts = el('div', 'ob-options')
    ;[
      ['dim', '变暗'],
      ['select', '选择'],
      ['zoom', '缩放'],
      ['clear', '清除选择'],
    ].forEach(([k, lab], i) => {
      if (i % 2 === 0) opts.appendChild(el('div', 'ob-option-row'))
      const row = opts.lastChild
      const label = el('label', 'ob-option')
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = !!state.ob[k]
      cb.addEventListener('change', () => {
        state.ob[k] = cb.checked
        if (k === 'clear' && cb.checked) {
          host.setSelection(new Set(), [])
          state.ob.clear = false
          cb.checked = false
          renderProps()
        }
        host.invalidate()
      })
      label.appendChild(cb)
      label.appendChild(document.createTextNode(' ' + lab))
      row.appendChild(label)
    })
    leftBrowser.appendChild(opts)

    const view = el('div', 'ob-view')
    if (state.objectType === 'components') {
      const comps = br.components || []
      const types = [{ name: '<全部器件>', count: comps.length }, ...(br.component_types || [])].filter((r) =>
        q(r.name, state.search.compType)
      )
      const filtered = comps.filter((c) => {
        if (!q(c.refdes, state.search.compName)) return false
        if (state.selectedType && state.selectedType !== '<全部器件>') {
          const pkg = c.package || ''
          return pkg === state.selectedType || (c.type && c.type === state.selectedType)
        }
        return true
      })
      appendTypeTable(view, types, state.selectedType, state.search.compType, 'compType', (name) => {
        state.selectedType = name
        renderBrowser()
      }, '器件类型')
      appendCompTree(view, filtered, '器件')
    } else if (state.objectType === 'footprints') {
      const fps = br.footprints || br.components || []
      const types = [{ name: '<全部封装>', count: fps.length }, ...(br.footprint_types || [])].filter((r) =>
        q(r.name, state.search.fpType)
      )
      const filtered = fps.filter((c) => {
        if (!q(`${c.refdes} ${c.package}`, state.search.fpName)) return false
        if (state.selectedFpType && state.selectedFpType !== '<全部封装>') return c.package === state.selectedFpType
        return true
      })
      appendTypeTable(view, types, state.selectedFpType, state.search.fpType, 'fpType', (name) => {
        state.selectedFpType = name
        renderBrowser()
      }, '封装类型')
      const tree = el('div', 'ob-tree')
      const head = el('div', 'ob-section-header')
      head.appendChild(el('p', 'ob-section-title', `(${filtered.length}) 封装`))
      view.appendChild(head)
      for (const c of filtered) {
        const row = el('div', 'ob-parent' + (state.selectedComp === c.refdes ? ' sel' : ''))
        row.appendChild(el('span', 'ob-label', `${c.refdes} · ${c.package || ''}`))
        row.addEventListener('click', () => focusComp(c))
        tree.appendChild(row)
      }
      view.appendChild(tree)
    } else if (state.objectType === 'nets') {
      const nets = (br.nets || []).filter((n) => q(n.name, state.search.netName))
      const head = el('div', 'ob-section-header')
      head.appendChild(el('p', 'ob-section-title', `(${nets.length}) 网络`))
      const searchBox = el('div', 'ob-search-box')
      const inp = document.createElement('input')
      inp.value = state.search.netName
      inp.addEventListener('input', () => {
        state.search.netName = inp.value
        renderBrowser()
      })
      searchBox.appendChild(inp)
      head.appendChild(searchBox)
      view.appendChild(head)
      const tree = el('div', 'ob-tree')
      for (const n of nets) {
        const row = el('div', 'ob-parent' + (state.selectedNet === n.name ? ' sel' : ''))
        row.appendChild(el('span', 'ob-label', n.name))
        row.appendChild(el('span', 'ob-count', String(n.count ?? '')))
        row.addEventListener('click', () => focusNet(n))
        tree.appendChild(row)
      }
      view.appendChild(tree)
    } else if (state.objectType === 'padstacks') {
      const pads = br.padstacks || []
      const head = el('div', 'ob-section-header')
      head.appendChild(el('p', 'ob-section-title', `(${pads.length}) 焊盘栈`))
      view.appendChild(head)
      const tree = el('div', 'ob-tree')
      for (const p of pads) {
        const row = el('div', 'ob-parent' + (state.selectedPad === p.name ? ' sel' : ''))
        row.appendChild(el('span', 'ob-label', p.name))
        row.addEventListener('click', () => {
          state.selectedPad = p.name
          renderBrowser()
        })
        tree.appendChild(row)
      }
      if (!pads.length) tree.appendChild(el('p', 'ob-empty', '当前工程没有焊盘栈数据'))
      view.appendChild(tree)
    } else {
      view.appendChild(el('p', 'ob-empty', '当前工程没有组数据'))
    }
    leftBrowser.appendChild(view)

    function appendTypeTable(parent, types, selected, searchVal, searchKey, onPick, title) {
      const head = el('div', 'ob-section-header')
      head.appendChild(el('p', 'ob-section-title', `(${types.length}) ${title}`))
      const searchBox = el('div', 'ob-search-box')
      const inp = document.createElement('input')
      inp.value = searchVal || ''
      inp.addEventListener('input', () => {
        state.search[searchKey] = inp.value
        renderBrowser()
      })
      searchBox.appendChild(inp)
      head.appendChild(searchBox)
      parent.appendChild(head)
      const table = el('div', 'ob-table')
      for (const row of types) {
        const tr = el('div', 'ob-tr' + (selected === row.name ? ' sel' : ''))
        tr.appendChild(el('span', 'ob-label', row.name))
        tr.appendChild(el('span', 'ob-count', String(row.count ?? '')))
        tr.addEventListener('click', () => onPick(row.name))
        table.appendChild(tr)
      }
      parent.appendChild(table)
    }

    function appendCompTree(parent, list, title) {
      const head = el('div', 'ob-section-header')
      head.appendChild(el('p', 'ob-section-title', `(${list.length}) ${title}`))
      const searchBox = el('div', 'ob-search-box')
      const inp = document.createElement('input')
      inp.value = state.search.compName
      inp.addEventListener('input', () => {
        state.search.compName = inp.value
        renderBrowser()
      })
      searchBox.appendChild(inp)
      head.appendChild(searchBox)
      parent.appendChild(head)
      const tree = el('div', 'ob-tree')
      for (const c of list) {
        const node = el('div', 'ob-node')
        const row = el('div', 'ob-parent' + (state.selectedComp === c.refdes ? ' sel' : ''))
        const tw = el('button', 'ob-twisty' + (state.expanded[c.refdes] ? ' open' : ''))
        tw.type = 'button'
        tw.addEventListener('click', (e) => {
          e.stopPropagation()
          state.expanded[c.refdes] = !state.expanded[c.refdes]
          renderBrowser()
        })
        row.appendChild(tw)
        row.appendChild(el('span', 'ob-label', c.refdes))
        row.addEventListener('click', () => focusComp(c))
        node.appendChild(row)
        if (state.expanded[c.refdes]) {
          for (const p of c.pins || []) {
            const child = el('div', 'ob-child', `${p.number || ''} ${p.name || ''} ${p.net || ''}`.trim())
            child.addEventListener('click', (e) => {
              e.stopPropagation()
              focusComp(c)
              if (host.focusWorld && p.x != null) host.focusWorld(p.x, p.y, 4)
            })
            node.appendChild(child)
          }
        }
        tree.appendChild(node)
      }
      parent.appendChild(tree)
    }
  }

  function renderProps() {
    if (!rightProps) return
    // 插件 Property HQML 已挂载时禁止 HTML 回退覆写（避免 boot 竞态把面板打乱）。
    if (host.pluginProps || rightProps.querySelector('.web-hqml-root')) return
    rightProps.setAttribute('data-pcbview-fallback', '')
    rightProps.innerHTML = ''
    if (state.rightTab !== 'select') {
      rightProps.appendChild(el('p', 'ob-empty', '捕捉选项（只读预览未启用）'))
      return
    }
    const page = el('div', 'prop-page')
    const box = el('div', 'select-box')
    const rowAll = el('div', 'select-row')
    const keys = Object.keys(host.sel)
    const allOn = ['track', 'via', 'pad', 'component', 'area', 'text', 'line'].every((k) => host.sel[k])
    const allOff = keys.every((k) => !host.sel[k])
    ;[
      ['全开', () => {
        ;['track', 'via', 'pad', 'pin', 'component', 'area', 'text', 'line', 'mechanical'].forEach((k) => {
          host.sel[k] = true
        })
        renderProps()
      }, allOn],
      ['全关', () => {
        keys.forEach((k) => {
          host.sel[k] = false
        })
        renderProps()
      }, allOff],
    ].forEach(([lab, fn, on]) => {
      const b = el('button', 'chip' + (on ? ' on' : ''), lab)
      b.type = 'button'
      b.addEventListener('click', fn)
      rowAll.appendChild(b)
    })
    box.appendChild(rowAll)

    const groups = [
      [['track', '走线'], ['line', '线']],
      [['via', '过孔'], ['mechanical', '机械孔'], ['pad', '焊盘']],
      [['area', '面'], ['component', '器件'], ['pin', '引脚']],
      [['text', '文字']],
    ]
    for (const g of groups) {
      const row = el('div', 'select-row')
      for (const [k, lab] of g) {
        const b = el('button', 'chip' + (host.sel[k] ? ' on' : ''), lab)
        b.type = 'button'
        b.addEventListener('click', () => {
          host.sel[k] = !host.sel[k]
          renderProps()
        })
        row.appendChild(b)
      }
      box.appendChild(row)
    }
    page.appendChild(box)

    const hits = state.selectionHits || []
    const summary = el('div', 'select-summary')
    summary.appendChild(el('p', null, propertySelectionCountText(hits.length, lang())))
    summary.appendChild(el('p', null, propertyTypeLabel(hits, host.sel, scene(), lang()) || (lang() === 'zh' ? '无' : 'None')))
    page.appendChild(summary)

    const table = document.createElement('table')
    table.className = 'props'
    const L = lang()
    const thead = document.createElement('thead')
    thead.innerHTML = L === 'zh' ? '<tr><th>属性</th><th>值</th></tr>' : '<tr><th>Property</th><th>Value</th></tr>'
    table.appendChild(thead)
    const tbody = document.createElement('tbody')
    const rows = buildPropertyRows(scene(), hits, {}, host.sel, L)
    if (!rows.length) {
      const tr = document.createElement('tr')
      tr.innerHTML =
        L === 'zh'
          ? '<td colspan="2" class="mono">点击图元或对象浏览器查看属性</td>'
          : '<td colspan="2" class="mono">Pick an object to inspect</td>'
      tbody.appendChild(tr)
    } else {
      // 长度/坐标类属性：随界面单位换算（含中文键与 "x,y" 坐标对）
      const lenKeys = new Set([
        'x', 'y', 'X', 'Y', 'm_x', 'm_y',
        'width', 'height', 'Width', 'Height',
        'diameter', 'Diameter', 'radius', 'Radius', 'length', 'Length',
        'Line Width', 'Line Length', 'Font Size', 'font',
        'Coordinate', 'Coordinate X', 'Coordinate Y',
        'LineStart', 'LineEnd',
        '线宽', '线长', '宽度', '高度', '半径', '长度', '字号',
        '坐标', '坐标 X', '坐标 Y', '起点', '终点',
      ])
      const formatPropLen = (k, raw) => {
        if (!host.fmtLen || !lenKeys.has(String(k))) return raw
        const s = String(raw ?? '').trim()
        if (/^-?\d+(\.\d+)?$/.test(s)) return host.fmtLen(Number(s))
        const m = s.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/)
        if (m) return `${host.fmtLen(Number(m[1]))}, ${host.fmtLen(Number(m[2]))}`
        return raw
      }
      for (const r of rows) {
        const tr = document.createElement('tr')
        const td0 = document.createElement('td')
        td0.textContent = r.k
        const td1 = document.createElement('td')
        td1.className = 'mono'
        td1.textContent = formatPropLen(r.k, r.v)
        tr.appendChild(td0)
        tr.appendChild(td1)
        tbody.appendChild(tr)
      }
    }
    table.appendChild(tbody)
    page.appendChild(table)
    rightProps.appendChild(page)
  }

  function onSelectionChanged(hits) {
    state.selectionHits = hits || []
    if (hits?.[0]?.refdes) state.selectedComp = hits[0].refdes
    if (hits?.[0]?.net) state.selectedNet = hits[0].net
    // Property 插件占右侧时勿覆盖 #pcb-props。
    if (!host.pluginProps) renderProps()
  }

  function refresh() {
    const sc = scene()
    if (sc?.layers) {
      for (const l of sc.layers) {
        if (host.layerOn[l.id] === undefined) {
          // 首屏 Default：禁布 / Component Area / Assembly 默认关，避免原点杂框。
          host.layerOn[l.id] = defaultLayerVisible(l)
        }
        if (host.layerSel[l.id] === undefined) host.layerSel[l.id] = true
      }
    }
    ensureViewDefaults()
    renderLayers()
    // 插件层显示自带 View 页时跳过内置显示项树，避免双份。
    if (!host.pluginLayers) renderViewOptions()
    renderBrowser()
    if (!host.pluginProps) renderProps()
    setLeftTab(state.leftTab)
    setRightTab(state.rightTab)
  }

  return {
    refresh,
    onSelectionChanged,
    renderLayers,
    renderViewOptions,
    renderBrowser,
    renderProps,
    applyI18n,
    state,
  }
}
