/**
 * RasterNext class style table (PCB_V5 ObjectStyleTable / SceneObjectStyleTable).
 * Layer visibility, color, fill mode, and z-order are class properties — not geometry.
 */
import { layerClass } from './rnStyle.js'
import { zLookup } from './layerZ.js'

/** @see ObjectDisplayStyle.h kObjectClassSlotLayer */
export const kObjectClassSlotLayer = 1

export const CLASS_ROWS = 4
/** row 0: color rgba; row 1: visible, useStyleColor, displayMode, fillPattern; row 2: hatch; row 3: zIndex */
export const CLASS_ROW_COLOR = 0
export const CLASS_ROW_FLAGS = 1
export const CLASS_ROW_HATCH = 2
export const CLASS_ROW_Z = 3

const DISPLAY_SOLID = 0
const DISPLAY_OUTLINE = 1
const DISPLAY_LINE = 2

const FILL_NONE = 0
const FILL_STRIPE = 1
const FILL_CROSS = 2

function parseRgb(hexColor, alpha = 1) {
  const h = String(hexColor || '#888888').replace('#', '')
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
  return [
    (parseInt(n.slice(0, 2), 16) || 0) / 255,
    (parseInt(n.slice(2, 4), 16) || 0) / 255,
    (parseInt(n.slice(4, 6), 16) || 0) / 255,
    alpha,
  ]
}

function fillToDisplay(fill) {
  switch (fill) {
    case 'outline': return { displayMode: DISPLAY_OUTLINE, fillPattern: FILL_NONE }
    case 'line': return { displayMode: DISPLAY_LINE, fillPattern: FILL_STRIPE }
    case 'hatch':
    case 'grid': return { displayMode: DISPLAY_SOLID, fillPattern: fill === 'grid' ? FILL_CROSS : FILL_STRIPE }
    default: return { displayMode: DISPLAY_SOLID, fillPattern: FILL_NONE }
  }
}

/**
 * @returns {{
 *   classIdForLayer: (layerId: number) => number,
 *   syncFromOpts: (opts: object, scene: object) => string,
 *   uploadClassTex: (gl: WebGL2RenderingContext, tex: WebGLTexture) => void,
 *   layerClassId: (layerId: number) => number,
 * }}
 */
export function createRnClassStyle() {
  /** @type {Map<string, number>} */
  const nameToId = new Map()
  /** @type {Map<number, number>} */
  const layerToClass = new Map()
  /** @type {Float32Array | null} */
  let cpuData = null
  let dataLen = 0
  let styleKey = ''

  function ensureClass(name) {
    let id = nameToId.get(name)
    if (id != null) return id
    id = nameToId.size + 1
    nameToId.set(name, id)
    return id
  }

  function classIdForLayer(layerId) {
    if (layerId == null) return 0
    let cid = layerToClass.get(layerId)
    if (cid != null) return cid
    cid = ensureClass(layerClass(layerId))
    layerToClass.set(layerId, cid)
    return cid
  }

  function syncFromOpts(opts, scene) {
    const layers = scene?.layers || []
    const mirrored = !!opts.viewMirror
    const zOf = zLookup(scene, mirrored)
    const zIds = new Set()
    for (const l of layers) zIds.add(l.id)
    for (const layerId of layerToClass.keys()) zIds.add(layerId)
    let zMin = Infinity
    let zMax = -Infinity
    for (const id of zIds) {
      const zv = zOf(id)
      if (zv < zMin) zMin = zv
      if (zv > zMax) zMax = zv
    }
    const zSpan = Math.max(zMax - zMin, 1)
    const zDepth = (id) => 1.0 - (zOf(id) - zMin) / zSpan

    const needed = (nameToId.size + 1) * CLASS_ROWS * 4
    if (!cpuData || cpuData.length < needed) {
      cpuData = new Float32Array(Math.max(needed, 256 * CLASS_ROWS * 4))
    }
    // Slot 0: default visible white (shader fallback).
    cpuData[0] = 1
    cpuData[1] = 1
    cpuData[2] = 1
    cpuData[3] = 1
    cpuData[4] = 1
    cpuData[5] = 1

    const layerById = new Map(layers.map((l) => [l.id, l]))
    const writeLayerClass = (layerId, cid) => {
      const l = layerById.get(layerId)
      const base = cid * CLASS_ROWS * 4
      const on = layerById.has(layerId) && opts.layerOn?.[layerId] !== false
      const col = opts.layerColor?.[layerId] || l?.color || '#c83434'
      const [r, g, b] = parseRgb(col)
      const fill = opts.layerFill?.[layerId] || 'solid'
      const st = opts.layerFillStyle?.[layerId] || { angle: 0, pitch: 5, width: 1 }
      const { displayMode, fillPattern } = fillToDisplay(fill)
      const z = zDepth(layerId)

      cpuData[base + 0] = r
      cpuData[base + 1] = g
      cpuData[base + 2] = b
      cpuData[base + 3] = 1
      cpuData[base + 4] = on ? 1 : 0
      cpuData[base + 5] = 1
      cpuData[base + 6] = displayMode
      cpuData[base + 7] = fillPattern
      // hatch width / pitch: screen pixels (same as canvas hatchPattern), not mm
      cpuData[base + 8] = Number(st.angle) || 0
      cpuData[base + 9] = Math.max(0.5, Number(st.width) || 1)
      cpuData[base + 10] = Math.max(1, Number(st.pitch) || 5)
      cpuData[base + 11] = 0
      cpuData[base + 12] = z
      cpuData[base + 13] = 0
      cpuData[base + 14] = 0
      cpuData[base + 15] = 0
    }

    for (const l of layers) {
      writeLayerClass(l.id, classIdForLayer(l.id))
    }
    for (const [layerId, cid] of layerToClass) {
      if (!layerById.has(layerId)) writeLayerClass(layerId, cid)
    }

    dataLen = (nameToId.size + 1) * CLASS_ROWS
    const key = [
      mirrored,
      layers.map((l) => [
        l.id,
        opts.layerOn?.[l.id],
        opts.layerColor?.[l.id],
        opts.layerFill?.[l.id],
        opts.layerFillStyle?.[l.id]?.angle,
        opts.layerFillStyle?.[l.id]?.pitch,
        opts.layerFillStyle?.[l.id]?.width,
      ].join(':')).join(';'),
    ].join('|')
    styleKey = key
    return key
  }

  function uploadClassTex(gl, tex) {
    if (!cpuData || dataLen < 1) return
    const h = dataLen
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const slice = cpuData.subarray(0, h * 4)
    while (gl.getError() !== gl.NO_ERROR) { /* drain */ }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, h, 0, gl.RGBA, gl.FLOAT, slice)
    if (gl.getError() !== gl.NO_ERROR) {
      const u8 = new Uint8Array(slice.length)
      for (let i = 0; i < slice.length; i++) u8[i] = Math.round(Math.min(1, Math.max(0, slice[i])) * 255)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, u8)
    }
  }

  /**
   * 选中抬 z 专用 class（对齐桌面 style_selector_style ≈ +1000）。
   * zDepth=0 最前；不改层色，仅供选中 obj 槽引用。
   */
  function ensureSelectBumpClass() {
    const name = '__select_bump__'
    const cid = ensureClass(name)
    if (!cpuData) {
      cpuData = new Float32Array(256 * CLASS_ROWS * 4)
    }
    const need = (cid + 1) * CLASS_ROWS * 4
    if (cpuData.length < need) {
      const n = new Float32Array(Math.max(need, cpuData.length * 2))
      n.set(cpuData)
      cpuData = n
    }
    const base = cid * CLASS_ROWS * 4
    // 白色占位色；实际染色走 obj rgba
    cpuData[base + 0] = 1
    cpuData[base + 1] = 1
    cpuData[base + 2] = 1
    cpuData[base + 3] = 1
    cpuData[base + 4] = 1 // visible
    cpuData[base + 5] = 0 // 不用 class 色
    cpuData[base + 12] = 0 // zDepth 最前
    dataLen = Math.max(dataLen, (nameToId.size + 1) * CLASS_ROWS)
    return cid
  }

  return {
    classIdForLayer,
    layerClassId: classIdForLayer,
    ensureSelectBumpClass,
    syncFromOpts,
    uploadClassTex,
    get styleKey() { return styleKey },
  }
}

/** Write layer class id into object style tex row 5 (slot 1 = .g). */
export function writeObjLayerClass(put, objIndex, layerClassId) {
  put(objIndex, 5, 0, layerClassId, 0, 0)
}
