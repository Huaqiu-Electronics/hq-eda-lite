/**
 * Worker：常驻 Guest WASM。
 * - 缺省：TinyGo wasip1 plugin.wasm + MemFS
 * - msg.mode==='wasip2'：jco + preview2-shim + hqpcb:host shim（M6）
 */
import { createWasiMemfs } from './webWasiMemfs.js'
import { createHqpcbHostShim } from './webHqpcbHostShim.js'
import { patchWasiClocksForSab } from './webWasip2Pollable.js'

const OFF = {
  HOST_STATE: 0,
  WAKE: 1,
  HOST_LEN: 2,
  INBOX_W: 3,
  INBOX_R: 4,
  PAYLOAD: 256,
  INBOX: 8192,
  INBOX_END: 65536,
}

/** @type {SharedArrayBuffer | null} */
let sab = null
/** @type {Int32Array | null} */
let i32 = null
/** @type {Uint8Array | null} */
let u8 = null
/** @type {ReturnType<typeof createWasiMemfs> | null} */
let fs = null
/** @type {ReturnType<typeof createHqpcbHostShim> | null} */
let hostShim = null
let stopping = false

function sabReadJson(offset, len) {
  return JSON.parse(new TextDecoder().decode(u8.subarray(offset, offset + len)))
}

function syncHostOp(op, args) {
  const payload = JSON.stringify({ op, args: args || {} })
  const enc = new TextEncoder().encode(payload)
  u8.set(enc, OFF.PAYLOAD)
  Atomics.store(i32, OFF.HOST_LEN, enc.length)
  Atomics.store(i32, OFF.HOST_STATE, 1)
  postMessage({ type: 'tick' })
  while (Atomics.load(i32, OFF.HOST_STATE) === 1 && !stopping) {
    // 嵌套窗口：主线程可能 pushInbox（command.do 等）→ guest-events。
    drainInboxRing()
    Atomics.wait(i32, OFF.HOST_STATE, 1, 50)
    postMessage({ type: 'tick' })
    drainInboxRing()
  }
  const len = Atomics.load(i32, OFF.HOST_LEN)
  const res = sabReadJson(OFF.PAYLOAD, len)
  Atomics.store(i32, OFF.HOST_STATE, 0)
  return res
}

function writeResp(id, ok, result, error) {
  const body = JSON.stringify({
    ok: !!ok,
    result: result != null ? String(result) : '',
    error: error != null ? String(error) : '',
  })
  fs.writeFile(`/host/resp/${id}.json.part`, body)
  fs.writeFile(`/host/resp/${id}.json`, body)
}

function drainInboxRing() {
  if (!i32 || !u8) return
  let r = Atomics.load(i32, OFF.INBOX_R)
  const w = Atomics.load(i32, OFF.INBOX_W)
  while (r !== w) {
    if (OFF.INBOX + r + 4 >= OFF.INBOX_END) {
      r = 0
      if (r === w) break
    }
    const base = OFF.INBOX + r
    const len = u8[base] | (u8[base + 1] << 8) | (u8[base + 2] << 16) | (u8[base + 3] << 24)
    if (len <= 0 || OFF.INBOX + r + 4 + len > OFF.INBOX_END) {
      r = 0
      Atomics.store(i32, OFF.INBOX_R, r)
      break
    }
    const raw = new TextDecoder().decode(u8.subarray(base + 4, base + 4 + len))
    try {
      const msg = JSON.parse(raw)
      const id = String(msg.id || Date.now())
      if (hostShim) {
        hostShim.enqueue(msg.op, msg.args || {}, id)
      } else if (fs) {
        fs.writeFile(`/host/inbox/${id}.json`, JSON.stringify({ op: msg.op, args: msg.args || {} }))
      }
    } catch (e) {
      postMessage({ type: 'error', error: 'bad inbox: ' + e })
    }
    r = r + 4 + len
    if (OFF.INBOX + r >= OFF.INBOX_END) r = 0
    Atomics.store(i32, OFF.INBOX_R, r)
  }
}

function pumpReqs() {
  if (!fs) return
  for (const id of fs.listReqIds()) {
    const raw = fs.readFile(`/host/req/${id}.json`)
    if (!raw || !raw.length) continue
    let req
    try {
      req = JSON.parse(new TextDecoder().decode(raw))
    } catch {
      writeResp(id, false, '', 'bad req json')
      continue
    }
    try {
      if (typeof fs.unlink === 'function') fs.unlink(`/host/req/${id}.json`)
      else fs.writeFile(`/host/req/${id}.json`, '')
    } catch {
      /* ignore */
    }
    const op = String(req.op || '')
    const args = req.args || {}
    const res = syncHostOp(op, args)
    writeResp(id, res && res.ok, res && res.result, res && res.error)
  }
}

function installHooks(wasiFs) {
  const origWrite = wasiFs.writeFile.bind(wasiFs)
  wasiFs.writeFile = (path, data) => {
    origWrite(path, data)
    if (String(path).includes('/host/req/') && String(path).endsWith('.json')) {
      pumpReqs()
    }
  }
  const origImports = wasiFs.imports.bind(wasiFs)
  wasiFs.imports = (memoryHolder) => {
    const imp = origImports(memoryHolder)
    const wasi = imp.wasi_snapshot_preview1
    const origPoll = wasi.poll_oneoff.bind(wasi)
    wasi.poll_oneoff = (inPtr, outPtr, nsubscriptions, neventsPtr) => {
      drainInboxRing()
      pumpReqs()
      const wake = Atomics.load(i32, OFF.WAKE)
      Atomics.wait(i32, OFF.WAKE, wake, 10)
      drainInboxRing()
      pumpReqs()
      return origPoll(inPtr, outPtr, nsubscriptions, neventsPtr)
    }
    return imp
  }
}

function wakeGuest() {
  if (!i32) return
  Atomics.add(i32, OFF.WAKE, 1)
  Atomics.notify(i32, OFF.WAKE)
}

async function startWasip1(msg) {
  fs = createWasiMemfs({
    args: ['plugin.wasm'],
    env: {
      PCB_HOST_DIR: '/host',
      PCB_PLUGIN_MODE: '1',
    },
    onExit(code) {
      postMessage({ type: 'exit', code })
    },
  })
  installHooks(fs)

  const memoryHolder = { memory: null }
  const imports = fs.imports(memoryHolder)
  imports.env = imports.env || {}

  const { instance } = await WebAssembly.instantiate(msg.wasmBuf, imports)
  memoryHolder.memory = instance.exports.memory
  const startFn = instance.exports._start || instance.exports._initialize
  if (typeof startFn !== 'function') {
    throw new Error('plugin.wasm missing _start')
  }
  postMessage({ type: 'log', message: 'WASM wasip1 _start ' + (msg.pluginId || '') })
  try {
    startFn()
  } catch (e) {
    if (!String(e && e.message).includes('proc_exit')) {
      postMessage({ type: 'error', error: String(e && e.message ? e.message : e) })
    }
  } finally {
    postMessage({ type: 'exit', code: 0 })
  }
}

async function startWasip2(msg) {
  // Export HTML：jcoJsUrl + jcoFiles 内存表；在线页：jcoBase HTTP。
  const jcoFiles =
    msg.jcoFiles && typeof msg.jcoFiles === 'object' ? msg.jcoFiles : null
  let jcoUrl = String(msg.jcoJsUrl || '')
  if (!jcoUrl) {
    let jcoBase = String(msg.jcoBase || '')
    if (!jcoBase) throw new Error('wasip2 mode needs jcoBase or jcoJsUrl')
    if (jcoBase.startsWith('/')) {
      jcoBase = new URL(jcoBase, self.location.origin).href
    }
    if (!jcoBase.endsWith('/')) jcoBase += '/'
    jcoUrl = new URL('plugin.wasip2.js', jcoBase).href
  }

  hostShim = createHqpcbHostShim({
    syncHostOp,
    onWake: wakeGuest,
  })

  const { WASIShim } = await import('./vendor/preview2-shim/lib/common/instantiation.js')
  const wasiImports = new WASIShim().getImportObject()
  patchWasiClocksForSab(wasiImports, {
    getI32: () => i32,
    wakeIndex: OFF.WAKE,
    onSlice: () => drainInboxRing(),
    isStopping: () => stopping,
  })
  const imports = Object.assign({}, wasiImports, hostShim.imports)

  const pumpTimer = setInterval(() => {
    if (stopping) {
      clearInterval(pumpTimer)
      return
    }
    drainInboxRing()
  }, 16)

  const mod = await import(/* @vite-ignore */ jcoUrl)
  if (typeof mod.instantiate !== 'function') {
    throw new Error('jco module missing instantiate(): ' + jcoUrl)
  }

  const root = await mod.instantiate(async (path) => {
    const key = String(path || '').replace(/^\.\//, '')
    if (jcoFiles && jcoFiles[key]) {
      return WebAssembly.compile(jcoFiles[key])
    }
    const url = new URL(path, jcoUrl).href
    const buf = await fetch(url).then((r) => {
      if (!r.ok) throw new Error('fetch core ' + path + ' ' + r.status)
      return r.arrayBuffer()
    })
    return WebAssembly.compile(buf)
  }, imports)

  const ge =
    root.guestEvents ||
    root['hqpcb:host/guest-events@0.1.0'] ||
    root['hqpcb:host/guest-events']
  hostShim.bindGuestEvents(ge || null)

  const run = (root.run && root.run.run) || (root['wasi:cli/run@0.2.0'] && root['wasi:cli/run@0.2.0'].run)
  if (typeof run !== 'function') {
    throw new Error('component missing wasi:cli/run')
  }
  postMessage({
    type: 'log',
    message:
      'WASM wasip2 run ' +
      (msg.pluginId || '') +
      (ge && ge.postEvent ? ' +guest-events' : ''),
  })
  try {
    run()
  } catch (e) {
    if (!String(e && e.message).includes('proc_exit')) {
      postMessage({ type: 'error', error: String(e && e.message ? e.message : e) })
    }
  } finally {
    clearInterval(pumpTimer)
    postMessage({ type: 'exit', code: 0 })
  }
}

async function start(msg) {
  sab = msg.sab
  i32 = new Int32Array(sab)
  u8 = new Uint8Array(sab)
  stopping = false
  fs = null
  hostShim = null

  if (msg.mode === 'wasip2') {
    await startWasip2(msg)
  } else {
    await startWasip1(msg)
  }
}

onmessage = (ev) => {
  const msg = ev.data || {}
  if (msg.type === 'start') {
    start(msg).catch((e) => postMessage({ type: 'error', error: String(e && e.message ? e.message : e) }))
  } else if (msg.type === 'shutdown') {
    stopping = true
    if (i32) {
      Atomics.add(i32, OFF.WAKE, 1)
      Atomics.notify(i32, OFF.WAKE)
      Atomics.store(i32, OFF.HOST_STATE, 2)
      Atomics.notify(i32, OFF.HOST_STATE)
    }
  }
}
