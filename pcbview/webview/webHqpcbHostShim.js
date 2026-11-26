/**
 * 页内 M6：hqpcb:host WIT → SharedArrayBuffer syncHostOp / host-pull 队列。
 * jco：op 成功返回 string、失败 throw；takeEvent 空为 undefined。
 * 嵌套：Host call 等待期间 inbox 走 guest-events.postEvent（对齐桌面 RPC kind=guest）。
 */

/**
 * @param {object} opts
 * @param {(op:string, args:object) => ({ok:boolean, result?:string, error?:string})} opts.syncHostOp
 * @param {() => void} [opts.onWake]
 */
function isActionMouseMove(name, argsObj) {
  if (String(name || '') !== 'action.event') return false
  const t = argsObj && argsObj.type != null ? String(argsObj.type) : ''
  return t.toLowerCase() === 'mousemove'
}

function actionNameOf(argsObj) {
  return argsObj && argsObj.name != null ? String(argsObj.name).trim() : ''
}

export function createHqpcbHostShim(opts) {
  /** @type {Array<[string, string, string]>} */
  const pullQ = []
  /** @type {Map<string, {ok:boolean, result:string, error:string}>} */
  const acks = new Map()
  let hostCallDepth = 0
  /** @type {{ postEvent?: (name:string, argsJson:string) => string } | null} */
  let guestEvents = null

  function coalesceMouseMoveInQueue(name, argsObj) {
    if (!isActionMouseMove(name, argsObj)) return
    const key = actionNameOf(argsObj)
    for (let i = pullQ.length - 1; i >= 0; i--) {
      const [eid, ename, ejson] = pullQ[i]
      if (ename !== 'action.event') continue
      try {
        const a = JSON.parse(ejson || '{}')
        if (isActionMouseMove(ename, a) && actionNameOf(a) === key) {
          pullQ.splice(i, 1)
          acks.set(eid, { ok: true, result: '', error: '' })
        }
      } catch {
        /* ignore */
      }
    }
  }

  function enqueue(name, argsObj, idHint) {
    const id = idHint != null ? String(idHint) : String(Date.now()) + '-' + String(pullQ.length)
    const argsJson = JSON.stringify(argsObj || {})
    const move = isActionMouseMove(name, argsObj)
    // MouseMove 嵌套时不走 guest-events（避免 ApplyMeasurePrev 重入叠 RPC）；入队合并留给外层。
    if (hostCallDepth > 0 && !move && guestEvents && typeof guestEvents.postEvent === 'function') {
      try {
        guestEvents.postEvent(String(name || ''), argsJson)
      } catch (e) {
        // 嵌套失败不拖死外层 host call；记入 ack 供诊断。
        acks.set(id, { ok: false, result: '', error: String(e && e.message ? e.message : e) })
      }
      if (opts.onWake) opts.onWake()
      return id
    }
    coalesceMouseMoveInQueue(name, argsObj)
    pullQ.push([id, String(name || ''), argsJson])
    if (opts.onWake) opts.onWake()
    return id
  }

  function syncCall(op, args) {
    hostCallDepth++
    try {
      const res = opts.syncHostOp(op, args || {})
      if (!res || !res.ok) {
        throw new Error((res && res.error) || op + ' failed')
      }
      return res.result != null ? String(res.result) : ''
    } finally {
      hostCallDepth--
    }
  }

  return {
    imports: {
      'hqpcb:host/op': {
        log(message) {
          hostCallDepth++
          try {
            opts.syncHostOp('log', { message: String(message || '') })
          } finally {
            hostCallDepth--
          }
        },
        cmdlet(line) {
          return syncCall('cmdlet', { line: String(line || '') })
        },
        query(sql) {
          return syncCall('query', { sql: String(sql || '') })
        },
        doAction(method, body) {
          return syncCall('do_action', { method: String(method || ''), body: String(body || '') })
        },
        call(name, argsJson) {
          let args = {}
          try {
            args = JSON.parse(argsJson || '{}') || {}
          } catch {
            args = {}
          }
          return syncCall(String(name || ''), args)
        },
      },
      'hqpcb:host/host-pull': {
        takeEvent() {
          if (!pullQ.length) return undefined
          return pullQ.shift()
        },
        ackEvent(id, ok, resultText, errorText) {
          acks.set(String(id || ''), {
            ok: !!ok,
            result: resultText != null ? String(resultText) : '',
            error: errorText != null ? String(errorText) : '',
          })
        },
      },
    },
    enqueue,
    pending() {
      return pullQ.length
    },
    hostCallDepth() {
      return hostCallDepth
    },
    /**
     * @param {{ postEvent?: (name:string, argsJson:string) => string } | null} api
     * jco root.guestEvents / root['hqpcb:host/guest-events@0.1.0']
     */
    bindGuestEvents(api) {
      guestEvents = api
    },
    takeAck(id) {
      const k = String(id || '')
      const v = acks.get(k)
      if (v) acks.delete(k)
      return v
    },
  }
}
