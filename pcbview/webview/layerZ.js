/**
 * LayerViewZIndexTable — PCB_V5 buildNormal / buildMirror.
 * Larger z paints later (on top). WebGL depth uses 1-zNorm (see rnClassStyle).
 */

function assignTable(nConductor, nUser, mirrored) {
  const nCu = Math.max(2, Math.min(64, nConductor | 0))
  const nUs = Math.max(1, nUser | 0)
  const z = new Map()
  let idx = 10
  const assign = (id) => {
    z.set(id, idx)
    idx--
  }

  if (!mirrored) {
    assign(6000) // DimensionTop
    assign(3003) // PinHole
    assign(3001) // ThroughViaHole
    assign(3004) // MechanicalHole
    assign(3006) // BackdrillHole
    assign(3002) // BlindBuriedViaHole
    assign(1004) // SilkscreenTop — near face
    idx-- // CurrentLayer lift slot
    assign(4003) // RuleArea
    idx = -1
    for (let i = 0; i < nCu; i++) assign(i)
    const missCondZ = idx
    assign(1005) // SilkscreenBottom — under conductor
    assign(3007) // PanelOutline
    assign(3008) // ZoneOutline
    assign(1006) // CoverlayTop
    assign(1007) // CoverlayBottom
    assign(1008) // StiffenerTop
    assign(1009) // StiffenerBottom
    assign(1003) // PasteBottom
    assign(1002) // PasteTop
    assign(1001) // SolderBottom
    assign(1000) // SolderTop
    assign(2000) // ComponentAreaTop
    assign(2001) // ComponentAreaBottom
    assign(2003) // AssemblyBottom
    assign(2002) // AssemblyTop
    assign(6006) // PlotOutline
    assign(6002) // ProbTop
    assign(6003) // ProbBottom
    assign(6004) // NCDrillFigure
    assign(6005) // NCDrillLegend
    assign(6008) // RoutePath
    assign(6007) // CrossSectionChart
    assign(3009) // BendArea
    assign(3010) // BendLine
    assign(3011) // FpcArea
    assign(3012) // Cavity
    for (let i = 0; i < nUs; i++) assign(7000 + i)
    assign(5000) // Keepout1
    assign(4004) // PolarGrid
    assign(4000) // RouteKeepin
    assign(4001) // FootprintKeepin
    assign(3000) // BoardOutline
    return { z, missCondZ }
  }

  // buildMirror — bottom face toward viewer (PCB_V5 LayerViewZIndexTable::buildMirror)
  assign(6000)
  assign(3003)
  assign(3001)
  assign(3004)
  assign(3006)
  assign(3002)
  assign(1005) // SilkscreenBottom — near face on top
  idx--
  assign(4003)
  idx = -1
  for (let i = nCu; i >= 1; i--) assign(i - 1)
  const missCondZ = idx
  assign(1004) // SilkscreenTop — under conductor
  assign(3007)
  assign(3008)
  assign(1007) // CoverlayBottom
  assign(1006) // CoverlayTop
  assign(1009) // StiffenerBottom
  assign(1008) // StiffenerTop
  assign(1003)
  assign(1002)
  assign(1001)
  assign(1000)
  assign(2001) // ComponentAreaBottom
  assign(2000) // ComponentAreaTop
  assign(2003)
  assign(2002)
  assign(6006)
  assign(6003) // ProbBottom
  assign(6002) // ProbTop
  assign(6004)
  assign(6005)
  assign(6008)
  assign(6007)
  assign(3009)
  assign(3010)
  assign(3011)
  assign(3012)
  for (let i = nUs; i >= 1; i--) assign(7000 + i - 1)
  assign(5000)
  assign(4004)
  assign(4000)
  assign(4001)
  assign(3000)
  return { z, missCondZ }
}

export function conductorUserCounts(layers) {
  let nCu = 2
  let nUser = 1
  for (const l of layers || []) {
    const id = Number(l.id)
    if (id >= 0 && id < 1000 && id + 1 > nCu) nCu = id + 1
    if (id >= 7000 && id < 8000 && id - 7000 + 1 > nUser) nUser = id - 7000 + 1
  }
  if (nCu > 64) nCu = 64
  return { nCu, nUser }
}

/** @returns {Set<number>} */
export function knownLayerIds(scene) {
  if (!scene) return new Set()
  // Cache on scene — pickAtPoint calls layerInSchema per object (100k+ on large boards).
  const layers = scene.layers || []
  if (scene.__knownLayerIds && scene.__knownLayerIdsRef === layers) {
    return scene.__knownLayerIds
  }
  const set = new Set(layers.map((l) => l.id))
  scene.__knownLayerIds = set
  scene.__knownLayerIdsRef = layers
  return set
}

/** 仅绘制层架构（scene.layers）中存在的层。 */
export function layerInSchema(scene, layerId) {
  if (layerId == null) return false
  return knownLayerIds(scene).has(layerId)
}

/** @returns {(id: number) => number} */
export function zLookup(scene, mirrored = false) {
  const { nCu, nUser } = conductorUserCounts(scene?.layers)
  const { z: table, missCondZ } = assignTable(nCu, nUser, !!mirrored)
  return (id) => {
    if (table.has(id)) return table.get(id)
    if (id != null && id >= 0 && id < 1000) return missCondZ
    return 0
  }
}
