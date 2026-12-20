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
  // 只有 V5 的三种分组整页使用空 ID 新增、缺行删除。筛选只影响可见行，
  // projectConstraintRows 始终投影全部分组。其他请求仍要求原有 ID 齐全。
  const groups = snapshot.manageRecords && ['netClass', 'netGroup', 'diffPair'].includes(snapshot.section) &&
    payload.section === snapshot.section && payload.operation === 'apply'
  const changes = [], members = [], added = [], renamed = []
  for (const row of payload.rows) {
    if (groups && (typeof row?.name !== 'string' || typeof row.member !== 'string'))
      throw new Error('分组记录缺少名称或成员')
    if (groups && row.id === '') {
      const fields = Object.fromEntries(snapshot.writeFields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]))
      added.push({ name: row.name, members: memberIds(row.member), fields })
      continue
    }
    const original = remaining.get(row?.id)
    if (!original) throw new Error('约束记录新增、重复或已失效，请核对后重试')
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
  if (remaining.size && !groups) throw new Error('约束记录不完整，不能提交删除')
  if (!changes.length && !members.length && !added.length && !remaining.size && !renamed.length)
    throw new Error('未检测到可写字段变化')
  return { revision: payload.revision, changes, members,
    ...(groups ? { added, removed: [...remaining.keys()], renamed } : {}) }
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
