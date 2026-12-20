/** 同目录另存只发送文件名，路径由服务端按当前会话解析。 */
export function projectName(value, source) {
  const name = value.trim()
  if (!name || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name.includes('..') || name === 'string')
    throw new Error('请输入有效的工程文件名，不含路径')
  const file = /\.hqpcbx$/i.test(name) ? name : name + '.hqpcbx'
  if (!/\.hqpcbx$/i.test(name) && /\.[^.]+$/.test(name)) throw new Error('工程文件后缀必须为 .hqpcbx')
  if (file.toLowerCase() === source.toLowerCase()) throw new Error('请使用与当前工程不同的文件名')
  return file
}

function chooseName(source) {
  const dialog = document.createElement('dialog')
  dialog.className = 'pcb-save-dialog'
  dialog.innerHTML = `<form>
    <strong>另存为</strong>
    <label>同目录下的新文件名<input required autocomplete="off"></label>
    <span role="alert"></span>
    <footer><button type="button">取消</button><button type="submit">下一步</button></footer>
  </form>`
  const input = dialog.querySelector('input')
  const submit = dialog.querySelector('[type=submit]')
  const note = dialog.querySelector('span')
  input.value = source.replace(/\.hqpcbx$/i, '') + '_copy.hqpcbx'
  document.body.appendChild(dialog)
  return new Promise(resolve => {
    let target = ''
    dialog.onclose = () => {
      dialog.remove()
      resolve(dialog.returnValue)
    }
    dialog.querySelector('[type=button]').onclick = () => dialog.close()
    dialog.querySelector('form').onsubmit = event => {
      event.preventDefault()
      if (target) return dialog.close(target)
      try {
        target = projectName(input.value, source)
        input.value = target
        input.readOnly = true
        note.textContent = '若同目录已有该文件，将覆盖其内容。保存后会切换到新工程。'
        submit.textContent = '确认另存为'
        submit.focus()
      } catch (error) {
        note.textContent = error.message
      }
    }
    dialog.showModal()
    input.select()
  })
}

/** 仅绑定当前可编辑会话。串行保存，避免另存切换路径后重复写入。 */
export function createBoardSaver(cfg, setStatus, titleEl) {
  const buttons = []
  const session = cfg.session
  let frozen = cfg.readonly !== false || !session || !!(cfg.offlineEmbedded || cfg.sceneText || cfg.sceneGzBase64)
  let busy = false
  function refresh() {
    for (const button of buttons) button.disabled = frozen || busy
  }
  async function save(asCopy) {
    if (busy || frozen) return
    busy = true
    refresh()
    try {
      const name = asCopy ? await chooseName(cfg.title || 'board') : undefined
      if ((asCopy && !name) || frozen || session !== cfg.session) return
      setStatus('正在保存工程…')
      const response = await fetch('/api/session/' + encodeURIComponent(session) + '/save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session, name }),
      })
      const result = await response.json()
      if (!response.ok || !result.ok) throw new Error(result.error || result.message || '保存失败')
      if (frozen || session !== cfg.session) return
      // 服务端另存成功后会话 ID 保持不变，标题和刷新地址应指向新文件。
      if (asCopy) {
        cfg.boardPath = result.board
        cfg.path = result.board
        cfg.title = document.title = result.name
        if (titleEl) titleEl.textContent = result.name
        const url = new URL(location.href)
        url.searchParams.set('path', result.board)
        history.replaceState(history.state, '', url)
        if (cfg.sceneUrl) {
          const sceneUrl = new URL(cfg.sceneUrl, location.href)
          sceneUrl.searchParams.set('path', result.board)
          cfg.sceneUrl = sceneUrl.pathname + sceneUrl.search
        }
      }
      setStatus(result.message)
    } catch (error) {
      setStatus('工程保存失败：' + error.message)
    } finally {
      busy = false
      refresh()
    }
  }
  return {
    bind(button) { buttons.push(button); refresh() },
    freeze() { frozen = true; refresh() },
    save,
  }
}
