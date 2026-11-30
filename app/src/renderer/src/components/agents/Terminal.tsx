import { FitAddon } from '@xterm/addon-fit'
import { Terminal as XTerm } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { useEffect, useRef } from 'react'
import { wsUrl } from '../../api'

/** Live view of a daemon-owned terminal session; the daemon replays its scrollback on attach. */
export function Terminal({
  sessionId,
  fontSize = 13,
  autoFocus = true,
  onFocus
}: {
  sessionId: string
  fontSize?: number
  autoFocus?: boolean
  /** The terminal took keyboard focus. */
  onFocus?: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  // A ref, so a new callback identity doesn't re-create the terminal.
  const focusRef = useRef(onFocus)
  focusRef.current = onFocus
  const autoFocusRef = useRef(autoFocus)
  autoFocusRef.current = autoFocus

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const term = new XTerm({
      fontFamily: '"SF Mono", Menlo, monospace',
      fontSize,
      cursorBlink: true,
      theme: { background: '#090a09', foreground: '#e8e9e3', cursor: '#d6ff3d', selectionBackground: '#2e312b' }
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(el)
    fit.fit()

    let ws: WebSocket | null = null
    let disposed = false
    let exited = false
    let timer: number | undefined

    const send = (msg: object) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
    }
    const sendResize = () => send({ t: 'resize', cols: term.cols, rows: term.rows })

    const connect = () => {
      const sock = new WebSocket(wsUrl(`/api/agents/sessions/${sessionId}/attach`))
      sock.binaryType = 'arraybuffer'
      let opened = false
      sock.onopen = () => {
        opened = true
        sendResize()
      }
      sock.onmessage = (e) => {
        if (typeof e.data === 'string') {
          const msg = JSON.parse(e.data) as { t: string; code?: number | null }
          if (msg.t === 'exit') {
            exited = true
            term.write(`\r\n[process exited${msg.code != null ? ` with code ${msg.code}` : ''}]\r\n`)
          }
        } else {
          term.write(new Uint8Array(e.data as ArrayBuffer))
        }
      }
      sock.onclose = () => {
        if (disposed || exited || !opened) return
        // Lagged or dropped: reconnect for a full replay.
        timer = window.setTimeout(() => {
          term.reset()
          connect()
        }, 500)
      }
      ws = sock
    }
    connect()

    const input = term.onData((d) => send({ t: 'in', d }))
    const observer = new ResizeObserver(() => {
      fit.fit()
      sendResize()
    })
    observer.observe(el)
    const focused = () => focusRef.current?.()
    term.textarea?.addEventListener('focus', focused)
    if (autoFocusRef.current) term.focus()

    return () => {
      disposed = true
      window.clearTimeout(timer)
      observer.disconnect()
      term.textarea?.removeEventListener('focus', focused)
      input.dispose()
      ws?.close()
      term.dispose()
    }
  }, [sessionId, fontSize])

  return <div ref={ref} className="h-full w-full overflow-hidden" />
}
