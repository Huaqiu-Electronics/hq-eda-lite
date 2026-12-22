import { execFileSync } from 'node:child_process'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const EXPECTED_PLUGIN_NAME = '@huaqiu/dsh-hqpcb-lite'

function includedByFiles(manifest, target) {
  const normalized = String(target).replace(/^\.\//, '').replaceAll('\\', '/')
  if (normalized === 'package.json') return true
  return (manifest.files ?? []).some((entry) => {
    const e = String(entry).replace(/^\.\//, '').replaceAll('\\', '/').replace(/\/$/, '')
    return normalized === e || normalized.startsWith(`${e}/`)
  })
}

function extractPatchInjects(yamlText) {
  const out = []
  for (const m of yamlText.matchAll(/inject:\s*\[([^\]]*)\]/g)) {
    for (const token of m[1].split(',')) {
      const cleaned = token.trim().replace(/^['"]+|['"]+$/g, '')
      if (cleaned) out.push(cleaned)
    }
  }
  return out
}

async function verifyStagedPackage(pkgDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  if (manifest.name !== EXPECTED_PLUGIN_NAME) {
    throw new Error(`manifest.name must be ${EXPECTED_PLUGIN_NAME}`)
  }
  if (!SEMVER_RE.test(manifest.version)) {
    throw new Error(`manifest.version is not valid SemVer: ${manifest.version}`)
  }
  if (manifest.private === true) {
    throw new Error('packaged plugin must not set private: true')
  }

  const workspace = JSON.parse(fs.readFileSync(path.resolve(ROOT, '../../package.json'), 'utf8'))
  if (!workspace.private || workspace.version !== manifest.version) {
    throw new Error('workspace must be private and match the plugin version')
  }
  const { access, registry, tag } = manifest.publishConfig ?? {}
  const expectedTag = manifest.version.split('+')[0].includes('-') ? 'next' : 'latest'
  if (access !== 'public' || registry !== 'https://registry.npmjs.org/' || tag !== expectedTag) {
    throw new Error('expected public npm registry with tag ' + expectedTag)
  }
  for (const [name, spec] of Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies })) {
    if (/^(?:workspace:|file:|link:|portal:|[./]|[a-z]:[\\/])/i.test(spec)) {
      throw new Error('local dependency in the release package: ' + name)
    }
  }

  const patchRel = manifest.dsh?.bundle?.patch
  if (!patchRel || !fs.existsSync(path.join(pkgDir, patchRel))) {
    throw new Error(`missing dsh.bundle.patch file: ${patchRel}`)
  }
  if (!includedByFiles(manifest, patchRel)) {
    throw new Error(`${patchRel} is missing from files[]`)
  }

  const mainRel = manifest.main
  if (!mainRel || !fs.existsSync(path.join(pkgDir, mainRel))) {
    throw new Error(`missing main entrypoint: ${mainRel}`)
  }
  if (manifest.dsh?.client) {
    const clientRel = './lib/client.js'
    const clientAbs = path.join(pkgDir, clientRel)
    if (!fs.existsSync(clientAbs)) {
      throw new Error(`dsh.client is declared but ${clientRel} is missing`)
    }
    const clientCode = fs.readFileSync(clientAbs, 'utf8')
    new vm.Script(clientCode, { filename: clientAbs })
  }
  for (const [cond, target] of Object.entries(manifest.exports || {})) {
    if (typeof target !== 'string') throw new Error(`unexpected non-string export ${cond}`)
    if (!fs.existsSync(path.join(pkgDir, target))) {
      throw new Error(`exports["${cond}"] missing target: ${target}`)
    }
    if (!includedByFiles(manifest, target)) {
      throw new Error(`exports["${cond}"] (${target}) is missing from files[]`)
    }
  }

  const mod = await import(pathToFileURL(path.join(pkgDir, mainRel)).href)
  const modInject = Array.isArray(mod.inject) ? mod.inject : []
  const patchInject = extractPatchInjects(fs.readFileSync(path.join(pkgDir, patchRel), 'utf8'))
  if (JSON.stringify(modInject) !== JSON.stringify(patchInject)) {
    throw new Error(
      `inject mismatch between lib/index.mjs (${JSON.stringify(modInject)}) and cordis.patch.yml (${JSON.stringify(patchInject)})`,
    )
  }

  if (fs.existsSync(path.join(pkgDir, 'runtime', 'node_modules'))) {
    throw new Error('runtime/node_modules must not be present in packaged plugin')
  }
  if (manifest.dependencies && 'swagger-ui-dist' in manifest.dependencies) {
    throw new Error('swagger-ui-dist must be vendored under runtime/vendor, not listed in dependencies')
  }
  for (const reqRel of [
    'runtime/package.json',
    'runtime/bin/hqpcb-lite.js',
    'runtime/bin/hqpcb-lite-cli.js',
    'runtime/openapi.json',
    'runtime/pcbview/index.html',
    'runtime/pcbview/drawingContext.js',
    'lib/drawing.mjs',
    'runtime/pcbview/webview/vendor/occt/occt-import-js.wasm.gz',
    'runtime/schview/index.html',
    'runtime/schview/viewState.js',
    'runtime/src/altium/legacyPreview.js',
    'runtime/orm/generated/HQPCBLite_Table_Initialization.sql',
    'runtime/src/kicadToVenus/vendor/clipper.cjs',
    'runtime/src/kicad/assets/empty_2layer.hqpcbx',
    'runtime/src/altium/polygonStrokes.js',
    'runtime/src/altium/sch/occurrences.js',
    'runtime/src/altium/sch/images.js',
    'runtime/src/board/boardSpatial.js',
    'runtime/src/board/stitchVias.js',
    'runtime/skills',
    'runtime/vendor/swagger-ui-dist/package.json',
  ]) {
    if (!fs.existsSync(path.join(pkgDir, reqRel))) {
      throw new Error(`missing required runtime artifact: ${reqRel}`)
    }
  }
  const runtimePkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'runtime', 'package.json'), 'utf8'))
  if (runtimePkg.type !== 'commonjs') {
    throw new Error('runtime/package.json must set type: commonjs')
  }
  const skills = fs.readdirSync(path.join(pkgDir, 'runtime', 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(pkgDir, 'runtime', 'skills', d.name, 'SKILL.md')))
  if (skills.length < 8) {
    throw new Error(`expected at least 8 bundled skills, found ${skills.length}`)
  }
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const outDir = path.resolve(ROOT, '../../dist')
  fs.mkdirSync(outDir, { recursive: true })
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hqpcb-lite-pack-'))
  try {
    for (const rel of manifest.files) {
      fs.cpSync(path.join(ROOT, rel), path.join(pkgDir, rel), { recursive: true })
    }
    const { scripts, devDependencies, ...packageManifest } = manifest
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(packageManifest, null, 2) + '\n')
    await verifyStagedPackage(pkgDir)

    // Pack the tested entrypoints and the local runtime only.
    const tgzName = execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['pack', '--pack-destination', outDir, '--silent'],
      {
        cwd: pkgDir,
        encoding: 'utf8',
        shell: process.platform === 'win32',
      },
    ).trim().split(/\r?\n/).pop()

    if (!tgzName) throw new Error('npm pack did not output tarball filename')
    const tgzPath = path.join(outDir, tgzName)
    if (!fs.existsSync(tgzPath)) {
      throw new Error(`tarball missing: ${tgzPath}`)
    }

    const tarList = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    if (/node_modules\//i.test(tarList)) {
      throw new Error(`tarball unexpectedly contains node_modules/: ${tgzPath}`)
    }

    const unexpected = tarList.split(/\r?\n/).find(file =>
      /(?:^|\/)(?:\.npmrc|\.env(?:\.[^/]*)?|\.git|tests?|samples?)(?:\/|$)|\.(?:ts|map|PcbDoc|PrjPcb|SchDoc|pem|key|tgz)$/i.test(file) ||
      (/\.hqpcbx$/i.test(file) && !/^package\/runtime\/src\/kicad\/assets\/(empty_2layer|headers_only)\.hqpcbx$/.test(file))
    )
    if (unexpected) throw new Error('unexpected file in plugin archive: ' + unexpected)

    const sizeMb = (fs.statSync(tgzPath).size / (1024 * 1024)).toFixed(2)
    console.log(`package:dsh: ok ${tgzPath} (${sizeMb} MB)`)
    console.log(`  install locally: dsh plugin --profile hqpcb-lite-dev add ${tgzPath}`)
  } finally {
    fs.rmSync(pkgDir, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  main().catch((err) => {
    console.error(`package:dsh: FAIL: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
