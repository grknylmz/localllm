import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { basename, harnessName, useAgentFolders, useLaunchAgent } from '../lib/agents'
import { useChats, useStartChat } from '../lib/chats'
import { formatBytes } from '../lib/format'
import { useDebounced, useModels } from '../lib/hooks'
import { useEvents } from '../store/events'
import type { ChatSearchHit } from '../types'
import { Icon, type IconName } from './Icon'
import { Kbd, Led, Spinner } from './ui'

interface Item {
  key: string
  group: string
  icon: IconName
  title: ReactNode
  detail?: ReactNode
  hint?: ReactNode
  run: () => void
}

const PAGES: { label: string; to: string; icon: IconName }[] = [
  { label: 'Home', to: '/home', icon: 'home' },
  { label: 'Discover', to: '/discover', icon: 'search' },
  { label: 'Library', to: '/library', icon: 'library' },
  { label: 'Chat', to: '/chat', icon: 'chat' },
  { label: 'Agents', to: '/agents', icon: 'terminal' },
  { label: 'Compare', to: '/compare', icon: 'compare' },
  { label: 'System', to: '/system', icon: 'cpu' },
  { label: 'Settings', to: '/settings', icon: 'settings' }
]

const SYSTEM_ACTIONS: { label: string; to: string; icon: IconName }[] = [
  { label: 'Clean up disk', to: '/system?tab=disk', icon: 'trash' },
  { label: 'Show processes', to: '/system?tab=processes', icon: 'cpu' }
]

const AGENT_ACTIONS: { label: string; to: string }[] = [
  { label: 'New agent', to: '/agents?new=1' },
  { label: 'New Arena', to: '/agents?arena=1' }
]

const SOURCES = [
  { id: 'hf', label: 'Hugging Face' },
  { id: 'ollama', label: 'Ollama' },
  { id: 'modelscope', label: 'ModelScope' }
]

/** ⌘K: jump to pages, library models, chats (full-text), and catalog searches from one input. */
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate()
  const models = useModels()
  const chats = useChats()
  const runtime = useEvents((s) => s.runtime)
  const startChat = useStartChat()
  const folders = useAgentFolders()
  const launch = useLaunchAgent()
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(0)
  const query = useDebounced(q.trim(), 200)
  const listRef = useRef<HTMLDivElement>(null)

  const chatHits = useQuery({
    queryKey: ['chat-search', query],
    queryFn: () => api.get<ChatSearchHit[]>(`/api/chats/search?q=${encodeURIComponent(query)}`),
    enabled: query.length > 0
  })

  const items = useMemo<Item[]>(() => {
    const needle = q.trim().toLowerCase()
    const go = (to: string) => () => {
      navigate(to)
      onClose()
    }
    const out: Item[] = []

    for (const m of models.data ?? []) {
      if (m.is_embedding) continue
      if (needle && !`${m.display_name} ${m.repo} ${m.quant ?? ''}`.toLowerCase().includes(needle)) continue
      const live = runtime[m.id]?.state ?? (m.loaded ? (m.state ?? 'ready') : 'unloaded')
      out.push({
        key: `model-${m.id}`,
        group: 'Library',
        icon: 'chat',
        title: <>Chat with {m.display_name}</>,
        detail: `${m.quant ?? '—'} · ${formatBytes(m.size_bytes)}${m.has_vision ? ' · vision' : ''}`,
        hint: live === 'ready' ? <Led /> : live === 'loading' ? <Led color="warn" pulse /> : undefined,
        run: () => {
          // Close only once the chat exists, so the creating component stays mounted.
          void startChat.mutateAsync({ modelId: m.id }).then(onClose, onClose)
        }
      })
    }

    for (const f of folders.data ?? []) {
      const m = f.exists ? models.data?.find((x) => x.id === f.model_id) : undefined
      if (!m) continue
      const name = basename(f.path)
      if (needle && !`${harnessName(f.harness)} ${name} ${f.path} ${m.display_name}`.toLowerCase().includes(needle)) continue
      out.push({
        key: `agent-${f.path}`,
        group: 'Agents',
        icon: 'terminal',
        title: (
          <>
            Launch {harnessName(f.harness)} in {name}
          </>
        ),
        detail: `${m.display_name} · ${f.path}`,
        run: () => {
          // Close only once the session exists, so the launching component stays mounted.
          void launch
            .mutateAsync({ harness: f.harness, model_id: m.id, cwd: f.path })
            .then((s) => navigate(`/agents?session=${s.id}`))
            .then(onClose, onClose)
        }
      })
    }
    for (const a of AGENT_ACTIONS) {
      if (needle && !a.label.toLowerCase().includes(needle)) continue
      out.push({ key: `action-${a.to}`, group: 'Agents', icon: 'terminal', title: a.label, run: go(a.to) })
    }

    if (needle) {
      for (const s of SOURCES) {
        out.push({
          key: `src-${s.id}`,
          group: 'Discover',
          icon: 'search',
          title: (
            <>
              Find “{q.trim()}” on {s.label}
            </>
          ),
          run: go(`/discover?q=${encodeURIComponent(q.trim())}&source=${s.id}`)
        })
      }
      for (const h of chatHits.data ?? []) {
        out.push({
          key: `chat-${h.chat_id}`,
          group: 'Chats',
          icon: 'chat',
          title: h.title,
          detail: h.snippet.replace(/[[\]]/g, ''),
          run: go(`/chat/${h.chat_id}`)
        })
      }
      out.push({
        key: 'ask',
        group: 'Actions',
        icon: 'terminal',
        title: <>New chat: “{q.trim()}”</>,
        hint: <Kbd>⌘↵</Kbd>,
        run: () => {
          void startChat.mutateAsync({ initialMessage: q.trim() }).then(onClose, onClose)
        }
      })
    } else {
      for (const c of (chats.data ?? []).slice(0, 5)) {
        out.push({ key: `chat-${c.id}`, group: 'Recent chats', icon: 'chat', title: c.title, run: go(`/chat/${c.id}`) })
      }
    }

    for (const a of SYSTEM_ACTIONS) {
      if (needle && !a.label.toLowerCase().includes(needle)) continue
      out.push({ key: `action-${a.to}`, group: 'Actions', icon: a.icon, title: a.label, run: go(a.to) })
    }

    for (const p of PAGES) {
      if (needle && !p.label.toLowerCase().includes(needle)) continue
      out.push({ key: `page-${p.to}`, group: 'Go to', icon: p.icon, title: p.label, run: go(p.to) })
    }
    return out
  }, [q, models.data, runtime, chats.data, chatHits.data, folders.data, navigate, onClose, startChat, launch])

  const active = Math.min(sel, Math.max(0, items.length - 1))

  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active])

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') onClose()
    else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSel((i) => Math.min(items.length - 1, i + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSel((i) => Math.max(0, i - 1))
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      if (e.metaKey && q.trim()) items.find((i) => i.key === 'ask')?.run()
      else items[active]?.run()
    }
  }

  let lastGroup = ''
  return (
    <div className="fixed inset-0 z-50 flex justify-center bg-black/70 pt-[12vh] backdrop-blur-[2px]" onMouseDown={onClose}>
      <div
        className="tile flex h-fit max-h-[70vh] w-[680px] flex-col overflow-hidden shadow-[0_40px_120px_rgba(0,0,0,0.8)]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex h-14 items-center gap-3 border-b border-line px-5">
          <span className="font-mono text-[18px] text-signal">❯</span>
          <input
            autoFocus
            className="min-w-0 flex-1 bg-transparent text-[17px] tracking-[-0.01em] text-fg placeholder:text-mute focus:outline-none"
            placeholder="Jump to a model, chat, page — or ask"
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setSel(0)
            }}
            onKeyDown={onKeyDown}
          />
          {chatHits.isFetching && <Spinner className="h-3.5 w-3.5" />}
          <Kbd>esc</Kbd>
        </div>
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-2">
          {items.length === 0 && <div className="px-3 py-6 text-center text-[13px] text-mute">No matches.</div>}
          {items.map((it, idx) => {
            const header = it.group !== lastGroup
            lastGroup = it.group
            return (
              <div key={it.key}>
                {header && <div className="hud-label px-3 pb-1.5 pt-3">{it.group}</div>}
                <button
                  data-idx={idx}
                  onMouseEnter={() => setSel(idx)}
                  onClick={it.run}
                  className={`flex w-full items-center gap-3 rounded-[10px] px-3 py-2 text-left text-[13.5px] ${
                    idx === active ? 'bg-tile2 text-fg shadow-[inset_2px_0_0_#ff5b1a]' : 'text-[#c9cbc4]'
                  }`}
                >
                  <Icon name={it.icon} className={`h-4 w-4 ${idx === active ? 'text-signal' : 'text-mute'}`} />
                  <span className="min-w-0 flex-1 truncate">
                    {it.title}
                    {it.detail && <span className="ml-2 font-mono text-[10.5px] text-mute">{it.detail}</span>}
                  </span>
                  {it.hint}
                  {idx === active && <Kbd>↵</Kbd>}
                </button>
              </div>
            )
          })}
        </div>
        <div className="flex h-10 items-center gap-4 border-t border-line px-4 font-mono text-[10.5px] tracking-[0.06em] text-mute">
          <span className="flex items-center gap-1.5">
            <Kbd>↑↓</Kbd> navigate
          </span>
          <span className="flex items-center gap-1.5">
            <Kbd>↵</Kbd> open
          </span>
          <span className="flex items-center gap-1.5">
            <Kbd>⌘↵</Kbd> new chat with text
          </span>
          <span className="ml-auto">{items.length} results</span>
        </div>
      </div>
    </div>
  )
}
