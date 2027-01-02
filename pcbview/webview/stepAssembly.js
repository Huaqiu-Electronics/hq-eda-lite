import { Matrix4, Vector3 } from 'three'

// child 矩阵已经包含子件到父件的单位变换。仅在根节点换算为毫米。
function placements(text) {
  const header = text.slice(0, text.indexOf('<shell'))
  const products = new Map(), shapes = new Map(), instances = new Map()
  let root, shape
  for (const [, tag, fields] of header.matchAll(/<(step-assembly|product|shape|child)\b([^>]*)>/g)) {
    const a = Object.fromEntries([...fields.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]))
    if (tag === 'step-assembly') root = a.root
    if (tag === 'product') products.set(a.id, a.shape)
    if (tag === 'shape') {
      shape = { shells: a.shell?.trim().split(/\s+/) ?? [], children: [], inch: /^in\b/i.test(a.unit) }
      shapes.set(a.id, shape)
    }
    if (tag === 'child' && shape) {
      const m = new Matrix4()
      if (a.xform) {
        const values = a.xform.trim().split(/\s+/).map(Number)
        if (values.length !== 16 || !values.every(Number.isFinite)) throw Error('Invalid assembly transform')
        m.fromArray(values)
      }
      shape.children.push([a.ref, m])
    }
  }
  const first = shapes.get(products.get(root) ?? root)
  if (!first) return null
  let budget = 100000
  // 同一形状可在装配中多次出现，按当前递归路径防环。
  const path = new Set()
  function visit(node, matrix) {
    if (!node || path.has(node) || path.size >= 128 || --budget < 0) throw Error('Invalid assembly tree')
    path.add(node)
    for (const id of node.shells) {
      if (!instances.has(id)) instances.set(id, [])
      instances.get(id).push(matrix)
    }
    for (const [ref, m] of node.children) visit(shapes.get(ref), matrix.clone().multiply(m))
    path.delete(node)
  }
  const unit = first.inch ? 25.4 : 1
  visit(first, new Matrix4().makeScale(unit, unit, unit))
  return instances
}

/** Cadence BRD 的 step-assembly 已按 shell 离散，不是 ISO-10303-21 文本。 */
export function assemblyMesh(bytes) {
  const decoder = new TextDecoder()
  if (!decoder.decode(bytes.subarray(0, 8192)).includes('<step-assembly')) return null
  const text = decoder.decode(bytes)
  const instances = placements(text)
  const meshes = []
  // 各壳体的索引都从零开始。只读顶点、面和颜色，不解释 XML 外部引用。
  for (const [, attrs, shell] of text.matchAll(/<shell\b([^>]*)>([\s\S]*?)<\/shell>/gi)) {
    const pos = [], idx = []
    for (const [, point] of shell.matchAll(/<v\s+p="([^"]+)"/gi)) {
      const xyz = point.trim().split(/\s+/).map(Number)
      if (xyz.length !== 3 || !xyz.every(Number.isFinite)) throw Error('Invalid assembly vertex')
      pos.push(...xyz)
    }
    const rgb = (fields) => fields.match(/\bcolor="([0-9a-f]{6})"/i)?.[1]
    const decode = (hex) => hex?.match(/../g).map(v => parseInt(v, 16) / 255)
    const base = rgb(attrs)
    let active = base
    const ranges = []
    // 按三角形序号记录每段面色，复用 STEP 的分色与材质合并逻辑。
    for (const [, face, facets] of shell.matchAll(/<f\s+v="([^"]+)"|(<\/?facets\b[^>]*>)/gi)) {
      if (facets) {
        active = rgb(facets) ?? base
        continue
      }
      const ids = face.trim().split(/\s+/).map(Number)
      if (ids.length < 3 || !ids.every(i => Number.isInteger(i) && i >= 0 && i < pos.length / 3)) continue
      const first = idx.length / 3
      for (let i = 2; i < ids.length; ++i) idx.push(ids[0], ids[i - 1], ids[i])
      const last = idx.length / 3 - 1
      const prev = ranges[ranges.length - 1]
      if (prev && prev.hex === active) prev.last = last
      else ranges.push({ first, last, hex: active })
    }
    if (!idx.length) continue
    const color = decode(ranges.length === 1 ? ranges[0].hex : base)
    const brep_faces = ranges.length <= 1 ? undefined :
      ranges.map(({ first, last, hex }) => ({ first, last, color: decode(hex) }))
    const id = attrs.match(/\bid="([^"]+)"/)?.[1]
    const v = new Vector3()
    for (const matrix of instances?.get(id) ?? (instances ? [] : [new Matrix4()])) {
      const array = new Array(pos.length)
      for (let i = 0; i < pos.length; i += 3) v.fromArray(pos, i).applyMatrix4(matrix).toArray(array, i)
      meshes.push({ color, brep_faces, attributes: { position: { array } }, index: { array: idx } })
    }
  }
  return { success: meshes.length > 0, meshes }
}
