/**
 * PCBView property rows — port of PCB_V5 Plugins/Buildins/Property appendV4*
 * (v4PropertyRows). Each object kind emits a fixed field schema; missing scene
 * values become "" / placeholders so the panel looks like desktop Property.
 */

const DIRS = ['North', 'Northeast', 'East', 'SouthEast', 'South', 'SouthWest', 'West', 'NorthWest']

/** V5 type label shown in selectSummarySecondary. */
export const TypeLabel = {
  component: 'Component',
  pin: 'Pin',
  pad: 'Pad',
  via: 'Via',
  track: 'Track',
  trackSeg: 'Track Segment',
  copper: 'Copper',
  teardrop: 'Teardrop',
  text: 'Text',
  silk: 'SilkscreenXml',
  line: 'Line',
  dimension: 'Dimension',
  rats: 'Rats',
  none: 'None',
  multi: 'Multiple types',
}

const TypeLabelZh = {
  component: '器件',
  pin: '引脚',
  pad: '焊盘',
  via: '过孔',
  track: '走线',
  trackSeg: '走线段',
  copper: '铺铜',
  teardrop: '泪滴',
  text: '文字',
  silk: '丝印',
  line: '线段',
  dimension: '尺寸',
  rats: '飞线',
  none: '无',
  multi: '多种类型',
}

/** English property key → Chinese label (desktop Property dock). */
const PROP_ZH = {
  Angle: '角度',
  'BottomFootprint Height(From)': '底面封装高度(起)',
  'BottomFootprint Height(To)': '底面封装高度(止)',
  'Component group': '器件组',
  Coordinate: '坐标',
  'Coordinate X': '坐标 X',
  'Coordinate Y': '坐标 Y',
  Direction: '方向',
  'Direction selection': '方向选择',
  'Footprint name': '封装名',
  Layer: '层',
  Locked: '锁定',
  'Part name': '器件名',
  'Ref-Des': '位号',
  'TopFootprint Height(From)': '顶面封装高度(起)',
  'TopFootprint Height(To)': '顶面封装高度(止)',
  Mechanical: '机械',
  'Padstack Name': '焊盘栈名',
  'Pin Number': '管脚号',
  TestPoint: '测试点',
  'Thermal connection': '热连接',
  Type: '类型',
  Name: '名称',
  definitionKey: '定义键',
  definitionName: '定义名',
  m_x: 'm_x',
  m_y: 'm_y',
  Net: '网络',
  Width: '宽度',
  Height: '高度',
  Drill: '钻孔',
  Radius: '半径',
  'Blind/Buried': '盲埋孔',
  'Line Length': '线长',
  'Line endcap': '线端',
  'Line type': '线型',
  'Line Width': '线宽',
  Length: '长度',
  LineEnd: '终点',
  LineStart: '起点',
  Area: '面积',
  Dynamic: '动态',
  Tops: '顶',
  'Fixed Thermal Width': '固定热焊盘宽度',
  'Smd Pin Thermal': 'SMD 热连接',
  'Smd Pin Thermal Max Connections': 'SMD 热连接最大数',
  'Smd Pin Thermal Min Connections': 'SMD 热连接最小数',
  'Thermal Width': '热连接宽度',
  'Through Pin Thermal': '通孔热连接',
  'Through Pin Thermal Max Connections': '通孔热连接最大数',
  'Through Pin Thermal Min Connections': '通孔热连接最小数',
  type: '类型',
  'Via Thermal': '过孔热连接',
  'Via Thermal Max Connections': '过孔热连接最大数',
  'Via Thermal Min Connections': '过孔热连接最小数',
  'Font Size': '字号',
  'Font Space': '字距',
  Text: '文字',
  Negative: '极性',
  angle: '角度',
  font: '字号',
  mirror: '镜像',
  Up: '上',
  Down: '下',
  Left: '左',
  Right: '右',
  North: '北',
  Northeast: '东北',
  East: '东',
  SouthEast: '东南',
  South: '南',
  SouthWest: '西南',
  West: '西',
  NorthWest: '西北',
  True: '是',
  False: '否',
  circle: '圆角',
  solid: '实线',
  arc: '弧线',
  Pin: '引脚',
  Pad: '焊盘',
  Orthogonal: '正交',
  Hole: '开窗',
  'Dynamic Copper': '动态铺铜',
  Positive: '正',
  'RefDes silk': '位号丝印',
}

function typeLabelOf(key, lang) {
  if (lang === 'zh' && TypeLabelZh[key]) return TypeLabelZh[key]
  return TypeLabel[key] || key
}

function propKey(k, lang) {
  if (lang === 'zh' && PROP_ZH[k]) return PROP_ZH[k]
  return k
}

function localizeRows(rows, lang) {
  if (lang !== 'zh' || !rows?.length) return rows || []
  return rows.map((r) => ({ k: propKey(r.k, lang), v: r.v }))
}

function mm(v, digits = 4) {
  const n = Number(v)
  if (!Number.isFinite(n)) return (0).toFixed(digits)
  return n.toFixed(digits)
}

function mm3(v) {
  return mm(v, 3)
}

/** Always push (V5 shows empty cells). */
function add(rows, k, v) {
  rows.push({ k, v: v == null ? '' : String(v) })
}

function layerName(scene, layerId) {
  if (layerId == null || layerId === '') return ''
  const L = (scene?.layers || []).find((x) => Number(x.id) === Number(layerId))
  return L?.name || String(layerId)
}

function placementDirection(angle) {
  const n = ((Math.round(Number(angle) || 0) % 360) + 360) % 360
  if (n === 90) return 'Right'
  if (n === 180) return 'Down'
  if (n === 270) return 'Left'
  return 'Up'
}

function trackLen(t) {
  if (!t) return 0
  if (t.arc && Number(t.r) > 0) {
    // Approximate chord length if sweep unknown.
    return Math.hypot((t.x2 || 0) - (t.x1 || 0), (t.y2 || 0) - (t.y1 || 0))
  }
  return Math.hypot((t.x2 || 0) - (t.x1 || 0), (t.y2 || 0) - (t.y1 || 0))
}

function findCompNear(scene, x, y, pinNum) {
  const comps = scene?.browser?.components || scene?.components || []
  let best = null
  let bestD = 1e9
  for (const c of comps) {
    const cx = c.x
    const cy = c.y
    if (cx == null || cy == null) continue
    const d = Math.hypot(cx - x, cy - y)
    if (d < bestD) {
      bestD = d
      best = c
    }
  }
  if (best && pinNum && best.pins?.length) {
    const pin = best.pins.find((p) => String(p.number) === String(pinNum) || String(p.name) === String(pinNum))
    if (pin) return { comp: best, pin }
  }
  return bestD < 50 ? { comp: best, pin: null } : null
}

function isSilkscreenText(scene, t) {
  if (!t?.text) return false
  const ref = String(t.text).trim()
  if (!ref) return false
  const hit = (scene?.components || []).some((c) => c.refdes === ref)
  if (hit) return true
  const L = layerName(scene, t.layer_id).toLowerCase()
  return L.includes('silk') || L.includes('assembly')
}

function resolveItem(scene, item) {
  if (!scene || !item?.key) return { typeKey: null, data: null, label: item?.kind || '' }
  const m = String(item.key).match(/^(\w+):(.+)$/)
  if (!m) return { typeKey: null, data: null, label: item.kind }
  const [, kind, id] = m
  if (kind === 'comp') {
    const c = (scene.components || []).find((x) => x.refdes === id)
    return { typeKey: 'component', data: c, label: TypeLabel.component }
  }
  const idx = Number(id)
  if (!Number.isFinite(idx)) return { typeKey: null, data: null, label: item.kind }
  if (kind === 'pad') {
    const p = scene.pads?.[idx]
    const asPin = item.kind === '引脚'
    return { typeKey: asPin ? 'pin' : 'pad', data: p, label: asPin ? TypeLabel.pin : TypeLabel.pad }
  }
  if (kind === 'via') return { typeKey: 'via', data: scene.vias?.[idx], label: TypeLabel.via }
  if (kind === 'trace') return { typeKey: 'track', data: scene.traces?.[idx], label: TypeLabel.track }
  if (kind === 'copper') {
    const c = scene.coppers?.[idx]
    return { typeKey: 'copper', data: c, label: TypeLabel.copper }
  }
  if (kind === 'text') {
    const t = scene.texts?.[idx]
    const silk = isSilkscreenText(scene, t)
    return { typeKey: silk ? 'silk' : 'text', data: t, label: silk ? TypeLabel.silk : TypeLabel.text }
  }
  if (kind === 'path') return { typeKey: 'line', data: scene.paths?.[idx], label: TypeLabel.line }
  return { typeKey: null, data: null, label: item.kind }
}

/* ─── per-type schemas (PCB_V5 appendV4*) ─── */

function rowsComponent(scene, c) {
  const rows = []
  add(rows, 'Angle', mm(c?.angle))
  add(rows, 'BottomFootprint Height(From)', '0.0000')
  add(rows, 'BottomFootprint Height(To)', '0.0000')
  add(rows, 'Component group', '')
  add(rows, 'Coordinate', `${mm(c?.x)},${mm(c?.y)}`)
  add(rows, 'Direction', placementDirection(c?.angle))
  add(rows, 'Footprint name', c?.package || '')
  add(rows, 'Layer', layerName(scene, c?.layer_id) || (c?.mirrored ? 'Bottom' : 'Top'))
  add(rows, 'Locked', 'False')
  add(rows, 'Part name', c?.package || '')
  add(rows, 'Ref-Des', c?.refdes || '')
  add(rows, 'TopFootprint Height(From)', '0.0000')
  add(rows, 'TopFootprint Height(To)', '0.0000')
  return rows
}

function rowsPin(scene, p) {
  const rows = []
  const near = p ? findCompNear(scene, p.x, p.y, p.pin_num) : null
  add(rows, 'Coordinate', `${mm(p?.x)},${mm(p?.y)}`)
  add(rows, 'Direction selection', DIRS.join('|'))
  for (const d of DIRS) add(rows, d, 'True')
  add(rows, 'Mechanical', 'False')
  add(rows, 'Padstack Name', '')
  add(rows, 'Pin Number', p?.pin_num || near?.pin?.number || '')
  add(rows, 'Ref-Des', near?.comp?.refdes || '')
  add(rows, 'TestPoint', 'False')
  add(rows, 'Thermal connection', '')
  add(rows, 'Type', 'Pin')
  add(rows, 'definitionKey', '')
  add(rows, 'definitionName', p?.pin_name || '')
  add(rows, 'm_x', mm(p?.x))
  add(rows, 'm_y', mm(p?.y))
  add(rows, 'Layer', layerName(scene, p?.layer_id))
  add(rows, 'Angle', mm(p?.rot || 0))
  add(rows, 'Net', p?.net || near?.pin?.net || '')
  return rows
}

function rowsPad(scene, p) {
  // Free pad / pad-scope pick — closer to free_pad + pin overlap fields used in UI.
  const rows = []
  const near = p ? findCompNear(scene, p.x, p.y, p.pin_num) : null
  add(rows, 'Coordinate', `${mm(p?.x)},${mm(p?.y)}`)
  add(rows, 'Direction selection', DIRS.join('|'))
  for (const d of DIRS) add(rows, d, 'True')
  add(rows, 'Mechanical', 'False')
  add(rows, 'Padstack Name', '')
  add(rows, 'Pin Number', p?.pin_num || '')
  add(rows, 'Ref-Des', near?.comp?.refdes || '')
  add(rows, 'TestPoint', 'False')
  add(rows, 'Thermal connection', '')
  add(rows, 'Type', 'Pad')
  add(rows, 'definitionKey', '')
  add(rows, 'definitionName', p?.shape || '')
  add(rows, 'm_x', mm(p?.x))
  add(rows, 'm_y', mm(p?.y))
  add(rows, 'Layer', layerName(scene, p?.layer_id))
  add(rows, 'Angle', mm(p?.rot || 0))
  add(rows, 'Net', p?.net || '')
  add(rows, 'Width', mm3(p?.w))
  add(rows, 'Height', mm3(p?.h))
  if (p?.drill) add(rows, 'Drill', mm3(p.drill))
  return rows
}

function rowsVia(_scene, v) {
  const rows = []
  add(rows, 'Coordinate', `${mm(v?.x)},${mm(v?.y)}`)
  add(rows, 'Direction selection', 'North|Northeast|East|SouthEast|South|SouthEast|West|NorthWest')
  for (const d of ['North', 'Northeast', 'East', 'SouthEast', 'South', 'SouthEast', 'West', 'NorthWest']) {
    add(rows, d, 'True')
  }
  add(rows, 'Mechanical', v?.mechanical ? 'True' : 'False')
  add(rows, 'Net', v?.net || '')
  add(rows, 'Padstack Name', '')
  add(rows, 'Pin Number', '')
  add(rows, 'Ref-Des', '')
  add(rows, 'TestPoint', 'False')
  add(rows, 'Thermal connection', '')
  add(rows, 'definitionKey', '')
  add(rows, 'definitionName', '')
  add(rows, 'm_x', mm(v?.x))
  add(rows, 'm_y', mm(v?.y))
  add(rows, 'Layer', '')
  add(rows, 'Angle', '0.0000')
  add(rows, 'Radius', mm3(v?.r))
  add(rows, 'Blind/Buried', v?.blind_buried ? 'True' : 'False')
  return rows
}

/** Whole track (Select Track) — appendV4TrackRows */
function rowsTrack(scene, t) {
  const rows = []
  add(rows, 'Layer', layerName(scene, t?.layer_id))
  add(rows, 'Line Length', mm(trackLen(t)))
  add(rows, 'Line endcap', 'circle')
  add(rows, 'Line type', t?.arc ? 'arc' : 'solid')
  add(rows, 'Locked', 'False')
  add(rows, 'Net', t?.net || '')
  add(rows, 'Line Width', mm(t?.width))
  return rows
}

/** Track segment — appendV4TrackSegmentRows */
function rowsTrackSeg(scene, t) {
  const rows = []
  add(rows, 'Layer', layerName(scene, t?.layer_id))
  add(rows, 'Length', mm(trackLen(t)))
  add(rows, 'LineEnd', `${mm(t?.x2)},${mm(t?.y2)}`)
  add(rows, 'LineStart', `${mm(t?.x1)},${mm(t?.y1)}`)
  add(rows, 'Net', t?.net || '')
  add(rows, 'Line Width', mm(t?.width))
  return rows
}

/** Copper / area — appendV4AreaRows (thermal placeholders). */
function rowsCopper(scene, c) {
  const rows = []
  const cx = ((c?.min_x || 0) + (c?.max_x || 0)) / 2
  const cy = ((c?.min_y || 0) + (c?.max_y || 0)) / 2
  const w = Math.abs((c?.max_x || 0) - (c?.min_x || 0))
  const h = Math.abs((c?.max_y || 0) - (c?.min_y || 0))
  add(rows, 'Area', mm3(w * h))
  add(rows, 'Coordinate', `${mm3(cx)},${mm3(cy)}`)
  add(rows, 'Coordinate X', mm3(cx))
  add(rows, 'Coordinate Y', mm3(cy))
  add(rows, 'Dynamic', 'False')
  add(rows, 'Layer', layerName(scene, c?.layer_id))
  add(rows, 'Locked', 'False')
  add(rows, 'Net', c?.net || '')
  add(rows, 'Tops', '')
  add(rows, 'Fixed Thermal Width', 'False')
  add(rows, 'Smd Pin Thermal', 'Orthogonal')
  add(rows, 'Smd Pin Thermal Max Connections', '4')
  add(rows, 'Smd Pin Thermal Min Connections', '2')
  add(rows, 'Thermal Width', '0.0000')
  add(rows, 'Through Pin Thermal', 'Orthogonal')
  add(rows, 'Through Pin Thermal Max Connections', '4')
  add(rows, 'Through Pin Thermal Min Connections', '2')
  add(rows, 'type', c?.hole ? 'Hole' : 'Dynamic Copper')
  add(rows, 'Via Thermal', 'Orthogonal')
  add(rows, 'Via Thermal Max Connections', '4')
  add(rows, 'Via Thermal Min Connections', '2')
  return rows
}

function rowsText(scene, t) {
  const rows = []
  add(rows, 'Coordinate', `${mm3(t?.x)},${mm3(t?.y)}`)
  add(rows, 'Coordinate X', mm3(t?.x))
  add(rows, 'Coordinate Y', mm3(t?.y))
  add(rows, 'Font Size', mm3(t?.size))
  add(rows, 'Font Space', '0.000')
  add(rows, 'Layer', layerName(scene, t?.layer_id))
  add(rows, 'Locked', 'False')
  add(rows, 'Text', t?.text || '')
  return rows
}

function rowsSilk(scene, t) {
  const rows = []
  add(rows, 'Coordinate', `${mm(t?.x)},${mm(t?.y)}`)
  add(rows, 'Layer', layerName(scene, t?.layer_id))
  add(rows, 'Negative', 'Positive')
  add(rows, 'Ref-Des', t?.text || '')
  add(rows, 'angle', mm(t?.rot || 0))
  add(rows, 'font', mm(t?.size))
  add(rows, 'mirror', t?.mirrored ? 'True' : 'False')
  add(rows, 'type', 'RefDes silk')
  return rows
}

function rowsLine(scene, p) {
  const rows = []
  const x = ((p?.x1 || 0) + (p?.x2 || 0)) / 2
  const y = ((p?.y1 || 0) + (p?.y2 || 0)) / 2
  add(rows, 'Coordinate', `${mm(x)},${mm(y)}`)
  add(rows, 'Coordinate X', mm(x))
  add(rows, 'Coordinate Y', mm(y))
  add(rows, 'Layer', layerName(scene, p?.layer_id))
  add(rows, 'Locked', 'False')
  add(rows, 'Net', '')
  add(rows, 'Line Width', mm3(p?.width))
  return rows
}

function rowsForResolved(scene, resolved, sel) {
  const { typeKey, data } = resolved
  if (!typeKey) return []
  if (typeKey === 'component') return rowsComponent(scene, data)
  if (typeKey === 'pin') return rowsPin(scene, data)
  if (typeKey === 'pad') return rowsPad(scene, data)
  if (typeKey === 'via') return rowsVia(scene, data)
  if (typeKey === 'track') {
    const asSeg = !!sel?.trackSeg && !sel?.track
    return asSeg ? rowsTrackSeg(scene, data) : rowsTrack(scene, data)
  }
  if (typeKey === 'copper') return rowsCopper(scene, data)
  if (typeKey === 'text') return rowsText(scene, data)
  if (typeKey === 'silk') return rowsSilk(scene, data)
  if (typeKey === 'line') return rowsLine(scene, data)
  return []
}

/** Same-type multi-select: mismatch → "*" (PCB_V5 aggregateV4PropertyRows). */
function aggregateRows(rowSets) {
  const byKey = new Map()
  const order = []
  for (const rows of rowSets) {
    const seen = new Set()
    for (const r of rows || []) {
      const key = r.k
      if (!key || seen.has(key)) continue
      seen.add(key)
      if (!byKey.has(key)) {
        byKey.set(key, { k: key, v: r.v })
        order.push(key)
      } else if (String(byKey.get(key).v) !== String(r.v)) {
        byKey.get(key).v = '*'
      }
    }
  }
  return order.map((k) => byKey.get(k))
}

function boardStatsRows(scene, meta) {
  return [
    { k: '仓库', v: meta.repo || '-' },
    { k: 'Commit', v: meta.sha ? String(meta.sha).slice(0, 12) : '-' },
    { k: '组件', v: String(scene?.stats?.components ?? 0) },
    { k: '走线', v: String(scene?.stats?.traces ?? 0) },
    { k: '过孔', v: String(scene?.stats?.vias ?? 0) },
    { k: '焊盘', v: String(scene?.stats?.pads ?? 0) },
    { k: '铜皮', v: String(scene?.stats?.copperAreas ?? scene?.stats?.coppers ?? 0) },
    { k: '网络', v: String(scene?.stats?.nets ?? 0) },
    { k: '截断', v: scene?.truncated ? '是' : '否' },
  ]
}

/**
 * @param {object|null} scene
 * @param {object[]} selection
 * @param {object} [meta]
 * @param {object} [sel]
 * @param {string} [lang]
 */
export function buildPropertyRows(scene, selection, meta = {}, sel = {}, lang = 'zh') {
  const list = selection || []
  if (!list.length) return boardStatsRows(scene, meta)

  if (list.length > 1) {
    const resolved = list.map((it) => resolveItem(scene, it))
    const keys = new Set(resolved.map((r) => {
      if (r.typeKey === 'track' && sel?.trackSeg && !sel?.track) return 'trackSeg'
      return r.typeKey || r.label
    }))
    if (keys.size !== 1) {
      // Mixed types: count by Chinese kind (compact summary table).
      const counts = {}
      for (const it of list) counts[it.kind] = (counts[it.kind] || 0) + 1
      return Object.entries(counts).map(([k, v]) => ({ k, v: String(v) }))
    }
    const typeKey = [...keys][0]
    const sets = resolved.map((r) => {
      const force = { ...r }
      if (typeKey === 'trackSeg') force.typeKey = 'track'
      return rowsForResolved(scene, force, typeKey === 'trackSeg' ? { trackSeg: true, track: false } : sel)
    })
    return localizeRows(aggregateRows(sets), lang)
  }

  const item = list[0]
  const resolved = resolveItem(scene, item)
  if (!resolved.data) {
    return localizeRows(
      [
        { k: 'Type', v: resolved.label || item.kind || '-' },
        { k: 'Name', v: item.label || '-' },
        { k: 'Coordinate', v: `${mm(item.x)},${mm(item.y)}` },
      ],
      lang
    )
  }
  if (resolved.typeKey === 'track' && sel?.trackSeg && !sel?.track) {
    return localizeRows(rowsTrackSeg(scene, resolved.data), lang)
  }
  return localizeRows(rowsForResolved(scene, resolved, sel), lang)
}

export function propertyTypeLabel(selection, sel = {}, scene = null, lang = 'zh') {
  const labelFor = (typeKey, fallback) => {
    if (typeKey && TypeLabel[typeKey]) return typeLabelOf(typeKey, lang)
    return fallback
  }
  if (!selection?.length) return typeLabelOf('none', lang)
  if (selection.length > 1) {
    const labels = new Set()
    for (const it of selection) {
      if (scene) {
        const r = resolveItem(scene, it)
        if (r.typeKey === 'track' && sel?.trackSeg && !sel?.track) labels.add(typeLabelOf('trackSeg', lang))
        else labels.add(labelFor(r.typeKey, r.label || it.kind))
      } else {
        labels.add(it.kind)
      }
    }
    if (labels.size !== 1) return typeLabelOf('multi', lang)
    return [...labels][0]
  }
  const one = selection[0]
  if (scene) {
    const r = resolveItem(scene, one)
    if (r.typeKey === 'track' && sel?.trackSeg && !sel?.track) return typeLabelOf('trackSeg', lang)
    return labelFor(r.typeKey, r.label || one.kind || typeLabelOf('none', lang))
  }
  const map = {
    器件: 'component',
    引脚: 'pin',
    焊盘: 'pad',
    过孔: 'via',
    走线: (sel?.trackSeg && !sel?.track) ? 'trackSeg' : 'track',
    面: 'copper',
    文字: 'text',
    线: 'line',
  }
  const key = map[one.kind]
  return key ? typeLabelOf(key, lang) : one.kind || typeLabelOf('none', lang)
}

export function propertySelectionCountText(n, lang = 'zh') {
  if (lang === 'en') {
    if (n <= 0) return '0 objects'
    if (n === 1) return '1 object'
    return `Multiple objects ( ${n} )`
  }
  if (n <= 0) return '0 个对象'
  if (n === 1) return '1 个对象'
  return `多个对象 ( ${n} )`
}
