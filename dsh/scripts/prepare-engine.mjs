import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ENGINE_REL_SEGMENTS = ['apps', 'dsh-hqpcb-lite', 'engine']
const DOCS_REL_SEGMENTS = ['docs']
const GUIDE_REL = 'docs/swagger-api-guide.md'
const OPENAPI_REL = 'openapi.json'
const ENGINE_PACKAGE_FILE = 'package.json'

export const MARKER_FILE = '.dsh-engine-generated.json'
const MARKER_PAYLOAD = {
  generatedBy: 'dsh/scripts/prepare-engine.mjs',
  schemaVersion: 1,
}
const ENGINE_PACKAGE_PAYLOAD = {
  private: true,
  type: 'commonjs',
}

export const ALLOWED_HQPCBX = new Set([
  'src/kicad/assets/empty_2layer.hqpcbx',
  'src/kicad/assets/headers_only.hqpcbx',
])

const SOURCE_ROOT_DIRS = [
  'assets',
  'bin',
  'client',
  'fonts',
  'orm',
  'pcbview',
  'plugins',
  'schview',
  'skills',
  'src',
  'web',
]

const SELECTED_ALLOW_RE = /^(assets|bin|client|fonts|orm|pcbview|plugins|schview|skills|src|web)\/|^openapi\.json$/
const SELECTED_EXCLUDE_RE = /(^|\/)(qml|hqpcb_qml_dialog|node_modules|SYNC\.txt|CMakeLists\.txt|__pycache__|\..*)(\/|$)|\.(qml|orig|map|cmake|pyc|pyo|tmp|temp|swp|swo|bak|part)$/i
const TEMP_NAME_RE = /(^|\/)(Thumbs\.db|[^/]*~|#[^/]*#)$/i
const EXCLUDED_DIR_RE = /^(qml|hqpcb_qml_dialog|node_modules|__pycache__|\..*)$/i
const FORBIDDEN_FILE_RE = /\.(pem|key|p12|pfx|pcbdoc|schdoc|prjpcb|hqsch|tgz|zip)$/i
const FORBIDDEN_BASENAME_RE = /^(id_rsa|id_ed25519|id_dsa|id_ecdsa)$/i
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0

function isValidRelPath(name) {
  if (typeof name !== 'string' || !name) return false
  if (name.includes('\\') || name.includes('\0') || name.startsWith('/')) return false
  const parts = name.split('/')
  return parts.every(part => part && part !== '.' && part !== '..')
}

export function selected(name) {
  if (!isValidRelPath(name)) return false
  if (!SELECTED_ALLOW_RE.test(name)) return false
  if (SELECTED_EXCLUDE_RE.test(name) || TEMP_NAME_RE.test(name)) return false
  return !name.startsWith('web/') || /\.(ts|html|css)$/.test(name)
}

function isSubPath(parentDir, candidate) {
  const rel = path.relative(parentDir, candidate)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function assertRealDirectory(dirPath, label) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new Error(`${label} must be a non-empty path`)
  }
  const resolved = path.resolve(dirPath)
  let stat
  try {
    stat = fs.lstatSync(resolved)
  } catch (err) {
    throw new Error(`${label} does not exist: ${resolved} (${err.message})`)
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink: ${resolved}`)
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} must be a directory: ${resolved}`)
  }
  return fs.realpathSync(resolved)
}

function resolveWithExistingAncestor(targetPath) {
  const resolved = path.resolve(targetPath)
  const tail = []
  let current = resolved
  while (true) {
    try {
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink()) {
        throw new Error(`Path must not be a symlink: ${current}`)
      }
      const real = fs.realpathSync(current)
      return tail.length ? path.join(real, ...tail.reverse()) : real
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
      const parent = path.dirname(current)
      if (parent === current) return resolved
      tail.push(path.basename(current))
      current = parent
    }
  }
}

function assertNoSymlinkSegments(baseRealDir, segments, { leafType }) {
  let current = baseRealDir
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i])
    let stat
    try {
      stat = fs.lstatSync(current)
    } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw err
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to operate through symlink: ${current}`)
    }
    const isLeaf = i === segments.length - 1
    if (!isLeaf && !stat.isDirectory()) {
      throw new Error(`Expected directory in path: ${current}`)
    }
    if (isLeaf && leafType === 'dir' && !stat.isDirectory()) {
      throw new Error(`Expected directory: ${current}`)
    }
    if (isLeaf && leafType === 'file' && !stat.isFile()) {
      throw new Error(`Expected regular file: ${current}`)
    }
    if (isLeaf) return stat
  }
  return null
}

function assertAllowedEngineFile(relPath) {
  const base = path.posix.basename(relPath)
  if (/\.hqpcbx$/i.test(relPath)) {
    if (!ALLOWED_HQPCBX.has(relPath)) {
      throw new Error(`Unexpected .hqpcbx fixture in engine source: ${relPath}`)
    }
    return
  }
  if (FORBIDDEN_FILE_RE.test(relPath) || FORBIDDEN_BASENAME_RE.test(base)) {
    throw new Error(`Forbidden credential, design, or archive file in engine source: ${relPath}`)
  }
}

function assertSafeSourceRegularFile(realCoreRoot, relPath) {
  const fullPath = path.join(realCoreRoot, ...relPath.split('/'))
  let stat
  try {
    stat = fs.lstatSync(fullPath)
  } catch (err) {
    throw new Error(`Missing required source file: ${relPath} (${err.message})`)
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Unexpected symlink in engine source: ${relPath}`)
  }
  if (!stat.isFile()) {
    throw new Error(`Unexpected non-regular file in engine source: ${relPath}`)
  }
  const realFile = fs.realpathSync(fullPath)
  const expected = path.join(realCoreRoot, ...relPath.split('/'))
  if (realFile !== expected) {
    throw new Error(`Source file escapes core root: ${relPath}`)
  }
  return { src: fullPath, mode: (stat.mode & 0o111) ? 0o755 : 0o644 }
}

function assertSafeSourceTree(dirPath, realDir) {
  let stat
  try {
    stat = fs.lstatSync(dirPath)
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Unexpected symlink in source path: ${path.relative(realDir, dirPath) || dirPath}`)
  }
  if (!stat.isDirectory()) {
    throw new Error(`Expected directory in source path: ${path.relative(realDir, dirPath) || dirPath}`)
  }
  return fs.realpathSync(dirPath)
}

function collectSourceFiles(realCoreRoot, realDshRoot) {
  const entries = new Map()

  assertAllowedEngineFile(OPENAPI_REL)
  entries.set(OPENAPI_REL, assertSafeSourceRegularFile(realCoreRoot, OPENAPI_REL))

  const walk = (relDir) => {
    const absDir = path.join(realCoreRoot, ...relDir.split('/'))
    const dirStat = fs.lstatSync(absDir)
    if (dirStat.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in engine source: ${relDir}`)
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`Expected directory in engine source: ${relDir}`)
    }
    const realAbsDir = fs.realpathSync(absDir)
    if (realAbsDir === realDshRoot || isSubPath(realDshRoot, realAbsDir)) {
      return
    }
    if (realAbsDir !== path.join(realCoreRoot, ...relDir.split('/'))) {
      throw new Error(`Source directory escapes core root: ${relDir}`)
    }

    const dirItems = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const item of dirItems) {
      const relPath = `${relDir}/${item.name}`
      if (!isValidRelPath(relPath)) {
        throw new Error(`Invalid relative source path: ${relPath}`)
      }
      const absPath = path.join(absDir, item.name)
      const stat = fs.lstatSync(absPath)

      if (stat.isDirectory()) {
        if (EXCLUDED_DIR_RE.test(item.name)) continue
        const realChild = fs.realpathSync(absPath)
        if (realChild === realDshRoot || isSubPath(realDshRoot, realChild)) continue
        walk(relPath)
        continue
      }

      if (EXCLUDED_DIR_RE.test(item.name) || SELECTED_EXCLUDE_RE.test(relPath) || TEMP_NAME_RE.test(relPath)) {
        continue
      }
      if (relPath.startsWith('web/') && !/\.(ts|html|css)$/.test(relPath)) {
        continue
      }

      if (stat.isSymbolicLink()) {
        throw new Error(`Unexpected symlink in engine source: ${relPath}`)
      }
      if (!stat.isFile()) {
        throw new Error(`Unexpected non-regular file in engine source: ${relPath}`)
      }
      if (!selected(relPath)) continue
      assertAllowedEngineFile(relPath)
      const realChild = fs.realpathSync(absPath)
      if (realChild !== path.join(realCoreRoot, ...relPath.split('/'))) {
        throw new Error(`Source file escapes core root: ${relPath}`)
      }
      entries.set(relPath, {
        src: absPath,
        mode: (stat.mode & 0o111) ? 0o755 : 0o644,
      })
    }
  }

  for (const rootDir of SOURCE_ROOT_DIRS) {
    const absRootDir = path.join(realCoreRoot, rootDir)
    let stat
    try {
      stat = fs.lstatSync(absRootDir)
    } catch (err) {
      if (err?.code === 'ENOENT') continue
      throw err
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in engine source: ${rootDir}`)
    }
    if (!stat.isDirectory()) {
      throw new Error(`Expected directory for whitelisted source root: ${rootDir}`)
    }
    walk(rootDir)
  }

  return entries
}

function validateMarkerFile(engineDir) {
  const markerPath = path.join(engineDir, MARKER_FILE)
  let stat
  try {
    stat = fs.lstatSync(markerPath)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`Refusing to overwrite non-empty engine directory without marker ${MARKER_FILE}: ${engineDir}`)
    }
    throw err
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Invalid generated marker in engine directory: ${markerPath}`)
  }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
  } catch {
    throw new Error(`Corrupted generated marker in engine directory: ${markerPath}`)
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    parsed.generatedBy !== MARKER_PAYLOAD.generatedBy ||
    parsed.schemaVersion !== MARKER_PAYLOAD.schemaVersion
  ) {
    throw new Error(`Unrecognized generated marker in engine directory: ${markerPath}`)
  }
}

function scanExistingEngine(engineDir) {
  const files = []
  const dirs = []
  const walk = (relDir) => {
    const absDir = relDir ? path.join(engineDir, ...relDir.split('/')) : engineDir
    const items = fs.readdirSync(absDir)
    for (const name of items) {
      const rel = relDir ? `${relDir}/${name}` : name
      const abs = path.join(absDir, name)
      const stat = fs.lstatSync(abs)
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to operate on symlink inside engine directory: ${rel}`)
      }
      if (stat.isDirectory()) {
        walk(rel)
        dirs.push(rel)
      } else if (stat.isFile()) {
        files.push(rel)
      } else {
        throw new Error(`Refusing to operate on non-regular entry inside engine directory: ${rel}`)
      }
    }
  }
  walk('')
  return { files, dirs }
}

function readRegularFileNoFollow(filePath) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) {
      throw new Error(`Expected regular file: ${filePath}`)
    }
    return fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function writeFileSafely(dstPath, data, mode = 0o644) {
  try {
    const stat = fs.lstatSync(dstPath)
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink: ${dstPath}`)
    }
    if (stat.isDirectory()) {
      fs.rmSync(dstPath, { recursive: true, force: true })
    } else if ((stat.mode & 0o200) === 0) {
      fs.unlinkSync(dstPath)
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW
  const fd = fs.openSync(dstPath, flags, mode)
  try {
    fs.writeFileSync(fd, data)
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, mode)
    }
  } finally {
    fs.closeSync(fd)
  }
}

function ensureCleanParentDirs(engineDir, relFile) {
  const parts = relFile.split('/')
  let current = engineDir
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i])
    try {
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to traverse symlink inside engine directory: ${current}`)
      }
      if (!stat.isDirectory()) {
        fs.unlinkSync(current)
        fs.mkdirSync(current)
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
      fs.mkdirSync(current)
    }
  }
}

export function resolveDefaultPaths() {
  const dshRoot = path.resolve(SCRIPT_DIR, '..')
  const coreRoot = path.resolve(dshRoot, '..')
  return {
    coreRoot,
    dshRoot,
    engineDir: path.join(dshRoot, ...ENGINE_REL_SEGMENTS),
    docsDir: path.join(dshRoot, ...DOCS_REL_SEGMENTS),
  }
}

export function prepareEngine(options = {}) {
  const defaults = resolveDefaultPaths()
  const dshInput = options.dshRoot ?? defaults.dshRoot
  const realDshRoot = assertRealDirectory(dshInput, 'dshRoot')
  const coreInput = options.coreRoot ?? path.resolve(realDshRoot, '..')
  const realCoreRoot = assertRealDirectory(coreInput, 'coreRoot')

  if (realCoreRoot === realDshRoot || isSubPath(realDshRoot, realCoreRoot)) {
    throw new Error(`coreRoot must not equal or reside inside dshRoot: coreRoot=${realCoreRoot}, dshRoot=${realDshRoot}`)
  }

  const expectedEngineDir = path.join(realDshRoot, ...ENGINE_REL_SEGMENTS)
  const expectedDocsDir = path.join(realDshRoot, ...DOCS_REL_SEGMENTS)

  if (options.engineDir !== undefined) {
    if (typeof options.engineDir !== 'string' || !options.engineDir.trim()) {
      throw new Error('engineDir must be a non-empty path')
    }
    const resolvedEngine = resolveWithExistingAncestor(options.engineDir)
    if (resolvedEngine !== expectedEngineDir) {
      throw new Error(`engineDir must match designated generated directory: ${expectedEngineDir}`)
    }
  }
  if (options.docsDir !== undefined) {
    if (typeof options.docsDir !== 'string' || !options.docsDir.trim()) {
      throw new Error('docsDir must be a non-empty path')
    }
    const resolvedDocs = resolveWithExistingAncestor(options.docsDir)
    if (resolvedDocs !== expectedDocsDir) {
      throw new Error(`docsDir must match designated generated docs directory: ${expectedDocsDir}`)
    }
  }

  // Validate target paths contain no symlinks or wrong entry types before touching anything.
  const engineStat = assertNoSymlinkSegments(realDshRoot, ENGINE_REL_SEGMENTS, { leafType: 'dir' })
  assertNoSymlinkSegments(realDshRoot, DOCS_REL_SEGMENTS, { leafType: 'dir' })
  assertNoSymlinkSegments(realDshRoot, [...DOCS_REL_SEGMENTS, 'swagger-api-guide.md'], { leafType: 'file' })

  let existingEngine = { files: [], dirs: [] }
  if (engineStat) {
    const topEntries = fs.readdirSync(expectedEngineDir)
    if (topEntries.length > 0) {
      validateMarkerFile(expectedEngineDir)
      existingEngine = scanExistingEngine(expectedEngineDir)
    }
  }

  // Pre-flight source validation (guide + openapi.json + whitelisted tree) before any write.
  const guideDocsDir = assertSafeSourceTree(path.join(realCoreRoot, 'docs'), realCoreRoot)
  if (!guideDocsDir) {
    throw new Error(`Missing required source directory: docs`)
  }
  const guideEntry = assertSafeSourceRegularFile(realCoreRoot, GUIDE_REL)
  const sourceEntries = collectSourceFiles(realCoreRoot, realDshRoot)

  // Commit changes only after all validations pass.
  fs.mkdirSync(expectedEngineDir, { recursive: true })
  const markerData = Buffer.from(JSON.stringify(MARKER_PAYLOAD, null, 2) + '\n')
  const pkgData = Buffer.from(JSON.stringify(ENGINE_PACKAGE_PAYLOAD, null, 2) + '\n')
  writeFileSafely(path.join(expectedEngineDir, MARKER_FILE), markerData, 0o644)
  writeFileSafely(path.join(expectedEngineDir, ENGINE_PACKAGE_FILE), pkgData, 0o644)

  const expectedFiles = new Set([MARKER_FILE, ENGINE_PACKAGE_FILE])
  const expectedDirs = new Set()
  const sortedSourcePaths = [...sourceEntries.keys()].sort()
  for (const relPath of sortedSourcePaths) {
    const parts = relPath.split('/')
    for (let i = 1; i < parts.length; i++) {
      expectedDirs.add(parts.slice(0, i).join('/'))
    }
    const entry = sourceEntries.get(relPath)
    ensureCleanParentDirs(expectedEngineDir, relPath)
    const dstPath = path.join(expectedEngineDir, ...parts)
    const data = readRegularFileNoFollow(entry.src)
    writeFileSafely(dstPath, data, entry.mode)
    expectedFiles.add(relPath)
  }

  const hasFileAncestor = (relPath) => {
    const parts = relPath.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (expectedFiles.has(parts.slice(0, i).join('/'))) return true
    }
    return false
  }

  let removed = 0
  for (const relFile of existingEngine.files) {
    if (expectedFiles.has(relFile) || expectedDirs.has(relFile) || hasFileAncestor(relFile)) continue
    const absFile = path.join(expectedEngineDir, ...relFile.split('/'))
    const stat = fs.lstatSync(absFile)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to delete unexpected entry inside engine directory: ${relFile}`)
    }
    fs.unlinkSync(absFile)
    removed++
  }

  // Prune empty directories bottom-up, never touching expectedEngineDir itself.
  const sortedDirs = [...existingEngine.dirs].sort((a, b) => b.length - a.length)
  for (const relDir of sortedDirs) {
    const absDir = path.join(expectedEngineDir, ...relDir.split('/'))
    try {
      const stat = fs.lstatSync(absDir)
      if (!stat.isSymbolicLink() && stat.isDirectory() && fs.readdirSync(absDir).length === 0) {
        fs.rmdirSync(absDir)
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
  }

  fs.mkdirSync(expectedDocsDir, { recursive: true })
  const guideDst = path.join(expectedDocsDir, 'swagger-api-guide.md')
  const guideData = readRegularFileNoFollow(guideEntry.src)
  writeFileSafely(guideDst, guideData, 0o644)

  return {
    coreRoot: realCoreRoot,
    dshRoot: realDshRoot,
    engineDir: expectedEngineDir,
    docsDir: expectedDocsDir,
    guideFile: guideDst,
    copied: sortedSourcePaths.length,
    removed,
    files: sortedSourcePaths,
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  try {
    const result = prepareEngine()
    console.log(
      `prepare-engine: ok (${result.copied} files copied, ${result.removed} removed) -> ${result.engineDir}`,
    )
  } catch (err) {
    console.error(`prepare-engine: FAIL: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
