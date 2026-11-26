/**
 * 极简 WASI preview1 + MemFS，供 TinyGo wasip1 Guest 使用 PCB_HOST_DIR 文件桥。
 * 覆盖 hqeda 常用：environ/args、path_open、fd_read/write/seek/close、clock、proc_exit、random。
 */

const ERRNO_SUCCESS = 0
const ERRNO_BADF = 8
const ERRNO_EXIST = 20
const ERRNO_INVAL = 28
const ERRNO_ISDIR = 31
const ERRNO_NOENT = 44
const ERRNO_NOTDIR = 54
const ERRNO_NOSYS = 52
const ERRNO_NOTCAPABLE = 76

const FILETYPE_DIR = 3
const FILETYPE_REG = 4

/**
 * @param {object} opts
 * @param {string[]} [opts.args]
 * @param {Record<string,string>} [opts.env]
 * @param {(code:number)=>void} [opts.onExit]
 */
export function createWasiMemfs(opts = {}) {
  const args = opts.args || ['plugin.wasm']
  const env = { ...(opts.env || {}) }
  const onExit = opts.onExit || (() => {})

  /** @type {Map<string, {type:'dir'|'file', data?: Uint8Array}>} */
  const nodes = new Map()
  nodes.set('.', { type: 'dir' })
  nodes.set('/', { type: 'dir' })
  nodes.set('/host', { type: 'dir' })
  for (const sub of ['req', 'resp', 'inbox', 'inbox_ack']) {
    nodes.set(`/host/${sub}`, { type: 'dir' })
  }

  let nextFd = 3
  /** @type {Map<number, {path:string, pos:number, dir:boolean}>} */
  const fds = new Map()
  fds.set(0, { path: '/dev/stdin', pos: 0, dir: false })
  fds.set(1, { path: '/dev/stdout', pos: 0, dir: false })
  fds.set(2, { path: '/dev/stderr', pos: 0, dir: false })
  // preopen /
  fds.set(3, { path: '/', pos: 0, dir: true })
  nextFd = 4
  // preopen /host
  fds.set(4, { path: '/host', pos: 0, dir: true })
  nextFd = 5

  function norm(p) {
    let s = String(p || '').replace(/\\/g, '/')
    if (!s.startsWith('/')) s = '/' + s
    const parts = []
    for (const part of s.split('/')) {
      if (!part || part === '.') continue
      if (part === '..') parts.pop()
      else parts.push(part)
    }
    return '/' + parts.join('/')
  }

  function ensureParent(path) {
    const n = norm(path)
    const i = n.lastIndexOf('/')
    const parent = i <= 0 ? '/' : n.slice(0, i)
    if (!nodes.has(parent)) {
      ensureParent(parent)
      nodes.set(parent, { type: 'dir' })
    }
  }

  function writeFile(path, data) {
    const n = norm(path)
    ensureParent(n)
    const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data))
    nodes.set(n, { type: 'file', data: bytes })
  }

  function readFile(path) {
    const n = norm(path)
    const node = nodes.get(n)
    if (!node || node.type !== 'file') return null
    return node.data
  }

  function listDir(path) {
    const n = norm(path)
    const prefix = n === '/' ? '/' : n + '/'
    const names = new Set()
    for (const key of nodes.keys()) {
      if (key === n) continue
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      const name = rest.split('/')[0]
      if (name) names.add(name)
    }
    return [...names]
  }

  function resolveAt(dirFd, pathPtr, pathLen, memory) {
    const u8 = new Uint8Array(memory.buffer, pathPtr, pathLen)
    let rel = new TextDecoder().decode(u8)
    if (rel.startsWith('./')) rel = rel.slice(2)
    const base = fds.get(dirFd)
    if (!base) return null
    if (rel.startsWith('/')) return norm(rel)
    const basePath = base.path === '/' ? '' : base.path
    return norm(basePath + '/' + rel)
  }

  /** 供主线程泵送：列出 /host/req 下待处理请求。 */
  function unlink(path) {
    const n = norm(path)
    if (!nodes.has(n)) return false
    if (nodes.get(n).type === 'dir') return false
    nodes.delete(n)
    return true
  }

  function listReqIds() {
    const names = listDir('/host/req')
    const out = []
    for (const n of names) {
      if (!n.endsWith('.json') || n.endsWith('.json.part')) continue
      const raw = readFile(`/host/req/${n}`)
      if (!raw || !raw.length) {
        unlink(`/host/req/${n}`)
        continue
      }
      out.push(n.replace(/\.json$/, ''))
    }
    return out
  }

  function getExports(instance) {
    return instance.exports
  }

  /**
   * @param {WebAssembly.Memory} memory
   */
  function imports(memoryRef) {
    const memory = () => memoryRef.memory || memoryRef

    function getMemory() {
      return memory()
    }

    const wasi = {
      args_sizes_get(argcPtr, argvBufSizePtr) {
        const mem = getMemory()
        const dv = new DataView(mem.buffer)
        let size = 0
        for (const a of args) size += a.length + 1
        dv.setUint32(argcPtr, args.length, true)
        dv.setUint32(argvBufSizePtr, size, true)
        return ERRNO_SUCCESS
      },
      args_get(argvPtr, argvBufPtr) {
        const mem = getMemory()
        const dv = new DataView(mem.buffer)
        const u8 = new Uint8Array(mem.buffer)
        let buf = argvBufPtr
        for (let i = 0; i < args.length; i++) {
          dv.setUint32(argvPtr + i * 4, buf, true)
          const enc = new TextEncoder().encode(args[i])
          u8.set(enc, buf)
          u8[buf + enc.length] = 0
          buf += enc.length + 1
        }
        return ERRNO_SUCCESS
      },
      environ_sizes_get(environCountPtr, environBufSizePtr) {
        const mem = getMemory()
        const dv = new DataView(mem.buffer)
        const entries = Object.entries(env)
        let size = 0
        for (const [k, v] of entries) size += k.length + 1 + String(v).length + 1
        dv.setUint32(environCountPtr, entries.length, true)
        dv.setUint32(environBufSizePtr, size, true)
        return ERRNO_SUCCESS
      },
      environ_get(environPtr, environBufPtr) {
        const mem = getMemory()
        const dv = new DataView(mem.buffer)
        const u8 = new Uint8Array(mem.buffer)
        const entries = Object.entries(env)
        let buf = environBufPtr
        for (let i = 0; i < entries.length; i++) {
          dv.setUint32(environPtr + i * 4, buf, true)
          const s = `${entries[i][0]}=${entries[i][1]}`
          const enc = new TextEncoder().encode(s)
          u8.set(enc, buf)
          u8[buf + enc.length] = 0
          buf += enc.length + 1
        }
        return ERRNO_SUCCESS
      },
      clock_time_get(_id, _precision, resultPtr) {
        const mem = getMemory()
        const dv = new DataView(mem.buffer)
        const ns = BigInt(Date.now()) * 1000000n
        dv.setBigUint64(resultPtr, ns, true)
        return ERRNO_SUCCESS
      },
      clock_res_get(_id, resultPtr) {
        const mem = getMemory()
        new DataView(mem.buffer).setBigUint64(resultPtr, 1000000n, true)
        return ERRNO_SUCCESS
      },
      fd_close(fd) {
        if (fd <= 2) return ERRNO_SUCCESS
        if (!fds.has(fd)) return ERRNO_BADF
        fds.delete(fd)
        return ERRNO_SUCCESS
      },
      fd_fdstat_get(fd, statPtr) {
        const f = fds.get(fd)
        if (!f) return ERRNO_BADF
        const mem = getMemory()
        const u8 = new Uint8Array(mem.buffer)
        u8.fill(0, statPtr, statPtr + 24)
        u8[statPtr] = f.dir ? FILETYPE_DIR : FILETYPE_REG
        return ERRNO_SUCCESS
      },
      fd_filestat_get(fd, bufPtr) {
        const f = fds.get(fd)
        if (!f) return ERRNO_BADF
        const mem = getMemory()
        const u8 = new Uint8Array(mem.buffer)
        u8.fill(0, bufPtr, bufPtr + 64)
        const node = nodes.get(norm(f.path))
        u8[bufPtr + 16] = f.dir || (node && node.type === 'dir') ? FILETYPE_DIR : FILETYPE_REG
        const size = node && node.type === 'file' ? node.data.length : 0
        new DataView(mem.buffer).setBigUint64(bufPtr + 32, BigInt(size), true)
        return ERRNO_SUCCESS
      },
      fd_prestat_get(fd, bufPtr) {
        const f = fds.get(fd)
        if (!f || !f.dir || (fd !== 3 && fd !== 4)) return ERRNO_BADF
        const mem = getMemory()
        const dv = new DataView(mem.buffer)
        dv.setUint8(bufPtr, 0) // dir
        const name = f.path === '/' ? '/' : f.path
        dv.setUint32(bufPtr + 4, name.length, true)
        return ERRNO_SUCCESS
      },
      fd_prestat_dir_name(fd, pathPtr, pathLen) {
        const f = fds.get(fd)
        if (!f || !f.dir) return ERRNO_BADF
        const name = f.path === '/' ? '/' : f.path
        const mem = getMemory()
        const enc = new TextEncoder().encode(name)
        if (enc.length > pathLen) return ERRNO_INVAL
        new Uint8Array(mem.buffer, pathPtr, enc.length).set(enc)
        return ERRNO_SUCCESS
      },
      fd_read(fd, iovsPtr, iovsLen, nreadPtr) {
        const mem = getMemory()
        const dv = new DataView(mem.buffer)
        if (fd === 0) {
          dv.setUint32(nreadPtr, 0, true)
          return ERRNO_SUCCESS
        }
        const f = fds.get(fd)
        if (!f || f.dir) return ERRNO_BADF
        const node = nodes.get(norm(f.path))
        if (!node || node.type !== 'file') {
          dv.setUint32(nreadPtr, 0, true)
          return ERRNO_SUCCESS
        }
        let remaining = node.data.length - f.pos
        let read = 0
        for (let i = 0; i < iovsLen && remaining > 0; i++) {
          const base = iovsPtr + i * 8
          const ptr = dv.getUint32(base, true)
          const len = dv.getUint32(base + 4, true)
          const n = Math.min(len, remaining)
          new Uint8Array(mem.buffer, ptr, n).set(node.data.subarray(f.pos, f.pos + n))
          f.pos += n
          remaining -= n
          read += n
        }
        dv.setUint32(nreadPtr, read, true)
        return ERRNO_SUCCESS
      },
      fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) {
        const mem = getMemory()
        const dv = new DataView(mem.buffer)
        let written = 0
        const chunks = []
        for (let i = 0; i < iovsLen; i++) {
          const base = iovsPtr + i * 8
          const ptr = dv.getUint32(base, true)
          const len = dv.getUint32(base + 4, true)
          chunks.push(new Uint8Array(mem.buffer, ptr, len))
          written += len
        }
        if (fd === 1 || fd === 2) {
          const text = new TextDecoder().decode(concat(chunks))
          if (text.trim()) {
            // eslint-disable-next-line no-console
            ;(fd === 2 ? console.error : console.log)('[wasi]', text)
          }
          dv.setUint32(nwrittenPtr, written, true)
          return ERRNO_SUCCESS
        }
        const f = fds.get(fd)
        if (!f || f.dir) return ERRNO_BADF
        const path = norm(f.path)
        ensureParent(path)
        const prev = nodes.get(path)
        const prevData = prev && prev.type === 'file' ? prev.data : new Uint8Array(0)
        const add = concat(chunks)
        const out = new Uint8Array(Math.max(prevData.length, f.pos + add.length))
        out.set(prevData)
        out.set(add, f.pos)
        f.pos += add.length
        nodes.set(path, { type: 'file', data: out })
        dv.setUint32(nwrittenPtr, written, true)
        return ERRNO_SUCCESS
      },
      fd_seek(fd, offset, whence, newOffsetPtr) {
        const f = fds.get(fd)
        if (!f || f.dir) return ERRNO_BADF
        const node = nodes.get(norm(f.path))
        const size = node && node.type === 'file' ? node.data.length : 0
        let off = Number(offset)
        if (whence === 0) f.pos = off
        else if (whence === 1) f.pos += off
        else if (whence === 2) f.pos = size + off
        if (f.pos < 0) f.pos = 0
        new DataView(getMemory().buffer).setBigUint64(newOffsetPtr, BigInt(f.pos), true)
        return ERRNO_SUCCESS
      },
      fd_tell(fd, offsetPtr) {
        const f = fds.get(fd)
        if (!f) return ERRNO_BADF
        new DataView(getMemory().buffer).setBigUint64(offsetPtr, BigInt(f.pos), true)
        return ERRNO_SUCCESS
      },
      path_create_directory(dirFd, pathPtr, pathLen) {
        const p = resolveAt(dirFd, pathPtr, pathLen, getMemory())
        if (!p) return ERRNO_BADF
        ensureParent(p)
        if (nodes.has(p) && nodes.get(p).type === 'file') return ERRNO_EXIST
        nodes.set(norm(p), { type: 'dir' })
        return ERRNO_SUCCESS
      },
      path_open(dirFd, _dirflags, pathPtr, pathLen, oflags, _fs1, _fs2, fdflags, fdPtr) {
        const p = resolveAt(dirFd, pathPtr, pathLen, getMemory())
        if (!p) return ERRNO_BADF
        const create = (oflags & 1) !== 0 // O_CREAT
        const excl = (oflags & 2) !== 0
        const trunc = (oflags & 8) !== 0
        const directory = (oflags & 4) !== 0 // O_DIRECTORY approx
        let node = nodes.get(norm(p))
        if (!node) {
          if (!create) return ERRNO_NOENT
          ensureParent(p)
          if (directory) {
            nodes.set(norm(p), { type: 'dir' })
            node = nodes.get(norm(p))
          } else {
            nodes.set(norm(p), { type: 'file', data: new Uint8Array(0) })
            node = nodes.get(norm(p))
          }
        } else if (excl && create) {
          return ERRNO_EXIST
        }
        if (directory && node.type !== 'dir') return ERRNO_NOTDIR
        if (!directory && node.type === 'dir') {
          // allow open dir as fd
        } else if (trunc && node.type === 'file') {
          nodes.set(norm(p), { type: 'file', data: new Uint8Array(0) })
        }
        const fd = nextFd++
        fds.set(fd, { path: norm(p), pos: 0, dir: node.type === 'dir' })
        new DataView(getMemory().buffer).setUint32(fdPtr, fd, true)
        return ERRNO_SUCCESS
      },
      path_filestat_get(dirFd, _flags, pathPtr, pathLen, bufPtr) {
        const p = resolveAt(dirFd, pathPtr, pathLen, getMemory())
        if (!p) return ERRNO_BADF
        const node = nodes.get(norm(p))
        if (!node) return ERRNO_NOENT
        const mem = getMemory()
        const u8 = new Uint8Array(mem.buffer)
        u8.fill(0, bufPtr, bufPtr + 64)
        u8[bufPtr + 16] = node.type === 'dir' ? FILETYPE_DIR : FILETYPE_REG
        const size = node.type === 'file' ? node.data.length : 0
        new DataView(mem.buffer).setBigUint64(bufPtr + 32, BigInt(size), true)
        return ERRNO_SUCCESS
      },
      path_unlink_file(dirFd, pathPtr, pathLen) {
        const p = resolveAt(dirFd, pathPtr, pathLen, getMemory())
        if (!p) return ERRNO_BADF
        const node = nodes.get(norm(p))
        if (!node) return ERRNO_NOENT
        if (node.type === 'dir') return ERRNO_ISDIR
        nodes.delete(norm(p))
        return ERRNO_SUCCESS
      },
      path_remove_directory(dirFd, pathPtr, pathLen) {
        const p = resolveAt(dirFd, pathPtr, pathLen, getMemory())
        if (!p) return ERRNO_BADF
        nodes.delete(norm(p))
        return ERRNO_SUCCESS
      },
      path_rename(oldFd, oldPtr, oldLen, newFd, newPtr, newLen) {
        const op = resolveAt(oldFd, oldPtr, oldLen, getMemory())
        const np = resolveAt(newFd, newPtr, newLen, getMemory())
        if (!op || !np) return ERRNO_BADF
        const node = nodes.get(norm(op))
        if (!node) return ERRNO_NOENT
        ensureParent(np)
        nodes.set(norm(np), node)
        nodes.delete(norm(op))
        return ERRNO_SUCCESS
      },
      fd_readdir(fd, bufPtr, bufLen, cookie, bufUsedPtr) {
        const f = fds.get(fd)
        if (!f || !f.dir) return ERRNO_BADF
        const names = listDir(f.path)
        // 简化：不按 cookie 分页，一次写完或截断
        const mem = getMemory()
        const dv = new DataView(mem.buffer)
        let used = 0
        let idx = Number(cookie)
        for (; idx < names.length; idx++) {
          const name = names[idx]
          const enc = new TextEncoder().encode(name)
          const need = 24 + enc.length
          if (used + need > bufLen) break
          const base = bufPtr + used
          dv.setBigUint64(base, BigInt(idx + 1), true) // next cookie
          dv.setBigUint64(base + 8, BigInt(idx + 1), true) // inode
          dv.setUint32(base + 16, enc.length, true)
          const node = nodes.get(norm(f.path + '/' + name))
          new Uint8Array(mem.buffer)[base + 20] =
            node && node.type === 'dir' ? FILETYPE_DIR : FILETYPE_REG
          new Uint8Array(mem.buffer, base + 24, enc.length).set(enc)
          used += need
        }
        dv.setUint32(bufUsedPtr, used, true)
        return ERRNO_SUCCESS
      },
      poll_oneoff(inPtr, outPtr, nsubscriptions, neventsPtr) {
        // 简化：立即返回 clock 订阅；fd 可读也标 ready（主线程会写 resp）。
        const mem = getMemory()
        const dv = new DataView(mem.buffer)
        let events = 0
        for (let i = 0; i < nsubscriptions; i++) {
          // subscription 48 bytes；写 event 32 bytes
          const ev = outPtr + events * 32
          dv.setBigUint64(ev, 0n, true)
          dv.setUint8(ev + 8, 0) // userdata type clock/fd — ignore
          events++
        }
        dv.setUint32(neventsPtr, events, true)
        return ERRNO_SUCCESS
      },
      random_get(bufPtr, bufLen) {
        const u8 = new Uint8Array(getMemory().buffer, bufPtr, bufLen)
        crypto.getRandomValues(u8)
        return ERRNO_SUCCESS
      },
      proc_exit(code) {
        onExit(code)
        throw new Error('wasi proc_exit ' + code)
      },
      sched_yield() {
        return ERRNO_SUCCESS
      },
      fd_datasync() {
        return ERRNO_SUCCESS
      },
      fd_sync() {
        return ERRNO_SUCCESS
      },
      fd_advise() {
        return ERRNO_SUCCESS
      },
      fd_allocate() {
        return ERRNO_NOSYS
      },
      fd_fdstat_set_flags() {
        return ERRNO_SUCCESS
      },
      fd_fdstat_set_rights() {
        return ERRNO_NOTCAPABLE
      },
      path_link() {
        return ERRNO_NOSYS
      },
      path_symlink() {
        return ERRNO_NOSYS
      },
      path_readlink() {
        return ERRNO_NOSYS
      },
      sock_accept() {
        return ERRNO_NOSYS
      },
      sock_recv() {
        return ERRNO_NOSYS
      },
      sock_send() {
        return ERRNO_NOSYS
      },
      sock_shutdown() {
        return ERRNO_NOSYS
      },
    }

    return {
      wasi_snapshot_preview1: wasi,
      wasi_unstable: wasi,
    }
  }

  return {
    imports,
    writeFile,
    readFile,
    unlink,
    listReqIds,
    listDir,
    norm,
    getExports,
  }
}

function concat(chunks) {
  let n = 0
  for (const c of chunks) n += c.length
  const out = new Uint8Array(n)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return out
}
