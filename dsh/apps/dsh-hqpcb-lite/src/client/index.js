/* global window */
/**
 * Browser half of `@huaqiu/dsh-hqpcb-lite` — DSH client-module classic bundle.
 *
 * Registers PCB-lite as the right-panel document preview renderer for
 * `.hqpcbx`, `.hqpcb`, `.brd` (Allegro), `.PcbDoc`, `.SchDoc`, `.PrjPcb` (Altium), and `.HQSch`
 * files via DSH's `documentPreviews` registry and keyed `sidebar.right.tab.document`
 * slot. Loaded in browser through `dsh.client` (`exports["./client"]`).
 */
window.__ModuleLoader__.load({
  id: '@huaqiu/dsh-hqpcb-lite',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PCB_DOC_ID = '@huaqiu/dsh-hqpcb-lite/document/pcb'
    const SCH_DOC_ID = '@huaqiu/dsh-hqpcb-lite/document/sch'
    const DOCUMENT_BODY_SLOT = 'sidebar.right.tab.document'
    const PLUGIN_NAME = '@huaqiu/dsh-hqpcb-lite'

    const PCB_EXTENSIONS = ['hqpcbx', 'hqpcb', 'brd', 'pcbdoc']
    const PCB_BINARY_EXTENSIONS = ['hqpcb', 'brd', 'pcbdoc']
    const SCH_EXTENSIONS = ['hqsch', 'schdoc', 'prjpcb']

    function documentPreviewDefinitions() {
      return [
        {
          id: PCB_DOC_ID,
          extensions: PCB_EXTENSIONS,
          binaryExtensions: PCB_BINARY_EXTENSIONS,
          priority: 'extension',
          title: () => 'PCB-lite (2D/3D)',
          loading: 'renderer',
          wrap: false,
        },
        {
          id: SCH_DOC_ID,
          extensions: SCH_EXTENSIONS,
          binaryExtensions: ['schdoc'],
          priority: 'extension',
          title: () => 'PCB-lite 原理图',
          loading: 'renderer',
          wrap: false,
        },
      ]
    }

    const CONTAINER_STYLE = {
      position: 'relative',
      width: '100%',
      height: '100%',
      minHeight: 0,
      overflow: 'hidden',
      background: '#111418',
    }

    const CENTER_STYLE = {
      position: 'absolute',
      inset: 0,
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 10,
      padding: 24,
      textAlign: 'center',
      color: '#a1a1aa',
      fontSize: 12,
      lineHeight: 1.6,
    }

    const RETRY_BTN_STYLE = {
      padding: '5px 12px',
      borderRadius: 6,
      border: '1px solid #3f3f46',
      background: '#27272a',
      color: '#f4f4f5',
      fontSize: 12,
      cursor: 'pointer',
    }

    const IFRAME_STYLE = {
      width: '100%',
      height: '100%',
      border: 0,
      display: 'block',
      background: '#111418',
    }

    const FLOAT_LINK_STYLE = {
      position: 'absolute',
      right: 10,
      top: 10,
      zIndex: 10,
      padding: '4px 10px',
      borderRadius: 6,
      border: '1px solid rgba(255,255,255,0.18)',
      background: 'rgba(17,20,24,0.84)',
      color: '#e4e4e7',
      fontSize: 11,
      textDecoration: 'none',
      backdropFilter: 'blur(4px)',
    }

    // The actual viewer is on the engine port. Use a private channel for that
    // iframe, and a host-document canvas for the ECAD selection registration.
    let drawingSequence = 0
    function connectDrawing(frame, canvas, state, signal) {
      const target = new URL(state.viewUrl).origin
      const channel = new MessageChannel()
      const port = channel.port1
      const tab = frame.closest('[data-dockkit-host]')
      let registration, sourceKey, commit, latest, stopped = false
      const visible = () => !tab?.hidden && frame.isConnected && frame.getClientRects().length > 0
      function send(drawing, close = false) {
        if (!state.drawingKey) return
        const seq = ++drawingSequence
        fetch('/hqpcb-lite/preview/drawing', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: state.drawingKey, seq, drawing, close }),
          keepalive: close,
        }).catch(() => {})
      }
      function syncHost() {
        if (!latest || !visible()) return
        const { kind, sheetPath, summary, items, other } = latest
        const selected = items.slice(0, 40).map(({ id, kind, reference, netName, value, data }) => ({
          id, kind, reference, net: netName, value, footprint: data?.library_link || data?.footprint,
          layer: data?.layer, position: data?.at?.position, number: data?.number,
        }))
        send({ kind, sheetPath, summary, count: items.length + latest.otherCount,
          selected: selected.concat(other).slice(0, 40) })
      }
      function commitSelection() {
        if (!visible() || !latest || stopped) return
        const { kind, sheetPath, items } = latest
        const key = JSON.stringify([kind, sheetPath])
        if (key !== sourceKey) {
          sourceKey = key
          registration?.abort()
          const lifetime = registration = new AbortController()
          commit = undefined
          document.dispatchEvent(new CustomEvent('ecad-viewer:selection-v1', { detail: {
            canvas, instanceId: {}, signal: lifetime.signal,
            source: { kind, filePath: state.filePath, sheetPath },
            connect(handlers) {
              commit = handlers.onCommit
              handlers.onMount({
                applySelection(next) {
                  if (lifetime.signal.aborted || !latest) return
                  // The manager echoes each commit. Only send genuine removals back.
                  const ids = next.map(item => item.id)
                  if (ids.length !== latest.items.length || ids.some((id, i) => latest.items[i].id !== id)) {
                    port.postMessage(ids)
                  }
                },
              })
            },
          } }))
        }
        commit?.({ mode: 'replace', items })
        syncHost()
      }
      let polling = false
      async function exchange(reply) {
        if (!visible() || stopped || !state.drawingKey || latest?.kind !== 'schematic') return
        if (polling && !reply) return
        if (!reply) polling = true
        try {
          const result = await fetch('/hqpcb-lite/preview/command', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: state.drawingKey, reply }), signal: AbortSignal.timeout(3000),
          })
          const { command } = await result.json()
          if (command && !stopped && visible() && command.expires > Date.now()) port.postMessage({ command })
        } catch { /* A closed preview or a temporary disconnect must not change the drawing. */ }
        finally { if (!reply) polling = false }
      }
      const poll = window.setInterval(() => exchange(), 850)
      port.onmessage = ({ data }) => {
        if (data?.reply) { exchange(data.reply); return }
        if (stopped || !data || !Array.isArray(data.items) || !Array.isArray(data.other)) return
        latest = data
        commitSelection()
      }
      const watcher = new MutationObserver(() => {
        if (visible()) commitSelection()
        else {
          registration?.abort()
          sourceKey = undefined
          send(null)
        }
      })
      if (tab) watcher.observe(tab, { attributes: true, attributeFilter: ['hidden'] })
      const heartbeat = window.setInterval(syncHost, 30000)
      const dispose = (close = true) => {
        if (stopped) return
        stopped = true
        registration?.abort()
        watcher.disconnect()
        window.clearInterval(heartbeat)
        window.clearInterval(poll)
        port.close()
        send(null, close !== false)
        signal?.removeEventListener('abort', dispose)
      }
      signal?.addEventListener('abort', dispose, { once: true })
      frame.contentWindow.postMessage('hqpcb:drawing-v1', target, [channel.port2])
      return dispose
    }

    function HqpcbDocumentBody(props) {
      const resourceAddress = props && props.resourceAddress ? String(props.resourceAddress) : ''
      const sessionId = props && props.sessionId ? String(props.sessionId) : ''
      const kind = props && props.kind === 'sch' ? 'sch' : 'pcb'
      const content = props ? props.content : undefined
      const revision = content && content.kind === 'renderer' && typeof content.revision === 'number'
        ? content.revision
        : 0

      const useResource = props && typeof props.useResource === 'function' ? props.useResource : null
      const resourceMeta = useResource && resourceAddress ? useResource(resourceAddress) : undefined
      const absolutePath = resourceMeta && resourceMeta.value && typeof resourceMeta.value.absolutePath === 'string'
        ? resourceMeta.value.absolutePath
        : undefined

      const useTabInfo = props && typeof props.useTabInfo === 'function' ? props.useTabInfo : null
      const tabInfo = useTabInfo ? useTabInfo() : undefined
      const tabSignal = tabInfo && tabInfo.tab ? tabInfo.tab.signal : undefined

      const contentRef = React.useRef(content)
      contentRef.current = content

      const drawingCanvas = React.useRef(null)
      const disconnect = React.useRef(null)
      React.useEffect(() => () => disconnect.current?.(), [resourceAddress, absolutePath, revision, sessionId, tabSignal])

      const [state, setState] = React.useState({ phase: 'loading' })

      React.useEffect(() => {
        if (!resourceAddress && !absolutePath) {
          setState({ phase: 'error', message: '缺少文件路径，无法打开 PCB-lite 预览' })
          if (contentRef.current && typeof contentRef.current.failed === 'function') {
            contentRef.current.failed()
          }
          return undefined
        }

        const controller = new AbortController()
        let disposed = false
        const onTabAbort = () => controller.abort()
        if (tabSignal) {
          if (tabSignal.aborted) controller.abort()
          else if (typeof tabSignal.addEventListener === 'function') {
            tabSignal.addEventListener('abort', onTabAbort, { once: true })
          }
        }

        setState({ phase: 'loading' })

        fetch('/hqpcb-lite/preview/open', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            resourceAddress,
            ...(absolutePath ? { absolutePath } : {}),
            ...(sessionId ? { sessionId } : {}),
            kind,
            reload: revision > 1,
          }),
          signal: controller.signal,
        })
          .then(async (res) => {
            const payload = await res.json().catch(() => ({}))
            if (!res.ok || !payload || payload.ok !== true || !payload.viewUrl) {
              const errMsg = (payload && payload.error && payload.error.message) ||
                (payload && payload.error) ||
                `HTTP ${res.status}`
              throw new Error(String(errMsg))
            }
            if (disposed || controller.signal.aborted) return
            setState({
              phase: 'ready',
              drawingKey: payload.drawingKey,
              filePath: absolutePath || payload.filePath || payload.fileName,
              viewUrl: String(payload.viewUrl),
              openUrl: payload.openUrl ? String(payload.openUrl) : String(payload.viewUrl),
              fileName: payload.fileName ? String(payload.fileName) : 'PCB-lite',
            })
            if (contentRef.current && typeof contentRef.current.loaded === 'function') {
              contentRef.current.loaded(String(payload.version || revision))
            }
          })
          .catch((err) => {
            if (disposed || controller.signal.aborted) return
            if (err && err.name === 'AbortError') return
            const message = err instanceof Error ? err.message : String(err)
            setState({ phase: 'error', message })
            if (contentRef.current && typeof contentRef.current.failed === 'function') {
              contentRef.current.failed()
            }
          })

        return () => {
          disposed = true
          controller.abort()
          if (tabSignal && typeof tabSignal.removeEventListener === 'function') {
            tabSignal.removeEventListener('abort', onTabAbort)
          }
        }
      }, [resourceAddress, absolutePath, sessionId, kind, revision, tabSignal])

      if (state.phase === 'ready') {
        return h(
          'div',
          { style: CONTAINER_STYLE, 'data-hqpcb-preview': kind },
          h('canvas', { hidden: true, width: 1, height: 1, ref: drawingCanvas, 'aria-hidden': true }),
          h('iframe', {
            key: state.drawingKey || state.viewUrl,
            onLoad: (event) => {
              disconnect.current?.(false)
              if (!tabSignal?.aborted) disconnect.current = connectDrawing(event.currentTarget, drawingCanvas.current, state, tabSignal)
            },
            src: state.viewUrl,
            title: state.fileName || 'PCB-lite',
            style: IFRAME_STYLE,
          }),
          h(
            'a',
            {
              href: state.openUrl || state.viewUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              style: FLOAT_LINK_STYLE,
            },
            '新窗口打开',
          ),
        )
      }

      if (state.phase === 'error') {
        return h(
          'div',
          { style: CONTAINER_STYLE, 'data-hqpcb-preview-error': kind },
          h(
            'div',
            { style: CENTER_STYLE },
            h('div', { style: { color: '#f4f4f5', fontWeight: 600 } }, 'PCB-lite 预览加载失败'),
            h('div', { style: { maxWidth: 420, wordBreak: 'break-word' } }, state.message),
            h(
              'button',
              {
                type: 'button',
                style: RETRY_BTN_STYLE,
                onClick: () => {
                  if (contentRef.current && typeof contentRef.current.reload === 'function') {
                    contentRef.current.reload()
                  }
                },
              },
              '重试',
            ),
          ),
        )
      }

      return h(
        'div',
        { style: CONTAINER_STYLE, 'data-hqpcb-preview-loading': kind },
        h(
          'div',
          { style: CENTER_STYLE },
          h('div', null, '正在使用 PCB-lite 加载预览…'),
        ),
      )
    }

    function installDocumentPreviews(scope, slots) {
      const previews = scope && scope.documentPreviews
      if (!previews || !slots) return []

      const disposers = []
      const runEffect = (fn, label) => {
        if (scope && typeof scope.effect === 'function') {
          scope.effect(fn, label)
        } else {
          const d = fn()
          if (typeof d === 'function') disposers.push(d)
        }
      }

      for (const def of documentPreviewDefinitions()) {
        runEffect(() => previews.register(def), `hqpcb-lite: document ${def.id}`)
      }

      const mountBody = (kind, id) => {
        runEffect(
          () => slots.inject(DOCUMENT_BODY_SLOT, () => slots.register({
            name: DOCUMENT_BODY_SLOT,
            key: id,
            inject: () => ({ kind }),
          }, HqpcbDocumentBody)),
          `hqpcb-lite: document body ${id}`,
        )
      }

      mountBody('pcb', PCB_DOC_ID)
      mountBody('sch', SCH_DOC_ID)
      return disposers
    }

    function apply(ctx) {
      if (!ctx || !ctx.slots) return () => {}
      const disposers = []

      if (typeof ctx.inject === 'function') {
        const fiber = ctx.inject(['documentPreviews'], (scope) => {
          disposers.push(...installDocumentPreviews(scope, ctx.slots))
        })
        if (fiber && typeof fiber.dispose === 'function') {
          disposers.push(() => fiber.dispose())
        }
      } else if (ctx.documentPreviews) {
        disposers.push(...installDocumentPreviews(ctx, ctx.slots))
      }

      return () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch {
            /* ignore disposer errors */
          }
        }
      }
    }

    return {
      name: PLUGIN_NAME,
      inject: ['slots'],
      apply,
    }
  },
})
