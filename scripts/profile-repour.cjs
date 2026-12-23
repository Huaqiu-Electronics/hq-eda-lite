// node --stack-size=4096 scripts/profile-repour.cjs 078 033 100
// One process per board so synchronous writes cannot delay another board's worker callbacks.
require('tsx/cjs')
const { fork } = require('node:child_process')
const fs = require('node:fs'), path = require('node:path')
const { CopperBatch } = require('../src/service/copper/batch')
const { computeCopperLayers } = require('../src/service/copper/layerParallel')
const { openHqpcbxFile } = require('../orm/openHqpcbxProject')

async function profile({board, output}, dir) {
  const file = path.join(dir, board + '.hqpcbx')
  fs.copyFileSync(output, file, fs.constants.COPYFILE_EXCL)
  const db = openHqpcbxFile(file).database
  const batch = new CopperBatch(), phases = {}
  const start = performance.now()
  let last = start
  function stamp(name) {
    const now = performance.now()
    phases[name] = now - last
    last = now
    console.log(board.slice(0,3), name, phases[name])
  }
  try {
    const zones = batch.list(db)
    stamp('list')
    const p = batch.prepare(db, zones.map(z => z.id))
    stamp('prepare')
    const results = await computeCopperLayers(p.sources, p.completed)
    stamp('compute')
    db.exec('BEGIN')
    batch.publish(db,p.sources,results)
    stamp('publish')
    db.exec('COMMIT')
    stamp('commit')
    const total = last - start
    const details = zones.map(z => {
      const { curves, report } = results.get(z.id)
      const geometrySha256 = require('node:crypto').createHash('sha256').update(JSON.stringify(curves)).digest('hex')
      return { ...z, geometrySha256, report }
    })
    const layers = {}
    for (const { layer, report } of details) {
      const sums = layers[layer] ??= { zones: 0 }
      sums.zones++
      for (const [key, value] of Object.entries(report)) {
        if (key.endsWith('_ms') && typeof value === 'number') sums[key] = (sums[key] ?? 0) + value
      }
    }
    console.log(board, 'total_ms', total)
    console.table(layers)
    fs.writeFileSync(path.join(dir, board.slice(0,3)+'.json'),
      JSON.stringify({board, phases, total, layers, details}, (_,v) => typeof v === 'bigint' ? String(v) : v, 2))
  } finally { db.close() }
}

async function main() {
  const inputs = require('../output/repour-drc71/inputs.json')
  const ids = [...new Set(process.argv.slice(2))]
  if (!ids.length) throw Error('Provide board IDs, e.g. 078 033 100')
  const jobs = ids.map(id => {
    const item = inputs.find(a => a.board.startsWith(id+'_'))
    if (!item) throw Error('Unknown board '+id)
    return item
  })
  if (process.send && process.env.REPOUR_PROFILE_DIR) {
    await require('../src/geometry/clipperRuntime').ClipperRuntime.load()
    return profile(jobs[0], process.env.REPOUR_PROFILE_DIR)
  }
  const dir = path.resolve(__dirname, '../output/profile-'+Date.now())
  fs.mkdirSync(dir)
  console.log(dir)
  const queue = [...ids]
  async function runNext() {
    while (queue.length) {
      const id = queue.shift()
      const child = fork(__filename, [id], { env: {...process.env, REPOUR_PROFILE_DIR: dir}, windowsHide: true })
      const [code, signal] = await require('node:events').once(child, 'exit')
      if (code !== 0) {
        console.error(id, 'failed', code, signal)
        process.exitCode = 1
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(3, jobs.length)}, runNext))
}
main().catch(e => {console.error(e); process.exitCode=1})

