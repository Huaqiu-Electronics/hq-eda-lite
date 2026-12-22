import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { nextVersion, verifyIntegrity, counts, copySample } from './release-local.mjs'
import { selected } from './release-sync.mjs'

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('Asia/Shanghai midnight, numeric serials and independent base versions', () => {
  const d = new Date('2026-12-16T16:00:00Z')
  const old = '0.1.0-20261216.3'
  assert.equal(nextVersion(old, [], d), '0.1.0-20261217.1')
  assert.equal(nextVersion(old, ['0.1.0-20261217.10', '0.1.0-20261217.9', '0.2.0-20261217.19'], d), '0.1.0-20261217.11')
  assert.equal(nextVersion(old, [], new Date(d - 1)), '0.1.0-20261216.4')
})

test('tampered backup does not pass the npm integrity check', t => {
  const file = path.join(temp(t), 'sample.tgz')
  fs.writeFileSync(file, 'original')
  const sri = 'sha512-' + createHash('sha512').update('original').digest('base64')
  verifyIntegrity(file, sri)
  fs.appendFileSync(file, 'changed')
  assert.throws(() => verifyIntegrity(file, sri), /Integrity mismatch/)
})

test('AD fixture includes managed sheets, excludes symlinks and unrelated files', t => {
  const dir = temp(t)
  const sample = path.join(dir, 'sample')
  const child = 'Managed/Sheets/GUID/test.SchDoc'
  fs.mkdirSync(path.dirname(path.join(sample, child)), { recursive: true })
  fs.writeFileSync(path.join(sample, child), 'sheet')
  fs.writeFileSync(path.join(sample, '.env'), 'ignore')
  fs.symlinkSync(path.join(sample, '.env'), path.join(sample, 'bad.SchDoc'))
  const target = path.join(dir, 'copy')
  copySample(sample, target)
  assert.equal(fs.readFileSync(path.join(target, child), 'utf8'), 'sheet')
  assert.deepEqual(fs.readdirSync(target), ['Managed'])
})

test('source sync picks up new code without importing sample directories or private config', () => {
  for (const file of ['src/altium/test.ts', 'web/app.css', 'openapi.json']) assert(selected(file))
  for (const file of ['test/foo.ts', 'src/.env', 'web/cache.js', 'assets/qml/a.qml', 'samples/a.PcbDoc']) assert(!selected(file))
})

test('a skipped, failed or absent AD test fails the release', () => {
  const body = 'AD unselected board and project\nAD project and old HQPCBX\n# tests 2\n# pass 2\n# skipped 0'
  assert.equal(counts(body).passed, 2)
  for (const log of ['', body.replace('skipped 0', 'skipped 1'), body.replace('pass 2', 'pass 1'), body.replace('AD project', '')]) {
    assert.throws(() => counts(log))
  }
})

test('publishing flags are rejected before any work', () => {
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'release-local.mjs'), '--publish'], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /no publish options/)
})

import { ink } from './release-ui.mjs'
import { hostCounts } from './release-product.mjs'

test('an empty or loading PCB screenshot fails even when UI controls are visible', () => {
  const data = Buffer.alloc(300 * 300 * 4)
  const image = {width:300,height:300,data}
  assert.throws(()=>ink(image,true))
  for(let i=0;i<2000;i++) data[i*4+1]=i%256
  assert.throws(()=>ink(image,true), /copper/)
  for(let i=2000;i<4000;i++) data[i*4]=255
  assert.equal(ink(image,true).copper,2000)
})

test('the product test gate requires hardware-engineering and reports skipped tests separately',()=>{
  assert.deepEqual(hostCounts(' RUN  v4.1 /tmp/host/packages/hardware-engineering\n Tests  17 passed (17)\nℹ pass 22\nℹ skipped 1'),{passed:39,skipped:1,failed:0})
  const row='packages/hardware-engineering test:    Tests  15 passed | 2 skipped (17)'
  assert.deepEqual(hostCounts(row),{passed:15,skipped:2,failed:0})
  assert.deepEqual(hostCounts(row+'\npkg test: ℹ pass 7\npkg test: ℹ skipped 1'),{passed:22,skipped:3,failed:0})
  assert.throws(()=>hostCounts(row.replace('hardware-engineering','other')))
  assert.throws(()=>hostCounts(row.replace('2 skipped','2 failed')))
})
