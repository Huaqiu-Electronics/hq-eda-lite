import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { gzipSync } from 'node:zlib'

const root = path.resolve(import.meta.dirname, '..')
const runtime = path.join(root, 'runtime')
const source = path.join(root, 'engine')
const output = (name) => path.join(runtime, name)
const occt = "pcbview/webview/vendor/occt/occt-import-js.wasm"
function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.cpSync(from, to, { recursive: true, filter: file =>
    file !== path.join(source, occt) && !['.DS_Store', 'node_modules', '__pycache__', '.cache'].includes(path.basename(file))
      && !/\.(map|pyc|pyo|orig|d\.ts)$/.test(file) })
}

// Keep the host ESM entry and the web client's script intact. The engine is CommonJS.
copy(path.join(root, 'src/viewCommands.mjs'), path.join(root, 'lib/viewCommands.mjs'))
copy(path.join(root, 'src/drawing.mjs'), path.join(root, 'lib/drawing.mjs'))
copy(path.join(root, 'src/index.mjs'), path.join(root, 'lib/index.mjs'))
copy(path.join(root, 'src/client/index.js'), path.join(root, 'lib/client.js'))
for (const rel of [
  'assets', 'fonts', 'client', 'pcbview', 'schview', 'plugins', 'skills', 'openapi.json',
  'orm/generated/HQPCBLite_Table_Initialization.sql', 'src/kicad/assets',
  'src/kicadToVenus/vendor', 'web/index.html', 'web/app.css', 'package.json',
]) copy(path.join(source, rel), output(rel))
copy(path.resolve(root, '../../docs/swagger-api-guide.md'), output('docs/swagger-api-guide.md'))
fs.writeFileSync(output(occt + '.gz'), gzipSync(fs.readFileSync(path.join(source, occt)), { level: 9 }))
vendorSwaggerUi(runtime)

function vendorSwaggerUi(runtimeDir) {
  const srcDir = path.dirname(createRequire(import.meta.url).resolve('swagger-ui-dist/package.json'))
  const dstDir = path.join(runtimeDir, 'vendor', 'swagger-ui-dist')
  fs.mkdirSync(dstDir, { recursive: true })
  const assetFiles = [
    'index.js',
    'swagger-ui.css',
    'swagger-ui-bundle.js',
    'swagger-ui-standalone-preset.js',
    'favicon-16x16.png',
    'favicon-32x32.png',
  ]
  for (const file of assetFiles) {
    const srcFile = path.join(srcDir, file)
    if (!fs.existsSync(srcFile)) {
      throw new Error(`swagger-ui-dist missing required file: ${srcFile}`)
    }
    fs.copyFileSync(srcFile, path.join(dstDir, file))
  }
  const srcPkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'))
  fs.writeFileSync(
    path.join(dstDir, 'package.json'),
    JSON.stringify(
      {
        name: srcPkg.name || 'swagger-ui-dist',
        version: srcPkg.version || '5.36.0',
        main: srcPkg.main || 'index.js',
        license: srcPkg.license || 'Apache-2.0',
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )
}

function writeOneLauncher(name) {
  const jsRel = `bin/${name}.js`;
  const cmd = `@echo off\r\nnode "%~dp0bin\\${name}.js" %*\r\n`;
  fs.writeFileSync(path.join(runtime, `${name}.cmd`), cmd);
  const sh = `#!/usr/bin/env bash
set -euo pipefail
exec node "$(cd "$(dirname "$0")" && pwd)/bin/${name}.js" "$@"
`;
  const shPath = path.join(runtime, name);
  fs.writeFileSync(shPath, sh);
  try {
    fs.chmodSync(shPath, 0o755);
  } catch {
    /* Windows 可能无 chmod */
  }
  fs.writeFileSync(
    path.join(runtime, `${name}.js`),
    `#!/usr/bin/env node\nrequire("./${jsRel}");\n`
  );
}

/** Windows / Unix 根目录启动器（服务 + 离线 CLI）。 */
function writeLaunchers() {
  writeOneLauncher("hqpcb-lite");
  writeOneLauncher("hqpcb-lite-cli");
  console.log(
    "  ok hqpcb-lite[.cmd|.js] / hqpcb-lite-cli[.cmd|.js]"
  );
}
writeLaunchers()
