/**
 * Board3D STEP 装载 — 对齐 PCB_V5 Board3DStep。
 * 策略：按 com_def_id 去重下载 → 串行 occt 三角化（WASM 单线程）→ 立即克隆到全部实例。
 * com_def_id / pick_id 必须是字符串（雪花 ID）。
 */
import * as THREE from 'three'
import { assemblyMesh } from './stepAssembly.js'
import { readSolidBatches } from './stepBatches.js'

let occtPromise = null

/** gunzip base64（打包 assetsGzip）；无 gzip 头则当裸字节。 */
export async function gunzipB64(b64) {
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
  if (bin.length >= 2 && bin[0] === 0x1f && bin[1] === 0x8b && typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))
    return new Uint8Array(await new Response(stream).arrayBuffer())
  }
  return bin
}

/** Offline：WASM 来自 gzip/裸 base64 内嵌（胖包）；瘦包用 meshByDefGzip 预烘焙网格。 */
async function wasmBlobUrlFromCfg() {
  const cfg = globalThis.__PCBVIEW__ || {}
  const b64 = cfg.occtWasmGzipBase64 || cfg.occtWasmBase64
  if (b64) {
    const bin = await gunzipB64(b64)
    return URL.createObjectURL(new Blob([bin], { type: 'application/wasm' }))
  }
  // 在线 WebView：直接拉 vendor wasm（hqpcb-web 静态资源）。
  return new URL('./vendor/occt/occt-import-js.wasm', import.meta.url).href
}

/** 确保页内已加载 occtimportjs 全局（单文件包已内嵌；WebView 需动态 script）。 */
export async function ensureOcctScript() {
  if (typeof globalThis.occtimportjs === 'function') return
  const src = new URL('./vendor/occt/occt-import-js.js', import.meta.url).href
  await new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = src
    s.async = true
    s.onload = () => resolve()
    s.onerror = () => reject(new Error('occt-import-js.js load failed'))
    document.head.appendChild(s)
  })
  if (typeof globalThis.occtimportjs !== 'function') {
    throw new Error('occtimportjs global missing after script load')
  }
}

export function loadOcct() {
  if (!occtPromise) {
    occtPromise = (async () => {
      await ensureOcctScript()
      const factory = globalThis.occtimportjs
      if (typeof factory !== 'function') {
        throw new Error('occtimportjs global missing (pack occt-import-js.js into HTML)')
      }
      const wasmUrl = await wasmBlobUrlFromCfg()
      return factory({
        locateFile: (file) => (String(file).endsWith('.wasm') ? wasmUrl : file),
      })
    })()
  }
  return occtPromise
}

/** 在线 WebView 是否具备拉真 STEP 的条件（有 occt 脚本路径即可，wasm 按需拉）。 */
export function canRuntimeOcct() {
  return true
}

/** 解析打包的 STEP def → 原始字节（支持 stepByDefGzip / stepByDef）。 */
export async function stepBytesFromCfg(defId) {
  const cfg = globalThis.__PCBVIEW__ || {}
  const id = String(defId)
  const gzMap = cfg.stepByDefGzip || {}
  const rawMap = cfg.stepByDef || {}
  const b64 = gzMap[id] || rawMap[id]
  if (!b64) return null
  return gunzipB64(b64)
}

/** 打包期预烘焙网格（meshByDefGzip）→ occt 兼容 result，无需 WASM。 */
export async function meshResultFromCfg(defId) {
  const cfg = globalThis.__PCBVIEW__ || {}
  const b64 = (cfg.meshByDefGzip || {})[String(defId)]
  if (!b64) return null
  const bin = await gunzipB64(b64)
  try {
    return JSON.parse(new TextDecoder().decode(bin))
  } catch {
    return null
  }
}

export function stepDefIdsFromCfg() {
  const cfg = globalThis.__PCBVIEW__ || {}
  const ids = new Set([
    ...Object.keys(cfg.meshByDefGzip || {}),
    ...Object.keys(cfg.stepByDefGzip || {}),
    ...Object.keys(cfg.stepByDef || {}),
  ])
  return ids
}

export function hasBakedMeshes() {
  return Object.keys((globalThis.__PCBVIEW__ || {}).meshByDefGzip || {}).length > 0
}

export function stepDefId(step) {
  return String(step?.com_def_id ?? '')
}

export function stepPickId(step) {
  return String(step?.pick_id ?? '')
}

/** occt 色 → THREE.Color；兼容 0–1 / 0–255。 */
function occtColor(c, fallback = [0.55, 0.56, 0.58]) {
  const src = Array.isArray(c) && c.length >= 3 ? c : fallback
  let r = Number(src[0]) || 0
  let g = Number(src[1]) || 0
  let b = Number(src[2]) || 0
  if (r > 1 || g > 1 || b > 1) {
    r /= 255
    g /= 255
    b /= 255
  }
  return new THREE.Color(
    Math.min(1, Math.max(0, r)),
    Math.min(1, Math.max(0, g)),
    Math.min(1, Math.max(0, b)),
  )
}

function stepMaterial(color) {
  // 塑料/漆面为主：低金属度，避免整板器件发灰发暗
  return new THREE.MeshStandardMaterial({
    color,
    metalness: 0.08,
    roughness: 0.58,
    side: THREE.DoubleSide,
  })
}

/**
 * occt 网格 → Group。优先按 brep_faces 分色（STEP 面色），
 * 否则退回 mesh.color；对齐 V5 Board3DStepPaint 分桶思路。
 */
export function buildStepGroup(result) {
  const group = new THREE.Group()
  group.userData.stepTemplate = true
  for (const mesh of result?.meshes || []) {
    const pos = mesh?.attributes?.position?.array
    if (!pos || !pos.length) continue
    const idx = mesh?.index?.array
    const nrm = mesh?.attributes?.normal?.array
    const base = occtColor(mesh?.color)
    const faces = mesh?.brep_faces
    // 按面色分桶：同一 mesh 内多色（壳体黑 / 焊盘金等）
    if (faces?.length && idx?.length) {
      /** @type {Map<string, { color: THREE.Color, indices: number[] }>} */
      const bins = new Map()
      for (const f of faces) {
        const col = f.color != null ? occtColor(f.color, [base.r, base.g, base.b]) : base
        const key = col.getHexString()
        if (!bins.has(key)) bins.set(key, { color: col, indices: [] })
        const bin = bins.get(key)
        const i0 = Math.max(0, f.first | 0)
        // OCCT 的空面为 last < first，不能把下一面的首个三角形重复画到当前颜色。
        const i1 = f.last | 0
        for (let ti = i0; ti <= i1; ti++) {
          const o = ti * 3
          if (o + 2 >= idx.length) break
          bin.indices.push(idx[o], idx[o + 1], idx[o + 2])
        }
      }
      for (const bin of bins.values()) {
        if (bin.indices.length < 3) continue
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
        if (nrm?.length) geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3))
        geo.setIndex(bin.indices)
        if (!nrm?.length) geo.computeVertexNormals()
        group.add(new THREE.Mesh(geo, stepMaterial(bin.color)))
      }
      continue
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
    if (idx?.length) geo.setIndex(Array.from(idx))
    if (nrm?.length) geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3))
    else geo.computeVertexNormals()
    group.add(new THREE.Mesh(geo, stepMaterial(base)))
  }
  return group
}

/**
 * OCCT 在部分自交环面的内叶上会补出两层未裁剪外壳。用同一母圆绕原轴旋转，
 * 保留原面的编号、边界和颜色。仅改解析副本，带二维参数裁剪的面仍保留原定义。
 */
function spindleFaces(bytes, text) {
  if (!/\bDEGENERATE_TOROIDAL_SURFACE\s*\(/i.test(text) || /\bPCURVE\s*\(/i.test(text)) return bytes
  const data = /\bDATA\s*;/i.exec(text)
  if (!data || !/\bENDSEC\s*;/i.test(text.slice(data.index))) return bytes
  const entities = new Map(), surfaces = []
  let next = 0
  // 搜索时跳过注释和名称内的伪引用，新增编号必须在现有编号之外。
  const token = /'(?:''|[^'])*'|\/\*[\s\S]*?\*\/|#(\d+)\s*=\s*(?:(CARTESIAN_POINT|DIRECTION|AXIS2_PLACEMENT_3D|DEGENERATE_TOROIDAL_SURFACE)\s*\(\s*(?:'(?:''|[^'])*'|\$)\s*,\s*([^;']*)\)\s*;)?/gi
  for (const m of text.matchAll(token)) {
    if (!m[1]) continue
    next = Math.max(next, Number(m[1]))
    const type = m[2]?.toUpperCase()
    if (type === 'DEGENERATE_TOROIDAL_SURFACE') surfaces.push(m)
    else if (type) entities.set('#' + m[1], [type, m[3]])
  }
  if (!surfaces.length || next + 6 * surfaces.length > 2147483647) return bytes
  const vector = (id, type) => {
    const rec = entities.get(id)
    if (rec?.[0] !== type) return null
    const xyz = /^\s*\(([^()]*)\)\s*$/.exec(rec[1])?.[1].split(',').map(Number)
    return xyz?.length === 3 && xyz.every(Number.isFinite) ? new THREE.Vector3(...xyz) : null
  }
  // 用 STEP 实数而非整数表示方向分量和半径。
  const real = n => Number.isInteger(n) && Math.abs(n) < 1e20 ? n + '.' : String(n).toUpperCase()
  const coords = v => v.toArray().map(real).join(',')
  const chunks = []
  let offset = 0
  for (const m of surfaces) {
    const args = m[3].split(',').map(x => x.trim())
    const [frame, r, t, outer] = args
    const axis = entities.get(frame), major = Number(r), minor = Number(t)
    if (args.length !== 4 || outer.toUpperCase() !== '.F.' || !Number.isFinite(minor) ||
        !(minor > major && major > 0) || axis?.[0] !== 'AXIS2_PLACEMENT_3D') continue
    const [originId, axisId, refId] = axis[1].split(',').map(x => x.trim())
    const center = vector(originId, 'CARTESIAN_POINT'), z = vector(axisId, 'DIRECTION')?.normalize()
    if (!center || !z?.lengthSq()) continue
    const x = refId === '$' ? (Math.abs(z.x) < .9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0))
      : vector(refId, 'DIRECTION')
    if (!x) continue
    x.addScaledVector(z, -x.dot(z)).normalize()
    if (!x.lengthSq()) continue
    // 内叶在旋转轴的另一侧。母圆法向取径向与轴向的叉积，保持原有正反面。
    center.addScaledVector(x, -major)
    const normal = x.clone().cross(z).normalize()
    const id = next + 1
    next += 6
    const replacement = [
      '#' + id + "=CARTESIAN_POINT('',(" + coords(center) + '));',
      '#' + (id+1) + "=DIRECTION('',(" + coords(normal) + '));',
      '#' + (id+2) + "=DIRECTION('',(" + coords(x) + '));',
      '#' + (id+3) + "=AXIS2_PLACEMENT_3D('',#" + id + ',#' + (id+1) + ',#' + (id+2) + ');',
      '#' + (id+4) + "=CIRCLE('',#" + (id+3) + ',' + real(minor) + ');',
      '#' + (id+5) + "=AXIS1_PLACEMENT(''," + originId + ',' + axisId + ');',
      '#' + m[1] + "=SURFACE_OF_REVOLUTION('',#" + (id+4) + ',#' + (id+5) + ');',
    ].join('\n')
    chunks.push(bytes.subarray(offset, m.index), new TextEncoder().encode(replacement))
    offset = m.index + m[0].length
  }
  if (!offset) return bytes
  // 直接拼接未改动的字节，保留厂商名称和非 ASCII 属性。
  chunks.push(bytes.subarray(offset))
  const result = new Uint8Array(chunks.reduce((sum, part) => sum + part.length, 0))
  let pos = 0
  for (const part of chunks) { result.set(part, pos); pos += part.length }
  return result
}

/**
 * 单体 BREP 的表示坐标架不是装配变换。OCCT 会额外应用该架，
 * 而封装已经给出完整姿态。只在临时解析副本中解除顶层坐标架引用，
 * 保留几何面自身使用的坐标系与多件装配的父子关系。
 */
export function localBrepBytes(bytes) {
  // 单字节解码确保正则位置对应原始字节，非 ASCII 名称无需重编码。
  let text = new TextDecoder('latin1').decode(bytes)
  const expanded = spindleFaces(bytes, text)
  if (expanded !== bytes) {
    bytes = expanded
    text = new TextDecoder('latin1').decode(bytes)
  }
  // OCCT 按大写 E 识别 STEP 指数，小写 e 会把 6.19e-10 当成 6.19 mm。
  // 仅规范参数中的数字。名称、注释和二进制字面量保持原始字节。
  if (/[\d.]e[+-]?\d/.test(text)) {
    const token = /'(?:''|[^'])*'|"[^"]*"|\/\*[\s\S]*?\*\/|[(,=\s][+-]?(?:\d+(?:\.\d*)?|\.\d+)(e)[+-]?\d+(?=\s*[,);])/g
    let copy
    for (const match of text.matchAll(token)) {
      if (!match[1]) continue
      copy ??= new Uint8Array(bytes)
      copy[match.index + match[0].indexOf('e')] = 69
    }
    if (copy) bytes = copy
  }
  if (/NEXT_ASSEMBLY_USAGE_OCCURRENCE|MAPPED_ITEM|ITEM_DEFINED_TRANSFORMATION/i.test(text)) return bytes
  const rep = /\bADVANCED_BREP_SHAPE_REPRESENTATION\s*\(\s*(?:'(?:''|[^'])*'|\$)\s*,\s*\(\s*(#\d+)(\s*,\s*)(#\d+)\s*\)\s*,/ig
  const match = rep.exec(text)
  if (!match || rep.exec(text)) return bytes
  const item = id => new RegExp(id + '\\s*=\\s*([A-Z0-9_]+)\\s*\\(([^;]*)\\)\\s*;', 'i').exec(text)
  const first = item(match[1]), second = item(match[3])
  const axisFirst = first?.[1] === 'AXIS2_PLACEMENT_3D'
  const axis = axisFirst ? first : second
  if (axis?.[1] !== 'AXIS2_PLACEMENT_3D' || (axisFirst ? second : first)?.[1] !== 'MANIFOLD_SOLID_BREP') return bytes
  const refs = axis[2].match(/#\d+/g)
  if (refs?.length !== 3) return bytes
  const vectors = refs.map(id => {
    const data = item(id)?.[2].match(/\(([^()]+)\)\s*$/)
    return data?.[1].split(',').map(Number) || []
  })
  if (vectors.some(v => v.length !== 3 || !v.every(Number.isFinite))) return bytes
  const standard = [0, 0, 0, 0, 0, 1, 1, 0, 0]
  if (vectors.flat().every((v, i) => Math.abs(v - standard[i]) < 1e-9)) return bytes
  const end = match.index + match[0].lastIndexOf(match[3])
  const start = end - match[2].length - match[1].length
  const result = new Uint8Array(bytes)
  result.fill(32, axisFirst ? start : start + match[1].length,
    axisFirst ? end : end + match[3].length)
  return result
}

/** 锥尖附近的浮点残差可能让 OCCT 只丢一个面，整件仍返回成功。 */
function retryConeFaces(occt, bytes, result) {
  const meshes = result?.meshes || []
  const empty = f => f.last < f.first
  if (!meshes.some(m => m.brep_faces?.some(empty))) return result
  const text = new TextDecoder('latin1').decode(bytes)
  if (!/\bCONICAL_SURFACE\s*\(/i.test(text)) return result
  // 点与方向的残差必须同时消除。保持单位、参数角、注释和名称不变。
  const point = /'(?:''|[^'])*'|"[^"]*"|\/\*[\s\S]*?\*\/|\b(?:CARTESIAN_POINT|DIRECTION)\s*\(\s*(?:'(?:''|[^'])*'|\$)\s*,\s*\(([+\-\d.,Ee\s]+)\)/gi
  let clean
  for (const m of text.matchAll(point)) {
    if (!m[1]) continue
    // 方向比未必归一化，不将短向量压成零向量。
    if (/^DIRECTION/i.test(m[0]) && !m[1].split(',').some(x => Math.abs(Number(x)) >= 1e-6)) continue
    const start = m.index + m[0].lastIndexOf(m[1])
    for (const v of m[1].matchAll(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?/g)) {
      const n = Math.abs(Number(v[0]))
      if (!(n > 0 && n < 1e-12)) continue
      clean ??= new Uint8Array(bytes)
      const i = start + v.index
      clean.fill(32, i, i + v[0].length)
      clean[i] = 48
      clean[i + 1] = 46
    }
  }
  if (!clean) return result
  try {
    const fixed = occt.ReadStepFile(clean, null)
    if (!fixed?.success || fixed.meshes?.length !== meshes.length) return result
    let recovered = false
    // 逐面确认原有网格未丢失，重读无收益时仍返回原始结果。
    for (const [i, mesh] of meshes.entries()) {
      const before = mesh.brep_faces || [], after = fixed.meshes[i].brep_faces || []
      if (before.length !== after.length) return result
      for (let j = 0; j < before.length; j++) {
        if (!empty(before[j]) && empty(after[j])) return result
        if (empty(before[j]) && !empty(after[j])) recovered = true
      }
    }
    return recovered ? fixed : result
  } catch {
    return result
  }
}

/** OCCT 默认按整件尺寸取精度，长连接器的小圆角可能出现肉眼可见的折线。 */
function coarseCurves(meshes) {
  let count = 0
  for (const m of meshes) {
    const p = m.attributes?.position?.array, n = m.attributes?.normal?.array
    const a = m.index?.array
    if (!a || !p || n?.length !== p.length) continue
    for (let i = 0; i < a.length; i++) {
      const j = 3 * a[i], k = 3 * a[i % 3 === 2 ? i - 2 : i + 1]
      // 排除尖棱。圆弧弦在两端法线上的投影应大小接近、方向相反。
      if (n[j]*n[k] + n[j+1]*n[k+1] + n[j+2]*n[k+2] < 0.8) continue
      const x = p[k] - p[j], y = p[k+1] - p[j+1], z = p[k+2] - p[j+2]
      const u = x*n[j] + y*n[j+1] + z*n[j+2], v = x*n[k] + y*n[k+1] + z*n[k+2]
      // 小角度下弦高约为投影差的 1/8。多个边同时超过 9 微米才重读。
      const diff = Math.abs(u - v)
      if (diff > 8 * 0.009 && Math.abs(u + v) < diff * 0.25 && ++count >= 6) return true
    }
  }
  return false
}

/** 限制 WebView 二次解析开销，只有原实体和已有面都保留时才采用新网格。 */
function refineCurves(occt, bytes, result) {
  const meshes = result?.meshes || []
  const size = list => list.reduce((sum, m) => sum + (m.index?.array?.length || 0) / 3, 0)
  const initial = size(meshes)
  if (!result?.success || bytes.length > 8 * 1024 * 1024 || initial > 80000 || !coarseCurves(meshes)) return result
  try {
    const fine = occt.ReadStepFile(bytes, {
      linearDeflectionType: 'absolute_value', linearDeflection: 0.003, angularDeflection: 0.15,
    })
    if (!fine?.success || fine.meshes?.length !== meshes.length) return result
    const total = size(fine.meshes)
    if (total <= initial || total > 400000) return result
    for (const [i, m] of meshes.entries()) {
      const next = fine.meshes[i]
      if (!next.index?.array?.length) return result
      const a = m.brep_faces || [], b = next.brep_faces || []
      if (a.length !== b.length || a.some((f, j) => f.last >= f.first && b[j].last < b[j].first)) return result
    }
    return fine
  } catch {
    return result
  }
}

/** 部分开壳样条按整体包围盒离散时会丢失小面。只对空索引网格尝试毫米级绝对精度。 */
export function readOcctMesh(occt, bytes) {
  const local = localBrepBytes(bytes)
  // 大型多实体文件先按完整拓扑分组。无法识别的表达仍交给原生整件读取。
  if (local.length >= 48 * 1024 * 1024) {
    try {
      const batches = readSolidBatches(occt, new TextDecoder('latin1').decode(local))
      if (batches) return batches
    } catch {
      // 某个分组不完整时丢弃全部中间结果，防止只显示前半件。
    }
  }
  const result = retryConeFaces(occt, local, occt.ReadStepFile(local, null))
  const meshes = result?.meshes || []
  if (!meshes.some(m => m.index?.array?.length === 0)) return refineCurves(occt, local, result)
  const count = list => list.filter(m => (m.index?.array?.length ?? m.attributes?.position?.array?.length ?? 0) > 0).length
  try {
    const finer = occt.ReadStepFile(local, {
      linearDeflectionType: 'absolute_value', linearDeflection: 0.01, angularDeflection: 0.25,
    })
    if (finer?.success && count(finer.meshes || []) > count(meshes)) return finer
  } catch {
    // 若细分失败，仍使用原有的可用面。
  }
  return result
}

/** HQPCB x_mm 偶发未换算 DBU；|v|≥1e4 时按 nm→mm（与后端 toMM 对齐）。 */
export function sceneMm(v) {
  const n = Number(v) || 0
  return Math.abs(n) >= 1e4 ? n / 1e6 : n
}

/**
 * 采样网格顶点 Z（忽略 |coord|>10m 的坏点），对齐 V5 prepSeatBins softTrim。
 * @returns {{ zs: number[], minZ: number, maxZ: number, maxDim: number }}
 */
function sampleLocalExtents(obj) {
  const zs = []
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  const v = new THREE.Vector3()
  obj.updateMatrixWorld(true)
  obj.traverse((o) => {
    const pos = o.isMesh && o.geometry?.getAttribute?.('position')
    if (!pos) return
    o.updateWorldMatrix(true, false)
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld)
      if (Math.abs(v.x) > 10000 || Math.abs(v.y) > 10000 || Math.abs(v.z) > 10000) continue
      zs.push(v.z)
      if (v.x < minX) minX = v.x
      if (v.y < minY) minY = v.y
      if (v.z < minZ) minZ = v.z
      if (v.x > maxX) maxX = v.x
      if (v.y > maxY) maxY = v.y
      if (v.z > maxZ) maxZ = v.z
    }
  })
  const maxDim = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-9)
  return { zs, minZ, maxZ, maxDim }
}

/** V5 centerFloor：仅当 10% 分位 Z > 1mm（主体明显高于贴装面）才落到 z=0。 */
function seatDeltaZ(zs, minZ) {
  if (!zs.length || !Number.isFinite(minZ)) return 0
  const sorted = zs.slice().sort((a, b) => a - b)
  const z10 = sorted[Math.max(0, Math.floor(sorted.length / 10))]
  const kSeatEpsMm = 1.0
  // 旧逻辑用绝对 minZ：插针/离群负Z会把整模抬飞（「悬空在天上」）
  if (z10 > kSeatEpsMm) return -z10
  return 0
}

/**
 * 本地定向：对齐 V5 orientModel / orientSeat。
 * 顺序：模型局部缩放 → 欧拉 → 单位归一 → dx/dy → z_shift → 条件落座（勿对绝对 minZ 强制贴地）。
 */
export function orientLocal(obj, step) {
  const rx = step.rx || 0
  const ry = step.ry || 0
  const rz = step.rz || 0
  const hasModelRot = Math.abs(rx) + Math.abs(ry) + Math.abs(rz) > 1e-6

  obj.rotation.set((rx * Math.PI) / 180, (ry * Math.PI) / 180, (rz * Math.PI) / 180, 'ZYX')
  obj.updateMatrixWorld(true)

  let ext = sampleLocalExtents(obj)
  // V5：边长 <0.05 视为米→毫米；过大按 µm/inch 收缩
  if (ext.maxDim < 0.05) obj.scale.multiplyScalar(1000)
  else if (ext.maxDim > 800) obj.scale.multiplyScalar(ext.maxDim > 8000 ? 0.001 : 0.0254)
  // Three 按 T·R·S 组合，缩放在模型局部轴上生效，偏移与共用网格不变。
  const scale = step.model_scale
  if (Array.isArray(scale) && scale.length === 3 && scale.every(v => Number.isFinite(v) && v > 0)) {
    obj.scale.multiply(new THREE.Vector3(...scale))
  }
  obj.updateMatrixWorld(true)

  obj.position.x += sceneMm(step.dx)
  obj.position.y += sceneMm(step.dy)
  obj.position.z += sceneMm(step.z_shift)
  obj.updateMatrixWorld(true)

  // 有 MODEL.3D 欧拉时 V5 信任 STEP 贴装面 z=0（centerFloor seatZ=false）；
  // 无旋转元数据时才按分位落座，避免插针负Z把壳体抬上天。
  if (!hasModelRot && !step.has_standoff) {
    ext = sampleLocalExtents(obj)
    obj.position.z += seatDeltaZ(ext.zs, ext.minZ)
    obj.updateMatrixWorld(true)
  }
}

const STEP_CLEAR = 0.02

/** V5 thruHoleMount：真穿板不贴板顶，插针可穿过基板。 */
function isThruHoleMount(step) {
  const so = sceneMm(step.standoff)
  const dz = sceneMm(step.dz)
  return so < -0.0254 && Math.abs(so - dz) > 0.05
}

/** 归一化到 (-180, 180]；保留 ±180（勿把 -180 收成 0，否则 RV1 等角会丢）。 */
function normDeg(a) {
  let x = Number(a) || 0
  x = ((x % 360) + 360) % 360
  if (x > 180) x -= 360
  return x
}

/**
 * 从 Board3D/From2D parts 收集 pick_id → 焊盘中心（绝对 mm）。
 * 用于校正 STEP 偏航：KiCad DIP 等模型轴向常与 footprint 差 90°，仅用 angle_deg 会对不齐焊盘。
 */
function padCenterFromPart(p) {
  const v = p.verts
  if (v && v.length >= 6) {
    let sx = 0
    let sy = 0
    let n = 0
    for (let i = 0; i + 5 < v.length; i += 6) {
      sx += v[i]
      sy += v[i + 1]
      n++
    }
    if (n) return { x: sx / n, y: sy / n }
  }
  if (p.vb && typeof atob === 'function') {
    try {
      const bin = atob(p.vb)
      const u8 = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
      const f = new Float32Array(u8.buffer)
      let sx = 0
      let sy = 0
      let n = 0
      for (let i = 0; i + 5 < f.length; i += 6) {
        sx += f[i]
        sy += f[i + 1]
        n++
      }
      if (n) return { x: sx / n, y: sy / n }
    } catch {
      /* ignore */
    }
  }
  if (p.x != null && p.y != null) return { x: p.x, y: p.y }
  return null
}

export function collectPadsByPick(sceneJson) {
  /** @type {Map<string, {x:number,y:number}[]>} */
  const map = new Map()
  const add = (id, cx, cy) => {
    if (!id || id === '0' || !Number.isFinite(cx) || !Number.isFinite(cy)) return
    if (!map.has(id)) map.set(id, [])
    const arr = map.get(id)
    if (!arr.some((q) => Math.hypot(q.x - cx, q.y - cy) < 0.05)) arr.push({ x: cx, y: cy })
  }
  for (const p of sceneJson?.parts || []) {
    if (p.kind !== 'pad') continue
    const c = padCenterFromPart(p)
    if (c) add(String(p.pick_id || ''), c.x, c.y)
  }
  for (const pad of sceneJson?.pads2d || []) {
    const rid = pad.root_id || pad.pick_id
    if (rid) add(String(rid), pad.x, pad.y)
  }
  // From2D 焊盘常无无 root_id（hqpcbx 路径）：按最近器件实例归属，供 STEP 偏航校正。
  // J4 microSD 等：信号焊盘常更靠近串联电阻，不能只比「绝对最近」；
  // 对边连接器放宽半径，并要求比次近器件明显更近或净空内独占。
  const comps = (sceneJson?.steps || []).filter((s) => s && (s.pick_id || s.id) != null)
  if (comps.length) {
    const pads = sceneJson?.pads2d || []
    const edgeLike = (s) => {
      const pkg = String(s.package || s.refdes || '').toUpperCase()
      return /USB|SD|MSD|FPC|JACK|HDMI|TYPE-?C|CONN|HEADER|JST/.test(pkg) || /^J\d/i.test(String(s.refdes || ''))
    }
    for (const pad of pads) {
      if (pad.root_id || pad.pick_id) continue
      if (!Number.isFinite(pad.x) || !Number.isFinite(pad.y)) continue
      /** @type {{ c: object, d: number }[]} */
      const ranked = []
      for (const c of comps) {
        const d = Math.hypot(pad.x - (Number(c.x) || 0), pad.y - (Number(c.y) || 0))
        ranked.push({ c, d })
      }
      ranked.sort((a, b) => a.d - b.d)
      const nearest = ranked[0]
      if (!nearest) continue
      const second = ranked[1]
      const lim = edgeLike(nearest.c) ? 14 : 10
      if (nearest.d > lim) continue
      // 边连接器：即使电阻稍近，只要焊盘仍在连接器近场且明显成组，优先归连接器
      let best = nearest.c
      if (edgeLike(nearest.c) || (second && edgeLike(second.c))) {
        const edgeCand = ranked.find((r) => edgeLike(r.c) && r.d <= 14)
        if (edgeCand && (!second || edgeCand.d <= second.d + 4.5 || edgeCand.d < 7)) {
          best = edgeCand.c
        }
      }
      add(String(best.pick_id || best.id), pad.x, pad.y)
    }
  }
  return map
}

/**
 * 采网格局部坐标（可选只保留低 Z 作针脚）。
 * @returns {number[][]} [x,y] 列表
 */
function sampleLocalXY(obj, maxN = 100, lowZOnly = false) {
  const raw = []
  const v = new THREE.Vector3()
  obj.updateMatrixWorld(true)
  obj.traverse((o) => {
    const pos = o.isMesh && o.geometry?.getAttribute?.('position')
    if (!pos) return
    const step = Math.max(1, Math.floor(pos.count / 50))
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i)
      o.localToWorld(v)
      obj.worldToLocal(v)
      if (Math.abs(v.x) > 10000 || Math.abs(v.y) > 10000 || Math.abs(v.z) > 10000) continue
      raw.push([v.x, v.y, v.z])
    }
  })
  if (raw.length < 4) return raw.map((p) => [p[0], p[1]])
  let use = raw
  if (lowZOnly) {
    const zs = raw.map((p) => p[2]).sort((a, b) => a - b)
    const zCut = zs[Math.min(zs.length - 1, Math.max(3, Math.floor(zs.length * 0.18)))]
    const pins = raw.filter((p) => p[2] <= zCut + 1e-6)
    use = pins.length >= 4 ? pins : raw
  }
  const out = []
  const stride = Math.max(1, Math.floor(use.length / maxN))
  for (let i = 0; i < use.length && out.length < maxN; i += stride) out.push([use[i][0], use[i][1]])
  return out
}

/**
 * 采贴装针脚附近的局部 XY（低 Z 簇），避免壳体网格主导偏航（P1 端子/RV 电位器）。
 * 不做 XY 平移，仅用于选角。
 */
function samplePinLocalXY(obj, maxN = 100) {
  return sampleLocalXY(obj, maxN, true)
}

/** 壳体/整体采样：用全网格，判断边连接器内外侧。 */
function sampleBodyLocalXY(obj, maxN = 80) {
  return sampleLocalXY(obj, maxN, false)
}

/**
 * 变换后局部点的板面质心（相对器件原点）。
 * 用于拒绝「焊盘误差略降但壳体翻到板内」的候选（USB-C 等边连接器）。
 */
function yawPlanarCentroid(localPts, yaw, flipY) {
  if (!localPts?.length) return { x: 0, y: 0 }
  const rad = (yaw * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  let sx = 0
  let sy = 0
  for (let [lx, ly] of localPts) {
    if (flipY) ly = -ly
    sx += lx * c - ly * s
    sy += lx * s + ly * c
  }
  const n = localPts.length
  return { x: sx / n, y: sy / n }
}

/**
 * 偏航：XY 固定用数据库 x/y；角默认 angle_deg（对齐 V5 placeMesh，不改写库角）。
 * 仅当板角下针脚明显对不齐、且 ±90/180 能明显贴合、且壳体不翻到对侧时才改角
 *（KiCad 部分 STEP 相对 footprint 差 90°，如 P1 端子；不改坐标）。
 * @returns {{ yaw: number, flipY: boolean }}
 */
export function bestYawAlign(local, step, padsAbs) {
  const base = Number(step.angle) || 0
  const padsRel = (padsAbs || [])
    .map((p) => [p.x - sceneMm(step.x), p.y - sceneMm(step.y)])
    // 仅用封装近场焊盘；过大半径会把邻件焊盘算进来
    .filter(([dx, dy]) => Math.hypot(dx, dy) < 12)
  if (padsRel.length < 2) return { yaw: base, flipY: false }

  const localPts = samplePinLocalXY(local)
  if (localPts.length < 4) return { yaw: base, flipY: false }

  // 壳体采样用全网格（USB-C 低 Z 针脚在舌侧，不能代表外壳悬出方向）
  const bodyPts = sampleBodyLocalXY(local)
  if (bodyPts.length < 4) return { yaw: base, flipY: false }

  const score = (yaw, flipY) => {
    const rad = (yaw * Math.PI) / 180
    const c = Math.cos(rad)
    const s = Math.sin(rad)
    let err = 0
    for (const [px, py] of padsRel) {
      let nearest = Infinity
      for (let [lx, ly] of localPts) {
        if (flipY) ly = -ly
        const wx = lx * c - ly * s
        const wy = lx * s + ly * c
        const d = Math.hypot(wx - px, wy - py)
        if (d < nearest) nearest = d
      }
      err += nearest
    }
    return err
  }

  const baseErr = score(base, false)
  const good = Math.max(2.0, 0.9 * padsRel.length)
  if (baseErr <= good) return { yaw: base, flipY: false }

  const baseBody = yawPlanarCentroid(bodyPts, base, false)
  const basePad = {
    x: padsRel.reduce((a, p) => a + p[0], 0) / padsRel.length,
    y: padsRel.reduce((a, p) => a + p[1], 0) / padsRel.length,
  }
  // 板角下壳体相对焊盘质心的方向（边连接器：壳体应在焊盘外侧 / 板外）
  const baseOutX = baseBody.x - basePad.x
  const baseOutY = baseBody.y - basePad.y
  const baseOutLen = Math.hypot(baseOutX, baseOutY)

  const sameOutside = (yaw, flipY) => {
    if (baseOutLen < 0.8) return true // 板角无清晰内外侧，不拦截
    const body = yawPlanarCentroid(bodyPts, yaw, flipY)
    const outX = body.x - basePad.x
    const outY = body.y - basePad.y
    // 主悬出轴同号且分量不塌缩。点积会被次轴淹没：
    // J1 USB-C 在 -90°+flipY 时 X（板外）反号、Y 仍同号 → 点积仍为正，壳体翻进板内。
    if (Math.abs(baseOutX) >= Math.abs(baseOutY)) {
      return outX * baseOutX > 0 && Math.abs(outX) >= 0.35 * Math.abs(baseOutX)
    }
    return outY * baseOutY > 0 && Math.abs(outY) >= 0.35 * Math.abs(baseOutY)
  }

  let best = { yaw: base, flipY: false }
  let bestErr = baseErr
  for (const flipY of [false, true]) {
    for (const yaw of [base, base + 90, base - 90, base + 180].map(normDeg)) {
      if (!sameOutside(yaw, flipY)) continue
      // flipY/改角代价要够大：焊盘误差略降不能压过库角与板外侧向（对齐 V5 placeMesh）
      const err = score(yaw, flipY) + (flipY ? 1.2 : 0) + (yaw !== base ? 0.6 : 0)
      if (err < bestErr) {
        bestErr = err
        best = { yaw, flipY }
      }
    }
  }
  if (bestErr > Math.max(good, baseErr * 0.65)) return { yaw: base, flipY: false }
  if (baseErr - bestErr < Math.max(0.5, 0.25 * padsRel.length)) return { yaw: base, flipY: false }
  return best
}

/** @deprecated 用 bestYawAlign */
export function bestYawDeg(local, step, padsAbs) {
  return bestYawAlign(local, step, padsAbs).yaw
}

/**
 * 在 root 局部坐标采 Z（已含翻面/偏航，尚未靠世界平移纠偏）。
 * 贴装面应在 z≈0：顶面壳体 z>0、插针 z<0；底面翻后壳体 z<0、插针 z>0（进板）。
 */
function sampleZsRelativeToRoot(root) {
  const zs = []
  const v = new THREE.Vector3()
  root.updateMatrixWorld(true)
  root.traverse((o) => {
    const pos = o.isMesh && o.geometry?.getAttribute?.('position')
    if (!pos) return
    const step = Math.max(1, Math.floor(pos.count / 60))
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i)
      o.localToWorld(v)
      root.worldToLocal(v)
      if (Math.abs(v.z) > 10000) continue
      zs.push(v.z)
    }
  })
  return zs
}

/**
 * 求贴装面相对 root 的 Z。
 * 底面翻后壳体在 -Z、插针进板为 +Z：用壳体朝板一侧最高点，绝不用针尖 z90
 *（否则整模被往 -Z 拽，表现为「和底层脱离」）。
 */
function seatLocalZ(zs, onBot) {
  if (!zs.length) return 0
  const sorted = zs.slice().sort((a, b) => a - b)
  const near = sorted.filter((z) => Math.abs(z) < 1.25)
  if (near.length >= 3) return near[Math.floor(near.length / 2)]
  const z10 = sorted[Math.max(0, Math.floor(sorted.length / 10))]
  const z50 = sorted[Math.floor(sorted.length / 2)]
  if (onBot) {
    // 贴装面 ≈ 翻面后 z≤0.5 的点集最高点（壳体贴板侧，不含深入板内的长针）
    const bodyish = sorted.filter((z) => z <= 0.5)
    if (bodyish.length >= 3) return bodyish[bodyish.length - 1]
    if (Math.abs(z50) < 3) return z50
    return 0
  }
  // 顶面短脚：可用 z10；长插针信任局部 0
  if (z50 - z10 > 2.0) return 0
  return z10
}

export function placeOnBoard(local, step, boardThick, padsAbs) {
  const root = new THREE.Group()
  root.add(local)
  // layer_id 暗示底层时也当底面（部分库 mirrored 标志缺失）
  const onBot = !!step.mirrored || !!step.on_bot
  const thick = boardThick || 1.6
  if (onBot) {
    // 在欧拉角和局部偏移外层翻面，使偏移、法线和顶点一起变换。
    root.scale.set(1, -1, -1)
  }
  // XY/旋转以数据库实例为准（x/y/angle_deg），不做焊盘质心平移
  let yaw = Number(step.angle) || 0
  if (!step.has_standoff && padsAbs?.length) {
    const align = bestYawAlign(local, step, padsAbs)
    yaw = align.yaw
    if (align.flipY) local.scale.y *= -1
  }
  // 顶：板顶 z=thick；底：板底 z=0。V5 placeMesh zBase。
  const zBase = onBot ? -STEP_CLEAR : thick + STEP_CLEAR
  root.position.set(sceneMm(step.x), sceneMm(step.y), zBase)
  root.rotation.z = (yaw * Math.PI) / 180
  root.updateMatrixWorld(true)

  // 底面始终贴板底；顶面通孔（真穿板）不强制贴顶，避免壳体被拽到板面
  if (!step.has_standoff && (onBot || !isThruHoleMount(step))) {
    const zs = sampleZsRelativeToRoot(root)
    const seat = seatLocalZ(zs, onBot)
    if (Number.isFinite(seat)) root.position.z = zBase - seat
  }

  const pick = stepPickId(step)
  root.userData.part = {
    kind: 'step',
    name: `step_${step.refdes || pick}`,
    pick_id: pick,
    refdes: step.refdes,
    package: step.package,
    selectable: true,
    layer_id: step.layer_id,
  }
  root.traverse((o) => {
    if (o.isMesh) o.userData.part = root.userData.part
  })
  return root
}

async function fetchStepBytes(url, getToken, comDefId) {
  const headers = {}
  if (getToken) {
    const t = await getToken()
    if (t) headers.Authorization = `Bearer ${t}`
  }
  const res = await fetch(url, { headers })
  if (!res.ok) {
    const t = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status} ${t.slice(0, 60)}`)
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase()
  const buf = new Uint8Array(await res.arrayBuffer())
  if (buf.length < 32) throw new Error('empty body')
  if (ct.includes('json') || buf[0] === 0x7b) throw new Error('got JSON not STEP')
  // 仍是 ZIP：前端兜底解压（服务端应已 unwrap；兼容旧 midplatform）
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    const raw = await unzipStepClient(buf)
    if (raw) return raw
  }
  return buf
}

/** 浏览器端 ZIP 兜底（仅取第一个 .step/.stp）。 */
async function unzipStepClient(u8) {
  if (typeof DecompressionStream === 'undefined') return null
  try {
    // 动态 import fflate 可能没有；用简易 PK 扫描找 stored 条目
    // 多数 PCBSTEP 为 store(0) 或 deflate；优先找 .step 文件名
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
    let off = 0
    while (off + 30 < u8.length) {
      if (view.getUint32(off, true) !== 0x04034b50) break
      const method = view.getUint16(off + 8, true)
      const comp = view.getUint32(off + 18, true)
      const nameLen = view.getUint16(off + 26, true)
      const extraLen = view.getUint16(off + 28, true)
      const name = new TextDecoder().decode(u8.subarray(off + 30, off + 30 + nameLen))
      const dataStart = off + 30 + nameLen + extraLen
      const data = u8.subarray(dataStart, dataStart + comp)
      off = dataStart + comp
      const lower = name.toLowerCase()
      if (!lower.endsWith('.step') && !lower.endsWith('.stp') && !lower.includes('step')) {
        if (off < u8.length) continue
        break
      }
      if (method === 0) return data
      if (method === 8 && typeof DecompressionStream !== 'undefined') {
        const ds = new DecompressionStream('deflate-raw')
        const stream = new Blob([data]).stream().pipeThrough(ds)
        const ab = await new Response(stream).arrayBuffer()
        return new Uint8Array(ab)
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

/**
 * 按封装去重后渐进装载。
 * @param {object} opts
 * @param {(obj: THREE.Object3D) => void} opts.onInstance 每贴装一只器件回调（可立即上屏）
 * @param {number} [opts.firstWaveDefs] 首波三角化的封装数（快显）
 */
export async function loadStepInstances(opts) {
  const {
    steps,
    boardThick,
    urlOf,
    getToken,
    onProgress,
    onInstance,
    onError,
    padsByPick,
    firstWaveDefs = 12,
    maxDefs = Infinity,
    concurrencyDownload = 4,
    signal,
  } = opts

  const list = (steps || []).filter((s) => s.has_step && stepDefId(s))
  /** @type {Map<string, object[]>} */
  const byDef = new Map()
  for (const s of list) {
    const id = stepDefId(s)
    if (!byDef.has(id)) byDef.set(id, [])
    byDef.get(id).push(s)
  }

  // 出现次数多、体积小的优先（体感更快出模）
  const defs = [...byDef.entries()]
    .map(([id, insts]) => ({
      id,
      insts,
      bytes: Number(insts[0].step_bytes) || 0,
      n: insts.length,
    }))
    .sort((a, b) => b.n - a.n || a.bytes - b.bytes)
    .slice(0, maxDefs)

  const totalDefs = defs.length
  let doneDefs = 0
  let failDefs = 0
  let placed = 0
  const report = (extra = '') => {
    onProgress?.(`STEP 封装 ${doneDefs}/${totalDefs} · 器件 ${placed}` + (failDefs ? ` · 失败 ${failDefs}` : '') + (extra ? ` · ${extra}` : ''))
  }
  const wave1 = defs.slice(0, firstWaveDefs)
  const wave2 = defs.slice(firstWaveDefs)

  async function placeFromResult(d, result) {
    const tpl = buildStepGroup(result)
    if (!tpl.children.length) throw new Error('no mesh')
    for (const s of d.insts) {
      if (signal?.aborted) return
      const local = tpl.clone(true)
      local.traverse((o) => {
        if (o.isMesh && o.material) o.material = o.material.clone()
      })
      orientLocal(local, s)
      const pads = padsByPick?.get?.(stepPickId(s)) || padsByPick?.get?.(String(s.pick_id)) || null
      const root = placeOnBoard(local, s, boardThick, pads)
      placed++
      onInstance?.(root)
    }
  }

  // 瘦包：meshByDefGzip 预烘焙，跳过 occt/WASM/STEP 下载
  const bakedIds = new Set(Object.keys((globalThis.__PCBVIEW__ || {}).meshByDefGzip || {}))
  const allBaked = defs.length > 0 && defs.every((d) => bakedIds.has(d.id))
  if (allBaked) {
    report('预烘焙网格')
    for (const d of [...wave1, ...wave2]) {
      if (signal?.aborted) break
      try {
        await new Promise((r) => setTimeout(r, 0))
        const result = await meshResultFromCfg(d.id)
        if (!result) throw new Error('baked mesh missing')
        await placeFromResult(d, result)
      } catch (e) {
        failDefs++
        onError?.(d.id, e)
        console.warn('[Board3D STEP] baked', d.id, e)
      } finally {
        doneDefs++
        report()
      }
    }
    onProgress?.(
      placed
        ? `STEP 完成 ${placed} 只` + (failDefs ? `（${failDefs} 封装失败）` : '')
        : failDefs
          ? `STEP 失败 ${failDefs}/${totalDefs}`
          : 'STEP 无实例'
    )
    return { placed, failDefs, totalDefs }
  }

  /** @type {Map<string, Uint8Array>} */
  const blobs = new Map()

  async function downloadOne(d) {
    if (signal?.aborted || blobs.has(d.id)) return
    try {
      // urlOf 可为 async（离线 gzip STEP 需先解压）
      const url = await Promise.resolve(urlOf(d.id))
      if (!url) throw new Error('empty STEP url')
      const buf = await fetchStepBytes(url, getToken, d.id)
      blobs.set(d.id, buf)
    } catch (e) {
      failDefs++
      onError?.(d.id, e)
      console.warn('[Board3D STEP] download', d.id, e)
    }
  }

  async function downloadMany(list) {
    let i = 0
    async function worker() {
      while (i < list.length) {
        if (signal?.aborted) return
        const d = list[i++]
        await downloadOne(d)
      }
    }
    const n = Math.min(concurrencyDownload, list.length || 1)
    await Promise.all(Array.from({ length: n }, () => worker()))
  }

  report('首波下载')
  await downloadMany(wave1)
  if (signal?.aborted) return { placed: 0, failDefs, totalDefs }

  report('首波解析')

  async function tessAndPlace(d) {
    const baked = await meshResultFromCfg(d.id)
    if (baked) {
      try {
        await placeFromResult(d, baked)
      } catch (e) {
        failDefs++
        onError?.(d.id, e)
        console.warn('[Board3D STEP] baked', d.id, e)
      } finally {
        doneDefs++
        report()
      }
      return
    }
    const buf = blobs.get(d.id)
    if (!buf) {
      doneDefs++
      report()
      return
    }
    try {
      // 让出主线程一帧，避免连续 ReadStepFile 卡死旋转/点击
      await new Promise((r) => setTimeout(r, 0))
      if (signal?.aborted) return
      // XML 壳体已经离散，单独显示时无需依赖 OCCT 或 WASM。
      const result = assemblyMesh(buf) ?? readOcctMesh(await loadOcct(), buf)
      if (!result || result.success === false) throw new Error('parse fail')
      await placeFromResult(d, result)
    } catch (e) {
      failDefs++
      onError?.(d.id, e)
      console.warn('[Board3D STEP] tess', d.id, e)
    } finally {
      doneDefs++
      report()
    }
  }

  for (const d of wave1) {
    if (signal?.aborted) break
    await tessAndPlace(d)
  }

  // 后续模型分批下载和释放，避免固定上限遗漏器件或并发重复请求。
  blobs.clear()
  const batch = Math.max(1, concurrencyDownload * 2)
  for (let i = 0; i < wave2.length && !signal?.aborted; i += batch) {
    const chunk = wave2.slice(i, i + batch)
    await downloadMany(chunk)
    for (const d of chunk) {
      if (signal?.aborted) break
      await tessAndPlace(d)
      blobs.delete(d.id)
    }
  }

  onProgress?.(
    placed
      ? `STEP 完成 ${placed} 只` + (failDefs ? `（${failDefs} 封装失败）` : '')
      : (failDefs ? `STEP 全部失败（${failDefs}）` : '无 STEP'),
  )
  return { placed, failDefs, totalDefs }
}
