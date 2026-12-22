import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MARKER_FILE, prepareEngine, selected } from './prepare-engine.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('./prepare-engine.mjs', import.meta.url))
const DSH_SANDBOX_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..')

function writeFile(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
  if (mode !== undefined) fs.chmodSync(filePath, mode)
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return []
  const out = []
  const walk = (rel) => {
    const current = rel ? path.join(dir, ...rel.split('/')) : dir
    for (const name of fs.readdirSync(current).sort()) {
      const next = rel ? `${rel}/${name}` : name
      const stat = fs.lstatSync(path.join(dir, ...next.split('/')))
      if (stat.isDirectory()) walk(next)
      else out.push(next)
    }
  }
  walk('')
  return out.sort()
}

function createFixture(t, options = {}) {
  // Keep every synthetic fixture strictly inside dsh/ and always clean up.
  const tmpBase = fs.mkdtempSync(path.join(DSH_SANDBOX_ROOT, '.tmp-prepare-engine-test-'))
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }))

  const coreRoot = path.join(tmpBase, 'core')
  const dshRoot = path.join(coreRoot, 'dsh')
  const engineDir = path.join(dshRoot, 'apps', 'dsh-hqpcb-lite', 'engine')
  const docsDir = path.join(dshRoot, 'docs')
  fs.mkdirSync(dshRoot, { recursive: true })

  if (options.populate !== false) {
    writeFile(path.join(coreRoot, 'openapi.json'), '{"openapi":"3.1.0"}\n')
    writeFile(path.join(coreRoot, 'docs', 'swagger-api-guide.md'), '# Guide v1\n')
    writeFile(path.join(coreRoot, 'docs', 'internal.md'), 'not copied\n')
    writeFile(path.join(coreRoot, 'assets', 'icon.png'), 'png-bytes')
    writeFile(path.join(coreRoot, 'bin', 'hqpcb-lite.js'), '#!/usr/bin/env node\n', 0o755)
    writeFile(path.join(coreRoot, 'client', 'app.js'), 'export const a = 1\n')
    writeFile(path.join(coreRoot, 'fonts', 'mono.woff2'), 'font')
    writeFile(path.join(coreRoot, 'orm', 'schema.sql'), 'select 1;\n')
    writeFile(path.join(coreRoot, 'pcbview', 'index.html'), '<html></html>\n')
    writeFile(path.join(coreRoot, 'plugins', 'p.js'), 'module.exports = {}\n')
    writeFile(path.join(coreRoot, 'schview', 'index.html'), '<html></html>\n')
    writeFile(path.join(coreRoot, 'skills', 'demo', 'SKILL.md'), '# Skill\n')
    writeFile(path.join(coreRoot, 'src', 'index.js'), 'module.exports = "v1"\n')
    writeFile(path.join(coreRoot, 'src', 'nested', 'removed.js'), 'old\n')
    writeFile(path.join(coreRoot, 'src', 'kicad', 'assets', 'empty_2layer.hqpcbx'), 'empty-fixture')
    writeFile(path.join(coreRoot, 'src', 'kicad', 'assets', 'headers_only.hqpcbx'), 'headers-fixture')
    writeFile(path.join(coreRoot, 'web', 'index.html'), '<!doctype html>\n')
    writeFile(path.join(coreRoot, 'web', 'app.css'), 'body{}\n')
    writeFile(path.join(coreRoot, 'web', 'main.ts'), 'export const x: number = 1\n')
    writeFile(path.join(coreRoot, 'web', 'sub', 'helper.ts'), 'export const h = true\n')

    // Excluded files, directories, temp artifacts, and dsh itself.
    writeFile(path.join(coreRoot, 'README.md'), 'root readme\n')
    writeFile(path.join(coreRoot, '.env'), 'SECRET=1\n')
    writeFile(path.join(coreRoot, 'unlisted', 'ignored.js'), 'nope\n')
    writeFile(path.join(coreRoot, 'src', '.env'), 'SECRET=2\n')
    writeFile(path.join(coreRoot, 'src', '.npmrc'), '//token\n')
    writeFile(path.join(coreRoot, 'src', '.DS_Store'), 'ds')
    writeFile(path.join(coreRoot, 'src', '.cache', 'x.js'), 'cached')
    writeFile(path.join(coreRoot, 'src', 'qml', 'dialog.qml'), 'qml')
    writeFile(path.join(coreRoot, 'src', 'hqpcb_qml_dialog', 'a.js'), 'qml')
    writeFile(path.join(coreRoot, 'src', 'node_modules', 'dep', 'index.js'), 'dep')
    fs.symlinkSync('/nonexistent-target', path.join(coreRoot, 'src', 'node_modules', 'link'))
    writeFile(path.join(coreRoot, 'src', 'SYNC.txt'), 'sync')
    writeFile(path.join(coreRoot, 'src', 'CMakeLists.txt'), 'cmake')
    writeFile(path.join(coreRoot, 'src', 'a.qml'), 'qml')
    writeFile(path.join(coreRoot, 'src', 'a.orig'), 'orig')
    writeFile(path.join(coreRoot, 'src', 'a.map'), 'map')
    writeFile(path.join(coreRoot, 'src', 'a.cmake'), 'cmake')
    writeFile(path.join(coreRoot, 'src', '__pycache__', 'mod.pyc'), 'pyc')
    writeFile(path.join(coreRoot, 'src', 'mod.pyc'), 'pyc')
    writeFile(path.join(coreRoot, 'src', 'mod.pyo'), 'pyo')
    writeFile(path.join(coreRoot, 'src', 'draft.tmp'), 'tmp')
    writeFile(path.join(coreRoot, 'src', 'draft.temp'), 'temp')
    writeFile(path.join(coreRoot, 'src', 'edit.swp'), 'swp')
    writeFile(path.join(coreRoot, 'src', 'edit.swo'), 'swo')
    writeFile(path.join(coreRoot, 'src', 'old.bak'), 'bak')
    writeFile(path.join(coreRoot, 'src', 'dl.part'), 'part')
    writeFile(path.join(coreRoot, 'src', 'notes.js~'), 'tilde')
    writeFile(path.join(coreRoot, 'src', '#autosave#'), 'auto')
    writeFile(path.join(coreRoot, 'src', 'Thumbs.db'), 'thumbs')
    writeFile(path.join(coreRoot, 'web', 'bundle.js'), 'ignored\n')
    writeFile(path.join(coreRoot, 'web', 'bundle.js.map'), 'ignored\n')
    writeFile(path.join(coreRoot, 'web', 'notes.md'), 'ignored\n')
    writeFile(path.join(coreRoot, 'dsh', 'keep.txt'), 'keep\n')
    writeFile(path.join(docsDir, 'existing.md'), 'preserve me\n')
  }

  return { tmpBase, coreRoot, dshRoot, engineDir, docsDir }
}

test('selected enforces whitelist, exclusions, web filter, and path safety', () => {
  assert.equal(selected('openapi.json'), true)
  assert.equal(selected('src/kicad/assets/empty_2layer.hqpcbx'), true)
  assert.equal(selected('web/index.html'), true)
  assert.equal(selected('web/sub/helper.ts'), true)
  assert.equal(selected('web/app.css'), true)
  assert.equal(selected('web/main.js'), false)
  assert.equal(selected('dsh/package.json'), false)
  assert.equal(selected('docs/swagger-api-guide.md'), false)
  assert.equal(selected('src/node_modules/a/index.js'), false)
  assert.equal(selected('src/.env'), false)
  assert.equal(selected('src/a.tmp'), false)
  assert.equal(selected('src/a.js~'), false)
  assert.equal(selected('src/__pycache__/a.py'), false)
  assert.equal(selected('src/../openapi.json'), false)
  assert.equal(selected('src/./a.js'), false)
  assert.equal(selected('src\\a.js'), false)
  assert.equal(selected('src/a\0.js'), false)
})

test('prepares engine from working tree, generates marker and cjs package.json, and copies guide', (t) => {
  const { coreRoot, dshRoot, engineDir, docsDir } = createFixture(t)
  const result = prepareEngine({ coreRoot, dshRoot })

  assert.equal(result.removed, 0)
  assert.equal(result.copied, 18)

  assert.deepEqual(listFiles(engineDir), [
    MARKER_FILE,
    'assets/icon.png',
    'bin/hqpcb-lite.js',
    'client/app.js',
    'fonts/mono.woff2',
    'openapi.json',
    'orm/schema.sql',
    'package.json',
    'pcbview/index.html',
    'plugins/p.js',
    'schview/index.html',
    'skills/demo/SKILL.md',
    'src/index.js',
    'src/kicad/assets/empty_2layer.hqpcbx',
    'src/kicad/assets/headers_only.hqpcbx',
    'src/nested/removed.js',
    'web/app.css',
    'web/index.html',
    'web/main.ts',
    'web/sub/helper.ts',
  ])

  const pkg = JSON.parse(fs.readFileSync(path.join(engineDir, 'package.json'), 'utf8'))
  assert.deepEqual(pkg, { private: true, type: 'commonjs' })

  const marker = JSON.parse(fs.readFileSync(path.join(engineDir, MARKER_FILE), 'utf8'))
  assert.equal(marker.generatedBy, 'dsh/scripts/prepare-engine.mjs')
  assert.equal(marker.schemaVersion, 1)

  if (process.platform !== 'win32') {
    const binMode = fs.statSync(path.join(engineDir, 'bin', 'hqpcb-lite.js')).mode & 0o777
    assert.equal(binMode, 0o755)
  }

  assert.equal(fs.readFileSync(path.join(docsDir, 'swagger-api-guide.md'), 'utf8'), '# Guide v1\n')
  assert.equal(fs.readFileSync(path.join(docsDir, 'existing.md'), 'utf8'), 'preserve me\n')
  assert.equal(fs.existsSync(path.join(docsDir, 'internal.md')), false)
  assert.equal(fs.existsSync(path.join(engineDir, 'dsh')), false)
})

test('supports direct CLI execution with auto-derived paths', (t) => {
  const { coreRoot, dshRoot, engineDir, docsDir } = createFixture(t)
  const copiedScript = path.join(dshRoot, 'scripts', 'prepare-engine.mjs')
  writeFile(copiedScript, fs.readFileSync(SCRIPT_PATH))

  const stdout = execFileSync(process.execPath, [copiedScript], { encoding: 'utf8' })
  assert.match(stdout, /prepare-engine: ok \(18 files copied, 0 removed\)/)
  assert.equal(fs.existsSync(path.join(engineDir, MARKER_FILE)), true)
  assert.equal(fs.readFileSync(path.join(docsDir, 'swagger-api-guide.md'), 'utf8'), '# Guide v1\n')
})

test('repeat run updates same-length edits, cleans deleted/stale files and empty dirs, and handles type switches', (t) => {
  const { coreRoot, dshRoot, engineDir, docsDir } = createFixture(t)
  fs.mkdirSync(engineDir, { recursive: true }) // Empty existing engine dir is allowed.
  prepareEngine({ coreRoot, dshRoot, engineDir, docsDir })

  // Mutate working tree: same-length edit, new file, deleted file + dir, updated guide, type switches.
  writeFile(path.join(coreRoot, 'src', 'index.js'), 'module.exports = "v2"\n')
  writeFile(path.join(coreRoot, 'src', 'added.js'), 'new\n')
  fs.rmSync(path.join(coreRoot, 'src', 'nested'), { recursive: true, force: true })
  writeFile(path.join(coreRoot, 'docs', 'swagger-api-guide.md'), '# Guide v2\n')
  writeFile(path.join(engineDir, 'stale.js'), 'stale\n')
  writeFile(path.join(engineDir, 'stale-dir', 'old.js'), 'old\n')

  // Replace file plugins/p.js with directory plugins/p.js/entry.js, and dir orm with file orm/keep -> switch orm/schema.sql.
  fs.rmSync(path.join(coreRoot, 'plugins', 'p.js'))
  writeFile(path.join(coreRoot, 'plugins', 'p.js', 'entry.js'), 'dir-now\n')
  fs.rmSync(path.join(coreRoot, 'src', 'index.js'))
  writeFile(path.join(coreRoot, 'src', 'index.js', 'main.js'), 'dir-now\n')
  fs.rmSync(path.join(coreRoot, 'src', 'client-file'), { force: true })
  writeFile(path.join(engineDir, 'src', 'client-file', 'nested.js'), 'was-dir\n')
  writeFile(path.join(coreRoot, 'src', 'client-file'), 'file-now\n')
  fs.chmodSync(path.join(engineDir, 'client', 'app.js'), 0o444)

  const second = prepareEngine({ coreRoot, dshRoot })
  assert.equal(second.removed, 3) // src/nested/removed.js, stale.js, stale-dir/old.js
  assert.equal(fs.readFileSync(path.join(engineDir, 'client', 'app.js'), 'utf8'), 'export const a = 1\n')
  assert.equal(fs.readFileSync(path.join(engineDir, 'src', 'added.js'), 'utf8'), 'new\n')
  assert.equal(fs.readFileSync(path.join(engineDir, 'plugins', 'p.js', 'entry.js'), 'utf8'), 'dir-now\n')
  assert.equal(fs.readFileSync(path.join(engineDir, 'src', 'index.js', 'main.js'), 'utf8'), 'dir-now\n')
  assert.equal(fs.readFileSync(path.join(engineDir, 'src', 'client-file'), 'utf8'), 'file-now\n')
  assert.equal(fs.readFileSync(path.join(docsDir, 'swagger-api-guide.md'), 'utf8'), '# Guide v2\n')
  assert.equal(fs.existsSync(path.join(engineDir, 'src', 'nested')), false)
  assert.equal(fs.existsSync(path.join(engineDir, 'stale.js')), false)
  assert.equal(fs.existsSync(path.join(engineDir, 'stale-dir')), false)
})

test('refuses to overwrite non-empty unmarked or tampered engine directories', (t) => {
  const cases = [
    ['package.json only', (dir) => writeFile(path.join(dir, 'package.json'), '{"private":true,"type":"commonjs"}\n')],
    ['corrupted marker', (dir) => writeFile(path.join(dir, MARKER_FILE), '{not-json')],
    ['wrong marker owner', (dir) => writeFile(path.join(dir, MARKER_FILE), '{"generatedBy":"other","schemaVersion":1}\n')],
    ['marker directory', (dir) => fs.mkdirSync(path.join(dir, MARKER_FILE), { recursive: true })],
    ['marker symlink', (dir, tmpBase) => {
      const ext = path.join(tmpBase, 'marker.json')
      writeFile(ext, JSON.stringify({ generatedBy: 'dsh/scripts/prepare-engine.mjs', schemaVersion: 1 }))
      fs.mkdirSync(dir, { recursive: true })
      fs.symlinkSync(ext, path.join(dir, MARKER_FILE))
    }],
  ]

  for (const [label, setup] of cases) {
    const { tmpBase, coreRoot, dshRoot, engineDir } = createFixture(t)
    setup(engineDir, tmpBase)
    writeFile(path.join(engineDir, 'keep.txt'), 'do-not-delete\n')
    assert.throws(() => prepareEngine({ coreRoot, dshRoot }), /marker/i, label)
    assert.equal(fs.readFileSync(path.join(engineDir, 'keep.txt'), 'utf8'), 'do-not-delete\n')
  }
})

test('rejects dangerous destination paths, symlinks, and overlapping roots', (t) => {
  const { tmpBase, coreRoot, dshRoot, engineDir, docsDir } = createFixture(t)
  const outside = path.join(tmpBase, 'outside')
  fs.mkdirSync(outside, { recursive: true })

  assert.throws(() => prepareEngine({ coreRoot, dshRoot, engineDir: path.join(dshRoot, 'other') }), /designated/)
  assert.throws(() => prepareEngine({ coreRoot, dshRoot, engineDir: outside }), /designated/)
  assert.throws(() => prepareEngine({ coreRoot, dshRoot, docsDir: path.join(dshRoot, 'other-docs') }), /designated/)
  assert.throws(() => prepareEngine({ coreRoot: dshRoot, dshRoot }), /coreRoot/)
  assert.throws(() => prepareEngine({ coreRoot: path.join(dshRoot, 'apps'), dshRoot }), /coreRoot/)

  // Symlinked engine directory.
  fs.mkdirSync(path.dirname(engineDir), { recursive: true })
  fs.symlinkSync(outside, engineDir)
  assert.throws(() => prepareEngine({ coreRoot, dshRoot }), /symlink/i)
  fs.unlinkSync(engineDir)

  // Symlinked ancestor under dshRoot.
  fs.rmSync(path.join(dshRoot, 'apps'), { recursive: true, force: true })
  fs.symlinkSync(outside, path.join(dshRoot, 'apps'))
  assert.throws(() => prepareEngine({ coreRoot, dshRoot }), /symlink/i)
  fs.unlinkSync(path.join(dshRoot, 'apps'))

  // Symlinked docs dir and guide file destination.
  fs.rmSync(docsDir, { recursive: true, force: true })
  fs.symlinkSync(outside, docsDir)
  assert.throws(() => prepareEngine({ coreRoot, dshRoot }), /symlink/i)
  fs.unlinkSync(docsDir)

  writeFile(path.join(outside, 'guide.md'), 'target\n')
  fs.mkdirSync(docsDir, { recursive: true })
  fs.symlinkSync(path.join(outside, 'guide.md'), path.join(docsDir, 'swagger-api-guide.md'))
  assert.throws(() => prepareEngine({ coreRoot, dshRoot }), /symlink/i)
})

test('rejects symlinks, credentials, design files, and unexpected hqpcbx without partial writes', (t) => {
  const cases = [
    ['source file symlink', (coreRoot, tmpBase) => {
      const secret = path.join(tmpBase, 'secret.txt')
      writeFile(secret, 'secret')
      fs.symlinkSync(secret, path.join(coreRoot, 'src', 'escape.js'))
    }, /symlink/i],
    ['source dir symlink', (coreRoot, tmpBase) => {
      const extDir = path.join(tmpBase, 'ext-dir')
      writeFile(path.join(extDir, 'a.js'), 'x')
      fs.symlinkSync(extDir, path.join(coreRoot, 'src', 'linked-dir'))
    }, /symlink/i],
    ['dangling source symlink', (coreRoot) => {
      fs.symlinkSync('/definitely-missing-target', path.join(coreRoot, 'src', 'dangling.js'))
    }, /symlink/i],
    ['top-level source symlink', (coreRoot, tmpBase) => {
      const ext = path.join(tmpBase, 'ext-openapi.json')
      writeFile(ext, '{}')
      fs.rmSync(path.join(coreRoot, 'openapi.json'))
      fs.symlinkSync(ext, path.join(coreRoot, 'openapi.json'))
    }, /symlink/i],
    ['guide symlink', (coreRoot, tmpBase) => {
      const ext = path.join(tmpBase, 'ext-guide.md')
      writeFile(ext, '# ext')
      fs.rmSync(path.join(coreRoot, 'docs', 'swagger-api-guide.md'))
      fs.symlinkSync(ext, path.join(coreRoot, 'docs', 'swagger-api-guide.md'))
    }, /symlink/i],
    ['missing guide', (coreRoot) => fs.rmSync(path.join(coreRoot, 'docs', 'swagger-api-guide.md')), /Missing required/],
    ['pem credential', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'cert.PEM'), 'key'), /Forbidden/],
    ['key credential', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'dev.key'), 'key'), /Forbidden/],
    ['p12 credential', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'dev.p12'), 'key'), /Forbidden/],
    ['pfx credential', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'dev.pfx'), 'key'), /Forbidden/],
    ['ssh private key', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'id_rsa'), 'key'), /Forbidden/],
    ['pcbdoc design', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'board.PcbDoc'), 'pcb'), /Forbidden/],
    ['schdoc design', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'sheet.SchDoc'), 'sch'), /Forbidden/],
    ['prjpcb design', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'proj.PrjPcb'), 'prj'), /Forbidden/],
    ['hqsch design', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'sheet.hqsch'), 'hq'), /Forbidden/],
    ['tgz archive', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'pack.tgz'), 'tgz'), /Forbidden/],
    ['zip archive', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'pack.zip'), 'zip'), /Forbidden/],
    ['unexpected hqpcbx', (coreRoot) => writeFile(path.join(coreRoot, 'src', 'kicad', 'assets', 'extra.hqpcbx'), 'x'), /hqpcbx/],
    ['wrong-case hqpcbx', (coreRoot) => {
      fs.unlinkSync(path.join(coreRoot, 'src', 'kicad', 'assets', 'empty_2layer.hqpcbx'))
      writeFile(path.join(coreRoot, 'src', 'kicad', 'assets', 'EMPTY_2LAYER.hqpcbx'), 'x')
    }, /hqpcbx/],
  ]

  for (const [label, inject, pattern] of cases) {
    const { tmpBase, coreRoot, dshRoot, engineDir, docsDir } = createFixture(t)
    inject(coreRoot, tmpBase)
    assert.throws(() => prepareEngine({ coreRoot, dshRoot }), pattern, label)
    assert.equal(fs.existsSync(engineDir), false, `${label} must not create engineDir`)
    assert.equal(fs.existsSync(path.join(docsDir, 'swagger-api-guide.md')), false, `${label} must not write guide`)
  }
})

test('aborts atomically on repeat run when source becomes invalid or engine is tampered with symlink', (t) => {
  const { tmpBase, coreRoot, dshRoot, engineDir, docsDir } = createFixture(t)
  prepareEngine({ coreRoot, dshRoot })

  // Invalid source on repeat run leaves existing outputs untouched.
  writeFile(path.join(coreRoot, 'docs', 'swagger-api-guide.md'), '# Guide v2\n')
  writeFile(path.join(coreRoot, 'src', 'leak.pem'), 'secret')
  assert.throws(() => prepareEngine({ coreRoot, dshRoot }), /Forbidden/)
  assert.equal(fs.readFileSync(path.join(docsDir, 'swagger-api-guide.md'), 'utf8'), '# Guide v1\n')
  assert.equal(fs.existsSync(path.join(engineDir, 'src', 'leak.pem')), false)

  // Tampered symlink inside engineDir must abort without touching target.
  fs.rmSync(path.join(coreRoot, 'src', 'leak.pem'))
  const victim = path.join(tmpBase, 'victim.txt')
  writeFile(victim, 'intact')
  fs.symlinkSync(victim, path.join(engineDir, 'tampered-link'))
  assert.throws(() => prepareEngine({ coreRoot, dshRoot }), /symlink/i)
  assert.equal(fs.readFileSync(victim, 'utf8'), 'intact')
})
