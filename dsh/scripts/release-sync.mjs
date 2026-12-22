import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { prepareEngine } from './prepare-engine.mjs'
export { selected } from './prepare-engine.mjs'

const app = 'apps/dsh-hqpcb-lite'
const read = file => JSON.parse(fs.readFileSync(file))
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

// Require an explicit merge rather than replacing branch fixes with upstream files.
export function snapshot(root, build, version) {
  const core = path.dirname(root)
  const commit = git(core, 'rev-parse', 'HEAD')
  const main = git(core, 'rev-parse', 'refs/remotes/origin/main')
  git(core, 'merge-base', '--is-ancestor', main, commit)
  fs.mkdirSync(build, { recursive: true })
  const files = git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0')
  for (const file of files) {
    if (!/^(apps\/dsh-hqpcb-lite\/|scripts\/|docs\/|package\.json$|pnpm-(lock|workspace)\.yaml$|tsconfig\.json$|README\.md$)/.test(file)) continue
    if (file.startsWith(app + '/engine/') || file === 'docs/swagger-api-guide.md') continue
    assert(!/(^|\/)(\.|node_modules\/)|\.(pem|key|p12|pcbdoc|schdoc|prjpcb|hqpcbx|hqsch|tgz|zip)$/i.test(file), 'Review DSH input: ' + file)
    const src = path.join(root, file)
    assert(fs.lstatSync(src).isFile() && fs.realpathSync(src) === src, 'Invalid DSH source: ' + file)
    const dst = path.join(build, file)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(src, dst)
  }
  const plugin = path.join(build, app)
  const manifest = read(path.join(plugin, 'package.json'))
  const workspace = read(path.join(build, 'package.json'))
  assert.equal(workspace.version, manifest.version)
  assert.equal(manifest.publishConfig.tag, 'next')
  for (const [name, spec] of Object.entries(read(path.join(core, 'package.json')).dependencies)) {
    assert.equal(manifest.dependencies[name] ?? manifest.devDependencies[name], spec, 'Review dependency: ' + name)
  }
  write(path.join(plugin, 'package.json'), { ...manifest, version })
  write(path.join(build, 'package.json'), { ...workspace, version })
  const result = prepareEngine({ coreRoot: core, dshRoot: build })
  // Recreate a minimal repo layout for the same build entry point in the snapshot.
  const parent = path.dirname(build)
  for (const file of result.files) {
    const dest = path.join(parent, file)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(path.join(result.engineDir, file), dest)
  }
  fs.mkdirSync(path.join(parent, 'docs'), { recursive: true })
  fs.copyFileSync(result.guideFile, path.join(parent, 'docs/swagger-api-guide.md'))
  const pin = path.join(plugin, 'core-revision.json')
  const revision = { ...read(pin), commit, main, dirty: !!git(core, 'status', '--porcelain') }
  write(pin, revision)
  return { ...revision, copied: result.copied }
}
