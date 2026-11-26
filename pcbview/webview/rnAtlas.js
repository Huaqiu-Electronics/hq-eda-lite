/**
 * Glyph atlas for kind=3 labels (PCB_V5 ToolTipLabelAtlas: em-normalized UV quads).
 * 主线程用 HTMLCanvas；Loc Worker 无 document，改用 OffscreenCanvas。
 */
function createAtlasSurface(size) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas')
    c.width = size
    c.height = size
    return c
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(size, size)
  }
  throw new Error('glyph atlas: no canvas surface')
}

export function createGlyphAtlas() {
  const size = 1024
  const cell = 48
  const canvas = createAtlasSurface(size)
  const ctx = canvas.getContext('2d', { alpha: true })
  ctx.clearRect(0, 0, size, size)
  ctx.fillStyle = '#fff'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  const fontPx = 36
  ctx.font = `${fontPx}px Arial, "IBM Plex Sans", sans-serif`
  const fm = ctx.measureText('Mg')
  const ascent = fm.actualBoundingBoxAscent || fontPx * 0.8
  const descent = fm.actualBoundingBoxDescent || fontPx * 0.2
  const cellH = Math.max(ascent + descent, fontPx)
  const cols = Math.floor(size / cell)
  const map = new Map()
  let next = 0
  let dirty = true
  const thisDirty = () => { dirty = true }
  const spaceW = ctx.measureText(' ').width
  const spaceEm = spaceW / cellH

  function glyph(ch) {
    const c = String(ch)
    if (map.has(c)) return map.get(c)
    const i = next++
    const col = i % cols
    const row = Math.floor(i / cols)
    if ((row + 1) * cell > size) return map.get('?') || null
    const x = col * cell + 4
    const y = row * cell + 4 + ascent
    ctx.fillText(c, x, y)
    const w = Math.max(1, ctx.measureText(c).width)
    const u0 = x / size
    const v0 = (row * cell + 4) / size
    const u1 = (x + w) / size
    const v1 = (row * cell + 4 + cellH) / size
    const g = { u0, v0, u1, v1, advanceEm: w / cellH }
    map.set(c, g)
    thisDirty()
    return g
  }

  for (let code = 32; code < 127; code++) glyph(String.fromCharCode(code))

  return {
    canvas,
    spaceEm,
    glyph,
    get dirty() { return dirty },
    set dirty(v) { dirty = v },
  }
}
