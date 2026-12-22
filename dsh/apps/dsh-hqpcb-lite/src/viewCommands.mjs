import { randomUUID } from 'node:crypto'

// The viewer pulls only commands for its own opaque preview key. Never accept
// paths or executable code. A request is successful only after a viewer reply.
export function viewCommands(current) {
  const pending = new Map()
  function cancel(view, status = 'changed') {
    pending.get(view)?.finish({ status })
  }
  function request(view, args, signal) {
    if (view.kind !== 'sch') return { status: 'unsupported' }
    if (pending.has(view)) return { status: 'busy' }
    if (signal?.aborted) return { status: 'cancelled' }
    const { action, page, reference, pinNumber, net } = args
    if (!['locate', 'showPage', 'clear', 'fit'].includes(action) ||
        (page != null && (!Number.isSafeInteger(page) || page < 1)) ||
        [reference, pinNumber, net].some(v => v != null && (typeof v !== 'string' || !v.trim() || v.length > 256)) ||
        (action === 'locate' && (Boolean(reference) === Boolean(net) || (pinNumber && !reference))) ||
        (action === 'showPage' && page == null)) return { status: 'invalid_target' }
    return new Promise(resolve => {
      const command = { id: randomUUID(), action, page, reference, pinNumber, net, expires: Date.now() + 6000 }
      const abort = () => cancel(view, 'cancelled')
      const timeout = setTimeout(() => cancel(view, 'viewer_timeout'), 6500)
      const finish = result => {
        clearTimeout(timeout)
        signal?.removeEventListener('abort', abort)
        pending.delete(view)
        resolve(result)
      }
      pending.set(view, { command, finish, delivered: false })
      signal?.addEventListener('abort', abort, { once: true })
    })
  }
  function exchange(view, reply) {
    if (!view || current(view.owner) !== view) return {}
    const entry = pending.get(view)
    if (!entry) return {}
    if (reply) {
      const { id, status, page, count, pages } = reply
      if (id !== entry.command.id || !entry.delivered ||
          !['ok','not_found','ambiguous','unavailable'].includes(status)) return {}
      entry.finish({ status, page: Number.isSafeInteger(page) ? page : undefined,
        count: Number.isSafeInteger(count) ? count : undefined,
        pages: Array.isArray(pages) ? pages.filter(Number.isSafeInteger).slice(0,40) : undefined })
      return { accepted: true }
    }
    if (entry.delivered || Date.now() >= entry.command.expires) return {}
    entry.delivered = true
    return { command: entry.command }
  }
  return { request, exchange, cancel }
}

export function enableViewActions(tool, section, current, commands) {
  const guidance = ' For schematic preview control use action=locate with exact reference and optional pinNumber, or net. For ambiguous results specify page (1-based). Use showPage with page, fit or clear. These only affect the active view. Report success only for status ok.'
  tool.description += guidance
  Object.assign(tool.parameters.properties, {
    action: { type: 'string', enum: ['read', 'locate', 'showPage', 'clear', 'fit'] },
    page: { type: 'integer', minimum: 1, description: '1-based schematic page.' },
    reference: { type: 'string', description: 'Exact physical reference, e.g. R12.' },
    pinNumber: { type: 'string', description: 'Exact symbol pin number, used with reference.' },
    net: { type: 'string', description: 'Exact schematic net name.' }
  })
  const read = tool.execute
  tool.execute = async (args, exec) => {
    if (!args?.action || args.action === 'read') return read(args, exec)
    const owner = exec?.agent?.session?.id ?? exec?.sessionId ?? exec?.session?.id ?? exec?.context?.sessionId
    const view = current(owner)
    return view ? commands.request(view, args, exec?.signal) : { status: 'empty' }
  }
  const describe = section.text
  section.text = ctx => {
    const text = describe(ctx)
    return text && current(ctx?.scope?.session?.id)?.kind === 'sch' ? text + guidance : text
  }
}
