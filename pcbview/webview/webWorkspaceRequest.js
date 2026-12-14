// Only the constraints plugin may translate these resources to Lite HTTP routes.
// SQL in a desktop query is never forwarded to the browser server.
const sections = ['nets', 'netClass', 'netClassClass', 'diffPair', 'netGroup', 'pinPair', 'matchGroup']
const rules = ['width', 'diff', 'spacing', 'via', 'board', 'component', 'smd', 'length']

export async function requestConstraints(req, session, send = fetch) {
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

  const response = await send('/api/pcb/' + endpoint + '?' + params, read ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req.payload),
  })
  const data = await response.json()
  if (!response.ok || !data?.ok) throw new Error(data?.error || '工程约束请求失败')
  // Table queries need rows and edit metadata. Direct edits expect the edit snapshot.
  if (section && !data.edit) throw new Error('工程未返回约束编辑数据')
  return section ? data.edit : data
}
