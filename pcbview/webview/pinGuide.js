/**
 * 文字光晕 + 位号→PIN1 — 对齐 PCB_V5 SelectHaloCtrl / SelectHaloText。
 * - buildTextHalo：灰实线包络 + 参考圆（kTextHaloGray）
 * - buildPinGuide：正红导向线 + PIN1 十字
 * 仅只读 SVG 叠层；不进拾取、不进 GPU VBO。
 */

/** 1 号脚十字臂长（文档 mm），与桌面 kCrossArmMm 一致。 */
export const PIN_GUIDE_CROSS_ARM_MM = 0.12

/** 导向线 / 文字光晕屏幕像素宽，对齐 kHaloWidthPx。 */
export const PIN_GUIDE_WIDTH_PX = 1.5

/** 文字包络外扩（mm），对齐 kTextPadMm。 */
export const TEXT_HALO_PAD_MM = 0.20

/** 文字参考圆半径（mm），对齐 kTextRefRMm。 */
export const TEXT_HALO_REF_R_MM = 0.10

/**
 * 引脚号是否表示 1 号 PIN（常规 "1" 或 BGA "A1"）。
 * @param {string} text
 * @returns {boolean}
 */
export function isPinOneText(text) {
  const t = String(text || '').trim()
  if (t === '1') return true
  if (t.toUpperCase() === 'A1') return true
  return false
}

/**
 * 文字是否为位号丝印。
 * 优先 graphic_label.is_designator（Extract fmt≥14）；否则回退文本=refdes 匹配。
 * @param {object} scene
 * @param {{ text?: string, designator?: boolean }} textObj
 * @returns {boolean}
 */
export function isRefDesText(scene, textObj) {
  // fmt≥14：以 is_designator 为准，避免注释丝印同名误挂导向线
  if (textObj && Object.prototype.hasOwnProperty.call(textObj, 'designator')) {
    return !!textObj.designator
  }
  const t = String(textObj?.text || '').trim()
  if (!t) return false
  if ((scene?.components || []).some((c) => c.refdes === t)) return true
  if ((scene?.pads || []).some((p) => p.refdes === t)) return true
  return false
}

/**
 * 在同 refdes 焊盘中找 PIN1 中心（优先 pin_num；无则退回 pin_name）。
 * @param {object} scene
 * @param {string} refdes
 * @returns {{ x: number, y: number }|null}
 */
export function findPin1Center(scene, refdes) {
  const rd = String(refdes || '').trim()
  if (!rd || !scene?.pads?.length) return null
  for (const p of scene.pads) {
    if (String(p.refdes || '').trim() !== rd) continue
    if (isPinOneText(p.pin_num) || isPinOneText(p.pin_name)) {
      return { x: p.x, y: p.y }
    }
  }
  // Browser 近邻：无 pads.refdes 时用 components.pins（PinNode.number / name）
  const comps = scene.components || scene.browser?.components || []
  const comp = comps.find((c) => c.refdes === rd)
  if (comp?.pins?.length) {
    for (const pin of comp.pins) {
      if (isPinOneText(pin.number) || isPinOneText(pin.name) || isPinOneText(pin.pin_num)) {
        return { x: pin.x, y: pin.y }
      }
    }
  }
  return null
}

/**
 * 文档坐标导向几何；找不到 PIN1 返回 null。
 * @param {object} scene
 * @param {{ x: number, y: number, text?: string }} textObj
 * @returns {{ from: {x:number,y:number}, to: {x:number,y:number}, crossArmMm: number }|null}
 */
export function pinGuideDoc(scene, textObj) {
  if (!isRefDesText(scene, textObj)) return null
  const pin1 = findPin1Center(scene, textObj.text)
  if (!pin1) return null
  return {
    from: { x: textObj.x, y: textObj.y },
    to: pin1,
    crossArmMm: PIN_GUIDE_CROSS_ARM_MM,
  }
}

/**
 * 将导向线转成屏幕叠层 line 形状（供 hover / select SVG）。
 * @param {object} scene
 * @param {{ x: number, y: number, text?: string }} textObj
 * @param {(x: number, y: number) => [number, number]} worldToScreen
 * @param {number} ppm view.scale（px/mm）
 * @returns {object[]}
 */
export function pinGuideScreenShapes(scene, textObj, worldToScreen, ppm) {
  const g = pinGuideDoc(scene, textObj)
  if (!g || typeof worldToScreen !== 'function') return []
  const [x0, y0] = worldToScreen(g.from.x, g.from.y)
  const [x1, y1] = worldToScreen(g.to.x, g.to.y)
  const arm = Math.max(2, g.crossArmMm * Math.max(1, Number(ppm) || 1))
  const sw = PIN_GUIDE_WIDTH_PX
  return [
    { t: 'line', x1: x0, y1: y0, x2: x1, y2: y1, sw, pinGuide: true },
    { t: 'line', x1: x1 - arm, y1, x2: x1 + arm, y2: y1, sw, pinGuide: true },
    { t: 'line', x1, y1: y1 - arm, x2: x1, y2: y1 + arm, sw, pinGuide: true },
  ]
}

/**
 * 文字包络 + 参考圆（buildTextHalo）；字宽按等宽 tip 格估算。
 * 锚点按 align/baseline（缺省 left/top，对齐 QSql）。
 * @param {{ x:number, y:number, text?:string, size?:number, rot?:number, align?:string, baseline?:string }} textObj
 * @param {(x:number,y:number)=>[number,number]} worldToScreen
 * @param {number} ppm
 * @returns {object[]}
 */
export function textHaloScreenShapes(textObj, worldToScreen, ppm) {
  if (!textObj || typeof worldToScreen !== 'function') return []
  const em = Math.max(0.2, Number(textObj.size) || 1)
  const wem = Math.max(1, String(textObj.text || '').length * 0.62)
  const pad = TEXT_HALO_PAD_MM
  const boxW = em * wem + pad * 2
  const boxH = em + pad * 2
  const align = String(textObj.align || 'left').toLowerCase()
  const baseline = String(textObj.baseline || 'top').toLowerCase()
  // 文档 mm：由锚点展开包络中心，再投屏
  let ox = 0
  if (align === 'left') ox = boxW / 2 - pad
  else if (align === 'right') ox = -(boxW / 2 - pad)
  let oy = 0
  if (baseline === 'top') oy = -(boxH / 2 - pad)
  else if (baseline === 'bottom') oy = boxH / 2 - pad
  const cx = textObj.x + ox
  const cy = textObj.y + oy
  const [sx, sy] = worldToScreen(cx, cy)
  const [ax, ay] = worldToScreen(textObj.x, textObj.y)
  const p = Math.max(1, Number(ppm) || 1)
  const w = boxW * p
  const h = boxH * p
  const refR = Math.max(1.5, TEXT_HALO_REF_R_MM * p)
  return [
    {
      t: 'rect',
      x: sx - w / 2,
      y: sy - h / 2,
      w,
      h,
      rot: -(textObj.rot || 0),
      textHalo: true,
    },
    { t: 'circle', cx: ax, cy: ay, r: refR, textHalo: true },
  ]
}
