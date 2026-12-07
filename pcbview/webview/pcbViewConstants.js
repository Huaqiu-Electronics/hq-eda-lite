/** PCBView shared constants (PCB_V5 MenuLayout / LayerSchema). */

// LayerSchema TopLayerType 顺序：Conductor → Mask → Component → Board → …
export const TOP_LAYER_TITLE = ['Conductor', 'Mask', 'Component', 'Board', 'Constraint', 'Keepout', 'Manufacturing', 'User']

/**
 * 首屏默认是否显示该层（Default 方案）。
 * Component Area / Assembly / Keepout：hqpcbx 常带未贴装的局部 package 轮廓，叠在原点成「杂框」。
 * @param {{ id?: number|string, name?: string, group?: string, visible?: boolean }} layer
 * @returns {boolean}
 */
export function defaultLayerVisible(layer) {
  if (!layer) return true
  if (layer.visible === false) return false
  const g = String(layer.group || '').toLowerCase()
  const name = String(layer.name || '').toLowerCase()
  if (g.includes('keepout') || name.includes('keepout') || name.includes('禁布')) return false
  if (
    name.includes('component area') ||
    name.includes('assembly') ||
    name.includes('组件区') ||
    name.includes('装配')
  ) {
    return false
  }
  // TopLayerType：2=Component，5=Keepout
  const top = Math.floor(Number(layer.id) / 1000)
  if (top === 2 || top === 5) return false
  return true
}

export const BASIC_COLORS = [
  '#aa0000', '#ff0000', '#ff9900', '#ffff00', '#00ff00', '#00dddd', '#4488dd',
  '#dd7766', '#e59a9a', '#f2cd8b', '#eee18c', '#afd096', '#a9c9c0', '#9dbce5',
  '#cc2200', '#dd0000', '#e8942f', '#f0bd27', '#69a849', '#438b8d', '#f4f4e8',
]
export const FILL_ANGLES = [0, 45, 90, 135]
export const FILL_PITCHES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
export const FILL_WIDTHS = FILL_PITCHES
export const CUSTOM_COLOR_KEY = 'pcbview-custom-colors'
export const DEFAULT_CUSTOM = Array(9).fill('#555555')

export function loadCustomColors() {
  try {
    const raw = JSON.parse(localStorage.getItem(CUSTOM_COLOR_KEY) || 'null')
    if (Array.isArray(raw) && raw.length === 9) return raw.map((c) => String(c || '#555555'))
  } catch { /* ignore */ }
  return [...DEFAULT_CUSTOM]
}

/** Hatch line pitch/width are screen pixels (not document mm). */
export function defaultFillStyle() {
  return { angle: 0, pitch: 5, width: 1 }
}

export const VIEW_TREE = [
  {
    id: 'all_objects',
    title: 'All Objects',
    children: [
      { id: 'track', title: 'Track', color: '#e51f36' },
      { id: 'pin', title: 'Pin', color: '#24b94f' },
      { id: 'via', title: 'Via', color: '#d4d4d4' },
      { id: 'area', title: 'Area', color: '#c83434' },
      { id: 'mech', title: 'Mechanical Padstack', color: '#8fa3b8' },
      { id: 'testpoint', title: 'Testpoint', color: '#e67e22' },
      { id: 'text', title: 'Text', color: '#ecf0f1' },
      { id: 'line', title: 'Line', color: '#9aa8b8' },
      { id: 'refdes', title: 'Ref-Des', color: '#f5d76e' },
      { id: 'dimension', title: 'Dimension', color: '#3498db' },
      { id: 'holesym', title: 'Hole Symbol', color: '#7f8c8d' },
      { id: 'holechar', title: 'Hole Character', color: '#bdc3c7' },
    ],
  },
  {
    id: 'system_color',
    title: 'System Color',
    children: [
      { id: 'rats', title: 'Rats', color: '#5ad1ff' },
      { id: 'highlight', title: 'Highlight', color: '#ffcc00' },
      { id: 'highlight_net', title: 'Highlight Net', color: '#ff3333' },
      { id: 'background', title: 'Background', color: '#050607' },
      { id: 'lock', title: 'Lock', color: '#888888' },
      { id: 'selected', title: 'Selected', color: '#3d8bfd' },
      { id: 'preselected', title: 'Pre-selected', color: '#7aa2f7' },
    ],
  },
  {
    id: 'system_text',
    title: 'System Text',
    children: [
      { id: 'pinnum', title: 'Pin Number', color: '#d43030' },
      { id: 'pinname', title: 'Pin Name', color: '#ff8d1a' },
      { id: 'net_pin', title: 'Net Name On Pin', color: '#c8c8c8' },
      { id: 'net_track', title: 'Net Name On Track', color: '#c8c8c8' },
      { id: 'net_via', title: 'Net Name On Via', color: '#c8c8c8' },
      { id: 'net_cu', title: 'Net Name On Copper', color: '#c8c8c8' },
      { id: 'drc', title: 'DRC Error', color: '#e74c3c' },
    ],
  },
]


/** PCB_V5 MenuService::defaultMainMenu (zh MenuLayout). Viewer wires zoom/reload/exit. */
export const MENU_BAR = [
  {
    id: 'file',
    label: '文件',
    items: [
      { label: '新建', disabled: true },
      { label: '打开', action: 'open-hqpcbx' },
      { label: '保存', action: 'save-hqpcbx' },
      { label: '另存为', action: 'save-as-hqpcbx' },
      {
        id: 'import',
        label: '导入',
        children: [
          { label: '网表', disabled: true },
          { label: '布局', disabled: true },
        ],
      },
      {
        id: 'export',
        label: '导出',
        children: [
          { label: '光绘 (Gerber)', action: 'export-gerber' },
          { label: 'NC Drill', action: 'export-nc-drill' },
          { sep: true },
          { label: 'DSN', disabled: true },
        ],
      },
      // 对齐 PCB_V5 File/Print → 打印设定窗（打印机=导出 PDF，不调系统打印）
      { label: '打印', action: 'print' },
      { label: '运行脚本...', disabled: true },
      { id: 'recent', label: '最近工程', children: [{ label: '(空)', disabled: true }] },
      { sep: true },
      { label: '刷新', action: 'reload' },
      { label: '退出', action: 'exit' },
    ],
  },
  {
    id: 'edit',
    label: '编辑',
    items: [
      { label: '撤销', disabled: true },
      { label: '重做', disabled: true },
      { sep: true },
      { label: '剪切', disabled: true },
      { label: '复制', disabled: true },
      { label: '粘贴', disabled: true },
      { sep: true },
      { label: '移动', disabled: true },
      { label: '删除', disabled: true },
      { sep: true },
      // PCB_V5 Plugins/Buildins/Select → Edit/Select|DeSelect
      {
        id: 'select',
        label: '选择',
        children: [
          { label: '选择重叠对象', action: 'select-overlapped' },
          { label: '选择下一个', action: 'select-next' },
          { label: '套索选择', action: 'select-lasso' },
          { label: '区域内', action: 'select-inside' },
          { label: '触及矩形', action: 'select-touching' },
        ],
      },
      {
        id: 'deselect',
        label: '取消选择',
        children: [
          { label: '全部', action: 'deselect-all' },
        ],
      },
      { sep: true },
      { label: '锁定', disabled: true },
      { label: '解锁', disabled: true },
    ],
  },
  {
    id: 'view',
    label: '查看',
    items: [
      { label: '放大', action: 'zoomin' },
      { label: '缩小', action: 'zoomout' },
      { label: '区域', disabled: true },
      { label: '居中', action: 'zoomcenter' },
      { label: '全局', action: 'zoomall' },
      { sep: true },
      { label: '高亮', disabled: true },
      { label: '取消高亮', action: 'dehighlight' },
      { sep: true },
      // PCB_V5 layer_schema.view_mirror / Flip View — 与 ViewFaceBar 同源
      { label: '翻转显示', action: 'flip-view', checkable: true },
      // PCB_V5 MenuService ensureView3D → builtin.board3d.open
      { label: '3D', action: 'view-3d', checkable: true },
    ],
  },
  {
    id: 'add',
    label: '添加',
    items: [
      { label: '添加点', disabled: true },
      { label: '添加线段', disabled: true },
      { label: '添加矩形', disabled: true },
      { label: '添加多边形', disabled: true },
      { label: '添加文字', disabled: true },
      { sep: true },
      { label: '清空全部', disabled: true },
    ],
  },
  {
    id: 'setup',
    label: '设置',
    items: [
      // PCB_V5 Setup/Layer Stack · Setup/Constraints
      { label: '层叠', action: 'setup-layer-stack' },
      { label: '约束', action: 'setup-constraints' },
      { sep: true },
      {
        id: 'lang',
        label: '语言',
        children: [
          { label: '跟随系统', disabled: true },
          { label: '英语', disabled: true },
          { label: '中文', checked: true, disabled: true },
        ],
      },
      {
        id: 'theme',
        label: '主题',
        children: [
          { label: '跟随系统', disabled: true },
          { label: '浅色', disabled: true },
          { label: '深色', checked: true, disabled: true },
        ],
      },
    ],
  },
  {
    id: 'area',
    label: '面',
    items: [
      { label: '多边形', action: 'copper-create' },
      { label: '重铺', action: 'copper-repour' },
    ],
  },
  {
    id: 'place',
    label: '布局',
    items: [
      { label: '放置器件', disabled: true },
      { label: '移动器件', disabled: true },
    ],
  },
  { id: 'add', label: '添加', items: [{ label: '添加线', action: 'add-line' }] },
  { id: 'route', label: '布线', items: [{ label: '(无)', disabled: true }] },
  {
    id: 'check',
    label: '检查',
    items: [
      // PCB_V5 check.drc / check.settings / check.view
      { label: 'DRC', action: 'drc-run' },
      { label: '设置', action: 'drc-settings' },
      { label: '查看', action: 'drc-view' },
      { sep: true },
      // PCB_V5 Plugins/Buildins/Report → Check/*
      { label: '元件报告', action: 'report-component' },
      { label: '走线长度报告', action: 'report-track-length' },
      { label: '板状态', action: 'report-board-status' },
      { label: '计算铺铜面积', action: 'report-copper-area' },
    ],
  },
  { id: 'manu', label: '制造', items: [
    { label: '华秋PCB下单', action: 'order-pcb' },
    { label: '华秋SMT下单', action: 'order-smt' },
  ] },
  {
    id: 'tools',
    label: '工具',
    items: [
      { label: '菜单配置', disabled: true },
      { label: '字体设置', disabled: true },
      { label: '加载插件', disabled: true },
      { label: '打开网页对话框', disabled: true },
    ],
  },
]

