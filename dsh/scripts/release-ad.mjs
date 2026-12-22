import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import path from 'node:path'

// Always use the runtime from the installed tarball, never the developer's engine.
export function verifyAD(installed, sample, scratch) {
  const require = createRequire(path.join(installed, 'runtime/src/index.js'))
  const altium = require('./altium')
  const { loadHqschScene } = require('./sch/fromHqsch')
  const { exportHqpcbNetlist } = require('./sch/exportHqpcbNetlist')
  const { exportSchPagePngFromDoc } = require('./export/schPng')
  const base = path.join(sample, 'Bluetooth_Sentinel')
  const hqsch = path.join(scratch, 'Bluetooth_Sentinel.hqsch')
  const stats = altium.convertAltiumSchToHqsch({ schDoc: base + '.PrjPcb', hqsch })
  assert.deepEqual(stats.missingSheets, [])
  assert.equal(stats.skippedImages, 0)
  const scene = loadHqschScene(hqsch)
  assert.equal(scene.pages.length, 21)
  const led = scene.pages.findIndex(page => page.groups.some(g =>
    g.props?.some(p => p.key === '位号' && p.value === 'LED6')))
  assert(led > 0, 'LED6 sheet missing')
  for (const pageIndex of [0, led]) {
    const { png } = exportSchPagePngFromDoc(scene, { pageIndex, scale: 2 })
    assert.equal(Buffer.from(png).subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  }
  const { netlist } = exportHqpcbNetlist(hqsch)
  const board = altium.loadAltiumBoard(base + '.PcbDoc')
  const refs = new Map(board.texts.filter(t => t.isDesignator).map(t => [t.compIndex, t.text]))
  const groups = new Map()
  for (const pad of board.pads) {
    if (!pad.netName || !refs.has(pad.compIndex)) continue
    const pins = groups.get(pad.netName) ?? new Set()
    pins.add(refs.get(pad.compIndex) + '.' + pad.name)
    groups.set(pad.netName, pins)
  }
  assert.equal(groups.size, 57)
  assert.equal(groups.size, netlist.nets.length)
  for (const [name, pins] of groups) {
    const net = netlist.nets.find(n => n.name === name.toUpperCase())
    assert(net, 'Missing net: ' + name)
    assert.deepEqual(net.nodes.map(n => n.comp + '.' + n.pinnum).sort(), [...pins].sort(), name)
  }
  return { sheets: scene.pages.length, matchedNets: groups.size, renderedSheets: 2, pads: board.pads.length }
}
