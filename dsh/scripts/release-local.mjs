import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { snapshot } from './release-sync.mjs'
import { checkHost } from './release-product.mjs'
import { verifyAD } from './release-ad.mjs'

const root = path.resolve(import.meta.dirname, '..')
const dist = path.join(root, 'dist')
const releases = path.join(dist, 'releases')
const name = '@huaqiu/dsh-hqpcb-lite'
const registry = 'https://registry.npmjs.org/'
const archive = version => 'huaqiu-dsh-hqpcb-lite-' + version + '.tgz'
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
const digest = (file, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(fs.readFileSync(file)).digest(encoding)

export function nextVersion(current, versions, date = new Date()) {
  const base = current.match(/^\d+\.\d+\.\d+(?=-|$)/)?.[0]
  assert(base, 'Unexpected workspace version')
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(date).replaceAll('-', '')
  const prefix = base + '-' + day + '.'
  const used = [current, ...versions].filter(v => v.startsWith(prefix) && /^\d+$/.test(v.slice(prefix.length)))
  return prefix + (1 + Math.max(0, ...used.map(v => Number(v.slice(prefix.length)))))
}

export function verifyIntegrity(file, expected) {
  assert.equal('sha512-' + digest(file, 'sha512', 'base64'), expected, 'Integrity mismatch: ' + path.basename(file))
}

export function counts(log) {
  const number = key => Number(log.match(new RegExp('(?:^|\\s)' + key + '\\s+(\\d+)', 'm'))?.[1])
  const result = { tests: number('tests'), passed: number('pass'), skipped: number('skipped') }
  assert(result.tests > 0 && result.tests === result.passed && result.skipped === 0, 'Incomplete test run')
  assert(log.includes('AD unselected board and project') && log.includes('AD project and old HQPCBX'), 'Missing AD cases')
  return result
}

export function copySample(sample, fixture) {
  fs.cpSync(sample, fixture, { recursive: true, filter(file) {
    const stat = fs.lstatSync(file)
    if (stat.isDirectory()) return !['.git', 'node_modules'].includes(path.basename(file))
    return stat.isFile() && /\.(SchDoc|PrjPcb|PcbDoc|hqpcbx|Harness|Annotation|PrjPcbStructure)$/i.test(file)
  } })
}

function prepare() {
  const configPath = path.join(root, '.release.local.json')
  const config = fs.existsSync(configPath) ? read(configPath) : {}
  const sample = process.env.AD_SAMPLE || config.adSampleDir
  assert(sample, 'Configure adSampleDir in .release.local.json or set AD_SAMPLE')
  for (const file of ['Bluetooth_Sentinel.PcbDoc', 'Bluetooth_Sentinel.hqpcbx', 'Bluetooth_Sentinel.PrjPcb',
    'Bluetooth_Sentinel.SchDoc', 'Microcontroller_STM32F101.SchDoc']) {
    assert(fs.statSync(path.join(sample, file)).isFile(), 'Missing AD file: ' + file)
  }
  return { config, sample: fs.realpathSync(sample) }
}

function backup(meta, temp, run) {
  const version = meta.version
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  assert.equal(version, meta['dist-tags'].next)
  const targetDir = path.join(root, '.release-backups')
  fs.mkdirSync(targetDir, { recursive: true })
  const file = archive(version)
  const target = path.join(targetDir, file)
  const previous = path.join(releases, version, file)
  let from = fs.existsSync(previous) ? previous : path.join(dist, file)
  if (!fs.existsSync(target)) {
    if (!fs.existsSync(from)) {
      run('npm', ['pack', name + '@' + version, '--ignore-scripts', '--registry=' + registry], temp)
      from = path.join(temp, file)
    }
    verifyIntegrity(from, meta['dist.integrity'])
    fs.copyFileSync(from, target, fs.constants.COPYFILE_EXCL)
  }
  verifyIntegrity(target, meta['dist.integrity'])
  return { version, file: path.relative(root, target), sha256: digest(target), integrity: meta['dist.integrity'] }
}

function release() {
  const { config, sample } = prepare()
  fs.mkdirSync(releases, { recursive: true })
  const lock = path.join(releases, '.running')
  let fd
  try {
    fd = fs.openSync(lock, 'wx')
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('已有任务或上次异常中断，请核对 ' + lock + ' 中的进程号')
    throw error
  }
  const report = { started: new Date().toISOString(), node: process.version, status: 'running', published: false }
  let temp, out
  function step(stage) {
    console.log('• ' + stage)
    report.stage = stage
    if (out) save(path.join(out, 'report.json'), report)
  }
  function run(cmd, args, cwd, extra = {}) {
    const env = { ...process.env, NO_COLOR: '1', CI: 'true', npm_config_fetch_retries: '2' }
    for (const key of ['HQPCB_DSH_TEST_PACKAGE', 'HQPCB_LITE_RUNTIME_DIR', 'AD_SAMPLE', 'ALTIUM_SCH_SAMPLE_DIR',
      'NODE_PATH', 'INIT_CWD', 'npm_config_local_prefix', 'npm_config_workspace_dir', 'FORCE_COLOR']) delete env[key]
    const result = spawnSync(cmd, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8',
      timeout: 600000, maxBuffer: 32 * 1024 * 1024 })
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n')
    if (out) fs.appendFileSync(path.join(out, 'run.log'), '\n$ ' + [cmd, ...args].join(' ') + '\n' + output)
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(cmd + ' failed: ' + output.slice(-2400))
    return result.stdout.trim()
  }
  try {
    fs.writeFileSync(fd, String(process.pid))
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hqpcb-release-'))
    const build = path.join(temp, 'source', 'dsh')
    const clean = path.join(temp, 'consumer')
    const fixture = path.join(temp, 'sample')
    step('查询 npm next 和已用版本')
    const meta = JSON.parse(run('npm', ['view', name + '@next', 'version', 'dist.integrity', 'dist-tags',
      'versions', '--prefer-online', '--registry=' + registry, '--json'], temp))
    const current = read(path.join(root, 'package.json'))
    const local = fs.readdirSync(dist).map(f => f.match(/^huaqiu-dsh-hqpcb-lite-(.+)\.tgz$/)?.[1]).filter(Boolean)
    const version = nextVersion(current.version, [...meta.versions, ...local, ...fs.readdirSync(releases)])
    out = path.join(releases, version)
    fs.mkdirSync(out)
    Object.assign(report, { version, tags: meta['dist-tags'], plugin: run('git', ['rev-parse', 'HEAD'], root),
      dirty: Boolean(run('git', ['status', '--porcelain'], root)), pnpm: run('pnpm', ['--version'], root) })
    step('备份并校验 npm next')
    report.backup = backup(meta, temp, run)
    step('从当前分支生成隔离构建副本 ' + version)
    report.core = snapshot(root, build, version)
    console.log('  ' + report.core.commit + ' · ' + report.core.copied + ' files')
    step('本地流程自检')
    run('pnpm', ['test:release'], build)
    step('锁定依赖安装')
    const source = path.join(out, 'source.tar.gz')
    run('tar', ['-czf', source, '--exclude=./dsh/apps/dsh-hqpcb-lite/engine', '-C', path.dirname(build), '.'], temp, { COPYFILE_DISABLE: '1' })
    report.sourceSha256 = digest(source)
    run('pnpm', ['install', '--frozen-lockfile'], build)
    copySample(sample, fixture)
    const testEnv = { AD_SAMPLE: fixture, ALTIUM_SCH_SAMPLE_DIR: fixture }
    step('插件类型检查和 AD 回归')
    report.check = counts(run('pnpm', ['check'], build, testEnv))
    step('打包并离线预演')
    run('pnpm', ['pack:plugin'], build)
    const tgz = path.join(build, 'dist', archive(version))
    const info = JSON.parse(run(process.execPath, ['apps/dsh-hqpcb-lite/scripts/check-publish.mjs'], build))
    assert.equal(info.id, name + '@' + version)
    assert.equal(info.tag, 'next')
    verifyIntegrity(tgz, info.integrity)
    report.package = { ...info, sha256: digest(tgz) }
    step('在空目录安装本次 tgz')
    fs.mkdirSync(clean)
    save(path.join(clean, 'package.json'), { name: 'hqpcb-consumer', private: true })
    run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-online',
      '--registry=' + registry, tgz, 'react@18', '@deepseek-ai/cordis@4'], clean)
    const installed = path.join(clean, 'node_modules', name)
    assert.equal(read(path.join(installed, 'package.json')).version, version)
    assert.equal(read(path.join(clean, 'package-lock.json')).packages['node_modules/' + name].integrity, info.integrity)
    run('npm', ['ls', '--omit=dev', '--all'], clean)
    step('验证安装后的 DSH 接口、图纸信息、原理图渲染和网表')
    // Some tests import ../engine directly. Bind those paths to the installed JS too.
    const app = path.join(build, 'apps/dsh-hqpcb-lite')
    for (const dir of ['engine', 'lib', 'runtime']) {
      fs.renameSync(path.join(app, dir), path.join(temp, 'original-' + dir))
      fs.symlinkSync(path.join(installed, dir === 'engine' ? 'runtime' : dir), path.join(app, dir), 'dir')
    }
    report.installed = counts(run('pnpm', ['--filter', name, 'run', 'test:built'], build,
      { ...testEnv, HQPCB_DSH_TEST_PACKAGE: installed }))
    report.ad = verifyAD(installed, fixture, temp)
    checkHost({config, temp, fixture, out, installed, version, tgz, step, run, report})
    verifyIntegrity(tgz, info.integrity)
    fs.copyFileSync(tgz, path.join(out, archive(version)), fs.constants.COPYFILE_EXCL)
    report.status = 'passed'
    step('本地验证通过，未发布')
    console.log('源码通过 ' + report.check.passed + ' 项，安装包通过 ' + report.installed.passed +
      ' 项。原理图 ' + report.ad.sheets + ' 页，匹配 ' + report.ad.matchedNets + ' 个网络。')
    console.log(path.join(out, archive(version)))
  } catch (error) {
    report.status = 'failed'
    report.error = error.message
    throw error
  } finally {
    try {
      if (out) {
        report.finished = new Date().toISOString()
        save(path.join(out, 'report.json'), report)
        console.log('报告 ' + path.join(out, 'report.json'))
      }
    } finally {
      fs.closeSync(fd)
      fs.unlinkSync(lock)
      if (temp) fs.rmSync(temp, { recursive: true, force: true })
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length > 2) throw new Error('Usage: pnpm release:local (no publish options)')
  release()
}
