/**
 * 将大 STEP 按并列实体或装配分支送入 OCCT，限制 WASM 同时展开的拓扑数量。
 * 每批沿用源文件单位、产品树、坐标架和色表。不能完整识别时回退到整件读取。
 */
const refs = s => Array.from(s.matchAll(/'[^']*'|#(\d+)/g), m => Number(m[1])).filter(Boolean)
const assigned = (s, type) => s?.slice(s.indexOf('=') + 1).trimStart().startsWith(type)

/** 单字节文本与源字节一一对应。实体索引只保留原文切片，按需展开引用。 */
function indexStep(text) {
  const start = /\bDATA\s*;/i.exec(text)
  if (!start || /MAPPED_ITEM/i.test(text)) return
  const head = start.index + start[0].length
  const geometry = new Set()
  const records = [], breps = [], colors = [], styles = [], links = [], definitions = [], edges = []
  const entities = /#(\d+)\s*=\s*(\w*)\s*(?:[^'\/;]|'(?:''|[^'])*'|\/\*[\s\S]*?\*\/)*;/g
  entities.lastIndex = head
  for (let m; (m = entities.exec(text));) {
    const id = Number(m[1])
    // 稀疏超大编号不建立数组索引。
    if (!id || id > 8000000 || records[id]) return
    records[id] = m[0]
    switch (m[2]) {
      case 'MANIFOLD_SOLID_BREP':
      case 'BREP_WITH_VOIDS':
      case 'SHELL_BASED_SURFACE_MODEL':
      case 'FACE_BASED_SURFACE_MODEL': geometry.add(id); break
      case 'ADVANCED_BREP_SHAPE_REPRESENTATION': breps.push(id); break
      case 'MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION': colors.push(id); break
      case 'STYLED_ITEM': styles.push([id, refs(m[0]).at(-1)]); break
      case 'SHAPE_REPRESENTATION_RELATIONSHIP': links.push(id); break
      case 'SHAPE_DEFINITION_REPRESENTATION': definitions.push(id); break
      case 'CONTEXT_DEPENDENT_SHAPE_REPRESENTATION': edges.push(id); break
    }
  }
  if (!definitions.length || (styles.length && !colors.length)) return
  return { head, records, geometry, styles, colors, definitions, edges, links, breps }
}

/** 在独立实体或子件上分批，保留每个子件到根的所有变换，包括父子表达逆序的文件。 */
function planBatches({ records, definitions, edges, links, breps }) {
  const get = id => refs(records[id]).slice(1)
  if (!edges.length) {
    if (breps.length !== 1 || definitions.length !== 1 || links.length > 1) return
    const [brep] = breps, [definition] = definitions
    const target = get(definition).at(-1)
    if (target !== brep && (!links.length || !get(links[0]).includes(brep) || !get(links[0]).includes(target))) return
    const items = get(brep), context = items.pop()
    if (items.length < 2 || !items.every(i => assigned(records[i], 'MANIFOLD_SOLID_BREP'))) return
    // 首批额外保留原产品中的独立表面壳，后续批次不重复引用该壳体。
    return { items, brep, init(start, overrides) {
      if (start && links.length) overrides.set(definition, records[definition].replace(/#\d+(\s*\)\s*;)/, '#' + brep + '$1'))
      return start ? [definition, context] : [definition, context, ...links]
    } }
  }
  const byProduct = new Map(), byShape = new Map(), parents = new Map()
  for (const id of definitions) {
    const [pds, shape] = get(id), product = get(pds).at(-1)
    if (!product || byProduct.has(product) || byShape.has(shape)) return
    byProduct.set(product, id)
    byShape.set(shape, product)
  }
  for (const id of edges) {
    const pds = get(id)[1], occurrence = get(pds).at(-1)
    const [parent, child] = get(occurrence)
    if (!byProduct.has(child) || !byProduct.has(parent) || parents.has(child)) return
    parents.set(child, { parent, id })
  }
  const items = [], covered = new Set()
  for (const link of links) {
    const shapes = get(link)
    let child = byShape.get(shapes[0]) || byShape.get(shapes[1])
    if (!child) return
    const branch = [link, byProduct.get(child)]
    covered.add(child)
    // 路径上的坐标架由原始上下文关系引用，禁止重复应用变换。
    while (parents.has(child)) {
      if (branch.length > 512) return
      const { parent, id } = parents.get(child)
      covered.add(parent)
      branch.push(id, byProduct.get(parent))
      child = parent
    }
    items.push(branch)
  }
  if (items.length < 2 || covered.size !== definitions.length) return
  return { items, init: () => [] }
}

/** 只替换引用列表，正文和名称保持原编码。 */
function subset(line, items) {
  return line.replace(/\(\s*#\d+(?:\s*,\s*#\d+)*\s*\)/, '(' + items.map(n => '#' + n).join(',') + ')')
}

export function readSolidBatches(occt, text) {
  const data = indexStep(text)
  if (!data) return
  const plan = planBatches(data)
  if (!plan) return
  const { head, records, geometry, styles, colors } = data
  const { items, init, brep } = plan
  const meshes = []
  const palette = colors.map(id => [id, refs(records[id]).slice(1, -1)])
  const table = new TextDecoder('latin1').decode(Uint8Array.from({ length: 256 }, (_, i) => i))
  const bytes = new Map(Array.from(table, (c, i) => [c, i]))
  for (let cursor = 0; cursor < items.length;) {
    const start = cursor
    const selected = new Set(brep ? [brep] : [])
    const overrides = new Map()
    const visit = stack => {
      while (stack.length) {
        const id = stack.pop()
        if (selected.has(id)) continue
        const line = overrides.get(id) || records[id]
        if (!line) throw Error('STEP reference #' + id)
        selected.add(id)
        geometry.delete(id)
        for (const ref of refs(line)) if (!selected.has(ref)) stack.push(ref)
      }
    }
    visit(init(start, overrides))
    do {
      const item = items[cursor++]
      visit(brep ? [item] : item.slice())
    } while (cursor < items.length && selected.size < 105000)
    if (brep) overrides.set(brep, subset(records[brep], items.slice(start, cursor)))
    // 样式从 STYLED_ITEM 反向引用几何面，不能按编号范围截断。
    const paint = new Set(styles.filter(([, target]) => selected.has(target)).map(([id]) => id))
    for (const [id, list] of palette) {
      const keep = list.filter(i => paint.has(i))
      if (!keep.length) continue
      if (keep.length !== list.length) overrides.set(id, subset(records[id], keep))
      visit([id])
    }
    const lines = [text.slice(0, head)]
    for (const id of selected) lines.push(overrides.get(id) || records[id])
    lines.push('ENDSEC;', 'END-ISO-10303-21;')
    const str = lines.join('\n')
    const raw = new Uint8Array(str.length)
    for (let i = 0; i < str.length; i++) raw[i] = str.charCodeAt(i) < 128 ? str.charCodeAt(i) : bytes.get(str[i])
    const part = occt.ReadStepFile(raw, null)
    if (!part?.success || !part.meshes?.some(m => m.index?.array?.length >= 3)) return
    meshes.push(...part.meshes)
  }
  // 若仍有未触达的独立壳体，不能把部分几何当作完整装配返回。
  if (geometry.size) return
  return { success: true, meshes }
}
