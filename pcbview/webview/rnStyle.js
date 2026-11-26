/**
 * RasterNext class-style selectable slots (PCB_V5 RnViewStyle::applySelectScope).
 * Pick ANDs type_* + layer_* selectable; parent/root (ptype_/rtype_) are markers only.
 */

/** LayerSpace::MAXIMUM_SUB_LAYERS */
export const MAX_SUB_LAYERS = 1000

/** LayerSpace::ViewType (subset used by SelectScope). */
export const ViewType = {
  Track: 0,
  Pin: 1,
  Via: 2,
  Area: 3,
  MechanicalPadstack: 4,
  TestPoint: 5,
  Text: 6,
  Line: 7,
  RefDes: 8,
  Dimension: 9,
  HoleSymbol: 10,
  HoleCharacter: 11,
  Rats: 1 * MAX_SUB_LAYERS,
  ThroughHole: 2 * MAX_SUB_LAYERS + 8,
  BBHole: 2 * MAX_SUB_LAYERS + 9,
}

export function typeClass(viewType) {
  return `type_${viewType}`
}
export function parentTypeClass(viewType) {
  return `ptype_${viewType}`
}
export function rootTypeClass(viewType) {
  return `rtype_${viewType}`
}
export function layerClass(layerId) {
  return `layer_${layerId}`
}

/**
 * @returns {{ setClassSelectable: Function, isClassSelectable: Function,
 *   applySelectScope: Function, applyLayerSelectable: Function,
 *   isLayerSelectable: Function, pickFlags: Function, dump: Function }}
 */
export function createRnStyle() {
  /** @type {Map<string, { selectable?: boolean }>} */
  const classes = new Map()

  function ensure(name) {
    let c = classes.get(name)
    if (!c) {
      c = {}
      classes.set(name, c)
    }
    return c
  }

  function setClassSelectable(name, selectable) {
    ensure(name).selectable = !!selectable
    return name
  }

  function isClassSelectable(name) {
    const c = classes.get(name)
    if (!c || c.selectable === undefined) return true
    return !!c.selectable
  }

  function isLayerSelectable(layerId) {
    if (layerId == null) return true
    return isClassSelectable(layerClass(layerId))
  }

  function applyLayerSelectable(layerId, selectable) {
    if (layerId == null) return
    setClassSelectable(layerClass(layerId), selectable)
  }

  /**
   * Mirror RnViewStyle::applySelectScope — Property SelectScope → type_* selectable.
   * @param {object} scope  cloud `sel` ({ track, trackSeg, via, … })
   */
  function applySelectScope(scope) {
    const s = scope || {}
    const setType = (vt, on) => setClassSelectable(typeClass(vt), on)
    const setParent = (vt, on) => setClassSelectable(parentTypeClass(vt), on)
    const setRoot = (vt, on) => setClassSelectable(rootTypeClass(vt), on)

    const pickPin = !!(s.pin || s.pad || s.component || s.symbol)
    const pickTrack = !!(s.track || s.trackSeg)

    setType(ViewType.Track, pickTrack)
    setParent(ViewType.Track, pickTrack)
    setType(ViewType.Pin, pickPin)
    setParent(ViewType.Pin, pickPin)
    setType(ViewType.Via, !!s.via)
    setParent(ViewType.Via, !!s.via)
    setType(ViewType.Area, !!s.area)
    setType(ViewType.MechanicalPadstack, !!s.mechanical)
    setType(ViewType.TestPoint, !!s.testpoint)
    setType(ViewType.Text, !!s.text)
    setType(ViewType.Line, !!s.line)
    setType(ViewType.RefDes, !!(s.component || s.symbol))
    setRoot(ViewType.RefDes, !!(s.component || s.symbol))
    setType(ViewType.Dimension, !!s.dimension)
    setType(ViewType.HoleSymbol, !!s.holeSym)
    setType(ViewType.HoleCharacter, !!s.holeChar)
    setType(ViewType.Rats, !!s.rats)
    setType(ViewType.ThroughHole, !!s.drill)
    setType(ViewType.BBHole, !!s.slot)
  }

  /** Resolved pick booleans after style slots (for select.js). */
  function pickFlags() {
    return {
      track: isClassSelectable(typeClass(ViewType.Track)),
      pin: isClassSelectable(typeClass(ViewType.Pin)),
      via: isClassSelectable(typeClass(ViewType.Via)),
      area: isClassSelectable(typeClass(ViewType.Area)),
      mechanical: isClassSelectable(typeClass(ViewType.MechanicalPadstack)),
      testpoint: isClassSelectable(typeClass(ViewType.TestPoint)),
      text: isClassSelectable(typeClass(ViewType.Text)),
      line: isClassSelectable(typeClass(ViewType.Line)),
      component: isClassSelectable(typeClass(ViewType.RefDes)),
      dimension: isClassSelectable(typeClass(ViewType.Dimension)),
      holeSym: isClassSelectable(typeClass(ViewType.HoleSymbol)),
      holeChar: isClassSelectable(typeClass(ViewType.HoleCharacter)),
      rats: isClassSelectable(typeClass(ViewType.Rats)),
      drill: isClassSelectable(typeClass(ViewType.ThroughHole)),
      slot: isClassSelectable(typeClass(ViewType.BBHole)),
      // Scope granularity (not style slots): keep from last apply via closure — caller still uses sel for expand.
    }
  }

  function dump() {
    const out = {}
    for (const [k, v] of classes) out[k] = { ...v }
    return out
  }

  return {
    setClassSelectable,
    isClassSelectable,
    isLayerSelectable,
    applyLayerSelectable,
    applySelectScope,
    pickFlags,
    dump,
  }
}
