import assert from 'node:assert/strict'
import { test } from 'node:test'
import { drawingStore } from '../apps/dsh-hqpcb-lite/src/drawing.mjs'

const BASE_URL = 'http://127.0.0.1:43210'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function ndjsonResponse(chunks, status = 200) {
  const body = chunks.map(c => JSON.stringify(c)).join('\n') + '\n'
  return new Response(body, {
    status,
    headers: { 'content-type': 'application/x-ndjson' },
  })
}

function withMockFetch(t, handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(String(input))
    calls.push({ url, init })
    return handler(url, init, calls)
  }
  t.after(() => {
    globalThis.fetch = original
  })
  return calls
}

function openDrawing(store, { owner = 'conv-1', file = 'demo.SchDoc', kind = 'sch', session = 'sess-1', seq = 1, drawing } = {}) {
  const key = store.open(owner, file, kind, session)
  assert.ok(key)
  const payload = drawing ?? {
    kind: kind === 'sch' ? 'schematic' : 'pcb',
    sheetPath: '/Root',
    summary: { pages: 2, groups: 6 },
    selected: [],
    count: 0,
  }
  assert.equal(store.update({ key, seq, drawing: payload }), true)
  return { key, owner, session, exec: { agent: { session: { id: owner } } } }
}

function makeScene() {
  return {
    pages: [
      {
        occPath: '/Root',
        title: 'Main',
        prims: [{}, {}, {}],
        groups: [
          {
            id: 'sym-u1a',
            kind: 'symbol',
            title: 'U1',
            value: 'MCU_A',
            detail: 'Lib:MCU',
            power: false,
            props: [{ key: 'Footprint', value: 'QFN-32' }],
            pins: [
              { number: '1', name: 'VDD', type: 'power_in', x: 10, y: 20 },
              { number: 2, name: 'PA0', type: 'bidirectional', x: 30, y: 40 },
              { number: '3', name: 'NC_PIN', type: 'passive', x: 50, y: 60 },
            ],
          },
          {
            id: 'sym-u10',
            kind: 'symbol',
            title: 'U10',
            detail: 'Lib:LDO',
            power: false,
            props: [
              { key: 'Value', value: '3V3_LDO' },
              { key: 'Footprint', value: 'SOT-23' },
            ],
            pins: [
              { number: '1', name: 'IN', type: 'power_in', x: 1, y: 2 },
            ],
          },
          {
            id: 'sym-pwr-vcc',
            kind: 'symbol',
            title: 'VCC',
            value: 'VCC',
            detail: 'Lib:PWR',
            power: true,
            props: [],
            pins: [
              { number: '1', name: 'VCC', type: 'power_out', x: 0, y: 0 },
            ],
          },
          {
            id: 'wire-vcc-1',
            kind: 'wire',
            title: 'VCC',
          },
          {
            id: 'wire-agnd-1',
            kind: 'wire',
            title: 'AGND',
          },
        ],
      },
      {
        title: 'Power',
        prims: [{}],
        groups: [
          {
            id: 'sym-u1b',
            kind: 'symbol',
            title: 'U1',
            value: 'MCU_A',
            detail: 'Lib:MCU',
            power: false,
            props: [{ key: 'Footprint', value: 'QFN-32' }],
            pins: [
              { number: '4', name: 'VSS', type: 'power_in', x: 70, y: 80 },
            ],
          },
          {
            id: 'sym-r1',
            kind: 'symbol',
            title: 'R1',
            value: '10k',
            detail: 'Lib:R',
            power: false,
            props: [{ key: 'Footprint', value: '0603' }],
            pins: [
              { number: '1', name: '1', type: 'passive', x: 100, y: 100 },
              { number: '2', name: '2', type: 'passive', x: 120, y: 100 },
            ],
          },
          {
            id: 'sym-pwr-gnd',
            kind: 'symbol',
            title: 'GND',
            detail: 'Lib:PWR',
            power: 1,
            props: [],
            pins: [
              { number: '1', name: 'GND', type: 'power_out', x: 5, y: 5 },
            ],
          },
          {
            id: 'wire-gnd-2',
            kind: 'wire',
            title: 'GND',
          },
          {
            id: 'wire-only-2',
            kind: 'wire',
            title: 'ONLY_WIRE',
          },
        ],
      },
    ],
  }
}

function makeNetlist() {
  return {
    ok: true,
    netlist: {
      nets: [
        {
          name: 'VCC',
          nodes: [
            { comp: 'U1', pinnum: '1' },
            { comp: 'R1', pinnum: '1' },
          ],
        },
        {
          name: 'SIG_A',
          nodes: [
            { comp: 'U1', pinnum: '2' },
            { comp: 'R1', pinnum: '2' },
          ],
        },
        {
          name: 'GND',
          nodes: [
            { comp: 'U1', pinnum: '4' },
          ],
        },
        {
          name: 'AGND',
          nodes: [
            { comp: 'GHOST1', pinnum: '1' },
          ],
        },
      ],
    },
  }
}

test('sch sheets, symbols, components (excluding power), and wires query scene only', async t => {
  const calls = withMockFetch(t, url => {
    if (url.pathname === '/api/sch/scene') return jsonResponse(makeScene())
    throw new Error(`unexpected fetch: ${url}`)
  })
  const store = drawingStore({ status: () => ({ url: BASE_URL }) })
  const { exec } = openDrawing(store)

  const sheets = await store.tool.execute({ include: 'sheets' }, exec)
  assert.equal(sheets.status, 'ok')
  assert.equal(sheets.total, 2)
  assert.deepEqual(sheets.objects, [
    { page: 1, sheetPath: '/Root', title: 'Main', primitives: 3 },
    { page: 2, sheetPath: 'Power', title: 'Power', primitives: 1 },
  ])

  const symbols = await store.tool.execute({ include: 'symbols' }, exec)
  assert.equal(symbols.status, 'ok')
  assert.equal(symbols.total, 6)
  assert.equal(symbols.objects.filter(o => o.power).length, 2)
  assert.equal(symbols.objects.find(o => o.groupId === 'sym-u10').value, '3V3_LDO')
  assert.equal(symbols.objects.find(o => o.groupId === 'sym-pwr-vcc').power, true)

  const components = await store.tool.execute({ include: 'components' }, exec)
  assert.equal(components.status, 'ok')
  assert.equal(components.total, 4)
  assert.deepEqual(components.objects.map(o => o.groupId), ['sym-u1a', 'sym-u10', 'sym-u1b', 'sym-r1'])
  assert.ok(components.objects.every(o => o.reference !== 'VCC' && o.reference !== 'GND'))

  const compRefExact = await store.tool.execute({ include: 'components', reference: 'U1' }, exec)
  assert.equal(compRefExact.total, 2)
  assert.deepEqual(compRefExact.objects.map(o => o.groupId), ['sym-u1a', 'sym-u1b'])

  const compRefCase = await store.tool.execute({ include: 'components', reference: 'u1' }, exec)
  assert.equal(compRefCase.total, 0)

  const compPage = await store.tool.execute({ include: 'components', page: 2, reference: 'U1' }, exec)
  assert.deepEqual(compPage.objects.map(o => o.groupId), ['sym-u1b'])

  const wires = await store.tool.execute({ include: 'wires' }, exec)
  assert.equal(wires.status, 'ok')
  assert.equal(wires.total, 4)
  assert.deepEqual(wires.objects[0], { page: 1, sheetPath: '/Root', groupId: 'wire-vcc-1', net: 'VCC' })

  const wireNetExact = await store.tool.execute({ include: 'wires', net: 'GND' }, exec)
  assert.deepEqual(wireNetExact.objects, [{ page: 2, sheetPath: 'Power', groupId: 'wire-gnd-2', net: 'GND' }])

  const wireRef = await store.tool.execute({ include: 'wires', reference: 'U1' }, exec)
  assert.equal(wireRef.total, 0)

  assert.ok(calls.every(c => c.url.pathname === '/api/sch/scene'))
  assert.ok(calls.every(c => c.url.searchParams.get('session') === 'sess-1'))
  assert.ok(calls.every(c => c.init.redirect === 'error'))
})

test('sch pins match physical reference and pin number from netlist and exclude power symbols', async t => {
  const calls = withMockFetch(t, url => {
    if (url.pathname === '/api/sch/scene') return jsonResponse(makeScene())
    if (url.pathname === '/api/sch/netlist') {
      assert.equal(url.searchParams.get('session'), 'sess-1')
      assert.equal(url.searchParams.get('format'), 'json')
      return jsonResponse(makeNetlist())
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
  const store = drawingStore({ status: () => ({ url: BASE_URL }) })
  const { exec } = openDrawing(store)

  const allPins = await store.tool.execute({ include: 'pins' }, exec)
  assert.equal(allPins.status, 'ok')
  assert.equal(allPins.total, 7)
  assert.ok(allPins.objects.every(p => p.reference !== 'VCC' && p.reference !== 'GND'))

  const u1p2 = allPins.objects.find(p => p.reference === 'U1' && p.pinNumber === '2')
  assert.deepEqual(u1p2, {
    page: 1,
    sheetPath: '/Root',
    groupId: 'sym-u1a',
    reference: 'U1',
    pinNumber: '2',
    pinName: 'PA0',
    pinType: 'bidirectional',
    net: 'SIG_A',
    x: 30,
    y: 40,
  })

  const u1p3 = allPins.objects.find(p => p.reference === 'U1' && p.pinNumber === '3')
  assert.equal(u1p3.net, undefined)

  const u1p4 = allPins.objects.find(p => p.reference === 'U1' && p.pinNumber === '4')
  assert.equal(u1p4.page, 2)
  assert.equal(u1p4.groupId, 'sym-u1b')
  assert.equal(u1p4.net, 'GND')

  const filtered = await store.tool.execute({ include: 'pins', page: 2, reference: 'R1', net: 'SIG_A', search: 'r1' }, exec)
  assert.equal(filtered.total, 1)
  assert.deepEqual(filtered.objects[0], {
    page: 2,
    sheetPath: 'Power',
    groupId: 'sym-r1',
    reference: 'R1',
    pinNumber: '2',
    pinName: '2',
    pinType: 'passive',
    net: 'SIG_A',
    x: 120,
    y: 100,
  })

  const noNetPartial = await store.tool.execute({ include: 'pins', net: 'SIG' }, exec)
  assert.equal(noNetPartial.total, 0)

  assert.equal(calls.length, 6)
})

test('sch pins preserve multiple conflicting nets for the same pin', async t => {
  withMockFetch(t, url => {
    if (url.pathname === '/api/sch/scene') return jsonResponse(makeScene())
    if (url.pathname === '/api/sch/netlist') {
      return jsonResponse({
        ok: true,
        netlist: {
          nets: [
            { name: 'NET_A', nodes: [{ comp: 'U1', pinnum: '1' }] },
            { name: 'NET_B', nodes: [{ comp: 'U1', pinnum: '1' }] },
          ],
        },
      })
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
  const store = drawingStore({ status: () => ({ url: BASE_URL }) })
  const { exec } = openDrawing(store)

  const res = await store.tool.execute({ include: 'pins', net: 'NET_B', search: 'net_b' }, exec)
  assert.equal(res.total, 1)
  assert.equal(res.objects[0].net, 'NET_A')
  assert.deepEqual(res.objects[0].nets, ['NET_A', 'NET_B'])
})

test('sch nets return one bounded row per net with exact node count and locators', async t => {
  const manyNodes = Array.from({ length: 250 }, (_, i) => ({ comp: `R${i + 1}`, pinnum: '1' }))
  const scenePages = Array.from({ length: 20 }, (_, i) => ({
    occPath: `/Sheet${i + 1}`,
    title: `Sheet${i + 1}`,
    groups: [
      {
        id: `sym-r${i + 1}`,
        kind: 'symbol',
        title: `R${i + 1}`,
        power: false,
        pins: [{ number: '1', name: '1', type: 'passive', x: i, y: i }],
      },
      ...(i === 1 ? [{ id: 'wire-only-p2', kind: 'wire', title: 'ONLY_WIRE' }] : []),
      ...(i === 1 ? [{ id: 'wire-vcc-p2', kind: 'wire', title: 'BUS_BIG' }] : []),
    ],
  }))
  withMockFetch(t, url => {
    if (url.pathname === '/api/sch/scene') return jsonResponse({ pages: scenePages })
    if (url.pathname === '/api/sch/netlist') {
      return jsonResponse({
        ok: true,
        netlist: {
          nets: [
            { name: 'BUS_BIG', nodes: manyNodes.slice(0, 120) },
            { name: 'BUS_BIG', nodes: manyNodes.slice(120) },
            { name: 'UNPLACED', nodes: [{ comp: 'GHOST', pinnum: '9' }] },
          ],
        },
      })
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
  const store = drawingStore({ status: () => ({ url: BASE_URL }) })
  const { exec } = openDrawing(store)

  const res = await store.tool.execute({ include: 'nets' }, exec)
  assert.equal(res.status, 'ok')
  assert.equal(res.total, 2) // ONLY_WIRE is not fabricated into nets; duplicate BUS_BIG aggregated
  const big = res.objects.find(o => o.net === 'BUS_BIG')
  assert.equal(big.nodeCount, 250)
  assert.equal(big.matchedPinCount, 20)
  assert.equal(big.pages.length, 16)
  assert.equal(big.pageCount, 20)
  assert.equal('nodes' in big, false)
  assert.deepEqual(
    { page: big.page, sheetPath: big.sheetPath, groupId: big.groupId, reference: big.reference, pinNumber: big.pinNumber },
    { page: 1, sheetPath: '/Sheet1', groupId: 'sym-r1', reference: 'R1', pinNumber: '1' },
  )

  const unplaced = res.objects.find(o => o.net === 'UNPLACED')
  assert.equal(unplaced.nodeCount, 1)
  assert.equal(unplaced.matchedPinCount, 0)
  assert.equal(unplaced.page, undefined)
  assert.equal(unplaced.groupId, undefined)
  assert.equal(unplaced.reference, 'GHOST')
  assert.equal(unplaced.pinNumber, '9')

  const byRef = await store.tool.execute({ include: 'nets', reference: 'R15' }, exec)
  assert.equal(byRef.total, 1)
  assert.equal(byRef.objects[0].page, 15)
  assert.equal(byRef.objects[0].groupId, 'sym-r15')
  assert.equal(byRef.objects[0].reference, 'R15')
  assert.equal(byRef.objects[0].nodeCount, 250)

  const mismatch = await store.tool.execute({ include: 'nets', page: 2, reference: 'R15' }, exec)
  assert.equal(mismatch.total, 0)

  const exactNet = await store.tool.execute({ include: 'nets', net: 'UNPLACED' }, exec)
  assert.equal(exactNet.total, 1)
  assert.equal(exactNet.objects[0].net, 'UNPLACED')
})

test('sch nets match page filter via wire locator when net has no pin on that page', async t => {
  withMockFetch(t, url => {
    if (url.pathname === '/api/sch/scene') return jsonResponse(makeScene())
    if (url.pathname === '/api/sch/netlist') return jsonResponse(makeNetlist())
    throw new Error(`unexpected fetch: ${url}`)
  })
  const store = drawingStore({ status: () => ({ url: BASE_URL }) })
  const { exec } = openDrawing(store)

  const res = await store.tool.execute({ include: 'nets', page: 1, net: 'AGND' }, exec)
  assert.equal(res.total, 1)
  assert.equal(res.objects[0].page, 1)
  assert.equal(res.objects[0].sheetPath, '/Root')
  assert.equal(res.objects[0].groupId, 'wire-agnd-1')
  assert.equal(res.objects[0].reference, undefined)
  assert.equal(res.objects[0].pinNumber, undefined)
  assert.equal(res.objects[0].matchedPinCount, 0)
})

test('40-row pagination works with offset and nextOffset', async t => {
  const groups = Array.from({ length: 95 }, (_, i) => ({
    id: `sym-${i + 1}`,
    kind: 'symbol',
    title: `R${i + 1}`,
    power: false,
    pins: [{ number: '1', name: '1', type: 'passive', x: i, y: 0 }],
  }))
  withMockFetch(t, () => jsonResponse({ pages: [{ occPath: '/P1', title: 'P1', groups }] }))
  const store = drawingStore({ status: () => ({ url: BASE_URL }) })
  const { exec } = openDrawing(store)

  const p0 = await store.tool.execute({ include: 'components' }, exec)
  assert.equal(p0.objects.length, 40)
  assert.equal(p0.total, 95)
  assert.equal(p0.offset, 0)
  assert.equal(p0.nextOffset, 40)

  const p1 = await store.tool.execute({ include: 'components', offset: p0.nextOffset }, exec)
  assert.equal(p1.objects.length, 40)
  assert.equal(p1.offset, 40)
  assert.equal(p1.nextOffset, 80)

  const p2 = await store.tool.execute({ include: 'components', offset: p1.nextOffset }, exec)
  assert.equal(p2.objects.length, 15)
  assert.equal(p2.offset, 80)
  assert.equal(p2.nextOffset, undefined)

  const pastEnd = await store.tool.execute({ include: 'components', offset: 100 }, exec)
  assert.equal(pastEnd.objects.length, 0)
  assert.equal(pastEnd.total, 95)
  assert.equal(pastEnd.nextOffset, undefined)
})

test('failures never fabricate data and invalid arguments are rejected', async t => {
  let mode = 'netlist-500'
  let netlistCalls = 0
  withMockFetch(t, url => {
    if (url.pathname === '/api/sch/scene') {
      if (mode === 'scene-500') return jsonResponse({ ok: false }, 500)
      if (mode === 'scene-bad-json') return new Response('{bad', { status: 200 })
      if (mode === 'scene-bad-pages') return jsonResponse({ pages: 'nope' })
      return jsonResponse(makeScene())
    }
    if (url.pathname === '/api/sch/netlist') {
      netlistCalls++
      if (mode === 'netlist-500') return jsonResponse({ ok: false }, 500)
      if (mode === 'netlist-ok-false') return jsonResponse({ ok: false, error: 'boom' })
      if (mode === 'netlist-bad-json') return new Response('not-json', { status: 200 })
      if (mode === 'netlist-missing-nets') return jsonResponse({ ok: true, netlist: {} })
      if (mode === 'netlist-bad-entry') return jsonResponse({ ok: true, netlist: { nets: [{ name: '', nodes: [] }] } })
      if (mode === 'netlist-bad-node') return jsonResponse({ ok: true, netlist: { nets: [{ name: 'VCC', nodes: ['U1.1'] }] } })
    }
    throw new Error(`unexpected fetch: ${url}`)
  })

  const store = drawingStore({ status: () => ({ url: BASE_URL }) })
  const { exec } = openDrawing(store)

  assert.equal((await store.tool.execute({ include: 'pads' }, exec)).status, 'unsupported')
  assert.equal((await store.tool.execute({ include: 'components', page: 0 }, exec)).status, 'invalid')
  assert.equal((await store.tool.execute({ include: 'components', page: -2 }, exec)).status, 'invalid')
  assert.equal((await store.tool.execute({ include: 'components', page: 1.5 }, exec)).status, 'invalid')
  assert.equal((await store.tool.execute({ include: 'components', page: '1' }, exec)).status, 'invalid')
  assert.equal((await store.tool.execute({ include: 'components', reference: 123 }, exec)).status, 'invalid')
  assert.equal((await store.tool.execute({ include: 'wires', net: 456 }, exec)).status, 'invalid')

  for (const m of ['scene-500', 'scene-bad-json', 'scene-bad-pages']) {
    mode = m
    netlistCalls = 0
    const res = await store.tool.execute({ include: 'pins' }, exec)
    assert.equal(res.status, 'unavailable', m)
    assert.equal(netlistCalls, 0, m)
  }

  for (const m of ['netlist-500', 'netlist-ok-false', 'netlist-bad-json', 'netlist-missing-nets', 'netlist-bad-entry', 'netlist-bad-node']) {
    mode = m
    for (const include of ['pins', 'nets']) {
      const res = await store.tool.execute({ include }, exec)
      assert.equal(res.status, 'unavailable', `${m}:${include}`)
      assert.equal(res.objects, undefined, `${m}:${include}`)
    }
  }

  const noUrlStore = drawingStore({ status: () => ({}) })
  const noUrlExec = openDrawing(noUrlStore).exec
  assert.equal((await noUrlStore.tool.execute({ include: 'components' }, noUrlExec)).status, 'unavailable')
})

test('PCB queries and exact filters remain intact without calling schematic netlist', async t => {
  const calls = withMockFetch(t, url => {
    if (url.pathname === '/api/pcb/scene') {
      return ndjsonResponse([
        {
          components: [
            { id: 'c1', refdes: 'U1', package: 'QFN-32', x: 1, y: 2 },
            { id: 'c2', refdes: 'U10', package: 'SOT-23', x: 3, y: 4 },
          ],
          pads: [
            { id: 'p1', refdes: 'U1', pin_num: '1', net: 'GND', x: 1, y: 2 },
            { id: 'p2', refdes: 'U10', pin_num: '1', net: 'AGND', x: 3, y: 4 },
          ],
        },
        {
          vias: [{ id: 'v1', net: 'GND', from_layer: 1, to_layer: 4 }],
        },
      ])
    }
    throw new Error(`unexpected fetch: ${url}`)
  })

  const store = drawingStore({ status: () => ({ url: BASE_URL }) })
  const { exec } = openDrawing(store, { file: 'board.PcbDoc', kind: 'pcb', session: 'pcb-1' })

  assert.equal((await store.tool.execute({ include: 'pins' }, exec)).status, 'unsupported')
  assert.equal((await store.tool.execute({ include: 'wires' }, exec)).status, 'unsupported')

  const comp = await store.tool.execute({ include: 'components', reference: 'U1' }, exec)
  assert.equal(comp.status, 'ok')
  assert.equal(comp.total, 1)
  assert.equal(comp.objects[0].refdes, 'U1')

  const pad = await store.tool.execute({ include: 'pads', net: 'GND' }, exec)
  assert.equal(pad.total, 1)
  assert.equal(pad.objects[0].id, 'p1')

  const nets = await store.tool.execute({ include: 'nets' }, exec)
  assert.deepEqual(nets.objects, [{ net: 'GND' }, { net: 'AGND' }])

  const withPage = await store.tool.execute({ include: 'components', page: 1 }, exec)
  assert.equal(withPage.total, 0)

  assert.ok(calls.every(c => c.url.pathname === '/api/pcb/scene'))
})

test('session isolation, switch invalidation, summary and prompt metadata hold', async t => {
  const store = drawingStore({ status: () => ({ url: BASE_URL }) })
  const a = openDrawing(store, { owner: 'conv-a', file: 'a.SchDoc', session: 'sess-a' })
  const bExec = { agent: { session: { id: 'conv-b' } } }

  assert.deepEqual(await store.tool.execute({ include: 'summary' }, bExec), { status: 'empty' })
  assert.equal(store.section.text({ scope: { session: { id: 'conv-b' } } }), '')
  const promptText = store.section.text({ scope: { session: { id: 'conv-a' } } })
  assert.match(promptText, /components \(excluding power\)/)
  assert.match(promptText, /pins, nets and wires/)
  assert.doesNotMatch(promptText, /a\.SchDoc/)

  const summary = await store.tool.execute({}, a.exec)
  assert.equal(summary.status, 'ok')
  assert.equal(summary.session, 'sess-a')
  assert.equal(summary.scenePath, '/api/sch/scene?session=sess-a')

  assert.equal(store.update({ key: a.key, seq: 1, drawing: null }), false)

  assert.equal(store.tool.parameters.additionalProperties, false)
  assert.deepEqual(
    store.tool.parameters.properties.include.enum,
    ['summary', 'components', 'pads', 'vias', 'traces', 'nets', 'sheets', 'symbols', 'pins', 'wires'],
  )
  assert.equal(store.tool.parameters.properties.page.minimum, 1)
  assert.ok(store.tool.parameters.properties.reference)
  assert.ok(store.tool.parameters.properties.net)

  // Switch during /api/sch/scene skips /api/sch/netlist and returns changed.
  let calls = withMockFetch(t, url => {
    if (url.pathname === '/api/sch/scene') {
      openDrawing(store, { owner: 'conv-a', file: 'c.SchDoc', session: 'sess-c' })
      return jsonResponse(makeScene())
    }
    throw new Error(`netlist must not be called after switch: ${url}`)
  })
  assert.deepEqual(await store.tool.execute({ include: 'pins' }, a.exec), { status: 'changed' })
  assert.equal(calls.length, 1)

  // Switch during /api/sch/netlist returns changed.
  const c = openDrawing(store, { owner: 'conv-a', file: 'c2.SchDoc', session: 'sess-c2' })
  calls = withMockFetch(t, url => {
    if (url.pathname === '/api/sch/scene') return jsonResponse(makeScene())
    if (url.pathname === '/api/sch/netlist') {
      store.update({ key: c.key, seq: 2, close: true })
      return jsonResponse(makeNetlist())
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
  assert.deepEqual(await store.tool.execute({ include: 'nets' }, c.exec), { status: 'changed' })
  assert.equal(calls.length, 2)

  // Expired (>90s) view returns empty.
  const d = openDrawing(store, { owner: 'conv-d', file: 'd.SchDoc', session: 'sess-d' })
  const originalNow = Date.now
  t.after(() => { Date.now = originalNow })
  Date.now = () => originalNow() + 91_000
  assert.deepEqual(await store.tool.execute({ include: 'components' }, d.exec), { status: 'empty' })
})
