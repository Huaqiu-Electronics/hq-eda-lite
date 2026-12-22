import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.env.HQPCB_DSH_TEST_PACKAGE || path.resolve(import.meta.dirname, '..')
const asset = (file: string) => fs.readFileSync(path.join(root, 'runtime', file), 'utf8')

function mount(kind: string, read: () => any) {
  let onConnect: any, data: any, restored: any
  const parent = {}
  const window: any = { parent, addEventListener: (_: string, cb: any) => { onConnect = cb } }
  const port: any = { postMessage(value: any) { data = value } }
  vm.runInNewContext(asset('pcbview/drawingContext.js'), { window, URL, document: { referrer: 'http://127.0.0.1:3080/' } })
  const publish = window.bindDrawingContext(kind, read, (ids: any) => { restored = [...ids] })
  const msg = { source: parent, origin: 'http://127.0.0.1:3080', data: 'hqpcb:drawing-v1', ports: [port] }
  onConnect({ ...msg, origin: 'https://example.com' })
  onConnect({ ...msg, source: {} })
  assert.equal(data, undefined)
  onConnect(msg)
  return { publish, get data() { return data }, restore(ids: string[]) { port.onmessage({ data: ids }); return restored } }
}

test('both sidebars start collapsed with light, inward controls independent of dock styles', () => {
  const html = asset('pcbview/index.html')
  assert.match(html, /class="body left-collapsed right-collapsed" id="pcb-body"/)
  for (const [side, glyph] of [['left','›'],['right','‹']]) {
    assert.match(html, new RegExp('class="drawer-fab" id="btn-drawer-' + side + '"[^>]*aria-expanded="false"[^>]*>' + glyph))
  }
  assert.match(html, /background: #e5e7eb; color: #30343b/)
})

test('PCB publishes footprint with owned pads only once, standalone pad, via and track data', () => {
  const scene = { components: [{ id: '9007199254740994', refdes: 'C1', package: '0402', layer_id: 0 }],
    pads: [{refdes:'C1', root_id: '9007199254740994', net:'GND', pin_num: '1'}],
    traces: [{ net:'GND', width:0.1, layer_id:0 }], vias: [{ net:'GND', r:0.2, from_layer:0, to_layer:3 }],
    layers: [{id:0, name:'Top',group:'conductor'}, {id:3,name:'Bottom',group:'conductor'}] }
  let hits = ['comp:C1','pad:0','via:0','trace:0'].map(key => ({key}))
  const view = mount('pcb', () => ({ scene, hits }))
  assert.equal(view.data.summary.components, 1)
  assert.equal(view.data.items.length, 3)
  assert.equal(view.data.items[0].data.pads[0].net, 'GND')
  assert.equal(view.data.items[1].data.size, 0.4)
  assert.equal(view.data.items[2].data.layer, 'Top')
  assert.deepEqual(view.restore(['comp:C1']), ['comp:C1'])
  hits = [{key:'pad:0'}]
  view.publish()
  assert.equal(view.data.items[0].kind, 'pcb-pad')
  hits = []
  view.publish()
  assert.equal(view.data.items.length, 0)
})

test('schematic preserves sheet instance, physical reference, selected pin and unselected drawing', () => {
  const pages = [{occPath:'/LEDs/Red_LED6',prims:[],groups:[{kind:'symbol',id:0,title:'LED6',pins:[{number:'1'},{number:'2'}]}]}]
  const view=mount('schematic',()=>({pages,index:0,ids:[0],pinIndex:1}))
  assert.equal(view.data.sheetPath, '/LEDs/Red_LED6')
  assert.equal(view.data.items[0].reference, 'LED6')
  assert.equal(view.data.items[0].data.pins[0].number, '2')
  assert.equal(view.data.summary.selectedPin, '2')
})

test('drawing tool is conversation scoped, rejects stale events and clears on hide and close', async () => {
  const {drawingStore} = await import(pathToFileURL(path.join(root,'lib/drawing.mjs')).href)
  const store = drawingStore()
  const key = store.open('one', 'board.PcbDoc', 'pcb', 'view-001')
  const read = (id: string) => store.tool.execute({}, {agent:{session:{id}}})
  const info = {key,seq:1,drawing:{kind:'pcb',summary:{components:73},count:0,selected:[]}}
  assert.equal(store.update(info), true)
  assert.equal(store.update(info), false)
  assert.equal(store.update({...info,key:'invalid'}), false)
  assert.equal((await read('one')).summary.components, 73)
  assert.equal((await read('two')).status, 'empty')
  assert.match(store.section.text({scope:{session:{id:'one'}}}),/hqpcb_lite_drawing/)
  assert.equal(store.section.text({scope:{session:{id:'two'}}}), '')
  store.update({key,seq:2,drawing:null})
  assert.equal((await read('one')).status, 'empty')
  store.update({...info,seq:3})
  store.update({key,seq:4,close:true})
  assert.equal(store.update({...info,seq:5}),false)
  assert.equal((await read('one')).status, 'empty')
})
