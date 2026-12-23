/**
 * PCB_V5 SceneBatchDetail / GpuVertexPack / ToolTipLabelAtlas::stampCharQuad
 * Build-time layout: 10 floats/vert (writeVertex14). GPU packs kind+obj into uint.
 */

export const FLOATS_PER_VERT = 10
const TWO_PI = Math.PI * 2

export function packKindObject(kind, objIndex) {
  let kindBits = 0
  if (kind > 3.55 && kind < 3.65) kindBits = 36
  else if (kind > 3.45 && kind < 3.55) kindBits = 35
  else if (kind > 3.35 && kind < 3.45) kindBits = 34
  else if (kind > 2.5 && kind < 3.5) {
    const tip = Math.max(0, Math.min(3, Math.round((kind - 3.0) * 10)))
    kindBits = 30 + tip
  } else {
    kindBits = (Math.round(kind) & 0xff) >>> 0
  }
  if (objIndex < -0.5) return (kindBits | 0xffffff00) >>> 0
  return (kindBits | ((Math.round(objIndex) << 8) >>> 0)) >>> 0
}

export class VertBuf {
  constructor() {
    this.f = new Float32Array(2560)
    this.n = 0
  }
  ensure(extra) {
    const need = this.n + extra
    if (need <= this.f.length) return
    let cap = this.f.length
    while (cap < need) cap *= 2
    const next = new Float32Array(cap)
    next.set(this.f.subarray(0, this.n))
    this.f = next
  }
  writeVertex14(x, y, r, g, b, a, u, v, kind, obj) {
    this.ensure(10)
    const p = this.n
    const f = this.f
    f[p] = x
    f[p + 1] = y
    f[p + 2] = r
    f[p + 3] = g
    f[p + 4] = b
    f[p + 5] = a
    f[p + 6] = u
    f[p + 7] = v
    f[p + 8] = kind
    f[p + 9] = obj
    this.n = p + 10
  }
  /** 6 verts → packed ArrayBuffer (pos2 + aux4 + local2 + uint kindObj). */
  packGpu() {
    const verts = this.n / 10
    const dst = new ArrayBuffer(verts * 36)
    const dv = new DataView(dst)
    const f = this.f
    let o = 0
    for (let i = 0; i < this.n; i += 10) {
      dv.setFloat32(o, f[i], true)
      dv.setFloat32(o + 4, f[i + 1], true)
      dv.setFloat32(o + 8, f[i + 2], true)
      dv.setFloat32(o + 12, f[i + 3], true)
      dv.setFloat32(o + 16, f[i + 4], true)
      dv.setFloat32(o + 20, f[i + 5], true)
      dv.setFloat32(o + 24, f[i + 6], true)
      dv.setFloat32(o + 28, f[i + 7], true)
      dv.setUint32(o + 32, packKindObject(f[i + 8], f[i + 9]), true)
      o += 36
    }
    return { buffer: dst, count: verts }
  }
}

/** writeCircleVerts: AABB quad, aAux=(rx,ry,lodExempt,lineCap), local=±1, kind=1. */
export function writeCircleVerts(buf, inst) {
  const x0 = inst.cx - inst.rx
  const x1 = inst.cx + inst.rx
  const y0 = inst.cy - inst.ry
  const y1 = inst.cy + inst.ry
  const lodFlag = inst.lodExempt ? 1 : 0
  const capFlag = inst.lineCap ? 1 : 0
  const oi = inst.obj
  const rx = inst.rx
  const ry = inst.ry
  buf.writeVertex14(x0, y0, rx, ry, lodFlag, capFlag, -1, -1, 1, oi)
  buf.writeVertex14(x1, y0, rx, ry, lodFlag, capFlag, 1, -1, 1, oi)
  buf.writeVertex14(x1, y1, rx, ry, lodFlag, capFlag, 1, 1, 1, oi)
  buf.writeVertex14(x0, y0, rx, ry, lodFlag, capFlag, -1, -1, 1, oi)
  buf.writeVertex14(x1, y1, rx, ry, lodFlag, capFlag, 1, 1, 1, oi)
  buf.writeVertex14(x0, y1, rx, ry, lodFlag, capFlag, -1, 1, 1, oi)
}

/** writeArcVerts: kind=9, aAux=(radius, ±halfW, startAng, sweepAng). sweep>0 CCW. */
export function writeArcVerts(buf, inst) {
  const hw = Math.max(inst.halfW, 0.01)
  const R = inst.radius + hw
  const x0 = inst.cx - R
  const x1 = inst.cx + R
  const y0 = inst.cy - R
  const y1 = inst.cy + R
  const halfPacked = inst.lodExempt ? -hw : hw
  const oi = inst.obj
  const k = 9
  buf.writeVertex14(x0, y0, inst.radius, halfPacked, inst.startAng, inst.sweepAng, -1, -1, k, oi)
  buf.writeVertex14(x1, y0, inst.radius, halfPacked, inst.startAng, inst.sweepAng, 1, -1, k, oi)
  buf.writeVertex14(x1, y1, inst.radius, halfPacked, inst.startAng, inst.sweepAng, 1, 1, k, oi)
  buf.writeVertex14(x0, y0, inst.radius, halfPacked, inst.startAng, inst.sweepAng, -1, -1, k, oi)
  buf.writeVertex14(x1, y1, inst.radius, halfPacked, inst.startAng, inst.sweepAng, 1, 1, k, oi)
  buf.writeVertex14(x0, y1, inst.radius, halfPacked, inst.startAng, inst.sweepAng, -1, 1, k, oi)
}

/** writeLineVerts mm path (kind=5). */
export function writeLineVertsMm(buf, ax, ay, bx, by, width, obj, lodExempt = false) {
  const dx = bx - ax
  const dy = by - ay
  const len = Math.hypot(dx, dy)
  if (len < 1e-6) return
  const nx = -dy / len
  const ny = dx / len
  const half = Math.max(width * 0.5, 0.01)
  const lodFlag = lodExempt ? 1 : 0
  const k = 5
  buf.writeVertex14(ax + nx * half, ay + ny * half, half, 0, lodFlag, 0, 1, 0, k, obj)
  buf.writeVertex14(ax - nx * half, ay - ny * half, half, 0, lodFlag, 0, -1, 0, k, obj)
  buf.writeVertex14(bx + nx * half, by + ny * half, half, 0, lodFlag, 0, 1, 1, k, obj)
  buf.writeVertex14(ax - nx * half, ay - ny * half, half, 0, lodFlag, 0, -1, 0, k, obj)
  buf.writeVertex14(bx - nx * half, by - ny * half, half, 0, lodFlag, 0, -1, 1, k, obj)
  buf.writeVertex14(bx + nx * half, by + ny * half, half, 0, lodFlag, 0, 1, 1, k, obj)
}

export function writeTriangleVerts(buf, x0, y0, x1, y1, x2, y2, obj) {
  buf.writeVertex14(x0, y0, 0, 0, 0, 0, 1, 0, 0, obj)
  buf.writeVertex14(x1, y1, 0, 0, 0, 0, 0, 1, 0, obj)
  buf.writeVertex14(x2, y2, 0, 0, 0, 0, 0, 0, 0, obj)
}

/** Arc sweep from PCB_V5 ArcStrokeInstance: +CCW / −CW (atan2). */
export function arcSweep(x1, y1, x2, y2, cx, cy, clockwise) {
  const a0 = Math.atan2(y1 - cy, x1 - cx)
  const a1 = Math.atan2(y2 - cy, x2 - cx)
  let delta = a1 - a0
  if (clockwise && delta > 0) delta -= TWO_PI
  else if (!clockwise && delta < 0) delta += TWO_PI
  return { startAng: a0, sweepAng: delta }
}

/** ToolTipLabelAtlas::stampCharQuad — aPos=center, aAux=(cos,sin,lx,ly), aLocal=uv. */
export function stampCharQuad(buf, x0, x1, u0, v0, u1, v1, cx, cy, scale, cosA, sinA, tipKind, obj) {
  if (!(scale > 0)) return
  const topY = 0.5
  const botY = -0.5
  const verts = [
    [x0, topY, u0, v0],
    [x0, botY, u0, v1],
    [x1, topY, u1, v0],
    [x0, botY, u0, v1],
    [x1, botY, u1, v1],
    [x1, topY, u1, v0],
  ]
  for (const v of verts) {
    buf.writeVertex14(cx, cy, cosA, sinA, v[0] * scale, v[1] * scale, v[2], v[3], tipKind, obj)
  }
}

export function stampTipLine(buf, atlas, text, hAlign, mirrored, cx, cy, scale, angle, tipKind, obj, maxWidth) {
  if (!(scale > 0) || !text) return
  const line = String(text)
  let textWem = 0
  const glyphs = []
  for (const ch of line) {
    if (ch === ' ') {
      glyphs.push({ space: true, adv: atlas.spaceEm })
      textWem += atlas.spaceEm
      continue
    }
    const g = atlas.glyph(ch)
    if (!g) continue
    glyphs.push(g)
    textWem += g.advanceEm
  }
  if (!glyphs.length) return
  let pen = 0
  if (hAlign === 1) pen = 0
  else if (hAlign === 2) pen = -textWem
  else pen = -textWem * 0.5
  const fitX = maxWidth > 0 && textWem > 0 ? Math.min(1, maxWidth / (textWem * scale)) : 1
  const xSign = mirrored ? -fitX : fitX
  const cosA = Math.cos(angle)
  const sinA = Math.sin(angle)
  for (const g of glyphs) {
    if (g.space) {
      pen += g.adv
      continue
    }
    const x0 = xSign * pen
    const x1 = xSign * (pen + g.advanceEm)
    // The mirrored coordinates already flip the glyph. Flipping UVs again
    // would reverse glyph order but leave each character facing forward.
    const u0 = g.u0
    const u1 = g.u1
    stampCharQuad(buf, x0, x1, u0, g.v0, u1, g.v1, cx, cy, scale, cosA, sinA, tipKind, obj)
    pen += g.advanceEm
  }
}
