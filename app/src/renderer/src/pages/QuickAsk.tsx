import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { ShellPrefs } from '../../../preload/global'
import { api, errorMessage, streamChat } from '../api'
import { Markdown } from '../components/Markdown'
import { ThinkingBlock } from '../components/MessageParts'
import { Kbd, ModelSelect, Spinner } from '../components/ui'
import { useModels } from '../lib/hooks'
import type { Chat } from '../types'

interface Exchange {
  question: string
  answer: string
  reasoning: string
  notices: string[]
  error: string | null
  done: boolean
}

/** Follows main-process navigation requests (tray "Settings…", Quick Ask "Open in LocalLLM"). */
export function useShellNavigation(): void {
  const navigate = useNavigate()
  const qc = useQueryClient()
  useEffect(
    () =>
      window.localllm.onNavigate((route) => {
        // The chat may have been created by the Quick Ask window, which has its own query cache.
        if (route.startsWith('/chat/')) void qc.invalidateQueries({ queryKey: ['chats'] })
        navigate(route)
      }),
    [navigate, qc]
  )
}

export default function QuickAskPage() {
  const models = useModels()
  const chats = useQuery({ queryKey: ['chats'], queryFn: () => api.get<Chat[]>('/api/chats') })
  const [prefs, setPrefs] = useState<ShellPrefs | null>(null)
  const [modelId, setModelId] = useState<string | null>(null)
  const [input, setInput] = useState('')
  const [chatId, setChatId] = useState<string | null>(null)
  const [exchanges, setExchanges] = useState<Exchange[]>([])
  const [streaming, setStreaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  const chatModels = (models.data ?? []).filter((m) => !m.is_embedding)

  // Let the window's vibrancy show through.
  useLayoutEffect(() => {
    document.documentElement.style.background = 'transparent'
    document.body.style.background = 'transparent'
  }, [])

  useEffect(() => {
    void window.localllm.getPrefs().then((r) => setPrefs(r.prefs))
    return window.localllm.onQuickAskShown(() => {
      void window.localllm.getPrefs().then((r) => setPrefs(r.prefs))
      void models.refetch()
      void chats.refetch()
      inputRef.current?.focus()
    })
  }, [])

  // Default model: Quick Ask preference, else the most recently used chat model, else the first installed.
  useEffect(() => {
    if (!prefs || !models.data || !chats.data) return
    if (modelId && chatModels.some((m) => m.id === modelId)) return
    const installed = new Set(chatModels.map((m) => m.id))
    const recent = [...chats.data]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .find((c) => c.model_id && installed.has(c.model_id))?.model_id
    const preferred = prefs.quickAskModelId && installed.has(prefs.quickAskModelId) ? prefs.quickAskModelId : null
    setModelId(preferred ?? recent ?? chatModels[0]?.id ?? null)
  }, [prefs, models.data, chats.data])

  // Size the window to its content.
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const ro = new ResizeObserver(() => void window.localllm.quickAskResize(Math.ceil(el.scrollHeight)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Grow the input with its content.
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`
  }, [input])

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [exchanges])

  function reset() {
    abortRef.current?.abort()
    abortRef.current = null
    setChatId(null)
    setExchanges([])
    setStreaming(false)
    setError(null)
    setInput('')
    inputRef.current?.focus()
  }

  function openInApp() {
    if (chatId) void window.localllm.quickAskOpenChat(chatId)
  }

  const patchLast = (fn: (e: Exchange) => Exchange) => setExchanges((xs) => xs.map((x, i) => (i === xs.length - 1 ? fn(x) : x)))

  async function ask() {
    const text = input.trim()
    if (!text || streaming) return
    if (!modelId) {
      setError('Install a chat model first.')
      return
    }
    setError(null)
    setStreaming(true)
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      let id = chatId
      if (!id) {
        id = (await api.post<Chat>('/api/chats', { model_id: modelId })).id
        setChatId(id)
      }
      setInput('')
      setExchanges((xs) => [...xs, { question: text, answer: '', reasoning: '', notices: [], error: null, done: false }])
      await streamChat(`/api/chats/${id}/messages`, { content: text, attachment_ids: [] }, ctrl.signal, (ev) => {
        switch (ev.type) {
          case 'delta':
            patchLast((x) => ({ ...x, answer: x.answer + ev.content }))
            break
          case 'reasoning':
            patchLast((x) => ({ ...x, reasoning: x.reasoning + ev.content }))
            break
          case 'notice':
            patchLast((x) => ({ ...x, notices: [...x.notices, ev.message] }))
            break
          case 'error':
            patchLast((x) => ({ ...x, error: ev.message }))
            break
        }
      })
    } catch (err) {
      if (!ctrl.signal.aborted) setError(errorMessage(err))
    } finally {
      if (abortRef.current === ctrl) {
        abortRef.current = null
        setStreaming(false)
        patchLast((x) => ({ ...x, done: true }))
      }
    }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault()
      void window.localllm.quickAskHide()
    } else if (e.metaKey && e.key === 'Enter') {
      e.preventDefault()
      openInApp()
    } else if (e.metaKey && e.key.toLowerCase() === 'n') {
      e.preventDefault()
      reset()
    }
  }

  const last = exchanges[exchanges.length - 1]

  return (
    <div ref={rootRef} onKeyDown={onKeyDown} className="flex max-h-[640px] flex-col overflow-hidden rounded-[14px] border border-line2 bg-base/85">
      <div className="drag flex items-start gap-3 px-4 py-3.5">
        <span className="mt-[7px] font-mono text-[13px] text-live">◆</span>
        <textarea
          ref={inputRef}
          autoFocus
          rows={1}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void ask()
            }
          }}
          placeholder={chatId ? 'Ask a follow-up…' : 'Ask anything…'}
          className="no-drag min-w-0 flex-1 resize-none bg-transparent py-1 text-[19px] leading-[28px] text-fg placeholder:text-dim focus:outline-none"
        />
        <ModelSelect
          models={chatModels}
          value={modelId}
          onChange={setModelId}
          placeholder={models.isPending ? 'Loading…' : 'No model'}
          className="no-drag mt-[2px] max-w-[200px]"
        />
      </div>

      {(exchanges.length > 0 || error) && (
        <>
          <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto border-t border-line px-5 py-4">
            {exchanges.map((x, i) => (
              <div key={i} className={i > 0 ? 'mt-5 border-t border-dashed border-line2 pt-4' : ''}>
                {exchanges.length > 1 && <div className="mb-2 text-[13px] font-medium text-mute">{x.question}</div>}
                {x.reasoning && <ThinkingBlock text={x.reasoning} active={!x.done && !x.answer} />}
                {x.notices.map((n, j) => (
                  <div key={j} className="mb-2 font-mono text-[11px] text-warn">
                    {n}
                  </div>
                ))}
                {x.answer ? (
                  <Markdown>{x.answer}</Markdown>
                ) : (
                  !x.done && !x.reasoning && <Spinner />
                )}
                {x.error && <div className="mt-2 font-mono text-[11.5px] text-fault">{x.error}</div>}
              </div>
            ))}
            {error && <div className="font-mono text-[11.5px] text-fault">{error}</div>}
          </div>
          <div className="flex items-center gap-3 border-t border-line px-4 py-2 font-mono text-[10.5px] text-mute">
            {streaming && last && !last.done ? <span className="animate-pulse text-live">Answering…</span> : <span>Enter to follow up</span>}
            <span className="ml-auto flex items-center gap-1.5">
              <button className="rounded-md px-2 py-1 hover:bg-tile2 hover:text-fg" onClick={reset} title="New (⌘N)">
                New <Kbd>⌘N</Kbd>
              </button>
              <button
                className="rounded-md px-2 py-1 text-fg hover:bg-tile2 disabled:text-dim"
                disabled={!chatId}
                onClick={openInApp}
                title="Open in LocalLLM (⌘Enter)"
              >
                Open in LocalLLM <Kbd>⌘↵</Kbd>
              </button>
            </span>
          </div>
        </>
      )}
    </div>
  )
}
