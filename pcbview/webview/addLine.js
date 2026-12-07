const LINE_WIDTH_MM = 0.2
const MAX_POINTS = 65537

/** 在画布上管理一条尚未提交的图形线。坐标和线宽使用毫米。 */
export function createAddLineAction({ canvas, getSession, getLayer, getLang, getScale, project, setStatus }) {
  const preview = document.createElement('canvas')
  preview.setAttribute('aria-hidden', 'true')
  preview.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2;display:none'
  canvas.after(preview)
  const context = preview.getContext('2d')
  let draft = null
  let saving = false

  const say = (zh, en) => setStatus(getLang() === 'en' ? en : zh)

  function prompt() {
    if (draft.points.length) {
      say(`${draft.layer.name} · 点击继续画线，Enter 完成，Backspace 撤点，Esc 取消`,
        `${draft.layer.name} · Click to continue · Enter to finish · Backspace to undo point · Esc to cancel`)
    } else {
      say(`${draft.layer.name} · 点击起点，Esc 取消`, `${draft.layer.name} · Click the start point · Esc to cancel`)
    }
  }

  function clear() {
    draft = null
    preview.style.display = 'none'
    canvas.style.removeProperty('cursor')
  }

  function paint() {
    if (!draft || !context) return
    if (preview.width !== canvas.width) preview.width = canvas.width
    if (preview.height !== canvas.height) preview.height = canvas.height
    if (!canvas.clientWidth || !canvas.clientHeight) return
    const pixelX = preview.width / canvas.clientWidth
    const pixelY = preview.height / canvas.clientHeight
    context.setTransform(pixelX, 0, 0, pixelY, 0, 0)
    context.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight)
    const points = draft.pointer ? [...draft.points, draft.pointer] : draft.points
    if (points.length < 2) return
    context.beginPath()
    points.forEach((point, index) => {
      const { x, y } = project(point)
      if (index === 0) context.moveTo(x, y)
      else context.lineTo(x, y)
    })
    context.strokeStyle = '#00b8d4'
    context.lineWidth = Math.max(2, LINE_WIDTH_MM * getScale())
    context.lineCap = 'round'
    context.lineJoin = 'round'
    context.stroke()
  }

  async function finish() {
    if (!draft || saving) return
    if (draft.points.length < 2) {
      say('请至少点选两个不同的位置', 'Choose at least two distinct points')
      return
    }
    const current = draft
    if (getSession() !== current.session) {
      clear()
      return
    }
    saving = true
    say('正在添加图形线…', 'Adding line…')
    try {
      const query = new URLSearchParams({ session: current.session })
      const response = await fetch('/api/pcb/line?' + query, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ layerId: current.layer.id, points: current.points }),
      })
      const result = await response.json()
      if (!response.ok || !result.ok) throw new Error(result.error || response.statusText)
      if (draft !== current) return
      clear()
      say('图形线已添加，保存工程可写入板文件', 'Line added. Save the project to write it to the board file.')
    } catch (error) {
      if (draft === current) say(`添加线失败：${error.message}`, `Could not add line: ${error.message}`)
    } finally {
      saving = false
    }
  }

  return {
    get active() { return draft !== null },
    start() {
      if (draft || saving) return
      const session = getSession()
      if (!session) return say('请先打开可编辑的 PCB 工程', 'Open an editable PCB project first')
      const layer = getLayer()
      if (!layer) return say('没有可用的绘制图层', 'No drawing layer is available')
      draft = { session, layer, points: [], pointer: null }
      preview.style.display = ''
      canvas.style.cursor = 'crosshair'
      prompt()
    },
    clear,
    paint,
    move(point) {
      if (!draft || saving) return
      draft.pointer = point ? [point.x, point.y] : null
      paint()
    },
    click(point) {
      if (!draft || saving || draft.points.length >= MAX_POINTS) return
      const next = [point.x, point.y].map(n => Math.round(n * 1e6) / 1e6)
      const last = draft.points.at(-1)
      if (last?.[0] === next[0] && last[1] === next[1]) return
      draft.points.push(next)
      draft.pointer = next
      prompt()
      paint()
    },
    key(key) {
      if (!draft || !['Enter', 'Backspace', 'Escape'].includes(key)) return false
      if (saving) return true
      if (key === 'Enter') void finish()
      else if (key === 'Escape') {
        clear()
        say('已取消添加线', 'Add Line canceled')
      } else {
        draft.points.pop()
        prompt()
        paint()
      }
      return true
    },
  }
}
