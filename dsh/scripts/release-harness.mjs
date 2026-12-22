import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { inspect } from './release-ui.mjs'

// All development project links and all browser state belong to this test only.
const { base, harness, fixture, dir, primary, freefall, mode, authDir, version } = JSON.parse(
  fs.readFileSync(process.argv[2]),
)
assert(['desktop', 'web'].includes(mode))
const require = createRequire(path.join(harness, 'package.json'))
const { chromium } = require('./node_modules/.pnpm/node_modules/playwright-core')
const { register } = require('tsx/esm/api')
register()
const load = (file) => import(pathToFileURL(path.join(harness, file)).href)
const { prepareDevelopmentProject } = await load('apps/desktop/scripts/development-project.ts')
const { createPluginProfile } = await load('apps/desktop/src/project-manager.ts')
const { DESKTOP_HOST_PROTOCOL_VERSION } = await load('apps/desktop/src/host-protocol.ts')
const { resolveDesktopBuildTarget } = await load('apps/desktop/scripts/desktop-build-paths.mjs')
const desktop = path.join(harness, 'apps/desktop')
const project = path.join(base, 'project')
const profile = path.join(base, 'home/profiles', mode)
const docs = path.join(base, 'documents')
const read = (f) => JSON.parse(fs.readFileSync(f))
const release = {
  schemaVersion: 1,
  version: read(path.join(desktop, 'package.json')).version,
  hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
  nodeVersion: process.versions.node,
  pnpmVersion: read(path.join(desktop, 'node_modules/pnpm/package.json')).version,
}
prepareDevelopmentProject({
  projectDir: project,
  cliDir: path.join(harness, 'apps/cli'),
  hostDir: path.join(harness, 'apps/desktop-host'),
  dependencyDir: path.join(harness, 'node_modules/.pnpm/node_modules'),
  release,
  target: resolveDesktopBuildTarget(),
})
createPluginProfile(profile)
if (mode === 'desktop') {
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 })
  fs.symlinkSync(authDir, path.join(base, 'home/auth'), 'dir')
}
const patch = path.join(profile, 'cordis.patch.yml')
fs.writeFileSync(
  patch,
  JSON.stringify([
    {
      id: 'workspace-controller',
      name: '@deepseek-ai/dsh-api-workspace-controller',
      config: { documentsDirectory: docs },
    },
  ]),
)
const bundle = path.join(base, 'host/packages/hardware-engineering')
const plugin = fs.realpathSync(path.join(bundle, 'node_modules/@huaqiu/dsh-hqpcb-lite'))
assert.equal(read(path.join(plugin, 'package.json')).version, version)
// Harness resolves the bundle from the CLI installation before the selected profile.
const cli = path.join(project, 'node_modules/@deepseek-ai/dsh')
fs.unlinkSync(cli)
fs.cpSync(path.join(harness, 'apps/cli'), cli, {
  recursive: true,
  filter: (f) => path.basename(f) !== 'node_modules',
})
fs.mkdirSync(path.join(cli, 'node_modules'), { recursive: true })
const cliModules = path.join(harness, 'apps/cli/node_modules')
for (const entry of fs.readdirSync(cliModules)) {
  if (entry.startsWith('.') || entry === '@huaqiu') continue
  fs.symlinkSync(fs.realpathSync(path.join(cliModules, entry)), path.join(cli, 'node_modules', entry), 'dir')
}
for (const root of [project, profile, cli]) {
  const dir = path.join(root, 'node_modules/@huaqiu')
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, src] of Object.entries({
    'hardware-engineering': bundle,
    'dsh-hqpcb-lite': plugin,
    'dsh-engineering-workbench': path.join(base, 'host/packages/dsh-engineering-workbench'),
  })) {
    const file = path.join(dir, name)
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(file)
    fs.symlinkSync(src, file, 'dir')
  }
}
fs.mkdirSync(path.join(docs, 'deepseek-harness/default-workspace'), { recursive: true })
fs.cpSync(fixture, path.join(docs, 'deepseek-harness/default-workspace/AD-First-1214'), { recursive: true })
const bundleID = 'local.huaqiu.qa.' + randomUUID().toLowerCase()
const bundleDir = path.join(base, 'Harness QA.app')
const executable = path.join(bundleDir, 'Contents/MacOS/Electron')
const electron = createRequire(path.join(desktop, 'package.json'))('electron')
const source = path.resolve(electron, '../../..')
execFileSync('/usr/bin/ditto', [source, bundleDir])
for (const [key, value] of Object.entries({
  CFBundleIdentifier: bundleID,
  CFBundleName: 'Harness QA',
  CFBundleDisplayName: 'Harness QA',
})) {
  execFileSync('/usr/bin/plutil', [
    '-replace',
    key,
    '-string',
    value,
    path.join(bundleDir, 'Contents/Info.plist'),
  ])
}
execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundleDir], { stdio: 'pipe' })
const userData = path.join(base, 'userData')
const env = {
  ...process.env,
  DSH_HOME: path.join(base, 'home'),
  DSH_DESKTOP_DSH_DIR: project,
  DSH_DESKTOP_PRIMARY_RUNTIME_DIR: primary,
  DSH_DESKTOP_OPEN_DEVTOOLS: '0',
  DSH_CLIENT_VERSION: release.version,
}

const children = []
const result = {
  mode,
  version,
  harnessVersion: release.version,
  productVersion: read(path.join(bundle, 'package.json')).version,
  screenshots: [],
  documents: [],
}
let browser
function start(command, args, cwd) {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  children.push(child)
  let log = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (b) => {
      log = (log + b).slice(-16000)
    })
  return { child, log: () => log }
}
function shutdown() {
  for (const child of children.reverse()) {
    if (child.pid && child.exitCode === null && !child.signalCode) {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {}
    }
  }
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    shutdown()
    process.exit(1)
  })
async function until(get, desc, proc, limit = 200) {
  for (let i = 0; i < limit; i++) {
    const value = await get()
    if (value) return value
    if (proc.child.exitCode !== null || proc.child.signalCode) break
    await delay(250)
  }
  throw Error(
    desc +
      ' failed. ' +
      proc
        .log()
        .split('\n')
        .filter((s) => /error|failed|fatal/i.test(s) && !/token|http|cookie|auth/i.test(s))
        .slice(-2)
        .join(' ')
        .slice(0, 350),
  )
}

try {
  let entry = desktop
  let url
  if (mode === 'web') {
    // Official local web profile in a dedicated, app-scoped Electron window for Freefall.
    const server = start(
      process.execPath,
      [path.join(cli, 'lib/bin.js'), '--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'],
      profile,
    )
    url = await until(
      () => server.log().match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+/)?.[0],
      'Harness web',
      server,
    )
    entry = path.join(base, 'window.cjs')
    fs.writeFileSync(
      entry,
      [
        "const {app,BrowserWindow}=require('electron')",
        'let window',
        "app.whenReady().then(()=>{window=new BrowserWindow({width:1620,height:960,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});window.loadURL('about:blank')})",
      ].join('\n'),
    )
  }
  const shell = start(
    executable,
    ['--remote-debugging-port=0', '--force-renderer-accessibility', '--user-data-dir=' + userData, entry],
    desktop,
  )
  const portFile = path.join(userData, 'DevToolsActivePort')
  const port = await until(
    () => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]),
    'Electron',
    shell,
  )
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 15000 })
  const page = await until(
    () =>
      browser
        .contexts()[0]
        .pages()
        .find((p) => (mode === 'web' ? p.url() === 'about:blank' : p.url().startsWith('dsh-app://app/'))),
    'Harness window',
    shell,
  )
  if (url) await page.goto(url, { waitUntil: 'domcontentloaded' })
  await page.getByText('硬件工作台', { exact: true }).first().waitFor({ timeout: 45000 })
  await delay(1800)
  if (mode === 'desktop') {
    const login = page.getByText('华秋EDA AI登录', { exact: true }).first()
    if (await login.isVisible()) {
      console.log('请在 Harness QA 窗口完成华秋登录')
      await login.waitFor({ state: 'hidden', timeout: 180000 })
    }
  }
  const client = fs.readFileSync(path.join(plugin, 'lib/client.js'), 'utf8').trim()
  // Both dsh-app and Web load combo resources. Inspect the running plugin, not an HTTP re-fetch.
  const cdp = await page.context().newCDPSession(page)
  const scripts = new Set()
  cdp.on('Debugger.scriptParsed', (event) => {
    if (event.url.includes('dsh-hqpcb-lite')) scripts.add(event.scriptId)
  })
  try {
    await cdp.send('Debugger.enable')
    result.clientMatched = false
    for (const scriptId of scripts) {
      const { scriptSource } = await cdp.send('Debugger.getScriptSource', { scriptId })
      if (scriptSource.includes(client)) {
        result.clientMatched = true
        break
      }
    }
  } finally {
    await cdp.detach()
  }
  assert(result.clientMatched, 'Harness did not load candidate client.js')
  await inspect(page, { plugin, dir, freefall, bundleID, result })
  console.log('Harness ' + mode + ' + Freefall passed')
  result.status = 'passed'
} catch (error) {
  result.status = 'failed'
  // Keep user data, sign-in pages and loopback authentication URLs out of reports.
  const message = error.message
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\S*:\/\/\S+/g, '[URL]')
    .split('\n')[0]
  console.error(
    message.slice(0, 250),
    error.stack
      .split('\n')
      .filter((s) => s.includes('release-ui.mjs:'))
      .slice(-1),
  )
  process.exitCode = 1
} finally {
  fs.writeFileSync(path.join(dir, 'ui.json'), JSON.stringify(result, null, 2) + '\n')
  await browser?.close().catch(() => {})
  shutdown()
  await delay(900)
  for (const child of children)
    if (child.exitCode === null && !child.signalCode) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
    }
}
