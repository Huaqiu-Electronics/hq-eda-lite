/**
 * Board3D 前端视口 — 对齐 PCB_V5 Board3DGlWidget 的只读预览子集。
 * 挤出网格来自后端 ExtrudeScene；STEP 经 occt-import-js 客户端三角化。
 */
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { collectPadsByPick, loadStepInstances } from './board3dStep.js'
import { drawLabelVector } from './textAlign.js'

/**
 * @typedef {object} Board3DHost
 * @property {HTMLElement} el
 * @property {(msg: string) => void} [log]
 * @property {(msg: string) => void} [onProgress]
 */

/**
 * @param {Board3DHost} host
 */
export function createBoard3DView(host) {
  const el = host.el
  const log = host.log || (() => {})
  const onProgress = host.onProgress || (() => {})

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.setClearColor(0x1f2226, 1)
  el.appendChild(renderer.domElement)

  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1e5)
  camera.up.set(0, 0, 1)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.08

  const lights = new THREE.Group()
  lights.name = '__lights'
  // Ambient 不宜过高：会冲掉 MeshStandard 金属高光。
  // 顶/底各一盏定向光——底铜法线朝 −Z，仅顶光时翻到底面焊盘/走线发闷无金属光泽。
  lights.add(new THREE.AmbientLight(0xffffff, 0.42))
  const hemi = new THREE.HemisphereLight(0xffffff, 0x5a6058, 0.4)
  lights.add(hemi)
  const dirTop = new THREE.DirectionalLight(0xffffff, 0.82)
  dirTop.position.set(1.2, 1.0, 2.4)
  lights.add(dirTop)
  const dirBot = new THREE.DirectionalLight(0xffe8d0, 0.7)
  dirBot.position.set(-1.0, -0.9, -2.2)
  lights.add(dirBot)
  // 侧向弱补光：斜视板边时铜箔仍有掠射高光
  const dirSide = new THREE.DirectionalLight(0xffffff, 0.28)
  dirSide.position.set(-2.0, 1.5, 0.35)
  lights.add(dirSide)
  scene.add(lights)

  /** @type {THREE.Group|null} */
  let root = null
  const layerVis = new Map()
  const kindVis = new Map([
    ['board', true],
    ['pour', true],
    ['trace', true],
    ['pad', true],
    ['via', true],
    ['silk', true],
    ['drill', true],
    ['body', false], // 默认隐藏占位体；web 后端也不再输出 body
    ['step', true],
  ])
  /** @type {Set<string>} */
  let selected = new Set()
  let animId = 0
  let disposed = false
  /** @type {AbortController|null} */
  let stepAbort = null
  /** @type {object|null} */
  let lastScene = null
  /** board 网格已上屏；STEP 可在后台继续 */
  let boardReady = false
  let stepsDone = false
  let firstStepError = ''

  function resize() {
    // 必须用宿主可视尺寸；setSize(..., false) 只改缓冲，不改 CSS，
    // 否则 canvas 固有宽高撑破视口出现滚动条。
    const w = Math.max(1, el.clientWidth || 1)
    const h = Math.max(1, el.clientHeight || 1)
    renderer.setSize(w, h, false)
    const canvas = renderer.domElement
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    canvas.style.display = 'block'
    canvas.style.maxWidth = '100%'
    canvas.style.maxHeight = '100%'
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }

  /** 最近一次 fit 的板心/半径，供顶/底面朝上切相机用 */
  let fitCenter = new THREE.Vector3()
  let fitRadius = 10
  /** true = 底面朝向相机（对齐 V5 viewBotFace / 翻转显示） */
  let botFaceUp = false

  function fit(center, radius) {
    const c = new THREE.Vector3(center[0], center[1], center[2] || 0)
    const r = Math.max(radius || 1, 1)
    fitCenter.copy(c)
    fitRadius = r
    camera.near = Math.max(r / 200, 0.01)
    camera.far = Math.max(r * 200, 100)
    // 保持当前顶/底朝向；首次进 3D 默认顶面朝上斜视
    applyFaceCamera(botFaceUp, /* obliqueTop */ !botFaceUp)
  }

  /**
   * 顶/底面朝上相机（对齐 V5 Board3DGlWidget::viewTopFace / viewBotFace）。
   * pitch=+90 顶面朝相机；pitch=-90 底面朝相机。极点处改 camera.up，避免与视线平行。
   * @param {boolean} bot 底面朝上
   * @param {boolean} [obliqueTop] 顶面时用斜视（默认 fit），否则正俯视
   */
  function applyFaceCamera(bot, obliqueTop = false) {
    const c = fitCenter
    const r = fitRadius
    const dist = Math.max(r * 2.4, 10)
    camera.near = Math.max(r / 200, 0.01)
    camera.far = Math.max(r * 200, 100)
    if (bot) {
      // yaw=0, pitch=-90：眼在板下，底铜朝向相机 =「底面朝上」
      camera.up.set(0, 1, 0)
      camera.position.set(c.x, c.y, c.z - dist)
    } else if (obliqueTop) {
      // 默认斜视顶面（Z-up Orbit）
      camera.up.set(0, 0, 1)
      camera.position.set(c.x + dist * 0.75, c.y - dist * 0.85, c.z + dist * 0.65)
    } else {
      // yaw=0, pitch=+90：正俯视顶面
      camera.up.set(0, 1, 0)
      camera.position.set(c.x, c.y, c.z + dist)
    }
    camera.lookAt(c)
    camera.updateProjectionMatrix()
    controls.target.copy(c)
    controls.update()
  }

  /**
   * 「翻转显示」联动：底面朝上 / 顶面朝上。
   * @param {boolean} on true → 底面朝上（viewBotFace）
   */
  function setBotFaceUp(on) {
    botFaceUp = !!on
    if (!boardReady && !root) return
    applyFaceCamera(botFaceUp, false)
  }

  function disposeObject(obj) {
    obj.traverse((o) => {
      if (o.geometry) o.geometry.dispose()
      if (o.material) {
        const mats = Array.isArray(o.material) ? o.material : [o.material]
        for (const m of mats) {
          // CanvasTexture 丝印字需一并释放，避免切板泄漏
          if (m.map) m.map.dispose()
          m.dispose()
        }
      }
    })
  }

  /**
   * 丝印文字贴图平面 — 对齐 V5 Board3DSilkText 可读性（浏览器无 QFont 轮廓，改 CanvasTexture）。
   * @param {object[]} labels from2d silk_labels
   */
  function addSilkLabelMeshes(labels) {
    if (!root || !Array.isArray(labels) || !labels.length) return 0
    let n = 0
    // 复用离屏 canvas 量宽；每字独立贴图避免 atlas 字距问题
    const measure = document.createElement('canvas').getContext('2d')
    for (const lab of labels) {
      const text = String(lab.text || '')
      if (!text) continue
      const canvas = document.createElement('canvas')
      let hMm = Math.max(0.2, Number(lab.size) || 1.2)
      let wMm
      const b = lab.vector?.bounds
      if (b) {
        // 含旋转、镜像的板坐标直接贴到 XY 平面，留两像素抗锯齿边缘。
        const ppm = Math.min(80 / hMm, 2044 / Math.max(b[2] - b[0], b[3] - b[1]))
        canvas.width = Math.ceil((b[2] - b[0]) * ppm) + 4
        canvas.height = Math.ceil((b[3] - b[1]) * ppm) + 4
        wMm = canvas.width / ppm
        hMm = canvas.height / ppm
        drawLabelVector(canvas.getContext('2d'), lab.vector,
          (b[0] + b[2] - wMm) / 2, (b[1] + b[3] + hMm) / 2, ppm, '#f2f2f2')
      } else {
        const pxH = Math.min(128, Math.max(32, Math.round(hMm * 48)))
        measure.font = `600 ${pxH}px "Segoe UI", "PingFang SC", "Microsoft YaHei", Arial, sans-serif`
        canvas.width = Math.max(8, Math.ceil(measure.measureText(text).width) + 8)
        canvas.height = pxH + 8
        const ctx = canvas.getContext('2d')
        ctx.font = measure.font
        ctx.fillStyle = '#f2f2f2'
        ctx.textBaseline = 'middle'
        ctx.fillText(text, 4, canvas.height * 0.5)
        wMm = hMm * (canvas.width / canvas.height)
      }
      const tex = new THREE.CanvasTexture(canvas)
      tex.colorSpace = THREE.SRGBColorSpace
      tex.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy?.() || 1)
      tex.needsUpdate = true
      const geo = new THREE.PlaneGeometry(wMm, hMm)
      const mat = new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        alphaTest: 0.15,
        side: THREE.DoubleSide,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      })
      const mesh = new THREE.Mesh(geo, mat)
      if (b) {
        mesh.position.set((b[0] + b[2]) / 2, (b[1] + b[3]) / 2, lab.z || 0)
      } else {
        // 旧版场景只携带锚点，需要在贴图平面上补齐对齐与旋转。
        const a = String(lab.align || 'left').toLowerCase()
        let ox = 0
        if (a === 'left' || a === '') ox = wMm * 0.5
        else if (a === 'right') ox = -wMm * 0.5
        if (lab.mirrored) ox = -ox
        // tipBaselineCy 已把 y 调到字心；平面中心即字心
        const rad = ((lab.rot || 0) * Math.PI) / 180
        mesh.position.set(
          (lab.x || 0) + ox * Math.cos(rad),
          (lab.y || 0) + ox * Math.sin(rad),
          lab.z || 0,
        )
        mesh.rotation.z = rad
        if (lab.mirrored) mesh.scale.x = -1
        // 底丝印朝 -Z，翻板后可见
        if (lab.bot) mesh.rotation.x = Math.PI
      }
      mesh.renderOrder = 3
      mesh.userData.part = {
        kind: 'silk',
        name: lab.designator ? 'silk_text_refdes' : 'silk_text',
        layer_id: lab.layer_id,
      }
      root.add(mesh)
      n++
    }
    return n
  }

  function clearRoot() {
    if (stepAbort) {
      stepAbort.abort()
      stepAbort = null
    }
    if (!root) return
    scene.remove(root)
    disposeObject(root)
    root = null
  }

  /** 解码 part.vb（base64 LE float32）或兼容 part.verts（数组 / Float32Array，From2D）。 */
  function vertsOf(part) {
    if (part.vb) {
      const bin = atob(part.vb)
      const u8 = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
      return new Float32Array(u8.buffer)
    }
    if (part.verts && part.verts.length) {
      return part.verts instanceof Float32Array ? part.verts : part.verts
    }
    return null
  }

  function geomFromVerts(verts) {
    const n = Math.floor(verts.length / 6)
    const pos = new Float32Array(n * 3)
    const nor = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) {
      const o = i * 6
      pos[i * 3] = verts[o]
      pos[i * 3 + 1] = verts[o + 1]
      pos[i * 3 + 2] = verts[o + 2]
      nor[i * 3] = verts[o + 3]
      nor[i * 3 + 1] = verts[o + 4]
      nor[i * 3 + 2] = verts[o + 5]
    }
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3))
    return g
  }

  function applyVisibility() {
    if (!root) return
    root.traverse((obj) => {
      if (!obj.userData?.part) return
      // 只在带 part 的根/网格上切显隐，避免双重隐藏子节点
      if (!obj.isMesh && obj.type !== 'Group') return
      if (obj.type === 'Group' && !obj.userData.part) return
      const p = obj.userData.part
      const kv = kindVis.get(p.kind)
      // STEP / 板框不受 2D 层显隐影响（Assembly 预设会关导体层，否则 3D 空板）
      // silk 也忽略 2D 层开关（由 kind 滤镜控制），避免切 Assembly 后 3D 无丝印
      const ignoreLayer = p.kind === 'step' || p.kind === 'board' || p.kind === 'drill' || p.kind === 'silk'
      const lv = !ignoreLayer && p.layer_id != null && layerVis.has(p.layer_id)
        ? layerVis.get(p.layer_id)
        : true
      const on = kv !== false && lv !== false
      if (obj.isMesh) {
        obj.visible = on
        const sel = p.pick_id && selected.has(String(p.pick_id))
        if (obj.material && obj.material.emissive) {
          obj.material.emissive.setHex(sel ? 0x3d8bfd : 0x000000)
          obj.material.emissiveIntensity = sel ? 0.35 : 0
        }
      } else if (obj.userData.part?.kind === 'step') {
        obj.visible = on
      }
    })
  }

  /**
   * @param {object} sceneJson
   * @param {object} [stepOpts]
   * @param {(comDefId: number) => string} [stepOpts.urlOf]
   * @param {() => string|Promise<string>} [stepOpts.getToken]
   * @param {boolean} [stepOpts.loadSteps]
   */
  /**
   * 先上板图（立即返回），STEP 后台渐进贴装，避免整板卡死在「方块/转圈」。
   */
  async function setScene(sceneJson, stepOpts = {}) {
    clearRoot()
    boardReady = false
    stepsDone = false
    firstStepError = ''
    lastScene = sceneJson
    if (!sceneJson || !Array.isArray(sceneJson.parts)) {
      log('Board3D: empty scene')
      return
    }
    layerVis.clear()
    for (const l of sceneJson.layers || []) {
      layerVis.set(l.id, l.visible !== false)
    }
    root = new THREE.Group()
    root.name = 'board3d'
    let meshN = 0
    // 离线 / WebView 无 STEP 时显示 body 占位；有 STEP/烘焙时跳过占位以免叠方块。
    const nStepBlob = (sceneJson.steps || []).filter((s) => s.has_step).length
    const hasBakedMesh =
      Object.keys(globalThis.__PCBVIEW__?.meshByDefGzip || {}).length > 0
    const showBodyPlaceholders =
      stepOpts.loadSteps === false ||
      nStepBlob === 0 ||
      (!stepOpts.urlOf && !hasBakedMesh)
    // WebView 默认 kindVis.body=false（留给 STEP）；无 STEP 时必须打开否则器件「消失」。
    if (showBodyPlaceholders) {
      kindVis.set('body', true)
    } else {
      kindVis.set('body', false)
    }
    for (const part of sceneJson.parts) {
      if (part.kind === 'body' && !showBodyPlaceholders) continue
      const verts = vertsOf(part)
      if (!verts || verts.length < 18) continue
      const geom = geomFromVerts(verts)
      const kind = part.kind || ''
      const isBoard = kind === 'board'
      const isBody = kind === 'body'
      const isCu = kind === 'trace' || kind === 'pour' || kind === 'pad' || kind === 'via'
      // 走线/铜皮提亮：原深蓝与阻焊基板几乎同色，俯视「看不见走线」
      let col = part.color || [0.5, 0.5, 0.5]
      if (kind === 'trace') col = [0.95, 0.72, 0.18]
      else if (kind === 'pour') col = [0.85, 0.58, 0.16]
      else if (kind === 'board') col = [0.12, 0.38, 0.22] // FR4 绿，衬托铜
      else if (isBody) col = part.color || [0.28, 0.3, 0.36]
      // 铜箔提高 metalness、压低 roughness，顶/底光下都能看出金属光泽
      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(col[0], col[1], col[2]),
        metalness: kind === 'pad' || kind === 'via' ? 0.78 : isCu ? 0.62 : isBody ? 0.35 : 0.1,
        roughness: isBoard ? 0.9 : isCu ? 0.26 : isBody ? 0.55 : 0.5,
        emissive: isCu && kind === 'trace' ? new THREE.Color(0.1, 0.06, 0.015) : new THREE.Color(0, 0, 0),
        side: THREE.DoubleSide,
        transparent: isBoard,
        opacity: isBoard ? 0.55 : 1,
        depthWrite: !isBoard,
        polygonOffset: isCu,
        polygonOffsetFactor: isCu ? -1 : 0,
        polygonOffsetUnits: isCu ? -1 : 0,
      })
      const mesh = new THREE.Mesh(geom, mat)
      mesh.userData.part = part
      mesh.renderOrder = isBoard ? 0 : isCu ? 2 : 1
      root.add(mesh)
      meshN++
    }
    const silkTextN = addSilkLabelMeshes(sceneJson.silk_labels || [])
    scene.add(root)
    applyVisibility()
    const center = sceneJson.center || [0, 0, 0]
    const radius = sceneJson.radius || 10
    fit(center, radius)
    boardReady = true
    const nStep = (sceneJson.steps || []).filter((s) => s.has_step).length
    log(`Board3D: ${meshN} meshes · silkText=${silkTextN} · ${sceneJson.stats?.tris || '?'} tris · steps=${nStep} · ${((sceneJson.load_ms || 0) / 1000).toFixed(2)}s`)

    // 胖包需 urlOf 拉 STEP；瘦包 meshByDefGzip 无 urlOf 也能装载
    const canLoadSteps =
      stepOpts.loadSteps !== false &&
      nStep > 0 &&
      (typeof stepOpts.urlOf === 'function' ||
        Object.keys(globalThis.__PCBVIEW__?.meshByDefGzip || {}).length > 0)
    if (canLoadSteps) {
      // 不 await：板图可先操作，STEP 陆续出现
      void loadSteps(sceneJson, stepOpts)
    } else {
      stepsDone = true
      if (!nStep) onProgress('无 STEP 模型')
    }
  }

  async function loadSteps(sceneJson, stepOpts) {
    if (!root || disposed) return
    if (stepAbort) stepAbort.abort()
    stepAbort = new AbortController()
    const signal = stepAbort.signal
    firstStepError = ''
    onProgress('STEP 准备…')
    try {
      const padsByPick = collectPadsByPick(sceneJson)
      const result = await loadStepInstances({
        steps: sceneJson.steps,
        boardThick: sceneJson.thickness || 1.6,
        urlOf: stepOpts.urlOf,
        getToken: stepOpts.getToken,
        padsByPick,
        onProgress,
        signal,
        firstWaveDefs: stepOpts.firstWaveDefs ?? 12,
        maxDefs: stepOpts.maxDefs ?? 48,
        concurrencyDownload: stepOpts.concurrencyDownload ?? 4,
        onInstance: (obj) => {
          if (signal.aborted || !root) return
          root.add(obj)
          applyVisibility()
        },
        onError: (defId, err) => {
          if (!firstStepError) {
            firstStepError = `${defId}: ${err?.message || err}`
            log(`Board3D STEP 首错: ${firstStepError}`)
          }
        },
      })
      if (signal.aborted) return
      stepsDone = true
      log(`Board3D STEP: placed=${result?.placed || 0} failDefs=${result?.failDefs || 0}`)
      if (!(result?.placed) && firstStepError) {
        onProgress(`STEP 失败：${firstStepError}`)
      }
    } catch (e) {
      if (!signal.aborted) {
        log(`Board3D STEP error: ${e?.message || e}`)
        onProgress(`STEP 错误：${e?.message || e}`)
        stepsDone = true
      }
    }
  }

  function setLayerVisible(id, on) {
    layerVis.set(id, !!on)
    applyVisibility()
  }

  function setKindVisible(kind, on) {
    kindVis.set(kind, !!on)
    applyVisibility()
  }

  function getKindVisible() {
    return Object.fromEntries(kindVis)
  }

  function setSelection(ids) {
    selected = new Set((ids || []).map((x) => String(x)).filter((x) => x && x !== '0'))
    applyVisibility()
  }

  const raycaster = new THREE.Raycaster()
  const pointer = new THREE.Vector2()

  function pick(ev) {
    if (!root) return null
    const rect = renderer.domElement.getBoundingClientRect()
    pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1
    pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1
    raycaster.setFromCamera(pointer, camera)
    const hits = raycaster.intersectObjects(root.children, true)
    for (const h of hits) {
      let o = h.object
      while (o) {
        const p = o.userData?.part
        if (p && (p.selectable || p.pick_id)) return p
        o = o.parent
      }
    }
    return null
  }

  /** 离开 3D 时停 RAF，释放 GPU 给 2D WorkerSnap，避免切回后 Present 迟迟不烤。 */
  let active = true

  function loop() {
    if (disposed || !active) return
    animId = requestAnimationFrame(loop)
    controls.update()
    renderer.render(scene, camera)
  }

  /**
   * 进出 3D 视口：停/启渲染循环。
   * 切回 2D 必须 setActive(false)，否则 Three.js 持续占显存，2D 离屏 bake 会卡住到缩放才动。
   */
  function setActive(on) {
    active = !!on
    if (disposed) return
    if (active) {
      cancelAnimationFrame(animId)
      loop()
      resize()
    } else {
      cancelAnimationFrame(animId)
      animId = 0
    }
  }

  const ro = new ResizeObserver(() => {
    if (!active) return
    resize()
    // 窗口变化后按上次 fit 框重对相机
    applyFaceCamera(botFaceUp, !botFaceUp)
  })
  ro.observe(el)
  resize()
  loop()

  function dispose() {
    disposed = true
    active = false
    cancelAnimationFrame(animId)
    if (stepAbort) stepAbort.abort()
    ro.disconnect()
    clearRoot()
    controls.dispose()
    renderer.dispose()
    if (renderer.domElement.parentNode === el) el.removeChild(renderer.domElement)
  }

  function focusObject(obj) {
    if (!obj) return false
    const box = new THREE.Box3().setFromObject(obj)
    const size = box.getSize(new THREE.Vector3())
    const center = box.getCenter(new THREE.Vector3())
    fit([center.x, center.y, center.z], Math.max(size.x, size.y, size.z, 2) * 0.8)
    const pid = obj.userData?.part?.pick_id
    if (pid) setSelection([pid])
    return true
  }

  function focusPick(pickId) {
    const want = String(pickId || '')
    if (!root || !want) return false
    let hit = null
    root.traverse((o) => {
      if (hit) return
      if (String(o.userData?.part?.pick_id || '') === want) hit = o
    })
    return focusObject(hit)
  }

  /** 2D Object Browser 的 id 可能已丢精度，用位号兜底。 */
  function focusRefdes(refdes) {
    const want = String(refdes || '').trim()
    if (!root || !want) return false
    let hit = null
    root.traverse((o) => {
      if (hit) return
      if (String(o.userData?.part?.refdes || '') === want) hit = o
    })
    return focusObject(hit)
  }

  return {
    setScene,
    setLayerVisible,
    setKindVisible,
    getKindVisible,
    setSelection,
    pick,
    focusPick,
    focusRefdes,
    hasScene: () => boardReady && !!root,
    stepsDone: () => stepsDone,
    reloadSteps: (stepOpts) => lastScene && loadSteps(lastScene, stepOpts),
    fit: () => {
      if (!root) return
      const box = new THREE.Box3().setFromObject(root)
      const size = box.getSize(new THREE.Vector3())
      const center = box.getCenter(new THREE.Vector3())
      fit([center.x, center.y, center.z], Math.max(size.x, size.y, size.z) * 0.5)
    },
    resize,
    setActive,
    /** 翻转显示：底面朝上（true）/ 顶面朝上（false） */
    setBotFaceUp,
    dispose,
    dom: renderer.domElement,
  }
}

/** 3D 对象类型滤镜（对齐 V5 Board3DFilter 简化）。 */
export const BOARD3D_KIND_FILTERS = [
  { id: 'board', title: '基板' },
  { id: 'pour', title: '铜皮' },
  { id: 'trace', title: '走线' },
  { id: 'pad', title: '焊盘' },
  { id: 'via', title: '过孔' },
  { id: 'drill', title: '钻孔' },
  { id: 'silk', title: '丝印' },
  { id: 'body', title: '器件体' },
  { id: 'step', title: 'STEP' },
]
