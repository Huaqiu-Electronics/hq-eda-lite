import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const { registry, tag, access } = manifest.publishConfig
const archive = fileURLToPath(new URL(
  '../../../dist/huaqiu-dsh-hqpcb-lite-' + manifest.version + '.tgz', import.meta.url,
))
// Use the npm CLI directly, without forwarding caller arguments or running lifecycle scripts.
const output = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', [
  'publish', '--dry-run', '--offline', '--ignore-scripts', '--json',
  '--registry', registry, '--access', access, '--tag', tag, archive,
], { encoding: 'utf8', shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'inherit'] })
const result = JSON.parse(output)
const id = manifest.name + '@' + manifest.version
const pkg = result[manifest.name] ?? result[id] ?? result
if (pkg.id !== id || !pkg.integrity || !pkg.files?.length) {
  throw new Error('npm dry-run did not confirm the expected package: ' + id)
}
console.log(JSON.stringify({ id, tag, registry, access, files: pkg.files.length, integrity: pkg.integrity }))
