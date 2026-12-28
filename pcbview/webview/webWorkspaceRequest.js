// Only the constraints plugin may translate these resources to Lite HTTP routes.
// SQL in a desktop query is never forwarded to the browser server.
const sections = ['nets', 'netClass', 'netClassClass', 'diffPair', 'netGroup', 'pinPair', 'matchGroup']
const rules = ['width', 'diff', 'spacing', 'via', 'board', 'component', 'smd', 'length']

// V5 提交整页，Lite 只接受增量。按存储值比较，避免把展示层的继承规则写成显式规则。
function constraintDelta(payload, snapshot) {
  if (!snapshot || !snapshot.revision || snapshot.revision !== payload.revision)
    throw new Error('约束版本已变化，请重新读取')
  if (snapshot.readOnly || !snapshot.canWrite) throw new Error('当前约束页面只读')
  const remaining = new Map(snapshot.rows.map(row => [row.id, row]))
  // 只有带页面标识的完整 Apply 才允许按缺行删除。网络身份由工程维护。
  const manage = snapshot.manageRecords && snapshot.section !== 'nets' &&
    payload.section === snapshot.section && payload.operation === 'apply'
  const groups = manage && snapshot.manageMembers
  const pairs = manage && snapshot.section === 'pinPair'
  const matrix = manage && snapshot.section === 'netClassClass'
  const changes = [], members = [], added = [], renamed = []
  for (const row of payload.rows) {
    if (groups && (typeof row?.name !== 'string' || typeof row.member !== 'string'))
      throw new Error('分组记录缺少名称或成员')
    if (pairs && (typeof row?.pinpair !== 'string' || typeof row.netid !== 'string'))
      throw new Error('引脚对缺少名称或网络')
    if (matrix && (typeof row?.netclass1 !== 'string' || typeof row.netclass2 !== 'string'))
      throw new Error('类间矩阵缺少网络类')
    if (manage && row.id === '') {
      const fields = Object.fromEntries(snapshot.writeFields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]))
      if (pairs) added.push({ name: row.pinpair, netId: row.netid, fields })
      else if (matrix) added.push({ netclass1: row.netclass1, netclass2: row.netclass2, fields })
      else added.push({ name: row.name, members: memberIds(row.member), fields })
      continue
    }
    const original = remaining.get(row?.id)
    if (!original) throw new Error('约束记录新增、重复或已失效，请核对后重试')
    if (matrix && (original.netclass1 !== row.netclass1 || original.netclass2 !== row.netclass2))
      throw new Error('类间矩阵不能替换已有类对')
    remaining.delete(row.id)
    const fields = {}
    for (const key of snapshot.writeFields) {
      if (!Object.hasOwn(row, key) || String(row[key]) === String(original[key])) continue
      fields[key] = row[key]
    }
    if (Object.keys(fields).length) changes.push({ id: row.id, fields })
    if (snapshot.manageMembers && Object.hasOwn(row, 'member') && row.member !== original.member) {
      members.push({ id: row.id, members: memberIds(row.member) })
    }
    if (Object.hasOwn(row, 'name') && row.name !== original.name) {
      if (!groups) throw new Error('当前不支持修改约束名称')
      renamed.push({ id: row.id, name: row.name })
    }
  }
  if (remaining.size && !manage) throw new Error('约束记录不完整，不能提交删除')
  if (!changes.length && !members.length && !added.length && !remaining.size && !renamed.length)
    throw new Error('未检测到可写字段变化')
  return { revision: payload.revision, changes, members,
    ...(manage ? { added, removed: [...remaining.keys()], renamed } : {}) }
}

function memberIds(value) {
  if (typeof value !== 'string') throw new Error('约束成员格式无效')
  return value.trim().split(/\s+/).filter(Boolean)
}

export async function requestConstraints(req, session, send = fetch, snapshots) {
  if (!session) throw new Error('当前预览没有在线工程会话，无法读取或保存约束')
  const { resource, operation } = req
  const params = new URLSearchParams({ session })
  const read = operation === 'read'
  const apply = operation === 'apply'
  const section = sections.find(name => resource === 'constraints.' + name)
  const rule = rules.find(name => resource === 'rules.' + name)
  let endpoint
  if (resource === 'query' && read && [...sections, 'part', 'ruleArea'].includes(req.constraintSection)) {
    endpoint = 'constraints'
    params.set('section', req.constraintSection)
  } else if (section && (read || apply)) {
    endpoint = 'constraints'
    params.set('section', section)
  } else if (rule && (read || (apply && rule !== 'length'))) {
    endpoint = 'rules/' + rule
  } else if (resource === 'rules.via' && operation === 'psk') {
    endpoint = 'rules/via/psk'
  } else if (resource === 'rules.object' && read) {
    endpoint = 'rules/object'
    for (const key of ['operation', 'first', 'second', 'layer']) {
      if (typeof req.query?.[key] === 'string') params.set(key, req.query[key])
    }
  } else {
    throw new Error('当前工程不支持该约束操作')
  }

  let payload = req.payload
  if (section && apply && Array.isArray(payload?.rows)) {
    if (payload.section && payload.section !== section) throw new Error('约束页面不匹配')
    // 插件 Apply 前已读取当前版本。独立调用没有宿主缓存时也必须校验原版本。
    const cached = snapshots?.get(section)
    const snapshot = cached?.session === session ? cached.edit :
      await requestConstraints({ resource, operation: 'read' }, session, send)
    payload = constraintDelta(payload, snapshot)
  }
  const response = await send('/api/pcb/' + endpoint + '?' + params, read ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const data = await response.json()
  if (!response.ok || !data?.ok) throw new Error(data?.error || '工程约束请求失败')
  // Table queries need rows and edit metadata. Direct edits expect the edit snapshot.
  if (section && !data.edit) throw new Error('工程未返回约束编辑数据')
  if (section && snapshots) snapshots.set(section, { session, edit: data.edit })
  // V5 改名直接覆盖 rule。保留每层的原名，让 Lite 按原记录更新并检查引用。
  if ((rule === 'width' || rule === 'diff') && Array.isArray(data.rows)) {
    for (const row of data.rows) row.originalRule = row.rule
  }
  return section ? data.edit : data
}

// Match the service's XML length limit before sending any file contents.
const MAX_PSK_CHARS = 256000
const MAX_PSK_BYTES = MAX_PSK_CHARS * 4
const RAW_VIA_CHOOSE = Symbol('rawViaChooseFile')
const RAW_VIA_RULES = Symbol('rawViaRules')

function isPskAccept(accept) {
  if (typeof accept !== 'string') return false
  const parts = accept.split(',').map(part => part.trim().toLowerCase()).filter(Boolean)
  return parts.length > 0 && parts.every(part => part === '.psk' || part === '*.psk')
}

export function bindViaFiles(page, createInput = () => document.createElement('input')) {
  const files = new Map()
  let next = 0
  const currentChoose = page?.hq?.chooseFile
  const originalChoose = typeof currentChoose === 'function' && RAW_VIA_CHOOSE in currentChoose
    ? currentChoose[RAW_VIA_CHOOSE]
    : (typeof currentChoose === 'function' ? currentChoose : null)
  const currentVia = page?.hqa?.viaRules
  const rawVia = typeof currentVia === 'function' && RAW_VIA_RULES in currentVia
    ? currentVia[RAW_VIA_RULES]
    : { fn: typeof currentVia === 'function' ? currentVia : null, ctx: page?.hqa }

  const content = path => {
    if (typeof path !== 'string' || !files.has(path)) {
      throw new Error('请重新选择 PSK 文件')
    }
    return files.get(path)
  }

  const chooseFile = function chooseViaFile(options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    const isPsk = opts.multiple !== true && isPskAccept(opts.accept)
    if (!isPsk) {
      if (originalChoose) return originalChoose.call(this, options)
      opts.fail?.({ error: '无法打开文件选择器' })
      return
    }
    let handled = false
    const failWith = error => {
      const message = error instanceof Error ? error.message : String(error || '读取 PSK 文件失败')
      opts.fail?.({ error: message || '读取 PSK 文件失败' })
    }
    let input
    try {
      input = createInput()
    } catch (error) {
      failWith(error)
      return
    }
    input.type = 'file'
    input.accept = '.psk'
    input.multiple = false
    input.oncancel = () => {
      if (handled) return
      handled = true
      opts.success?.({ files: [] })
    }
    input.onchange = async () => {
      if (handled) return
      handled = true
      const file = input.files?.[0]
      if (!file) return opts.success?.({ files: [] })
      let path
      try {
        if (Number.isFinite(file.size) && file.size > MAX_PSK_BYTES) {
          throw new Error('PSK 文件过大')
        }
        const text = await file.text()
        if (typeof text !== 'string') throw new Error('无法读取 PSK 文件内容')
        if (text.length > MAX_PSK_CHARS) {
          throw new Error('PSK 文件过大')
        }
        path = 'psk-' + (++next)
        files.set(path, text)
      } catch (error) {
        failWith(error)
        return
      }
      opts.success?.({ files: [{ path }] })
    }
    try {
      input.click()
    } catch (error) {
      if (handled) return
      handled = true
      failWith(error)
    }
  }
  chooseFile[RAW_VIA_CHOOSE] = originalChoose

  const viaRules = async function viaRulesWithFiles(payload) {
    const callVia = body => {
      if (typeof rawVia.fn !== 'function') throw new Error('当前工程不支持该约束操作')
      return rawVia.fn.call(rawVia.ctx, body)
    }
    if (payload?.operation === 'psk') {
      if (payload.path === undefined) {
        if (typeof payload.text === 'string') return callVia(payload)
        return { directory: '' }
      }
      const { path, ...rest } = payload
      return callVia({ ...rest, text: content(path) })
    }
    let request = payload
    const isApply = payload?.operation === 'apply'
    const stagedBeforeApply = isApply ? [...files.keys()] : null
    if (isApply && Array.isArray(payload.newPsk) && payload.newPsk.length) {
      const newPsk = payload.newPsk.map(item => {
        if (!item || typeof item !== 'object') throw new Error('请重新选择 PSK 文件')
        if (item.path === undefined && typeof item.text === 'string') return item
        const { path, ...rest } = item
        return { ...rest, name: item.name, text: content(path) }
      })
      request = { ...payload, newPsk }
    }
    const saved = await callVia(request)
    if (stagedBeforeApply && saved?.ok !== false && !saved?.error && Array.isArray(saved?.padstackNames)) {
      for (const key of stagedBeforeApply) files.delete(key)
    }
    return saved
  }
  viaRules[RAW_VIA_RULES] = rawVia

  page.hq = { ...page.hq, chooseFile }
  page.hqa = { ...page.hqa, viaRules }
}
