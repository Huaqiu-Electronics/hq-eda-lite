import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'

const name = '@huaqiu/dsh-hqpcb-lite'
const remote = 'https://github.com/Huaqiu-Electronics/dsh-pcb-eda.git'
const read = (file) => JSON.parse(fs.readFileSync(file))

export function hostCounts(log) {
  const clean = log.replace(/\x1b\[[0-9;]*m/g, '').split('\n')
  const rows = clean.filter((line) => /(?:^|test:)\s*Tests\s+\d+/.test(line))
  const count = (word) =>
    rows.reduce((sum, line) => sum + Number(line.match(new RegExp('(\\d+) ' + word))?.[1] || 0), 0)
  const stats = { passed: count('passed'), skipped: count('skipped'), failed: count('failed') }
  for (const line of clean) {
    const node = line.match(/(?:^|test:)\s*[ℹ#]\s+(pass|fail|skipped)\s+(\d+)\s*$/)
    if (node) stats[{ pass: 'passed', fail: 'failed', skipped: 'skipped' }[node[1]]] += Number(node[2])
  }
  assert(
    stats.passed &&
      !stats.failed &&
      clean.some(
        (row) =>
          row.includes('hardware-engineering test:') ||
          /RUN\s+.*\/packages\/hardware-engineering\s*$/.test(row),
      ),
    'Incomplete product tests',
  )
  return stats
}

export function checkHost({ config, temp, fixture, out, installed, version, tgz, step, run, report }) {
  const { productDir, harnessDir: harness, freefall, primaryRuntime: primary, nodeBin } = config
  const mode = process.env.HQPCB_HARNESS_MODE || config.harnessMode || 'desktop'
  assert(['desktop', 'web'].includes(mode), 'Use desktop or web Harness mode')
  const env = {
    PATH: nodeBin + ':' + process.env.PATH,
    ...(config.corepackHome && { COREPACK_HOME: config.corepackHome }),
  }
  const base = path.join(temp, 'harness-test')
  const host = path.join(base, 'host')
  fs.mkdirSync(host, { recursive: true })
  const dir = path.join(out, 'screenshots')
  fs.mkdirSync(dir)
  step('同步 dsh-pcb-eda main，绑定本次插件包')
  const commit = run('git', ['ls-remote', '--exit-code', remote, 'refs/heads/main'], productDir).split(
    /\s/,
  )[0]
  assert.match(commit, /^[0-9a-f]{40}$/)
  run('git', ['fetch', '--no-tags', '--no-write-fetch-head', remote, commit], productDir)
  const tar = path.join(base, 'product.tar')
  run('git', ['archive', '--output', tar, commit], productDir)
  run('tar', ['-xf', tar, '-C', host], base)
  const bundle = path.join(host, 'packages/hardware-engineering')
  const file = path.join(bundle, 'package.json')
  const pkg = read(file)
  assert(pkg.dependencies[name], 'Product no longer declares the plugin')
  const product = (report.harness = {
    mode,
    commit,
    harnessCommit: run('git', ['rev-parse', 'HEAD'], harness),
    previousPin: pkg.dependencies[name],
    version,
  })
  // Keep the same exact registry pin as production. Only the scratch resolver uses a tarball.
  pkg.dependencies[name] = version
  const yaml = path.join(host, 'pnpm-workspace.yaml')
  assert(!/^overrides:/m.test(fs.readFileSync(yaml, 'utf8')), 'Review new product overrides')
  fs.appendFileSync(
    yaml,
    '\noverrides:\n  "' +
      name +
      '@' +
      version +
      '": ' +
      JSON.stringify('file:' + path.relative(host, tgz)) +
      '\n',
  )
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n')
  run('pnpm', ['install', '--no-frozen-lockfile', '--prefer-offline'], host, env)
  const plugin = path.join(bundle, 'node_modules', name)
  assert.equal(read(path.join(plugin, 'package.json')).version, version)
  // Compare the actual host installation byte for byte with the verified npm consumer.
  let matched = 0
  for (const item of fs.readdirSync(installed, { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue
    const src = path.join(item.parentPath, item.name)
    const relative = path.relative(installed, src)
    if (relative.startsWith('node_modules/')) continue
    assert(
      fs.readFileSync(src).equals(fs.readFileSync(path.join(plugin, relative))),
      'Host mismatch: ' + relative,
    )
    matched++
  }
  assert.equal(matched, report.package.files)
  product.matchedFiles = matched
  step('构建 dsh-pcb-eda 并执行产品测试')
  run('pnpm', ['build'], host, env)
  // Run packages serially: the product installer tests poll short-lived files at 10 ms intervals.
  product.tests = hostCounts(
    run('pnpm', ['-r', '--workspace-concurrency=1', 'test'], host, {
      ...env,
      VITEST_MAX_WORKERS: '3',
      DSH_HOME: path.join(base, 'test-home'),
    }),
  )
  step('启动 Harness ' + mode + '，用 Freefall 和渲染器检查 AD 图纸')
  const authDir = path.join(os.homedir(), 'Library/Application Support/HQPCB Harness QA/auth')
  const input = path.join(base, 'settings.json')
  fs.writeFileSync(
    input,
    JSON.stringify({ base, harness, fixture, dir, primary, freefall, mode, authDir, version }),
    { mode: 0o600 },
  )
  run('node', [path.join(import.meta.dirname, 'release-harness.mjs'), input], base, env)
  product.ui = read(path.join(dir, 'ui.json'))
  assert.equal(product.ui.status, 'passed')
  assert.equal(product.ui.freefall.via, 'ax-press')
  assert.equal(product.ui.documents.length, 4)
  assert.equal(product.ui.screenshots.length, 8)
  console.log(
    '  ' +
      product.tests.passed +
      ' product tests · ' +
      product.ui.screenshots.length +
      ' screenshots · ' +
      dir,
  )
}
