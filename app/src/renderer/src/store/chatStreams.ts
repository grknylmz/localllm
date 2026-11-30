import type { QueryClient } from '@tanstack/react-query'
import { create } from 'zustand'
import { errorCode, errorMessage, streamChat } from '../api'
import { withApproval, type ToolRun } from '../components/ToolTrace'
import type { AttachmentRef, Stats } from '../types'

/** Wall-clock marks of an in-flight reply, for the live throughput and reasoning-time readouts. */
export interface Timing {
  startedAt: number
  /** delta + reasoning events received */
  events: number
  firstAt: number | null
  lastAt: number | null
  thinkStart: number | null
  thinkEnd: number | null
}

export interface PendingAssistant {
  content: string
  reasoning: string
  loading: boolean
  stats: Stats | null
  timing: Timing
  tools: ToolRun[]
  notices: string[]
}

export interface Pending {
  user: { content: string; attachments: AttachmentRef[] } | null
  assistant: PendingAssistant
  regenerate: boolean
  /** Edited user message: it and everything after are replaced by `user` + the new reply. */
  editId?: string
  /** Assistant message the in-flight reply continues (streamed onto it in place). */
  continueId?: string
}

/** Reasoning durations measured while streaming, by saved message id (the daemon doesn't store them). */
export const thinkingSeconds = new Map<string, number>()
/** Harness notices of replies streamed this session, by saved message id (not stored by the daemon). */
export const replyNotices = new Map<string, string[]>()

interface ChatStream {
  pending: Pending
  ctrl: AbortController
}

interface ChatStreamsState {
  /**
   * In-flight replies by chat id. They live outside the chat view, so a reply keeps streaming
   * (and the daemon keeps generating) after you switch chats or pages; only Stop aborts it.
   */
  streams: Record<string, ChatStream>
  /** Last reply failure by chat id; cleared when the chat's next reply starts. */
  errors: Record<string, string>
}

export const useChatStreams = create<ChatStreamsState>(() => ({ streams: {}, errors: {} }))

export function abortChatStream(chatId: string): void {
  useChatStreams.getState().streams[chatId]?.ctrl.abort()
}

function setChatError(chatId: string, message: string | null): void {
  useChatStreams.setState((s) => {
    const errors = { ...s.errors }
    if (message === null) delete errors[chatId]
    else errors[chatId] = message
    return { errors }
  })
}

/** Streams a reply into `streams[chatId]` until the daemon finishes it or Stop aborts it. */
export async function runChatStream({
  qc,
  chatId,
  path,
  body,
  initial,
  before,
  onRejected
}: {
  qc: QueryClient
  chatId: string
  path: string
  body: unknown
  initial: Pending
  /** Runs before the request, inside its error handling (lands pending param edits). */
  before?: () => Promise<unknown>
  /** The daemon refused the request (`model_lacks_vision` / `no_model`): hand the composer its input back. */
  onRejected?: () => void
}): Promise<void> {
  const ctrl = new AbortController()
  setChatError(chatId, null)
  useChatStreams.setState((s) => ({ streams: { ...s.streams, [chatId]: { pending: initial, ctrl } } }))
  const t: Timing = { ...initial.assistant.timing }
  let sawDelta = false
  const notices: string[] = []
  const mark = (reasoning: boolean) => {
    const now = Date.now()
    t.events += 1
    t.firstAt ??= now
    t.lastAt = now
    if (reasoning) {
      t.thinkStart ??= now
      t.thinkEnd = now
    } else if (!sawDelta && t.thinkStart !== null) {
      t.thinkEnd = now
    }
    if (!reasoning) sawDelta = true
    return { ...t }
  }
  const updateAssistant = (fn: (a: PendingAssistant) => PendingAssistant) =>
    useChatStreams.setState((s) => {
      const cur = s.streams[chatId]
      if (cur?.ctrl !== ctrl) return s
      return { streams: { ...s.streams, [chatId]: { ...cur, pending: { ...cur.pending, assistant: fn(cur.pending.assistant) } } } }
    })
  try {
    await before?.()
    await streamChat(path, body, ctrl.signal, (ev) => {
      switch (ev.type) {
        case 'status':
          updateAssistant((a) => ({ ...a, loading: ev.state === 'loading' }))
          break
        case 'delta': {
          const timing = mark(false)
          updateAssistant((a) => ({ ...a, loading: false, content: a.content + ev.content, timing }))
          break
        }
        case 'reasoning': {
          const timing = mark(true)
          updateAssistant((a) => ({ ...a, loading: false, reasoning: a.reasoning + ev.content, timing }))
          break
        }
        case 'tool_call':
          updateAssistant((a) => ({
            ...a,
            loading: false,
            tools: [...a.tools, { id: ev.id, name: ev.name, arguments: ev.arguments, result: null }]
          }))
          break
        case 'tool_result':
          updateAssistant((a) => {
            const i = a.tools.findLastIndex((r) => r.id === ev.tool.id && !r.result)
            const run = { id: ev.tool.id, name: ev.tool.name, arguments: ev.tool.arguments, result: ev.tool }
            return { ...a, tools: i < 0 ? [...a.tools, run] : a.tools.map((r, j) => (j === i ? { ...r, result: ev.tool } : r)) }
          })
          if (ev.tool.name.startsWith('note_')) void qc.invalidateQueries({ queryKey: ['notes', chatId] })
          break
        case 'tool_approval':
          updateAssistant((a) => ({ ...a, loading: false, tools: withApproval(a.tools, ev) }))
          break
        case 'notice':
          notices.push(ev.message)
          updateAssistant((a) => ({ ...a, notices: [...a.notices, ev.message] }))
          break
        case 'done':
          if (ev.message_id && t.thinkStart !== null && t.thinkEnd !== null) {
            thinkingSeconds.set(ev.message_id, (t.thinkEnd - t.thinkStart) / 1000)
          }
          if (ev.message_id && notices.length) replyNotices.set(ev.message_id, notices)
          updateAssistant((a) => ({ ...a, stats: ev.stats }))
          break
        case 'error':
          setChatError(chatId, ev.message)
          break
      }
    })
  } catch (err) {
    const code = errorCode(err)
    if (code === 'model_lacks_vision') {
      setChatError(chatId, 'The selected model does not support images. Remove image attachments or pick a vision model.')
    } else if (code === 'no_model') setChatError(chatId, 'Select a model for this chat first.')
    else setChatError(chatId, errorMessage(err))
    if (code === 'model_lacks_vision' || code === 'no_model') onRejected?.()
  } finally {
    // After Stop, the daemon notices the closed connection and saves the partial reply; give it a
    // moment so the refetch below includes it (the daemon also holds reads until the save lands).
    if (ctrl.signal.aborted) {
      const { promise, resolve } = Promise.withResolvers<void>()
      setTimeout(resolve, 250)
      await promise
    }
    // The chat view may be gone (the user left it): refetch even an inactive cache entry.
    await qc.invalidateQueries({ queryKey: ['messages', chatId], refetchType: 'all' })
    void qc.invalidateQueries({ queryKey: ['chats'] })
    void qc.invalidateQueries({ queryKey: ['chat-search'] })
    useChatStreams.setState((s) => {
      if (s.streams[chatId]?.ctrl !== ctrl) return s
      const streams = { ...s.streams }
      delete streams[chatId]
      return { streams }
    })
  }
}
