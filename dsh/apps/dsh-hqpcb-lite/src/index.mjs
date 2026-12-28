/**
 * @huaqiu/dsh-hqpcb-lite — DSH standalone host plugin.
 *
 * Exposes `hqpcb-lite` inside DeepSeek Harness with zero `@deepseek-ai/*`
 * runtime imports:
 * - Registers the 8 bundled `runtime/skills/hqpcb-lite-*` skills via `ctx.skills`.
 * - Lazily spawns and supervises a localhost-only `runtime/bin/hqpcb-lite.js`
 *   child process bound to an ephemeral port (`127.0.0.1:0`) with a temp portfile.
 * - Registers a drawing context tool plus 3 tools (`hqpcb_lite_service`, `hqpcb_lite_api`, `hqpcb_lite_cli`)
 *   via `ctx.tools`.
 * - Optionally mounts `/hqpcb-lite/{status,open,api/*}` when `ctx.webServer`
 *   is injected.
 *
 * @module @huaqiu/dsh-hqpcb-lite
 */
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { drawingStore } from './drawing.mjs'

const execFileAsync = promisify(execFile)

/** Plugin identifier matching package.json and cordis.patch.yml. */
export const name = '@huaqiu/dsh-hqpcb-lite'

/** Required DSH services; must match cordis.patch.yml inject[]. */
export const inject = ['skills', 'tools', 'sessions']

const DEFAULT_START_TIMEOUT_MS = 15000
const CLI_COMMANDS = [
  'altium-hqpcbx',
  'altium-html',
  'kicad-hqpcbx',
  'kicad-html',
  'kicad-png',
  'kicad-gerber',
  'hqpcbx-html',
  'hqpcbx-png',
  'hqpcbx-gerber',
  'export-dsn',
  'hqpcb-dsn',
  'hqpcbx-dsn',
  'kicad-dsn',
  'import-ses',
  'ses-hqpcbx',
  'help',
]
const PATH_FIELD_KEYS = [
  'board',
  'path',
  'out',
  'kicad',
  'pcbdoc',
  'schdoc',
  'prjpcb',
  'hqsch',
  'output',
  'brd',
  'ses',
  'hqpcbx',
  'file',
  'fpt',
  'footprint',
]

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Parse `name` and `description` from SKILL.md YAML frontmatter.
 * Supports single-line values as well as folded (`>-`, `>`) and literal (`|-`, `|`) blocks.
 * @param {string} markdown
 * @param {string} [fallbackName]
 * @returns {{ name: string, description: string }}
 */
export function parseSkillFrontmatter(markdown, fallbackName = '') {
  const text = String(markdown ?? '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match?.[1]) {
    return { name: fallbackName, description: '' }
  }

  const lines = match[1].split(/\r?\n/)
  const fields = { name: '', description: '' }

  for (let i = 0; i < lines.length; i++) {
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(lines[i] ?? '')
    if (!keyMatch) continue
    const key = keyMatch[1]
    if (key !== 'name' && key !== 'description') continue

    const rest = (keyMatch[2] ?? '').trim()
    if (rest === '>-' || rest === '>' || rest === '|-' || rest === '|') {
      const blockLines = []
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1] ?? ''
        if (/^[ \t]+\S/.test(nextLine)) {
          blockLines.push(nextLine.trim())
          i += 1
          continue
        }
        if (nextLine.trim().length === 0) {
          i += 1
          continue
        }
        break
      }
      const sep = rest.startsWith('|') ? '\n' : ' '
      fields[key] = blockLines.join(sep).trim()
    } else {
      fields[key] = unquoteYamlScalar(rest)
    }
  }

  return {
    name: fields.name || fallbackName,
    description: fields.description,
  }
}

/**
 * Locate the bundled `runtime/` root directory relative to this module.
 * @param {string} [moduleUrl]
 * @param {string} [override]
 * @returns {string}
 */
export function resolveRuntimeDir(moduleUrl = import.meta.url, override = '') {
  if (typeof override === 'string' && override.trim().length > 0) {
    return path.resolve(override.trim())
  }
  const here = path.dirname(fileURLToPath(moduleUrl))
  return path.resolve(here, '..', 'runtime')
}

/**
 * Discover all `SKILL.md` directories shipped inside `<runtimeDir>/skills`.
 * @param {string} runtimeDir
 * @returns {Array<{ name: string, description: string, content: string, dir: string }>}
 */
export function discoverBundledSkills(runtimeDir) {
  const skillsRoot = path.join(runtimeDir, 'skills')
  if (!fs.existsSync(skillsRoot)) return []

  const entries = fs.readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))

  const discovered = []
  for (const entry of entries) {
    const skillDir = path.join(skillsRoot, entry.name)
    const skillFile = path.join(skillDir, 'SKILL.md')
    if (!fs.existsSync(skillFile)) continue
    const content = fs.readFileSync(skillFile, 'utf8')
    const meta = parseSkillFrontmatter(content, entry.name)
    discovered.push({
      name: meta.name || entry.name,
      description: meta.description || `HQPCB Lite bundled skill: ${entry.name}`,
      content,
      dir: skillDir,
    })
  }
  return discovered
}

function sessionCwdOf(ctx, exec) {
  const directCwd = exec?.session?.header?.cwd
  if (typeof directCwd === 'string' && directCwd.trim().length > 0) {
    return directCwd
  }
  const sid = exec?.sessionId ?? exec?.session?.id ?? exec?.context?.sessionId
  if (!sid) return null
  const cwd = ctx?.sessions?.get?.(sid)?.header?.cwd
  return typeof cwd === 'string' && cwd.trim().length > 0 ? cwd : null
}

/**
 * Resolve a user/agent-supplied file path against the active session workspace.
 * @param {unknown} ctx
 * @param {unknown} exec
 * @param {unknown} rawPath
 * @returns {string}
 */
export function resolveWorkspacePath(ctx, exec, rawPath) {
  const p = String(rawPath ?? '').trim()
  if (!p) {
    throw Object.assign(new Error('path is required'), { status: 400 })
  }
  if (p.includes('\0')) {
    throw Object.assign(new Error('invalid path (NUL byte)'), { status: 400 })
  }
  if (path.isAbsolute(p)) return path.resolve(p)
  const cwd = sessionCwdOf(ctx, exec) ?? process.cwd()
  return path.resolve(cwd, p)
}

function resolvePathFields(record, cwd) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return record
  }
  const out = { ...record }
  for (const key of PATH_FIELD_KEYS) {
    const val = out[key]
    if (typeof val !== 'string') continue
    const trimmed = val.trim()
    if (!trimmed) continue
    out[key] = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(cwd, trimmed)
  }
  return out
}

/**
 * Enforce loopback-only access on DSH web routes.
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isTrustedRequest(req) {
  const host = String(req?.headers?.host ?? '')
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) return false
  const origin = req?.headers?.origin
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(origin))) {
    return false
  }
  return true
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
  })
  res.end(text)
}

function removeFileQuiet(filePath) {
  if (!filePath) return
  try {
    fs.rmSync(filePath, { force: true })
  } catch {
    /* ignore cleanup failure */
  }
}

/**
 * Supervise a lazily-started `hqpcb-lite` localhost subprocess.
 * @param {{ runtimeDir: string, startTimeoutMs?: number }} options
 */
export function createServiceManager({ runtimeDir, startTimeoutMs = DEFAULT_START_TIMEOUT_MS }) {
  const liteBin = path.join(runtimeDir, 'bin', 'hqpcb-lite.js')
  const cliBin = path.join(runtimeDir, 'bin', 'hqpcb-lite-cli.js')

  let child = null
  let info = null
  let startingPromise = null
  let tmpPortFile = ''
  let exitHook = null

  function cleanupExitHook() {
    if (!exitHook) return
    process.removeListener('exit', exitHook)
    exitHook = null
  }

  function clearRuntimeState() {
    cleanupExitHook()
    const portFile = tmpPortFile
    tmpPortFile = ''
    child = null
    info = null
    removeFileQuiet(portFile)
  }

  function isAlive() {
    return Boolean(child && info && child.exitCode === null && !child.killed)
  }

  function status() {
    if (isAlive()) {
      return {
        running: true,
        url: info.url,
        port: info.port,
        pid: child.pid,
        swaggerUrl: info.swaggerUrl,
        openapiUrl: info.openapiUrl,
        viewUrl: info.viewUrl,
        runtimeDir,
        cliBin,
      }
    }
    return {
      running: false,
      url: null,
      port: null,
      pid: null,
      swaggerUrl: null,
      openapiUrl: null,
      viewUrl: null,
      runtimeDir,
      cliBin,
    }
  }

  async function ensureStarted() {
    if (isAlive()) return info
    if (startingPromise) return startingPromise

    startingPromise = (async () => {
      if (!fs.existsSync(liteBin)) {
        throw new Error(`hqpcb-lite entrypoint missing: ${liteBin}`)
      }

      const portFile = path.join(os.tmpdir(), `dsh-hqpcb-lite-${process.pid}-${randomUUID()}.json`)
      tmpPortFile = portFile

      const vendorDir = path.join(runtimeDir, 'vendor')
      const spawnEnv = { ...process.env }
      if (fs.existsSync(vendorDir)) {
        spawnEnv.NODE_PATH = spawnEnv.NODE_PATH
          ? `${vendorDir}${path.delimiter}${spawnEnv.NODE_PATH}`
          : vendorDir
      }

      const spawned = spawn(
        process.execPath,
        [liteBin, '--listen', '127.0.0.1:0', '--session-mode', 'multi', '--port-file', portFile],
        {
          cwd: os.tmpdir(),
          stdio: ['ignore', 'pipe', 'pipe'],
          env: spawnEnv,
        },
      )
      child = spawned

      exitHook = () => {
        try {
          if (spawned.exitCode === null) spawned.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        removeFileQuiet(portFile)
      }
      process.once('exit', exitHook)

      let stderrTail = ''
      let stdoutBuf = ''

      const readyInfo = await new Promise((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => {
          finishErr(new Error(`hqpcb-lite startup timed out after ${startTimeoutMs}ms${stderrTail ? `\n${stderrTail}` : ''}`))
        }, startTimeoutMs)

        function cleanupListeners() {
          clearTimeout(timer)
          spawned.stdout?.off('data', onStdout)
          spawned.stderr?.off('data', onStderr)
          spawned.off('error', onError)
          spawned.off('exit', onEarlyExit)
        }

        function finishOk(parsed) {
          if (settled) return
          settled = true
          cleanupListeners()
          resolve(parsed)
        }

        function finishErr(err) {
          if (settled) return
          settled = true
          cleanupListeners()
          try {
            if (spawned.exitCode === null) spawned.kill('SIGKILL')
          } catch {
            /* ignore */
          }
          clearRuntimeState()
          reject(err)
        }

        function onStderr(chunk) {
          stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096)
        }

        function onStdout(chunk) {
          stdoutBuf += chunk.toString('utf8')
          const lines = stdoutBuf.split(/\r?\n/)
          stdoutBuf = lines.pop() ?? ''
          for (const rawLine of lines) {
            const line = rawLine.trim()
            if (!line.startsWith('{')) continue
            try {
              const parsed = JSON.parse(line)
              if (parsed?.ok === true && parsed.url && parsed.port) {
                finishOk(parsed)
                return
              }
            } catch {
              /* ignore non-JSON log lines */
            }
          }
        }

        function onError(err) {
          finishErr(new Error(`failed to spawn hqpcb-lite: ${err instanceof Error ? err.message : String(err)}`))
        }

        function onEarlyExit(code, signal) {
          finishErr(
            new Error(
              `hqpcb-lite exited before ready (code=${code}, signal=${signal})${stderrTail ? `\n${stderrTail}` : ''}`,
            ),
          )
        }

        spawned.stdout?.on('data', onStdout)
        spawned.stderr?.on('data', onStderr)
        spawned.once('error', onError)
        spawned.once('exit', onEarlyExit)
      })

      info = readyInfo
      spawned.once('exit', () => {
        if (child === spawned) {
          clearRuntimeState()
        } else {
          removeFileQuiet(portFile)
        }
      })

      return info
    })().finally(() => {
      startingPromise = null
    })

    return startingPromise
  }

  async function stop() {
    if (startingPromise) {
      try {
        await startingPromise
      } catch {
        /* startup already failed and cleaned up */
      }
    }
    const target = child
    if (!target) {
      clearRuntimeState()
      return { stopped: true, wasRunning: false }
    }
    if (target.exitCode !== null) {
      clearRuntimeState()
      return { stopped: true, wasRunning: false }
    }

    await new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(killTimer)
        resolve()
      }
      const killTimer = setTimeout(() => {
        try {
          if (target.exitCode === null) target.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        finish()
      }, 2000)

      target.once('exit', finish)
      try {
        target.kill('SIGTERM')
      } catch {
        finish()
      }
    })

    clearRuntimeState()
    return { stopped: true, wasRunning: true }
  }

  return {
    runtimeDir,
    liteBin,
    cliBin,
    status,
    ensureStarted,
    stop,
  }
}

function validateApiPath(rawPath) {
  const p = String(rawPath ?? '').trim()
  if (!p || p.includes('\0')) {
    throw new Error('path is required')
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(p) || p.startsWith('//')) {
    throw new Error(`path must be a relative API path, got: ${p}`)
  }
  const normalized = p.startsWith('/') ? p : `/${p}`
  const qIdx = normalized.indexOf('?')
  const pathname = qIdx >= 0 ? normalized.slice(0, qIdx) : normalized
  if (pathname.split('/').includes('..')) {
    throw new Error(`path traversal is not allowed: ${p}`)
  }
  if (pathname !== '/openapi.json' && !pathname.startsWith('/api/')) {
    throw new Error(`path must start with /api/ or equal /openapi.json (got: ${pathname})`)
  }
  return normalized
}

async function fetchJsonOrText(url, init) {
  const res = await fetch(url, init)
  const contentType = String(res.headers.get('content-type') ?? '')
  const rawText = await res.text()
  let data = rawText
  if (contentType.includes('json') || rawText.trimStart().startsWith('{') || rawText.trimStart().startsWith('[')) {
    try {
      data = JSON.parse(rawText)
    } catch {
      /* keep plain text when server returns non-JSON body */
    }
  }
  return { ok: res.ok, status: res.status, url: String(url), data }
}

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function resolveCliExtraArgs(extraArgs, cwd) {
  if (!Array.isArray(extraArgs)) return []
  const out = []
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = String(extraArgs[i])
    out.push(arg)
    if ((arg === '--hqpcbx' || arg === '--ses') && i + 1 < extraArgs.length) {
      i += 1
      const nextVal = String(extraArgs[i]).trim()
      out.push(path.isAbsolute(nextVal) ? path.resolve(nextVal) : path.resolve(cwd, nextVal))
    }
  }
  return out
}

function createTools(ctx, service, skills) {
  const skillNames = skills.map((s) => s.name)

  const serviceTool = {
    name: 'hqpcb_lite_service',
    description:
      'Ensure, inspect, list sessions, or stop the managed localhost hqpcb-lite HTTP/REST server. ' +
      'Use before manual HTTP/Python calls or to retrieve swaggerUrl, openapiUrl, and cliBin.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['ensure', 'status', 'stop', 'sessions'],
          description: 'Lifecycle action: ensure running (default), status, stop, or sessions.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJson,
    },
    async execute(args) {
      const action = String(args?.action ?? 'ensure')
      if (action === 'status') {
        return { ok: true, ...service.status(), skills: skillNames }
      }
      if (action === 'stop') {
        const res = await service.stop()
        return { ok: true, ...res, ...service.status(), skills: skillNames }
      }
      if (action === 'sessions') {
        const info = await service.ensureStarted()
        const sessRes = await fetchJsonOrText(new URL('/api/session', info.url), { method: 'GET' })
        return {
          ok: sessRes.ok,
          ...service.status(),
          skills: skillNames,
          sessions: sessRes.data,
        }
      }
      await service.ensureStarted()
      return { ok: true, ...service.status(), skills: skillNames }
    },
  }

  const apiTool = {
    name: 'hqpcb_lite_api',
    description:
      'Invoke any /api/* endpoint or /openapi.json on the managed hqpcb-lite service. ' +
      'Automatically ensures the local server is running and resolves relative file paths ' +
      'in top-level file fields against the session workspace.',
    parameters: {
      type: 'object',
      properties: {
        method: {
          type: 'string',
          enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
          description: 'HTTP method (default: GET).',
        },
        path: {
          type: 'string',
          description: 'Endpoint path starting with /api/ or equal to /openapi.json.',
        },
        query: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional query parameters appended to the URL.',
        },
        body: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional JSON request body for mutating requests.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJson,
    },
    async execute(args, exec) {
      const method = String(args?.method ?? 'GET').toUpperCase()
      const apiPath = validateApiPath(args?.path)
      const cwd = sessionCwdOf(ctx, exec) ?? process.cwd()
      const info = await service.ensureStarted()

      const targetUrl = new URL(apiPath, info.url)
      const resolvedQuery = resolvePathFields(args?.query, cwd)
      if (resolvedQuery && typeof resolvedQuery === 'object') {
        for (const [k, v] of Object.entries(resolvedQuery)) {
          if (v === undefined || v === null) continue
          targetUrl.searchParams.set(k, String(v))
        }
      }

      const headers = { accept: 'application/json' }
      const init = {
        method,
        headers,
        signal: exec?.signal,
      }

      if (args?.body !== undefined && method !== 'GET' && method !== 'HEAD') {
        const resolvedBody = resolvePathFields(args.body, cwd)
        headers['content-type'] = 'application/json'
        init.body = JSON.stringify(resolvedBody)
      }

      return fetchJsonOrText(targetUrl, init)
    },
  }

  const cliTool = {
    name: 'hqpcb_lite_cli',
    description:
      'Run hqpcb-lite-cli offline CAD conversions without starting the HTTP server. ' +
      'Supports Altium .PcbDoc, KiCad .kicad_pcb, and .hqpcbx exports to HTML, PNG, or Gerber ZIP. ' +
      'Use export-dsn for SPECCTRA routing and import-ses with --ses to write a routed .hqpcbx.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          enum: CLI_COMMANDS,
          description: 'Offline CLI subcommand.',
        },
        inPath: {
          type: 'string',
          description: 'Input file path (relative paths resolve against the session workspace).',
        },
        outPath: {
          type: 'string',
          description: 'Output file path (relative paths resolve against the session workspace).',
        },
        overwrite: {
          type: 'boolean',
          description: 'Overwrite existing output/intermediate files (default: true).',
        },
        extraArgs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional CLI flags such as --theme dark --vendor kicad.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJson,
    },
    async execute(args, exec) {
      const command = String(args?.command ?? '').trim()
      if (!CLI_COMMANDS.includes(command)) {
        throw new Error(`unsupported hqpcb-lite-cli command: ${command}`)
      }
      if (!fs.existsSync(service.cliBin)) {
        throw new Error(`hqpcb-lite-cli entrypoint missing: ${service.cliBin}`)
      }

      const cwd = sessionCwdOf(ctx, exec) ?? process.cwd()
      const resolvedIn = args?.inPath ? resolveWorkspacePath(ctx, exec, args.inPath) : undefined
      const resolvedOut = args?.outPath ? resolveWorkspacePath(ctx, exec, args.outPath) : undefined

      const cliArgs = [service.cliBin, command]
      if (command !== 'help') {
        if (resolvedIn) cliArgs.push('--in', resolvedIn)
        if (resolvedOut) cliArgs.push('--out', resolvedOut)
        const extra = resolveCliExtraArgs(args?.extraArgs, cwd)
        if (args?.overwrite !== false && !extra.includes('--overwrite') && !extra.includes('-f') && !extra.includes('-y')) {
          cliArgs.push('--overwrite')
        }
        if (!extra.includes('--json')) {
          cliArgs.push('--json')
        }
        cliArgs.push(...extra)
      }

      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, cliArgs, {
          cwd,
          signal: exec?.signal,
          maxBuffer: 16 * 1024 * 1024,
        })
        let result
        const trimmed = stdout.trim()
        if (trimmed) {
          const lastLine = trimmed.split(/\r?\n/).pop() ?? ''
          try {
            result = JSON.parse(lastLine)
          } catch {
            /* keep stdout text when command outputs non-JSON */
          }
        }
        return {
          ok: true,
          exitCode: 0,
          command,
          ...(resolvedIn ? { inPath: resolvedIn } : {}),
          ...(resolvedOut ? { outPath: resolvedOut } : {}),
          ...(result !== undefined ? { result } : {}),
          stdout,
          stderr,
        }
      } catch (err) {
        const exitCode = typeof err?.code === 'number' ? err.code : 1
        return {
          ok: false,
          exitCode,
          command,
          ...(resolvedIn ? { inPath: resolvedIn } : {}),
          ...(resolvedOut ? { outPath: resolvedOut } : {}),
          error: err instanceof Error ? err.message : String(err),
          stdout: typeof err?.stdout === 'string' ? err.stdout : '',
          stderr: typeof err?.stderr === 'string' ? err.stderr : '',
        }
      }
    },
  }

  return [serviceTool, apiTool, cliTool]
}

function createWebHandler(ctx, service, skills, drawings) {
  const skillNames = skills.map((s) => s.name)
  const previewCache = new Map()
  const PREVIEW_CACHE_CAP = 32
  const previewDir = path.join(os.tmpdir(), `dsh-hqpcb-lite-preview-${process.pid}-${randomUUID().slice(0, 8)}`)
  let previewDirCreated = false
  let previewExitHook = null

  function cleanupPreviews() {
    if (previewExitHook) {
      process.removeListener('exit', previewExitHook)
      previewExitHook = null
    }
    previewCache.clear()
    if (previewDirCreated) {
      previewDirCreated = false
      try {
        fs.rmSync(previewDir, { recursive: true, force: true })
      } catch {
        /* ignore cleanup error */
      }
    }
  }

  function ensurePreviewDir() {
    fs.mkdirSync(previewDir, { recursive: true })
    if (!previewDirCreated) {
      previewDirCreated = true
      previewExitHook = () => cleanupPreviews()
      process.once('exit', previewExitHook)
    }
  }

  function cacheSet(key, entry) {
    if (previewCache.size >= PREVIEW_CACHE_CAP) {
      const oldest = previewCache.keys().next().value
      if (oldest !== undefined) previewCache.delete(oldest)
    }
    previewCache.set(key, entry)
  }

  function readJsonBody(req, maxBytes = 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      req.on('data', (chunk) => {
        total += chunk.length
        if (total > maxBytes) {
          reject(Object.assign(new Error('request body too large'), { status: 413 }))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        if (!raw) {
          resolve({})
          return
        }
        try {
          resolve(JSON.parse(raw))
        } catch {
          reject(Object.assign(new Error('invalid JSON body'), { status: 400 }))
        }
      })
      req.on('error', (err) => reject(err))
    })
  }

  function decodeSegment(seg) {
    try {
      return decodeURIComponent(seg)
    } catch {
      return undefined
    }
  }

  function resolveDocumentFilePath(payload) {
    const absHint = typeof payload?.absolutePath === 'string' ? payload.absolutePath.trim() : ''
    let resolved = ''

    if (absHint) {
      resolved = path.resolve(absHint)
    } else if (typeof payload?.resourceAddress === 'string' && payload.resourceAddress.startsWith('dsh-resource://file/')) {
      const rawAddr = payload.resourceAddress
      const end = rawAddr.search(/[?#]/)
      const body = rawAddr.slice('dsh-resource://file/'.length, end === -1 ? undefined : end)
      const segments = body.split('/')
      const scope = segments[0]
      const rest = segments.slice(1)
      if (scope === 'absolute' && rest.length > 0) {
        const parts = rest.map(decodeSegment)
        if (parts.some((p) => p === undefined)) {
          throw Object.assign(new Error('invalid resourceAddress encoding'), { status: 400 })
        }
        const joined = parts.join('/')
        resolved = /^[A-Za-z]:\//.test(joined) ? path.resolve(joined) : path.resolve('/' + joined)
      } else if (scope === 'session' && rest.length > 1) {
        const sid = decodeSegment(rest[0])
        const parts = rest.slice(1).map(decodeSegment)
        if (!sid || parts.some((p) => p === undefined)) {
          throw Object.assign(new Error('invalid session resourceAddress'), { status: 400 })
        }
        const baseCwd = ctx?.sessions?.get?.(sid)?.header?.cwd ?? process.cwd()
        resolved = path.resolve(baseCwd, parts.join('/'))
      }
    } else if (typeof payload?.path === 'string' && payload.path.trim()) {
      const sid = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
      const baseCwd = (sid ? ctx?.sessions?.get?.(sid)?.header?.cwd : null) ?? process.cwd()
      const rawP = payload.path.trim()
      resolved = path.isAbsolute(rawP) ? path.resolve(rawP) : path.resolve(baseCwd, rawP)
    }

    if (!resolved) {
      throw Object.assign(new Error('absolutePath, resourceAddress, or path is required'), { status: 400 })
    }
    if (!fs.existsSync(resolved)) {
      throw Object.assign(new Error(`file not found: ${resolved}`), { status: 404 })
    }
    const stat = fs.statSync(resolved)
    if (!stat.isFile()) {
      throw Object.assign(new Error(`not a file: ${resolved}`), { status: 400 })
    }
    return { absPath: resolved, stat }
  }

  async function handlePreviewOpen(req, res) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'method_not_allowed', message: 'POST required' } })
      return
    }
    let payload
    try {
      payload = await readJsonBody(req)
    } catch (err) {
      sendJson(res, err?.status || 400, {
        ok: false,
        error: { code: 'bad_request', message: err instanceof Error ? err.message : String(err) },
      })
      return
    }

    let absPath
    let stat
    try {
      ;({ absPath, stat } = resolveDocumentFilePath(payload))
    } catch (err) {
      sendJson(res, err?.status || 400, {
        ok: false,
        error: { code: 'bad_path', message: err instanceof Error ? err.message : String(err) },
      })
      return
    }

    const ext = path.extname(absPath).toLowerCase()
    const versionStamp = `${Math.floor(stat.mtimeMs)}:${stat.size}`
    // Older AD conversions lost channel designators. Only consider a regular
    // sibling of the same name, and expire the preview if that source changes.
    const sibling = ext === '.hqpcbx' ? absPath.slice(0, -ext.length) + '.PcbDoc' : ''
    let adStat
    if (sibling) {
      try {
        const file = fs.lstatSync(sibling)
        if (file.isFile()) adStat = file
      } catch { /* A standalone HQPCBX needs no sidecar. */ }
    }
    const owner = payload.sessionId || /^dsh-resource:\/\/file\/session\/([^/]+)/.exec(payload.resourceAddress || '')?.[1]
    const sourceStamp = adStat ? `|${adStat.mtimeMs}|${adStat.size}` : ''
    const cacheKey = createHash('sha256').update(`${absPath}|${stat.mtimeMs}|${stat.size}${sourceStamp}`).digest('hex').slice(0, 20)
    const info = await service.ensureStarted()

    if (payload?.reload !== true && previewCache.has(cacheKey)) {
      const cached = previewCache.get(cacheKey)
      const checkRes = await fetchJsonOrText(new URL(`/api/session/${encodeURIComponent(cached.sessionId)}`, info.url), {
        method: 'GET',
      })
      if (checkRes.ok) {
        sendJson(res, 200, {
          ok: true,
          drawingKey: drawings.open(owner, absPath, cached.kind, cached.sessionId),
          filePath: absPath,
          sessionId: cached.sessionId,
          kind: cached.kind,
          viewUrl: cached.viewUrl,
          openUrl: `/hqpcb-lite/open?view=${cached.kind}&session=${encodeURIComponent(cached.sessionId)}`,
          version: versionStamp,
          fileName: path.basename(absPath),
          cached: true,
        })
        return
      }
      previewCache.delete(cacheKey)
    }

    let endpoint = ''
    let reqBody
    let kind = 'pcb'

    if (ext === '.hqpcbx' || ext === '.hqpcb' || ext === '.hqsch') {
      kind = ext === '.hqsch' ? 'sch' : 'pcb'
      endpoint = '/api/session'
      reqBody = { board: absPath }
      if (adStat) {
        ensurePreviewDir()
        const target = path.join(previewDir, `${cacheKey}-${randomUUID()}.hqpcbx`)
        const helper = path.join(service.runtimeDir, 'src/altium/legacyPreview.js')
        try {
          await execFileAsync(process.execPath, [helper, absPath, sibling, target], { timeout: 30000 })
          if (fs.existsSync(target)) reqBody = { board: target, readonly: true }
        } catch (err) {
          process.stderr.write(`hqpcb-lite: legacy reference check failed (${err.code || 'error'}), using original board\n`)
        }
      }
    } else if (ext === '.schdoc' || ext === '.prjpcb') {
      ensurePreviewDir()
      kind = 'sch'
      endpoint = '/api/sch/import/altium'
      reqBody = {
        schdoc: absPath,
        hqsch: path.join(previewDir, `${cacheKey}.hqsch`),
        readonly: true,
      }
    } else if (ext === '.brd' || ext === '.pcbdoc' || ext === '.kicad_pcb') {
      ensurePreviewDir()
      const tempOut = path.join(previewDir, `${cacheKey}.hqpcbx`)
      if (ext === '.brd') {
        endpoint = '/api/pcb/import/allegro'
        reqBody = { brd: absPath, hqpcbx: tempOut, overwrite: true }
      } else if (ext === '.pcbdoc') {
        endpoint = '/api/pcb/import/altium'
        reqBody = { pcbdoc: absPath, hqpcbx: tempOut, overwrite: true }
      } else {
        endpoint = '/api/pcb/import/kicad'
        reqBody = { kicad: absPath, hqpcbx: tempOut, overwrite: true }
      }
    } else {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'unsupported_format', message: `unsupported file extension: ${ext || '(none)'}` },
      })
      return
    }

    const upstreamRes = await fetchJsonOrText(new URL(endpoint, info.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(reqBody),
    })

    if (!upstreamRes.ok || !upstreamRes.data || upstreamRes.data.ok !== true) {
      const msg = upstreamRes.data?.error || upstreamRes.data?.message || `upstream HTTP ${upstreamRes.status}`
      sendJson(res, upstreamRes.status >= 400 ? upstreamRes.status : 502, {
        ok: false,
        error: { code: 'preview_open_failed', message: String(msg) },
      })
      return
    }

    const session = upstreamRes.data.session || {}
    const sessionId = String(session.id || upstreamRes.data.sessionId || '')
    if (!sessionId) {
      sendJson(res, 502, {
        ok: false,
        error: { code: 'preview_open_failed', message: 'missing sessionId from hqpcb-lite' },
      })
      return
    }

    const viewKind = session.kind === 'sch' || kind === 'sch' ? 'sch' : 'pcb'
    const fallbackView = new URL(
      `${viewKind === 'sch' ? '/schview' : '/pcbview'}?session=${encodeURIComponent(sessionId)}`,
      info.url,
    ).toString()
    const preview = new URL(session.viewUrl || upstreamRes.data.viewUrl || fallbackView, info.url)
    // DSH can recreate a session on each tab switch. Keep the document revision stable.
    if (viewKind === 'sch') preview.searchParams.set('viewKey', cacheKey)
    const viewUrl = preview.toString()

    cacheSet(cacheKey, { sessionId, viewUrl, kind: viewKind })
    sendJson(res, 200, {
      drawingKey: drawings.open(owner, absPath, viewKind, sessionId),
      filePath: absPath,
      ok: true,
      sessionId,
      kind: viewKind,
      viewUrl,
      openUrl: `/hqpcb-lite/open?view=${viewKind}&session=${encodeURIComponent(sessionId)}`,
      version: versionStamp,
      fileName: path.basename(absPath),
      cached: false,
    })
  }

  const handler = async (req, res) => {
    if (!isTrustedRequest(req)) {
      sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
      return
    }

    try {
      const url = new URL(req.url ?? '/', 'http://dsh.internal')
      const pathname = url.pathname

      if (pathname === '/hqpcb-lite/status') {
        if (url.searchParams.get('ensure') === '1') {
          await service.ensureStarted()
        }
        sendJson(res, 200, {
          ok: true,
          ...service.status(),
          skills: skillNames,
        })
        return
      }

      if (pathname === '/hqpcb-lite/preview/command') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false })
        const input = await readJsonBody(req, 4096)
        return sendJson(res, 200, drawings.exchange(input || {}))
      }

      if (pathname === '/hqpcb-lite/preview/drawing') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false })
        const ok = drawings.update(await readJsonBody(req, 65536))
        return sendJson(res, ok ? 200 : 400, { ok })
      }

      if (pathname === '/hqpcb-lite/preview/open') {
        await handlePreviewOpen(req, res)
        return
      }

      if (pathname === '/hqpcb-lite/open') {
        const info = await service.ensureStarted()
        const view = url.searchParams.get('view') ?? 'pcb'
        const targetPath = view === 'sch' ? '/schview' : view === 'swagger' ? '/swagger' : '/pcbview'
        const targetUrl = new URL(targetPath, info.url)
        for (const key of ['session', 'path', 'theme', 'lang']) {
          const val = url.searchParams.get(key)
          if (val !== null && val !== '') targetUrl.searchParams.set(key, val)
        }
        res.writeHead(302, {
          location: targetUrl.toString(),
          'cache-control': 'no-store',
        })
        res.end()
        return
      }

      if (pathname.startsWith('/hqpcb-lite/api/')) {
        const info = await service.ensureStarted()
        const upstreamPath = pathname.slice('/hqpcb-lite'.length) + url.search
        const upstreamUrl = new URL(upstreamPath, info.url)
        const headers = { ...req.headers, host: upstreamUrl.host }
        delete headers['connection']

        const upstreamReq = http.request(
          upstreamUrl,
          {
            method: req.method,
            headers,
          },
          (upstreamRes) => {
            const resHeaders = { ...upstreamRes.headers }
            delete resHeaders['connection']
            res.writeHead(upstreamRes.statusCode ?? 502, resHeaders)
            if (typeof res.flushHeaders === 'function') res.flushHeaders()
            upstreamRes.pipe(res)
          },
        )

        upstreamReq.on('error', (err) => {
          if (!res.headersSent) {
            sendJson(res, 502, {
              ok: false,
              error: { code: 'bad_gateway', message: err instanceof Error ? err.message : String(err) },
            })
          } else {
            res.destroy()
          }
        })

        res.on('close', () => {
          if (!res.writableEnded && !upstreamReq.destroyed) {
            upstreamReq.destroy()
          }
        })
        req.pipe(upstreamReq)
        return
      }

      sendJson(res, 404, { ok: false, error: { code: 'not_found', message: `unknown route: ${pathname}` } })
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: { code: 'internal', message: err instanceof Error ? err.message : String(err) },
        })
      } else {
        res.destroy()
      }
    }
  }

  return { handler, cleanup: cleanupPreviews }
}

/**
 * Cordis host entry for `@huaqiu/dsh-hqpcb-lite`.
 * @param {any} ctx
 * @param {{ runtimeDir?: string, startTimeoutMs?: number }} [config]
 * @returns {() => void}
 */
export function apply(ctx, config = {}) {
  if (!ctx?.skills || typeof ctx.skills.register !== 'function') {
    throw new Error(`${name} requires the DSH skills service (ctx.skills.register).`)
  }
  if (!ctx?.tools || typeof ctx.tools.register !== 'function') {
    throw new Error(`${name} requires the DSH tools service (ctx.tools.register).`)
  }

  const runtimeDir = resolveRuntimeDir(import.meta.url, config.runtimeDir)
  const service = createServiceManager({
    runtimeDir,
    startTimeoutMs: config.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS,
  })
  const skills = discoverBundledSkills(runtimeDir)
  if (skills.length === 0) {
    process.stderr.write(`${name}: warn: no bundled skills found under ${path.join(runtimeDir, 'skills')}\n`)
  }

  const disposers = []

  for (const skill of skills) {
    const dispose = ctx.skills.register({
      name: skill.name,
      description: skill.description,
      content: skill.content,
      source: 'runtime',
      resourceBase: { kind: 'directory', path: skill.dir },
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  const drawings = drawingStore(service)
  disposers.push(drawings.clear)
  for (const tool of [...createTools(ctx, service, skills), drawings.tool]) {
    const dispose = ctx.tools.register(tool)
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  const webRoute = createWebHandler(ctx, service, skills, drawings)
  disposers.push(webRoute.cleanup)

  const mountWebRoutes = (webCtx) => {
    const reg = () =>
      webCtx.webServer.register({
        kind: 'prefix',
        path: '/hqpcb-lite',
        handler: webRoute.handler,
      })
    if (typeof webCtx.effect === 'function') {
      webCtx.effect(reg, `${name}: /hqpcb-lite routes`)
    } else {
      const dispose = reg()
      if (typeof dispose === 'function') disposers.push(dispose)
    }
  }

  if (typeof ctx.inject === 'function') {
    const prompt = ctx.inject(['systemPrompt'], scope => {
      scope.effect(() => scope.systemPrompt.section(drawings.section), 'hqpcb-lite: current drawing')
    })
    if (prompt?.dispose) disposers.push(() => prompt.dispose())
    const fiber = ctx.inject(['webServer'], mountWebRoutes)
    if (fiber && typeof fiber.dispose === 'function') {
      disposers.push(() => fiber.dispose())
    }
  } else if (ctx.webServer && typeof ctx.webServer.register === 'function') {
    mountWebRoutes(ctx)
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* ignore disposer failures on shutdown */
      }
    }
    service.stop().catch(() => {})
  }
}
