/**
 * 浏览器侧 apply_measure_prev 叠加层（对齐桌面 batchPatchSink 测量预览）。
 * 坐标系与 pcbcloud_view 一致：screen = ox+(x-min_x)*scale, oy+(max_y-y)*scale。
 * @returns {{ setMeasure: Function, clear: Function, paint: Function, resize: Function }}
 */
export function createMeasureOverlay(canvas) {
  let outline = []
  let labels = []
  let fontSizeMm = 1
  const overlay =
    typeof document !== 'undefined' ? document.getElementById('pcb-measure-overlay') : null

  function setMeasure(nextOutline, nextLabels, nextFontMm) {
    outline = Array.isArray(nextOutline) ? nextOutline : []
    labels = Array.isArray(nextLabels) ? nextLabels : []
    fontSizeMm = Number(nextFontMm) > 0 ? Number(nextFontMm) : 1
  }

  function clear() {
    outline = []
    labels = []
  }

  function resize() {
    if (!overlay || !canvas) return
    const dpr = window.devicePixelRatio || 1
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    if (overlay.width !== Math.floor(w * dpr) || overlay.height !== Math.floor(h * dpr)) {
      overlay.width = Math.max(1, Math.floor(w * dpr))
      overlay.height = Math.max(1, Math.floor(h * dpr))
      overlay.style.width = w + 'px'
      overlay.style.height = h + 'px'
    }
  }

  /**
   * @param {CanvasRenderingContext2D} [ctx] 可选；缺省画到 #pcb-measure-overlay
   * @param {{ scale: number, ox: number, oy: number, bounds?: {min_x:number,min_y:number,max_x:number,max_y:number} }} view
   */
  function paint(ctx, view) {
    const v = view || {}
    const s = v.scale || 1
    const ox = v.ox || 0
    const oy = v.oy || 0
    const b = v.bounds || { min_x: 0, min_y: 0, max_x: 0, max_y: 0 }
    const toX = (x) => ox + (x - b.min_x) * s
    const toY = (y) => oy + (b.max_y - y) * s

    let g = ctx
    if (!g && overlay) {
      resize()
      g = overlay.getContext('2d')
      if (!g) return
      g.setTransform(1, 0, 0, 1, 0, 0)
      g.clearRect(0, 0, overlay.width, overlay.height)
      const dpr = window.devicePixelRatio || 1
      g.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    if (!g) return
    if (!outline.length && !labels.length) {
      if (overlay && !ctx) {
        /* already cleared */
      }
      return
    }

    g.save()
    g.strokeStyle = '#3d8bfd'
    g.fillStyle = '#e8eef6'
    g.lineWidth = 1.5
    g.setLineDash([6, 4])
    // 对齐 V5 HostBatchPatchSink：outline=p0→elbow→p1，closed 再连回 p0 画出斜边。
    if (outline.length >= 2) {
      g.beginPath()
      g.moveTo(toX(outline[0].x), toY(outline[0].y))
      for (let i = 1; i < outline.length; i++) {
        g.lineTo(toX(outline[i].x), toY(outline[i].y))
      }
      if (outline.length >= 3) {
        g.closePath()
      }
      g.stroke()
    }
    g.setLineDash([])
    const pxFont = Math.max(10, fontSizeMm * s)
    g.font = `${pxFont}px ui-sans-serif, system-ui, sans-serif`
    g.textBaseline = 'bottom'
    for (const lb of labels) {
      if (!lb || lb.text == null) continue
      const x = toX(Number(lb.x) || 0)
      const y = toY(Number(lb.y) || 0)
      g.fillText(String(lb.text), x + 4, y - 2)
    }
    g.restore()
  }

  return { setMeasure, clear, paint, resize }
}
