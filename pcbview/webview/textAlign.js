/**
 * 板上文字锚点 — 对齐 PCB_V5 QSqlRenderPrimitiveBuilder / TextAlign。
 * KiCad graphic_label 缺省 left + top；Tip 网名等仍用 center。
 */

/**
 * @param {string} [align] left|center|right
 * @returns {0|1|2} stampTipLine hAlign：0=center 1=left 2=right
 */
export function tipHAlign(align) {
  const a = String(align || '').toLowerCase()
  if (a === 'left') return 1
  if (a === 'right') return 2
  if (a === 'center') return 0
  // 板上字缺省左；调用方对 tip 应显式传 center
  return 1
}

/**
 * Canvas 2D textAlign。
 * @param {string} [align]
 * @returns {'left'|'center'|'right'}
 */
export function canvasTextAlign(align) {
  const a = String(align || '').toLowerCase()
  if (a === 'right') return 'right'
  if (a === 'center') return 'center'
  return 'left'
}

/**
 * Canvas 2D textBaseline（Y-down 屏；文档 Y-up 经 worldToBake 翻转后 top 仍向下伸展）。
 * @param {string} [baseline]
 * @returns {'top'|'middle'|'bottom'|'alphabetic'}
 */
export function canvasTextBaseline(baseline) {
  const b = String(baseline || '').toLowerCase()
  if (b === 'middle' || b === 'center') return 'middle'
  if (b === 'bottom') return 'bottom'
  return 'top'
}

/**
 * WebGL tip 图集垂直居中；按 baseline 把锚点从字心挪到 top/bottom。
 * 文档 Y-up：top → 字心在锚点下方 → cy -= 0.5*em。
 * @param {number} cy
 * @param {number} emMm 字高
 * @param {string} [baseline]
 * @returns {number}
 */
export function tipBaselineCy(cy, emMm, baseline) {
  const em = Number(emMm) || 0
  const b = String(baseline || '').toLowerCase()
  if (b === 'middle' || b === 'center') return cy
  if (b === 'bottom') return cy + em * 0.5
  // top / 缺省
  return cy - em * 0.5
}

/**
 * 是否应绘制该文字（视图选项 text vs refdes 分立，对齐 LayerSchema type_8）。
 * @param {{ designator?: boolean }} t
 * @param {{ showText?: boolean, showRefDes?: boolean }} opts
 * @returns {boolean}
 */
export function textVisibleByView(t, opts) {
  if (t?.designator) return opts?.showRefDes !== false
  return opts?.showText !== false
}

/** 预览和 3D 丝印贴图共用世界坐标。一个岛单独填充，避免重叠的实心笔画相互抵消。 */
export function drawLabelVector(ctx, vector, minX, maxY, ppm, color) {
  ctx.save()
  ctx.scale(ppm, -ppm)
  ctx.translate(-minX, -maxY)
  ctx.fillStyle = ctx.strokeStyle = color
  ctx.lineCap = 'round'
  const a = vector.lines || []
  for (let i = 0; i < a.length; i += 5) {
    if (!i || a[i + 4] !== a[i - 1]) {
      if (i) ctx.stroke()
      ctx.beginPath()
      ctx.lineWidth = a[i + 4]
    }
    ctx.moveTo(a[i], a[i + 1])
    ctx.lineTo(a[i + 2], a[i + 3])
  }
  if (a.length) ctx.stroke()
  for (const face of vector.faces || []) {
    ctx.beginPath()
    for (const ring of face) {
      ctx.moveTo(...ring[0])
      for (let i = 1; i < ring.length; i++) ctx.lineTo(...ring[i])
      ctx.closePath()
    }
    ctx.fill('evenodd')
  }
  ctx.restore()
}
