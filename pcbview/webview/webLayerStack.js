/**
 * WebView LayerStack 桥：把 scene.layer_stack 转成插件 formal snap；
 * 并提供 qml-loader 用的 HTML 表格（对齐 LayerStackGrid 列）。
 */

/** Physical 页列定义（与 LayerStackGrid.qml physicalColumns 对齐）。 */
const PHYSICAL_COLS = [
  { title: 'Layer Name', key: 'name', width: 180 },
  { title: 'System ID', key: 'systemId', width: 132 },
  { title: 'Type', key: 'type', width: 132 },
  { title: 'Unused pin suppression', key: 'unusedPinSuppression', width: 174 },
  { title: 'Unused via suppression', key: 'unusedViaSuppression', width: 174 },
  { title: 'Function', key: 'function', width: 130 },
  { title: 'FPC layer', key: 'fpcLayer', width: 116 },
  { title: 'Thickness', key: 'thickness', width: 118 },
  { title: 'Material', key: 'material', width: 150 },
  { title: 'Conductivity', key: 'conductivity', width: 132 },
  { title: 'Dielectric Constant', key: 'dielectricConstant', width: 164 },
  { title: 'Loss Tangent', key: 'lossTangent', width: 124 },
]

/** System 页仅名称与 System ID。 */
const SYSTEM_COLS = [
  { title: 'Layer Name', key: 'name', width: 180 },
  { title: 'System ID', key: 'systemId', width: 132 },
]
const EDITABLE_FIELDS = new Set(['name', 'thickness', 'conductivity', 'dielectricConstant', 'lossTangent'])
const SUPPRESSION_FIELDS = new Set(['unusedPinSuppression', 'unusedViaSuppression'])

/**
 * 单行 scene → 插件 physicalNodes/systemNodes 字段。
 * @param {object} r
 */
function mapStackRow(r) {
  if (!r || typeof r !== 'object') return null
  const nodeId = String(r.node_id || r.nodeId || r.id || '')
  if (!nodeId) return null
  const pin = r.unused_pin_suppression ?? r.unusedPinSuppression
  const via = r.unused_via_suppression ?? r.unusedViaSuppression
  return {
    id: nodeId,
    nodeId,
    name: String(r.name || ''),
    systemId: String(r.system_id || r.systemId || ''),
    type: String(r.type || ''),
    function: String(r.function || ''),
    fpcLayer: String(r.fpc_layer || r.fpcLayer || 'No'),
    thickness: String(r.thickness || ''),
    material: String(r.material || ''),
    conductivity: String(r.conductivity || '—'),
    dielectricConstant: String(r.dielectric_constant || r.dielectricConstant || '—'),
    lossTangent: String(r.loss_tangent || r.lossTangent || '—'),
    unusedPinSuppression:
      pin === true || pin === 'Enabled' || pin === 1 || pin === '1' ? 'Enabled' : 'Disabled',
    unusedViaSuppression:
      via === true || via === 'Enabled' || via === 1 || via === '1' ? 'Enabled' : 'Disabled',
    editable: false,
  }
}

/**
 * scene 模板 → 插件 template（含 physicalNodes / systemNodes）。
 * @param {object} t
 * @param {string} fallbackId
 */
function mapTemplate(t, fallbackId) {
  const src = t && typeof t === 'object' ? t : {}
  const id = String(src.id != null ? src.id : src.key || fallbackId || 'current')
  const physical = (src.physical || src.physicalNodes || [])
    .map(mapStackRow)
    .filter(Boolean)
  const system = (src.system || src.systemNodes || []).map(mapStackRow).filter(Boolean)
  let copper = 0
  let dielectric = 0
  for (const row of physical) {
    const ty = String(row.type || '').toLowerCase()
    if (ty.indexOf('dielectric') >= 0) dielectric += 1
    else if (ty) copper += 1
  }
  return {
    id,
    title: String(src.title || (id === 'current' ? '当前工程' : id)),
    boardThickness: String(src.board_thickness || src.boardThickness || '—'),
    thicknessWithoutMasks: String(
      src.thickness_without_masks || src.thicknessWithoutMasks || src.board_thickness || src.boardThickness || '—',
    ),
    signalLayers: Number(src.signal_layers ?? src.signalLayers ?? 0) || 0,
    planeLayers: Number(src.plane_layers ?? src.planeLayers ?? 0) || 0,
    fpcEnabled: !!(src.fpc_enabled ?? src.fpcEnabled),
    physicalNodes: physical,
    systemNodes: system,
    totals: {
      physical: physical.length,
      system: system.length,
      copper,
      dielectric,
    },
  }
}

/**
 * 从 PCBView scene.layer_stack 生成 createSessionApi.ingestFormal 可吃的 formal snap。
 * @param {object|null} scene
 * @returns {object}
 */
/**
 * 无 layer_stack 分片时，用 scene.layers 拼最小 physical 行，避免模态空表。
 * @param {object|null} scene
 * @returns {object[]}
 */
function fallbackPhysicalFromLayers(scene) {
  const layers = (scene && scene.layers) || []
  const out = []
  for (let i = 0; i < layers.length; i += 1) {
    const L = layers[i]
    if (!L) continue
    const id = String(L.id != null ? L.id : i)
    out.push({
      id,
      nodeId: id,
      name: String(L.name || L.title || id),
      systemId: String(L.system_id || L.systemId || id),
      type: String(L.type || L.group || 'Conductor'),
      function: '',
      fpcLayer: 'No',
      thickness: '',
      material: '',
      conductivity: '—',
      dielectricConstant: '—',
      lossTangent: '—',
      unusedPinSuppression: 'Disabled',
      unusedViaSuppression: 'Disabled',
      editable: false,
    })
  }
  return out
}

export function sceneToLayerStackSnap(scene) {
  const ls = scene && scene.layer_stack
  const current = mapTemplate(ls && ls.current, 'current')
  const templates = Array.isArray(ls && ls.templates)
    ? ls.templates.map((t, i) => mapTemplate(t, `template-${i}`))
    : []
  // 无提取数据时仍给空模板，让插件页打开并提示空表，而不是直接失败。
  if (!ls) {
    current.title = '当前工程'
    current.boardThickness = '—'
  }
  // 正式分片缺 physical 时，用层架构兜底，避免「打开了但没行」。
  if (!current.physicalNodes.length) {
    const fallback = fallbackPhysicalFromLayers(scene)
    if (fallback.length) {
      current.physicalNodes = fallback
      current.totals.physical = fallback.length
      current.signalLayers = fallback.length
    }
  }
  const activeGridRows = current.physicalNodes.slice()
  return {
    schemaVersion: 1,
    workspaceId: 'pcbweb-workspace',
    sessionId: 'pcbweb-layer-stack',
    dialogId: null,
    ok: true,
    revision: 1,
    error: null,
    current,
    templates,
    snapshot: {
      revision: 1,
      scope: 'current',
      dirty: false,
      isCurrentScope: true,
      isDefaultScope: false,
      currentTemplate: current,
      activeTemplate: current,
      currentTemplateName: current.title,
      activeGridRows,
      showPhysical: true,
      showSystem: false,
      gridEditEnabled: 'false',
      defaultTemplates: templates.map((t) => ({
        id: t.id,
        title: t.title,
        boardThickness: t.boardThickness,
        signalLayers: t.signalLayers,
        planeLayers: t.planeLayers,
      })),
      selection: {
        tab: 'physical',
        selectedNodeIds: [],
        isPhysical: true,
        isSystem: false,
        selectedNodeId: '',
        selectedRowLabel: '未选择层。',
      },
      validation: { fields: {}, session: [] },
      loading: false,
      loadError: '',
    },
  }
}

/**
 * 在 host 上渲染 LayerStackGrid 风格 HTML 表。
 * @param {HTMLElement} host
 * @param {{ pageType?: string, rows?: object[], selectedNodeIds?: string[], editEnabled?: string, colorScheme?: string, bindCellEditor?: Function }} props
 * @param {(name: string, ev: object) => void} callHandler
 * @param {{ onRowSelected?: string, onCellEdited?: string }} handlers
 * @returns {() => void} 提交表格当前编辑，供关闭令牌处理。
 */
export function renderLayerStackGrid(host, props, callHandler, handlers) {
  const pageType = String(props.pageType || 'physical') === 'system' ? 'system' : 'physical'
  const rows = Array.isArray(props.rows) ? props.rows : []
  const selected = new Set((props.selectedNodeIds || []).map(String))
  const cols = pageType === 'system' ? SYSTEM_COLS : PHYSICAL_COLS
  const editable = ['true', '1'].includes(String(props.editEnabled))
  const finishEdits = []
  const light = String(props.colorScheme || '').toLowerCase() === 'light'
  const theme = light
    ? {
        surface: '#f8f8f8',
        text: '#383838',
        header: '#e8ecf2',
        border: '#d6dde9',
        selection: '#c9d7ef',
        conductor: '#ca8a04',
        dielectric: '#087b08',
      }
    : {
        surface: '#2e2e2e',
        text: '#e3e3e3',
        header: '#434343',
        border: '#262626',
        selection: '#444f5e',
        conductor: '#ca8a04',
        dielectric: '#087b08',
      }

  host.innerHTML = ''
  host.classList.add('web-layer-stack-grid')
  host.style.overflow = 'auto'
  host.style.height = '100%'
  host.style.minHeight = '280px'
  host.style.background = theme.surface
  host.style.color = theme.text
  host.style.border = `1px solid ${theme.border}`

  const table = document.createElement('table')
  table.style.width = '100%'
  table.style.borderCollapse = 'collapse'
  table.style.fontSize = '12px'
  table.style.tableLayout = 'fixed'

  const thead = document.createElement('thead')
  const hr = document.createElement('tr')
  for (const col of cols) {
    const th = document.createElement('th')
    th.textContent = col.title
    th.style.width = `${col.width}px`
    th.style.padding = '4px 6px'
    th.style.background = theme.header
    th.style.borderBottom = `1px solid ${theme.border}`
    th.style.textAlign = 'left'
    th.style.position = 'sticky'
    th.style.top = '0'
    th.style.zIndex = '1'
    hr.appendChild(th)
  }
  thead.appendChild(hr)
  table.appendChild(thead)

  const tbody = document.createElement('tbody')
  const onRow = handlers && handlers.onRowSelected
  for (const row of rows) {
    if (!row) continue
    const nodeId = String(row.nodeId || row.id || '')
    const tr = document.createElement('tr')
    tr.style.cursor = 'pointer'
    tr.style.height = '30px'
    if (selected.has(nodeId)) tr.style.background = theme.selection
    const ty = String(row.type || '').toLowerCase()
    if (ty.indexOf('conductor') >= 0) tr.style.boxShadow = `inset 3px 0 0 ${theme.conductor}`
    else if (ty.indexOf('dielectric') >= 0) tr.style.boxShadow = `inset 3px 0 0 ${theme.dielectric}`
    tr.addEventListener('click', () => {
      if (!onRow) return
      callHandler(onRow, { detail: { nodeId }, currentTarget: tr })
    })
    for (const col of cols) {
      const td = document.createElement('td')
      td.textContent = row[col.key] != null ? String(row[col.key]) : ''
      td.style.padding = '2px 6px'
      td.style.borderBottom = `1px solid ${theme.border}`
      td.style.overflow = 'hidden'
      td.style.textOverflow = 'ellipsis'
      td.style.whiteSpace = 'nowrap'
      const field = col.key
      if (editable && handlers?.onCellEdited && nodeId) {
        const commit = (value) => callHandler(handlers.onCellEdited, {
          currentTarget: td,
          detail: { nodeId: JSON.stringify({ nodeId, field, value }) },
        })
        if (EDITABLE_FIELDS.has(field) && (pageType === 'physical' || (field === 'name' && row.editable === true))) {
          const editor = props.bindCellEditor?.(td, row[field], { title: col.title, field }, commit)
          if (editor) finishEdits.push(editor.finish)
        } else if (pageType === 'physical' && row.editable === true && SUPPRESSION_FIELDS.has(field) &&
                   typeof row[field] === 'boolean') {
          const checkbox = document.createElement('input')
          checkbox.type = 'checkbox'
          checkbox.checked = row[field]
          checkbox.setAttribute('aria-label', col.title)
          checkbox.addEventListener('click', (event) => event.stopPropagation())
          checkbox.addEventListener('change', () => {
            const value = checkbox.checked
            checkbox.checked = row[field]
            commit(value)
          })
          td.replaceChildren(checkbox)
        }
      }
      tr.appendChild(td)
    }
    tbody.appendChild(tr)
  }
  table.appendChild(tbody)
  host.appendChild(table)
  return () => finishEdits.forEach((finish) => finish())
}
