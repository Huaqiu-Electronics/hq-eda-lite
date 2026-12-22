// Loaded by both online viewers. Offline files and standalone browser tabs do not publish.
(() => {
  if (window.parent === window || !document.referrer) return
  const origin = new URL(document.referrer).origin
  if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) return
  const point = p => ({ x: p.x, y: p.y })
  const short = v => String(v ?? '').slice(0, 256)
  const pad = p => ({ number: short(p.pin_num ?? p.pin_name), net: short(p.net), size: { x: p.w, y: p.h } })

  function pcbSnapshot({ scene, hits }) {
    if (!scene) return
    const { components = [], pads = [], vias = [], traces = [], layers = [] } = scene
    const layer = id => layers.find(l => l.id === id)?.name ?? String(id)
    const byRef = new Map(components.map(c => [c.refdes, c]))
    const byId = new Map(components.map(c => [String(c.id), c.refdes]))
    const owner = p => byId.get(String(p.root_id)) || p.refdes
    const selected = new Set(hits.map(h => h.key))
    const items = [], other = []
    let otherCount = 0
    const seen = new Set()
    for (const h of hits) {
      const id = h.key
      if (!id || seen.has(id)) continue
      seen.add(id)
      const i = Number(id.split(':')[1])
      const c = id.startsWith('comp:') && byRef.get(id.slice(5))
      const p = id.startsWith('pad:') && pads[i]
      const t = id.startsWith('trace:') && traces[i]
      const v = id.startsWith('via:') && vias[i]
      if (c) {
        items.push({ kind: 'pcb-footprint', id, reference: c.refdes, data: {
          library_link: c.package, layer: layer(c.layer_id), at: { position: point(c), rotation: c.angle },
          properties: { Reference: c.refdes, Footprint: c.package }, pads: [],
        } })
      } else if (p) {
        const reference = owner(p)
        const footprintId = 'comp:' + reference
        // A component pick also highlights its children. Publish one footprint, not N duplicate pads.
        if (!selected.has(footprintId)) items.push({ kind: 'pcb-pad', id, reference, footprintId, netName: p.net, data: pad(p) })
      } else if (t) {
        items.push({ kind: 'pcb-track', id, netName: t.net, data: { net: t.net, layer: layer(t.layer_id),
          start: { x: t.x1, y: t.y1 }, end: { x: t.x2, y: t.y2 }, width: t.width } })
      } else if (v) {
        items.push({ kind: 'pcb-via', id, netName: v.net, data: {
          net: v.net, at: { position: point(v) }, size: 2 * v.r, drill: v.drill,
          layers: [layer(v.from_layer), layer(v.to_layer)], type: v.blind_buried ? 'blind' : 'through-hole',
        } })
      } else {
        if (++otherCount > 40) continue
        other.push({ id, kind: h.kind, label: short(h.label), net: short(h.net), ...point(h) })
      }
    }
    const footprints = new Map(items.filter(it => it.kind === 'pcb-footprint').map(it => [it.reference, it.data]))
    if (footprints.size) for (const p of pads) footprints.get(owner(p))?.pads.push(pad(p))
    return { kind: 'pcb', items, other, otherCount, summary: {
      units: scene.unit || 'mm', bounds: scene.bounds, truncated: !!scene.truncated,
      components: components.length, pads: pads.length, vias: vias.length, traces: traces.length,
      copperAreas: scene.stats?.copperAreas, nets: scene.stats?.nets,
      copperLayers: layers.filter(l => l.group === 'conductor').map(l => l.name),
      references: components.slice(0, 80).map(c => short(c.refdes)),
    } }
  }

  function schSnapshot({ pages, index, ids, pinIndex }) {
    const page = pages[index]
    if (!page) return
    const items = [], other = []
    let otherCount = 0
    const selected = new Set(ids)
    for (const g of page.groups || []) {
      if (!selected.has(g.id)) continue
      const id = String(g.id)
      if (g.kind !== 'symbol') {
        if (++otherCount <= 40) other.push({ id, kind: g.kind, label: short(g.title), points: g.connPts?.slice(0, 2) })
        continue
      }
      const pins = (g.pins || []).filter((_, i) => pinIndex == null || pinIndex === i)
      items.push({ id, kind: 'schematic-symbol', reference: short(g.title), value: short(g.value), data: {
        libraryId: short(g.detail), value: short(g.value),
        footprint: short(g.props?.find(p => p.key === 'Footprint')?.value),
        pins: pins.map(p => ({ number: short(p.number), name: short(p.name), electricalType: short(p.type) })),
      } })
    }
    return { kind: 'schematic', sheetPath: page.occPath || page.title, items, other, otherCount, summary: {
      page: index + 1, pages: pages.length, title: short(page.title), primitives: page.prims.length,
      sheets: pages.slice(0, 80).map(p => short(p.occPath || p.title)),
      symbols: (page.groups || []).filter(g => g.kind === 'symbol').slice(0, 80).map(g => short(g.title)),
      selectedPin: pinIndex == null ? undefined : items[0]?.data.pins[0]?.number,
    } }
  }

  window.bindDrawingContext = (kind, read, restore, control) => {
    let port, applying = false
    function publish() {
      if (!port || applying) return
      const data = kind === 'pcb' ? pcbSnapshot(read()) : schSnapshot(read())
      if (data) port.postMessage(data)
    }
    window.addEventListener('message', e => {
      if (e.source !== window.parent || e.origin !== origin || e.data !== 'hqpcb:drawing-v1' || !e.ports[0]) return
      port?.close()
      port = e.ports[0]
      port.onmessage = ({ data }) => {
        if (kind === 'schematic' && data?.command && control) {
          const { command } = data
          if (command.expires <= Date.now()) return
          let result
          try { result = control(command) } catch { result = { status: 'unavailable' } }
          publish()
          port.postMessage({ reply: { id: command.id, ...result } })
          return
        }
        if (!Array.isArray(data) || !data.every(id => typeof id === 'string')) return
        applying = true
        try { restore(new Set(data)) } finally { applying = false }
        publish()
      }
      publish()
    })
    return publish
  }
})()
