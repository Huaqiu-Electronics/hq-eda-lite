import { Matrix3, Matrix4, Vector3 } from 'three'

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
      shape = { shells: a.shell?.trim().split(/\s+/) ?? [], children: [], unit: a.unit?.trim().split(/\s+/)[0].toLowerCase() }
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
  // 根装配决定外部长度单位，子件的单位比例已经包含在 xform 中。
  const unit = first.unit === 'cm' ? 10 : first.unit === 'm' ? 1000 :
    ['in', 'inch', 'inches'].includes(first.unit) ? 25.4 : 1
  visit(first, new Matrix4().makeScale(unit, unit, unit))
  return instances
}

// 数字按双精度读入。极小坐标仍占原索引，非法顶点只使引用它的面失效。
function vector(text) {
  const xyz = text?.trim().split(/\s+/).map(Number)
  return xyz?.length === 3 && xyz.every(Number.isFinite) ? new Vector3(...xyz) : null
}

// 面的角点法线按面内顶点顺序排列。缺失或不完整时整面回退，不借用邻面的方向。
function directions(tags, face, points, ids) {
  const corners = []
  for (const [, value] of tags.matchAll(/<n\s+d="([^"]*)"\s*\/>/gi)) {
    const n = vector(value)
    if (n?.lengthSq() > 1e-12) corners.push(n.normalize())
    else break
  }
  if (corners.length === ids.length) return corners
  let n = vector(face)
  if (!(n?.lengthSq() > 1e-12)) {
    const [a, b, c] = ids.map(i => points[i])
    n = new Vector3().subVectors(b, a).cross(new Vector3().subVectors(c, a))
  }
  return Array(ids.length).fill(n.normalize())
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
    const points = [], pos = [], normals = [], idx = []
    for (const [, attrs] of shell.matchAll(/<v\b([^>]*)>/gi)) {
      points.push(vector(attrs.match(/\bp="([^"]*)"/i)?.[1]))
    }
    // 棱边两侧可共用同一坐标但具有不同法线。仅在坐标和方向都相同时复用索引。
    const vertices = new Map()
    function vertex(id, n) {
      const key = [id, n.x, n.y, n.z].join(',')
      if (vertices.has(key)) return vertices.get(key)
      const index = pos.length / 3
      vertices.set(key, index)
      points[id].toArray(pos, pos.length)
      n.toArray(normals, normals.length)
      return index
    }
    const rgb = (fields) => fields.match(/\bcolor="([0-9a-f]{6})"/i)?.[1]
    const decode = (hex) => hex?.match(/../g).map(v => parseInt(v, 16) / 255)
    const base = rgb(attrs)
    let active = base
    const ranges = []
    // 按三角形序号记录每段面色，复用 STEP 的分色与材质合并逻辑。
    const faces = /<f\s+v="([^"]+)"([^>]*)>((?:\s*<n\s+d="[^"]*"\s*\/>)*)|(<\/?facets\b[^>]*>)/gi
    for (const [, face, props, tags, facets] of shell.matchAll(faces)) {
      if (facets) {
        active = rgb(facets) ?? base
        continue
      }
      const ids = face.trim().split(/\s+/).map(Number)
      if (ids.length < 3 || !ids.every(i => Number.isInteger(i) && points[i])) continue
      const ns = directions(tags, props.match(/\bfn="([^"]+)"/i)?.[1], points, ids)
      const corners = ids.map((id, i) => vertex(id, ns[i]))
      const first = idx.length / 3
      for (let i = 2; i < corners.length; ++i) idx.push(corners[0], corners[i - 1], corners[i])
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
      const array = new Array(pos.length), normal = new Array(normals.length)
      // 子件可以有非等比缩放，法线随逆转置变换，不能直接乘顶点矩阵。
      const transform = new Matrix3().getNormalMatrix(matrix)
      for (let i = 0; i < pos.length; i += 3) {
        v.fromArray(pos, i).applyMatrix4(matrix).toArray(array, i)
        v.fromArray(normals, i).applyNormalMatrix(transform).toArray(normal, i)
      }
      meshes.push({ color, brep_faces, attributes: { position: { array }, normal: { array: normal } }, index: { array: idx } })
    }
  }
  return { success: meshes.length > 0, meshes }
}
