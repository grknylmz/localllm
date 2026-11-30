import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState, type Dispatch, type DragEvent, type ReactNode, type SetStateAction } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { useShallow } from 'zustand/react/shallow'
import { api, errorCode, errorMessage } from '../api'
import { AttachmentChip, AttachmentThumb } from '../components/Attachments'
import { ChatSections } from '../components/chat/ChatSections'
import { CHIP, Composer, chipTone } from '../components/Composer'
import { Icon } from '../components/Icon'
import { SidePanel, useSidePanel } from '../components/SidePanel'
import { Markdown } from '../components/Markdown'
import { StatsLine, ThinkingBlock } from '../components/MessageParts'
import { ViewLogsLink } from '../components/RuntimeHints'
import { ToolsMenu, type ToolKey } from '../components/chat/ToolsMenu'
import { ModelStatusLine, modelName } from '../components/chat/ModelStatusLine'
import { PermissionMenu, ToolSettingsTile } from '../components/chat/ToolSettings'
import { NotesTile } from '../components/chat/NotesTile'
import { ContextStrategySelect } from '../components/chat/ContextStrategySelect'
import { DeleteMessageAction, MessageAction, UserMessageActions } from '../components/chat/MessageActions'
import { MessageEditor } from '../components/chat/MessageEditor'
import { SourcesList, ToolGlyph, ToolTraceBlock, collectSources, runsFromTraces, type ToolRun } from '../components/ToolTrace'
import { Sparkline, StackBar } from '../components/telemetry'
import { BigNum, ErrorText, KvRow, LoadError, Slider, Spinner, Tile, TileLabel, inputClass } from '../components/ui'
import { useDefaultModelId, useStartChat } from '../lib/chats'
import { formatBytes } from '../lib/format'
import { footprint, useDebounced, useGpuUsage, useModels, useModelState } from '../lib/hooks'
import { useLatestSample } from '../lib/system'
import { abortChatStream, replyNotices, runChatStream, thinkingSeconds, useChatStreams, type Pending, type PendingAssistant, type Timing } from '../store/chatStreams'
import type { Attachment, AttachmentRef, Chat, ChatSearchHit, Message, Model, Params, Stats, ToolTrace } from '../types'
import { ModelLoadSettings } from './Library'

const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i
const TELEMETRY_KEY = 'chat.telemetry'
const LIST_KEY = 'chat.list'
/** Lime-tile caption/unit ink. */
const ON_LIVE = 'text-[rgba(9,10,9,0.55)]'

function useChats() {
  return useQuery({ queryKey: ['chats'], queryFn: () => api.get<Chat[]>('/api/chats') })
}

/** PATCH a chat and write the result into the cached chat list. */
function usePatchChat(chatId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: Partial<Pick<Chat, 'title' | 'model_id' | 'system_prompt' | 'params'>>) =>
      api.patch<Chat>(`/api/chats/${chatId}`, body),
    onSuccess: (chat) => {
      qc.setQueryData<Chat[]>(['chats'], (list) => list?.map((c) => (c.id === chat.id ? chat : c)))
    }
  })
}

const clock = (t: string | number) => new Date(t).toLocaleTimeString('en-GB', { hour12: false })

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
}

export default function ChatPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const chats = useChats()
  const models = useModels()
  const current = chats.data?.find((c) => c.id === id)

  const create = useMutation({
    mutationFn: () => {
      const modelId = current?.model_id ?? chats.data?.[0]?.model_id ?? models.data?.find((m) => !m.is_embedding)?.id
      return api.post<Chat>('/api/chats', modelId ? { model_id: modelId } : {})
    },
    onSuccess: (chat) => {
      qc.setQueryData<Chat[]>(['chats'], (list) => [chat, ...(list ?? [])])
      navigate(`/chat/${chat.id}`)
    }
  })

  const list = useSidePanel(LIST_KEY, 256, 180, 480)

  return (
    <div className="flex min-h-0 flex-1 gap-3 px-3.5 pb-3.5 pt-2">
      {list.open ? (
        <SidePanel panel={list} side="left">
          <ChatList activeId={id} onNew={() => create.mutate()} creating={create.isPending} onCollapse={() => list.setOpen(false)} />
        </SidePanel>
      ) : (
        <div className="flex shrink-0 flex-col items-center gap-1 rounded-tile border border-line bg-tile p-1.5">
          <button
            className="no-drag grid h-9 w-9 place-items-center rounded-xl text-[#b4b6af] transition-colors hover:bg-white/[0.05] hover:text-fg"
            onClick={() => list.setOpen(true)}
            title="Show chats"
            aria-label="Show chats"
          >
            <Icon name="sidebar" className="h-[17px] w-[17px]" />
          </button>
          <button
            className="no-drag grid h-9 w-9 place-items-center rounded-xl text-[#b4b6af] transition-colors hover:bg-white/[0.05] hover:text-fg disabled:opacity-50"
            onClick={() => create.mutate()}
            disabled={create.isPending}
            title="New chat"
            aria-label="New chat"
          >
            <Icon name="edit" className="h-[17px] w-[17px]" />
          </button>
        </div>
      )}
      {id && current ? (
        <ChatView key={id} chat={current} />
      ) : id && chats.isSuccess ? (
        <div className="flex min-w-0 flex-1 items-center justify-center text-[13px] text-mute">Chat not found.</div>
      ) : id ? (
        <div className="flex min-w-0 flex-1 items-center justify-center">
          <Spinner />
        </div>
      ) : (
        <Landing error={create.isError ? create.error : null} />
      )}
    </div>
  )
}

/** Panel of the conversation column. */
const PANEL = 'relative flex min-h-0 min-w-0 flex-1 flex-col rounded-tile border border-line bg-[#0d0f0d]'

/** Greeting above a centered composer (empty chat, no chat selected). */
function Greeting({ children }: { children: ReactNode }) {
  return (
    <div className="pb-7 text-center">
      <h2 className="text-[30px] font-semibold tracking-[-0.025em] text-fg">How can I help?</h2>
      <p className="mt-2 text-[14px] text-mute">{children}</p>
    </div>
  )
}

/** `/chat` without a chat: a composer that starts one with the picked model and sends the message. */
function Landing({ error }: { error: unknown }) {
  const models = useModels()
  const fallback = useDefaultModelId()
  const [picked, setPicked] = useState<string | null>(null)
  const modelId = picked ?? fallback
  const start = useStartChat()
  const dockRef = useRef<HTMLDivElement>(null)
  const failure = start.isError ? start.error : error
  return (
    <section className={`${PANEL} px-6`}>
      <div className="flex flex-1 flex-col justify-end">
        <Greeting>{modelId ? 'Start a new chat. Everything runs on this Mac.' : 'Download a chat model to get started.'}</Greeting>
      </div>
      <div className="flex-1">
        <div ref={dockRef} className="relative mx-auto w-full max-w-[780px]">
          <Composer
            autoFocus
            disabled={!modelId || start.isPending}
            streaming={false}
            placeholder={modelId ? 'Ask anything' : 'No chat model in your library yet'}
            onSend={(text) => start.mutate({ modelId, initialMessage: text })}
          />
          <ModelStatusLine models={models.data ?? []} value={modelId} onChange={setPicked} dockRef={dockRef} />
          {failure != null && (
            <div className="mt-3">
              <ErrorText>{errorMessage(failure)}</ErrorText>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}

function Snippet({ text }: { text: string }) {
  const parts = text.split(/(\[[^\]]*\])/)
  return (
    <span>
      {parts.map((p, i) =>
        p.startsWith('[') && p.endsWith(']') ? (
          <mark key={i} className="rounded-sm bg-live/15 px-0.5 text-live">
            {p.slice(1, -1)}
          </mark>
        ) : (
          <span key={i}>{p}</span>
        )
      )}
    </span>
  )
}

function ChatList({
  activeId,
  onNew,
  creating,
  onCollapse
}: {
  activeId?: string
  onNew: () => void
  creating: boolean
  onCollapse: () => void
}) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const chats = useChats()
  const live = useChatStreams(useShallow((s) => Object.keys(s.streams)))
  const [q, setQ] = useState('')
  const query = useDebounced(q.trim(), 300)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [newFolder, setNewFolder] = useState(false)

  const search = useQuery({
    queryKey: ['chat-search', query],
    queryFn: () => api.get<ChatSearchHit[]>(`/api/chats/search?q=${encodeURIComponent(query)}`),
    enabled: query.length > 0
  })

  const rename = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => api.patch<Chat>(`/api/chats/${id}`, { title }),
    onSuccess: (chat) => qc.setQueryData<Chat[]>(['chats'], (list) => list?.map((c) => (c.id === chat.id ? chat : c)))
  })

  const remove = useMutation({
    mutationFn: (id: string) => {
      abortChatStream(id)
      return api.del(`/api/chats/${id}`)
    },
    onSuccess: (_d, id) => {
      qc.setQueryData<Chat[]>(['chats'], (list) => list?.filter((c) => c.id !== id))
      void qc.invalidateQueries({ queryKey: ['chat-search'] })
      if (id === activeId) navigate('/chat')
    }
  })

  function startRename(c: Chat) {
    setRenaming(c.id)
    setRenameText(c.title)
  }

  function commitRename(id: string) {
    const title = renameText.trim()
    if (title) rename.mutate({ id, title })
    setRenaming(null)
  }

  return (
    <aside className="flex min-h-0 w-full flex-col rounded-tile border border-line bg-tile px-2 pb-2 pt-2">
      <div className="flex items-center gap-1">
        <button
          className="no-drag flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2.5 text-[13.5px] text-fg transition-colors hover:bg-white/[0.05] disabled:opacity-50"
          onClick={onNew}
          disabled={creating}
          title="New chat"
        >
          <Icon name="edit" className="h-[17px] w-[17px] shrink-0 text-[#b4b6af]" />
          New chat
        </button>
        <button
          className="no-drag grid h-9 w-9 shrink-0 place-items-center rounded-xl text-mute transition-colors hover:bg-white/[0.05] hover:text-fg"
          onClick={onCollapse}
          title="Hide chats"
          aria-label="Hide chats"
        >
          <Icon name="sidebar" className="h-[17px] w-[17px]" />
        </button>
      </div>
      <button
        className="no-drag flex h-9 items-center gap-2.5 rounded-xl px-2.5 text-[13.5px] text-[#b4b6af] transition-colors hover:bg-white/[0.05] hover:text-fg"
        onClick={() => {
          setQ('')
          setNewFolder(true)
        }}
        title="New folder"
      >
        <Icon name="folder" className="h-[17px] w-[17px]" />
        New folder
      </button>
      <label className="no-drag mx-0.5 mb-1 mt-2 flex h-9 shrink-0 items-center gap-2 rounded-xl bg-white/[0.04] px-2.5 transition-colors focus-within:bg-white/[0.07]">
        <Icon name="search" className="h-4 w-4 text-mute" />
        <input
          className="min-w-0 flex-1 bg-transparent text-[13px] text-fg placeholder:text-mute focus:outline-none"
          placeholder="Search chats…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {q && (
          <button type="button" className="text-mute transition-colors hover:text-fg" onClick={() => setQ('')} aria-label="Clear search">
            <Icon name="x" className="h-3.5 w-3.5" />
          </button>
        )}
      </label>
      <div className="min-h-0 flex-1 space-y-px overflow-y-auto pt-1">
        {query ? (
          search.isLoading ? (
            <div className="p-3">
              <Spinner />
            </div>
          ) : search.isError ? (
            <div className="p-2 text-[12px] text-fault">{errorMessage(search.error)}</div>
          ) : search.data?.length === 0 ? (
            <div className="px-3 py-2 text-[12.5px] text-mute">No matches.</div>
          ) : (
            search.data?.map((hit) => (
              <button
                key={hit.chat_id}
                onClick={() => navigate(`/chat/${hit.chat_id}`)}
                className={`block w-full rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-white/[0.04] ${
                  hit.chat_id === activeId ? 'bg-white/[0.07]' : ''
                }`}
              >
                <div className="truncate text-[13px] text-fg">{hit.title}</div>
                <div className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-mute">
                  <Snippet text={hit.snippet} />
                </div>
              </button>
            ))
          )
        ) : (
          <ChatSections
            chats={chats.data ?? []}
            newFolder={newFolder}
            setNewFolder={setNewFolder}
            renderRow={(c, _i, openMenu) => {
              const active = c.id === activeId
              return (
                <div
                  key={c.id}
                  className={`group flex items-center rounded-xl transition-colors ${
                    active ? 'bg-white/[0.07] text-fg' : 'text-[#b4b6af] hover:bg-white/[0.04] hover:text-fg'
                  }`}
                >
                  {renaming === c.id ? (
                    <input
                      autoFocus
                      className={inputClass('m-0.5 w-full rounded-lg py-1 text-[13px]')}
                      value={renameText}
                      onChange={(e) => setRenameText(e.target.value)}
                      onBlur={() => commitRename(c.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitRename(c.id)
                        if (e.key === 'Escape') setRenaming(null)
                      }}
                    />
                  ) : (
                    <>
                      <button
                        className="flex min-w-0 flex-1 items-center px-2.5 py-2 text-left text-[13.5px]"
                        onClick={() => navigate(`/chat/${c.id}`)}
                        onDoubleClick={() => startRename(c)}
                        title={c.title}
                      >
                        <span className="truncate">{c.title}</span>
                        {live.includes(c.id) && (
                          <span className="ml-auto shrink-0 pl-2" title="Replying…">
                            <span className="block h-1.5 w-1.5 animate-pulse rounded-full bg-live" />
                          </span>
                        )}
                      </button>
                      <div className="hidden shrink-0 items-center pr-1 group-hover:flex">
                        <button className="rounded-md p-1 text-mute transition-colors hover:text-fg" title="Rename" onClick={() => startRename(c)}>
                          <Icon name="edit" className="h-3.5 w-3.5" />
                        </button>
                        <button
                          className="rounded-md p-1 text-mute transition-colors hover:text-fault"
                          title="Delete"
                          onClick={() => window.confirm(`Delete "${c.title}"?`) && remove.mutate(c.id)}
                        >
                          <Icon name="trash" className="h-3.5 w-3.5" />
                        </button>
                        <button className="rounded-md p-1 text-mute transition-colors hover:text-fg" title="More" onClick={openMenu}>
                          <Icon name="more" className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )
            }}
          />
        )}
        {!query && chats.data?.length === 0 && <div className="px-3 py-2 text-[12.5px] text-mute">No chats yet.</div>}
      </div>
    </aside>
  )
}

function liveRate(t: Timing): number | null {
  if (t.firstAt === null || t.lastAt === null || t.lastAt <= t.firstAt) return null
  return t.events / ((t.lastAt - t.firstAt) / 1000)
}

function ChatView({ chat }: { chat: Chat }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const location = useLocation()
  const models = useModels()
  const model = models.data?.find((m) => m.id === chat.model_id) ?? null
  const { state, error: loadError } = useModelState(model)
  const patchChat = usePatchChat(chat.id)
  const messages = useQuery({
    queryKey: ['messages', chat.id],
    queryFn: () => api.get<Message[]>(`/api/chats/${chat.id}/messages`)
  })

  const run = useChatStreams((s) => s.streams[chat.id])
  const pending = run?.pending ?? null
  const streaming = run !== undefined
  const streamError = useChatStreams((s) => s.errors[chat.id] ?? null)
  const [localError, setError] = useState<string | null>(null)
  const error = localError ?? streamError
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [uploading, setUploading] = useState(0)
  const [dragOver, setDragOver] = useState(false)
  const side = useSidePanel(TELEMETRY_KEY, 300, 260, 560)
  const telemetry = side.open
  const [copiedId, setCopiedId] = useState<string | null>(null)
  // Sampling + tool params: the Sampler tile and the composer toggles edit one object, PATCHed whole.
  const [params, setParams] = useState<Params>(chat.params)
  const debouncedParams = useDebounced(params, 400)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const lastTopRef = useRef(0)
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => {})

  const branch = useMutation({
    mutationFn: (messageId: string) => api.post<Chat>(`/api/chats/${chat.id}/branch`, { message_id: messageId }),
    onSuccess: (c) => {
      qc.setQueryData<Chat[]>(['chats'], (list) => [c, ...(list ?? []).filter((x) => x.id !== c.id)])
      navigate(`/chat/${c.id}`)
    }
  })

  const removeMessage = useMutation({
    mutationFn: (messageId: string) => api.del(`/api/chats/${chat.id}/messages/${messageId}`),
    onSuccess: (_, messageId) => {
      qc.setQueryData<Message[]>(['messages', chat.id], (list) => list?.filter((m) => m.id !== messageId))
      void qc.invalidateQueries({ queryKey: ['chats'] })
      void qc.invalidateQueries({ queryKey: ['chat-search'] })
    }
  })
  const [editingId, setEditingId] = useState<string | null>(null)

  useEffect(() => {
    const el = scrollRef.current
    if (el && stickRef.current) el.scrollTop = el.scrollHeight
  }, [messages.data, pending])

  useEffect(() => {
    if (!copiedId) return
    const t = setTimeout(() => setCopiedId(null), 1500)
    return () => clearTimeout(t)
  }, [copiedId])

  useEffect(() => {
    if (JSON.stringify(debouncedParams) !== JSON.stringify(chat.params)) {
      patchChat.mutate({ params: debouncedParams })
    }
  }, [debouncedParams])

  function setToolParam(key: ToolKey, on: boolean | string[] | string | null) {
    const next = { ...params, [key]: on }
    setParams(next)
    patchChat.mutate({ params: next })
  }

  const visionOk = !!model?.has_vision

  function runStream(path: string, body: unknown, initial: Pending, restore?: Attachment[]) {
    stickRef.current = true
    setError(null)
    return runChatStream({
      qc,
      chatId: chat.id,
      path,
      body,
      initial,
      // Replies use the saved params; land a pending Sampler/toggle edit first.
      before: JSON.stringify(params) !== JSON.stringify(chat.params) ? () => patchChat.mutateAsync({ params }) : undefined,
      onRejected: restore ? () => setAttachments(restore) : undefined
    })
  }

  const blankAssistant = (): PendingAssistant => ({
    content: '',
    reasoning: '',
    loading: false,
    stats: null,
    timing: { startedAt: Date.now(), events: 0, firstAt: null, lastAt: null, thinkStart: null, thinkEnd: null },
    tools: [],
    notices: []
  })

  function send(text: string) {
    if (!chat.model_id) {
      setError('Select a model for this chat first.')
      return
    }
    if (uploading > 0) return
    const atts = attachments
    setAttachments([])
    void runStream(
      `/api/chats/${chat.id}/messages`,
      { content: text, attachment_ids: atts.map((a) => a.id) },
      {
        user: { content: text, attachments: atts.map(({ id, kind, name }) => ({ id, kind, name })) },
        assistant: blankAssistant(),
        regenerate: false
      },
      atts
    )
  }

  function regenerate() {
    void runStream(`/api/chats/${chat.id}/regenerate`, {}, { user: null, assistant: blankAssistant(), regenerate: true })
  }

  function saveEdit(m: Message, text: string, attachmentIds?: string[]) {
    setEditingId(null)
    const atts = attachmentIds ? m.attachments.filter((a) => attachmentIds.includes(a.id)) : m.attachments
    void runStream(
      `/api/chats/${chat.id}/messages/${m.id}/edit`,
      attachmentIds ? { content: text, attachment_ids: attachmentIds } : { content: text },
      { user: { content: text, attachments: atts }, assistant: blankAssistant(), regenerate: false, editId: m.id }
    )
  }

  function continueReply(m: Message) {
    void runStream(`/api/chats/${chat.id}/continue`, {}, { user: null, assistant: blankAssistant(), regenerate: false, continueId: m.id })
  }

  function copyReply(m: Message) {
    void navigator.clipboard.writeText(m.content).then(() => setCopiedId(m.id))
  }

  async function addAttachments(items: { name: string; upload: () => Promise<Attachment> }[]) {
    setError(null)
    for (const item of items) {
      if (IMAGE_EXT.test(item.name) && !visionOk) {
        setError(`${item.name}: images need a vision model. The current model can't see images.`)
        continue
      }
      setUploading((n) => n + 1)
      try {
        const att = await item.upload()
        if (att.kind === 'image' && !visionOk) {
          setError(`${att.name}: images need a vision model. The current model can't see images.`)
        } else {
          setAttachments((list) => [...list, att])
        }
      } catch (err) {
        const code = errorCode(err)
        if (code === 'unsupported_file') setError(`${item.name}: unsupported file type.`)
        else if (code === 'pdf_unreadable') setError(`${item.name}: could not extract text from this PDF.`)
        else setError(`${item.name}: ${errorMessage(err)}`)
      } finally {
        setUploading((n) => n - 1)
      }
    }
  }

  async function pickFiles() {
    const paths = await window.localllm.pickFiles()
    await addAttachments(
      paths.map((p) => ({ name: p.split('/').pop() ?? p, upload: () => api.attachFromPath(p) }))
    )
  }

  function onDrop(e: DragEvent) {
    e.preventDefault()
    setDragOver(false)
    const files = Array.from(e.dataTransfer.files)
    if (files.length) void addAttachments(files.map((f) => ({ name: f.name, upload: () => api.uploadFile(f) })))
  }

  function toggleTelemetry() {
    side.setOpen(!telemetry)
  }

  // Tools menu → "Tool behavior": open the side panel and bring the Tools tile into view.
  const [toolSettingsAsk, setToolSettingsAsk] = useState(0)
  function openToolSettings() {
    if (!telemetry) toggleTelemetry()
    setToolSettingsAsk((n) => n + 1)
  }
  useEffect(() => {
    if (toolSettingsAsk) document.querySelector('[data-tool-settings]')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [toolSettingsAsk])

  const list = (messages.data ?? []).filter((m) => m.role !== 'system')
  const lastAssistantIdx = list.map((m) => m.role).lastIndexOf('assistant')
  const editIdx = pending?.editId ? list.findIndex((m) => m.id === pending.editId) : -1
  const shown =
    editIdx >= 0 ? list.slice(0, editIdx) : pending?.regenerate && lastAssistantIdx === list.length - 1 ? list.slice(0, -1) : list
  const canRegenerate = !streaming && lastAssistantIdx >= 0 && lastAssistantIdx === shown.length - 1
  const lastReply = shown.findLast((m) => m.role === 'assistant') ?? null

  // Telemetry: this chat's reply stats (oldest → newest) plus the in-flight reply.
  const history = shown.flatMap((m) => (m.role === 'assistant' && m.stats ? [m.stats] : []))
  const pendingRate = pending ? (pending.assistant.stats?.tokens_per_sec ?? liveRate(pending.assistant.timing)) : null
  const series = pendingRate !== null ? [...history.map((s) => s.tokens_per_sec), pendingRate] : history.map((s) => s.tokens_per_sec)
  const latestStats = pending?.assistant.stats ?? history.at(-1) ?? null
  const rate = pending ? pendingRate : (history.at(-1)?.tokens_per_sec ?? null)
  const pt = pending?.assistant.timing
  const ttftMs = pending
    ? (pending.assistant.stats?.ttft_ms ?? (pt && pt.firstAt !== null ? pt.firstAt - pt.startedAt : null))
    : (history.at(-1)?.ttft_ms ?? null)

  // Initial message handed over by Home / ⌘K: send it once the chat has a model. Deferred a tick so
  // StrictMode's double-run effect sends it once.
  const initialMessage = (location.state as { initialMessage?: unknown } | null)?.initialMessage
  useEffect(() => {
    if (typeof initialMessage !== 'string' || !initialMessage.trim() || !chat.model_id) return
    const t = setTimeout(() => {
      navigate(location.pathname, { replace: true, state: null })
      send(initialMessage)
    }, 0)
    return () => clearTimeout(t)
  }, [initialMessage, chat.model_id])

  // Keyboard: C copy / R regenerate / B branch the last reply (outside text fields); ⌘U attach.
  useEffect(() => {
    keyHandler.current = (e) => {
      if (e.defaultPrevented || e.repeat) return
      const mod = e.metaKey || e.ctrlKey
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'u') {
        e.preventDefault()
        void pickFiles()
        return
      }
      if (mod || e.altKey || isEditable(e.target)) return
      if (e.key === 'c' && lastReply) {
        e.preventDefault()
        copyReply(lastReply)
      } else if (e.key === 'r' && canRegenerate) {
        e.preventDefault()
        regenerate()
      } else if (e.key === 'b' && lastReply && !branch.isPending) {
        e.preventDefault()
        branch.mutate(lastReply.id)
      }
    }
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandler.current(e)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Reply author: `Qwen3-0.6B-GGUF Q4_K_M` → `Qwen3-0.6B`.
  const who = model ? modelName(model) : 'Assistant'
  const empty = !messages.isPending && shown.length === 0 && !pending
  const searchOn = params.web_search === true
  const dockRef = useRef<HTMLDivElement>(null)

  return (
    <>
      <section
        className={PANEL}
        onDragOver={(e) => {
          e.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDragOver(false)
        }}
        onDrop={onDrop}
      >
        <header className="relative z-10 flex shrink-0 items-center gap-2.5 py-3 pl-6 pr-3.5">
          <h1 className="min-w-0 flex-1 truncate text-[14.5px] font-semibold tracking-[-0.01em] text-[#e2e3dd]">{chat.title}</h1>
          <div className="no-drag flex shrink-0 items-center gap-2">
            <button
              type="button"
              className={`grid h-8 w-8 place-items-center rounded-lg transition-colors ${
                telemetry ? 'bg-white/[0.07] text-fg' : 'text-mute hover:bg-white/[0.05] hover:text-fg'
              }`}
              onClick={toggleTelemetry}
              title="Chat settings"
              aria-pressed={telemetry}
            >
              <Icon name="settings" className="h-4 w-4" />
            </button>
          </div>
        </header>

        <div
          ref={scrollRef}
          // `relative`: absolutely positioned descendants (sr-only action labels) must be clipped by this
          // scroller; with the panel as their containing block they overflow it and scroll the whole window.
          className={`relative min-h-0 flex-1 overflow-y-auto ${empty ? 'flex flex-col justify-end' : ''}`}
          onScroll={(e) => {
            const el = e.currentTarget
            // Any upward move (wheel, trackpad, scrollbar, keys) stops following a streaming reply;
            // getting back near the bottom resumes it. Auto-scrolls only ever move down; a move up
            // that ends at the very bottom is the browser clamping after content shrank.
            const up = el.scrollTop < lastTopRef.current
            lastTopRef.current = el.scrollTop
            const gap = el.scrollHeight - el.scrollTop - el.clientHeight
            stickRef.current = gap < 2 || (!up && gap < 80)
          }}
        >
          <div className="mx-auto w-full max-w-[780px] px-6 pb-4 pt-2">
            {model && state === 'error' && (
              <div className="mb-6">
                <LoadError error={loadError} modelId={model.id} />
              </div>
            )}
            {messages.isPending && (
              <div className="flex justify-center pt-16">
                <Spinner />
              </div>
            )}
            {empty && (
              <Greeting>
                {!chat.model_id ? (
                  'Pick a model below to start chatting.'
                ) : model ? (
                  <>
                    Chatting with <span className="text-[#d0d1cb]">{who}</span>
                    {state === 'unloaded' && ' · it loads with your first message'}
                  </>
                ) : (
                  'This chat’s model is no longer in your library. Pick another below.'
                )}
              </Greeting>
            )}
            {shown.map((m, i) => {
              if (m.role === 'user') {
                return editingId === m.id ? (
                  <div key={m.id} className="mb-7">
                    <MessageEditor
                      content={m.content}
                      attachments={m.attachments}
                      disabled={streaming}
                      onSave={(text, ids) => saveEdit(m, text, ids)}
                      onCancel={() => setEditingId(null)}
                    />
                  </div>
                ) : (
                  <UserMessage
                    key={m.id}
                    time={clock(m.created_at)}
                    content={m.content}
                    attachments={m.attachments}
                    actions={
                      <UserMessageActions
                        disabled={streaming || removeMessage.isPending}
                        onEdit={chat.model_id ? () => setEditingId(m.id) : undefined}
                        onDelete={() => removeMessage.mutate(m.id)}
                      />
                    }
                  />
                )
              }
              // A continuation streams onto the reply it extends.
              const cont = pending?.continueId === m.id ? pending.assistant : null
              const isLast = i === lastAssistantIdx && i === shown.length - 1
              return (
                <AssistantMessage
                  key={m.id}
                  who={who}
                  time={clock(m.created_at)}
                  content={cont ? m.content + cont.content : m.content}
                  reasoning={(m.reasoning ?? '') + (cont?.reasoning ?? '')}
                  thinkSeconds={thinkingSeconds.get(m.id) ?? null}
                  traces={m.tools}
                  notices={cont ? cont.notices : replyNotices.get(m.id)}
                  stats={cont?.stats ?? m.stats}
                  tokens={m.stats?.tokens ?? null}
                  latest={isLast}
                  streaming={!!cont && streaming}
                  loading={cont?.loading}
                  copied={copiedId === m.id}
                  onCopy={() => copyReply(m)}
                  onRegenerate={canRegenerate && i === lastAssistantIdx ? regenerate : undefined}
                  onBranch={branch.isPending ? undefined : () => branch.mutate(m.id)}
                  onContinue={isLast && !streaming && chat.model_id && m.content.trim() ? () => continueReply(m) : undefined}
                  onDelete={streaming || removeMessage.isPending ? undefined : () => removeMessage.mutate(m.id)}
                />
              )
            })}
            {pending?.user && (
              <UserMessage
                time={clock(pending.assistant.timing.startedAt)}
                content={pending.user.content}
                attachments={pending.user.attachments}
              />
            )}
            {pending && !pending.continueId && (
              <AssistantMessage
                who={who}
                time={clock(pending.assistant.timing.startedAt)}
                content={pending.assistant.content}
                reasoning={pending.assistant.reasoning}
                thinkSeconds={
                  pt && pt.thinkStart !== null && pt.thinkEnd !== null ? (pt.thinkEnd - pt.thinkStart) / 1000 : null
                }
                stats={pending.assistant.stats}
                runs={pending.assistant.tools}
                notices={pending.assistant.notices}
                tokens={pending.assistant.stats?.tokens ?? (pt && pt.events > 0 ? pt.events : null)}
                latest
                streaming={streaming}
                loading={pending.assistant.loading}
              />
            )}
            {(error || branch.isError || removeMessage.isError || patchChat.isError) && (
              <div className="space-y-2 pb-2">
                {error && <ErrorText>{error}</ErrorText>}
                {error && model && error.startsWith('This model could not be loaded') && <ViewLogsLink modelId={model.id} />}
                {branch.isError && <ErrorText>{errorMessage(branch.error)}</ErrorText>}
                {removeMessage.isError && <ErrorText>{errorMessage(removeMessage.error)}</ErrorText>}
                {patchChat.isError && <ErrorText>{errorMessage(patchChat.error)}</ErrorText>}
              </div>
            )}
          </div>
        </div>

        <div className={`px-6 pb-5 ${empty ? 'flex-1' : 'shrink-0'}`}>
          <div ref={dockRef} className="relative mx-auto w-full max-w-[780px]">
            <Composer
              autoFocus
              disabled={!chat.model_id || uploading > 0}
              streaming={streaming}
              allowEmpty={attachments.length > 0}
              placeholder={chat.model_id ? `Message ${who}…` : 'Pick a model to start'}
              onSend={send}
              onStop={() => abortChatStream(chat.id)}
              actions={
                <>
                  <button
                    type="button"
                    className={`${CHIP} w-8 justify-center !px-0 ${chipTone(false)}`}
                    aria-label="Attach files"
                    title={visionOk ? 'Attach files or images (⌘U)' : 'Attach files (⌘U; images require a vision model)'}
                    onClick={() => void pickFiles()}
                  >
                    <Icon name="plus" className="h-[18px] w-[18px]" />
                  </button>
                  <PermissionMenu params={params} onChange={(mode) => setToolParam('tool_approval', mode)} />
                  <button
                    type="button"
                    aria-pressed={searchOn}
                    className={`${CHIP} ${chipTone(searchOn)}`}
                    title={searchOn ? 'Web search is on: the model may search and read pages' : 'Let the model search the web and cite sources'}
                    onClick={() => setToolParam('web_search', !searchOn)}
                  >
                    <ToolGlyph name="globe" className="h-[15px] w-[15px]" />
                    Search
                  </button>
                  <ToolsMenu params={params} onChange={setToolParam} onSettings={openToolSettings} />
                </>
              }
              top={
                attachments.length > 0 || uploading > 0 ? (
                  <div className="flex flex-wrap gap-2 px-4 pt-3">
                    {attachments.map((a) => (
                      <AttachmentChip
                        key={a.id}
                        att={a}
                        note={a.truncated ? 'truncated to 100k chars' : undefined}
                        onRemove={() => setAttachments((list) => list.filter((x) => x.id !== a.id))}
                      />
                    ))}
                    {uploading > 0 && (
                      <div className="flex items-center gap-2 px-2 text-[12px] text-mute">
                        <Spinner className="h-3 w-3" /> Uploading…
                      </div>
                    )}
                  </div>
                ) : undefined
              }
            />
            <ModelStatusLine
              models={models.data ?? []}
              value={chat.model_id}
              onChange={(id) => patchChat.mutate({ model_id: id })}
              lastRate={rate}
              dockRef={dockRef}
            />
          </div>
        </div>

        {dragOver && (
          <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-1 rounded-tile bg-live/[0.05] text-[14px] text-live ring-2 ring-inset ring-live/50">
            <Icon name="clip" className="mb-1 h-6 w-6" />
            <div>Drop files to attach</div>
            {!visionOk && <div className="text-[12px] text-live/70">Images need a vision model</div>}
          </div>
        )}
      </section>

      {telemetry && (
        <SidePanel panel={side} side="right">
          <aside className="flex min-h-0 w-full flex-col gap-3 overflow-y-auto">
            <ThroughputTile rate={rate} live={streaming} series={series} ttftMs={ttftMs} />
            <ContextTile stats={latestStats} ctx={model?.load_ctx ?? null} />
            <NotesTile chatId={chat.id} enabled={params.notes !== false} />
            <SamplerTile chat={chat} params={params} setParams={setParams} />
            <ToolSettingsTile params={params} setParams={setParams} onApproval={(mode) => setToolParam('tool_approval', mode)} />
            <MemoryTile model={model} />
          </aside>
        </SidePanel>
      )}
    </>
  )
}

function UserMessage({
  time,
  content,
  attachments,
  actions
}: {
  time: string
  content: string
  attachments: AttachmentRef[]
  actions?: ReactNode
}) {
  return (
    <div className="group mb-7 flex flex-col items-end pl-[12%]">
      {attachments.length > 0 && (
        <div className="mb-2 flex flex-wrap justify-end gap-2">
          {attachments.map((a) =>
            a.kind === 'image' ? (
              <AttachmentThumb key={a.id} id={a.id} className="h-32 w-32 rounded-2xl" />
            ) : (
              <AttachmentChip key={a.id} att={a} />
            )
          )}
        </div>
      )}
      {content && (
        <div title={time} className="whitespace-pre-wrap rounded-[22px] bg-white/[0.075] px-4 py-2.5 text-[15px] leading-[1.6] text-fg">
          {content}
        </div>
      )}
      {actions}
    </div>
  )
}

function AssistantMessage({
  who,
  time,
  content,
  reasoning,
  thinkSeconds,
  stats,
  tokens,
  runs,
  traces,
  notices,
  latest = false,
  streaming = false,
  loading = false,
  copied = false,
  onCopy,
  onRegenerate,
  onBranch,
  onContinue,
  onDelete
}: {
  who: string
  time: string
  content: string
  reasoning: string
  thinkSeconds: number | null
  stats: Stats | null
  tokens: number | null
  /** Tool calls of the reply in flight… */
  runs?: ToolRun[]
  /** …or of a saved reply. */
  traces?: ToolTrace[]
  notices?: string[]
  /** The newest reply keeps its actions visible; older ones show them on hover. */
  latest?: boolean
  streaming?: boolean
  loading?: boolean
  copied?: boolean
  onCopy?: () => void
  onRegenerate?: () => void
  onBranch?: () => void
  onContinue?: () => void
  onDelete?: () => void
}) {
  const tools = useMemo(() => runs ?? runsFromTraces(traces ?? []), [runs, traces])
  const sources = useMemo(() => collectSources(tools), [tools])
  const toolRunning = streaming && tools.some((r) => !r.result)
  return (
    <div className="group mb-8">
      <div className="mb-2.5 flex items-center gap-2 text-[12.5px]">
        <span className="grid h-6 w-6 place-items-center rounded-full bg-live/10 text-live">
          <Icon name="sparkle" className="h-3.5 w-3.5" strokeWidth={2} />
        </span>
        <span className="font-medium text-[#d0d1cb]">{who}</span>
        <span className="tabular-nums text-dim">{time}</span>
        {streaming && tokens != null && <span className="tabular-nums text-dim">· {tokens.toLocaleString()} tokens</span>}
      </div>
      {loading && (
        <div className="mb-3 flex items-center gap-2 text-[13px] text-warn">
          <Spinner className="h-3 w-3" /> Loading model…
        </div>
      )}
      {reasoning && <ThinkingBlock text={reasoning} active={streaming && !content && !toolRunning} seconds={thinkSeconds} />}
      <ToolTraceBlock runs={tools} notices={notices} live={streaming} />
      {content ? (
        <Markdown sources={sources.length ? sources : undefined}>{content}</Markdown>
      ) : (
        streaming &&
        !loading &&
        !reasoning &&
        !toolRunning && (
          <span className="flex h-6 items-center gap-1" aria-label="Waiting for reply">
            {[0, 150, 300].map((d) => (
              <span key={d} className="h-1.5 w-1.5 animate-pulse rounded-full bg-fg/70" style={{ animationDelay: `${d}ms` }} />
            ))}
          </span>
        )
      )}
      <SourcesList sources={sources} />
      {(onCopy || stats) && (
        <div
          className={`-ml-1.5 mt-2 flex flex-wrap items-center gap-0.5 transition-opacity focus-within:opacity-100 group-hover:opacity-100 ${
            latest || copied ? '' : 'opacity-0'
          }`}
        >
          {onCopy && (
            <MessageAction icon={copied ? 'check' : 'copy'} showLabel={copied} onClick={onCopy} title="Copy reply (C)">
              {copied ? 'Copied' : 'Copy'}
            </MessageAction>
          )}
          {onRegenerate && (
            <MessageAction icon="refresh" onClick={onRegenerate} title="Regenerate reply (R)">
              Regenerate
            </MessageAction>
          )}
          {onBranch && (
            <MessageAction icon="branch" onClick={onBranch} title="Branch a new chat from here (B)">
              Branch
            </MessageAction>
          )}
          {onContinue && (
            <MessageAction icon="play" onClick={onContinue} title="Continue reply">
              Continue
            </MessageAction>
          )}
          {onDelete && <DeleteMessageAction onDelete={onDelete} />}
          {stats && (
            <div className="ml-auto pl-3">
              <StatsLine stats={stats} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ThroughputTile({ rate, live, series, ttftMs }: { rate: number | null; live: boolean; series: number[]; ttftMs: number | null }) {
  const peak = series.length ? Math.max(...series) : null
  const avg = series.length ? series.reduce((a, b) => a + b, 0) / series.length : null
  const fmt = (v: number | null) => (v === null ? '—' : v.toFixed(1))
  return (
    <Tile live className="shrink-0 px-[18px] py-3.5">
      <TileLabel
        className={ON_LIVE}
        icon={<Icon name="bolt" className="h-3.5 w-3.5" />}
        right={
          live ? (
            <>
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#090a09]" />
              LIVE
            </>
          ) : undefined
        }
      >
        Throughput
      </TileLabel>
      <BigNum value={fmt(rate)} unit="TOK/S" className="mt-2 text-[46px]" unitClassName={ON_LIVE} />
      <Sparkline values={series} stroke="#090a09" height={36} className="mt-1.5" />
      <div className={`mt-1.5 font-mono text-[10px] tracking-[0.08em] tabular-nums ${ON_LIVE}`}>
        PEAK {fmt(peak)} · AVG {fmt(avg)} · TTFT {ttftMs === null ? '—' : `${(ttftMs / 1000).toFixed(2)} S`}
      </div>
    </Tile>
  )
}

function ContextTile({ stats, ctx }: { stats: Stats | null; ctx: number | null }) {
  const prompt = stats?.prompt_tokens ?? null
  const reply = stats?.tokens ?? null
  const used = prompt !== null && reply !== null ? prompt + reply : null
  const pct = used !== null && ctx ? (used / ctx) * 100 : null
  const parts =
    used !== null && ctx
      ? [
          { value: prompt ?? 0, className: 'bg-fg' },
          { value: reply ?? 0, className: 'bg-signal' }
        ]
      : []
  return (
    <Tile className="shrink-0 px-[18px] py-3.5">
      <TileLabel right={pct === null ? '—' : `${pct.toFixed(1)}%`}>Context window</TileLabel>
      <BigNum
        value={used === null ? '—' : used.toLocaleString()}
        unit={`/ ${ctx ? ctx.toLocaleString() : '—'}`}
        className="mt-2 text-[30px]"
      />
      <StackBar className="mt-2.5 h-2.5" total={ctx ?? 0} parts={parts} />
      <div className="mt-2.5 flex gap-3.5 font-mono text-[10px] tracking-[0.06em] text-mute">
        <span className="flex items-center gap-1.5">
          <i className="h-[7px] w-[7px] rounded-[1px] bg-fg" />
          PROMPT {prompt === null ? '—' : prompt.toLocaleString()}
        </span>
        <span className="flex items-center gap-1.5">
          <i className="h-[7px] w-[7px] rounded-[1px] bg-signal" />
          REPLY {reply === null ? '—' : reply.toLocaleString()}
        </span>
      </div>
    </Tile>
  )
}

const PARAM_SLIDERS: { key: keyof Params & string; label: string; min: number; max: number; step: number }[] = [
  { key: 'temperature', label: 'Temperature', min: 0, max: 2, step: 0.05 },
  { key: 'top_p', label: 'Top P', min: 0, max: 1, step: 0.01 },
  { key: 'top_k', label: 'Top K', min: 0, max: 200, step: 1 },
  { key: 'min_p', label: 'Min P', min: 0, max: 1, step: 0.01 },
  { key: 'repeat_penalty', label: 'Repeat penalty', min: 0.8, max: 2, step: 0.01 }
]

/** System prompt (saved on blur) and sampling params (owned by ChatView, debounced PATCH). */
function SamplerTile({
  chat,
  params,
  setParams
}: {
  chat: Chat
  params: Params
  setParams: Dispatch<SetStateAction<Params>>
}) {
  const patchChat = usePatchChat(chat.id)
  const [system, setSystem] = useState(chat.system_prompt)

  const unlimited = params.max_tokens === -1

  return (
    <Tile className="shrink-0 gap-4 px-[18px] py-3.5">
      <TileLabel>Sampler</TileLabel>
      <label className="block">
        <div className="mb-1.5 font-mono text-[10px] tracking-[0.14em] text-mute">System prompt</div>
        <textarea
          className={inputClass('h-24 w-full resize-y text-[12.5px] leading-snug')}
          value={system}
          placeholder="You are a helpful assistant."
          onChange={(e) => setSystem(e.target.value)}
          onBlur={() => system !== chat.system_prompt && patchChat.mutate({ system_prompt: system })}
        />
      </label>
      <div className="space-y-3">
        {PARAM_SLIDERS.map((s) => (
          <Slider
            key={s.key}
            label={s.label}
            min={s.min}
            max={s.max}
            step={s.step}
            value={Number(params[s.key] ?? s.min)}
            onChange={(v) => setParams((p) => ({ ...p, [s.key]: v }))}
            format={(v) => (s.step >= 1 ? String(v) : v.toFixed(2))}
          />
        ))}
      </div>
      <div>
        <div className="mb-1.5 flex items-center justify-between font-mono text-[11px]">
          <span className="uppercase tracking-[0.08em] text-mute">Max tokens</span>
          <label className="flex items-center gap-1.5 text-fg">
            <input
              type="checkbox"
              className="accent-live"
              checked={unlimited}
              onChange={(e) => setParams((p) => ({ ...p, max_tokens: e.target.checked ? -1 : 2048 }))}
            />
            Unlimited
          </label>
        </div>
        {!unlimited && (
          <input
            type="number"
            min={1}
            className={inputClass('w-full font-mono tabular-nums')}
            value={params.max_tokens}
            onChange={(e) => setParams((p) => ({ ...p, max_tokens: Math.max(1, Number(e.target.value) || 1) }))}
          />
        )}
      </div>
      <ContextStrategySelect value={params.context_strategy} onChange={(v) => setParams((p) => ({ ...p, context_strategy: v }))} />
      {patchChat.isError && <ErrorText>{errorMessage(patchChat.error)}</ErrorText>}
    </Tile>
  )
}

function MemoryTile({ model }: { model: Model | null }) {
  const gpu = useGpuUsage()
  const kv = model ? footprint(model).kv : 0
  const usage = useLatestSample()?.models.find((m) => m.model_id === model?.id)
  return (
    <Tile className="shrink-0 px-[18px] py-3.5">
      <TileLabel className="mb-1">Memory · this model</TileLabel>
      {model ? (
        <>
          <div className="divide-y divide-dashed divide-[#22251f]">
            <KvRow k="WEIGHTS">{formatBytes(model.size_bytes)}</KvRow>
            <KvRow k="KV CACHE">
              {kv > 0 ? (
                <>
                  {formatBytes(kv)} <span className="text-mute">EST</span>
                </>
              ) : (
                '—'
              )}
            </KvRow>
            <KvRow k="HEADROOM">
              <span className="text-live">{gpu.budget > 0 ? formatBytes(Math.max(0, gpu.budget - gpu.used)) : '—'}</span>
            </KvRow>
            {usage && (
              <>
                <KvRow k="PROCESS CPU">{usage.cpu_pct.toFixed(0)}%</KvRow>
                <KvRow k="PROCESS RSS">{formatBytes(usage.rss_bytes)}</KvRow>
              </>
            )}
          </div>
          <div className="mt-2 border-t border-line pt-3.5">
            <ModelLoadSettings key={`${model.id}:${model.load_ctx}:${model.load_ngl}`} model={model} />
          </div>
        </>
      ) : (
        <div className="py-2 font-mono text-[11px] text-mute">No model selected.</div>
      )}
    </Tile>
  )
}
