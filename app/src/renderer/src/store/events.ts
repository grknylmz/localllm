import type { QueryClient } from '@tanstack/react-query'
import { create } from 'zustand'
import { api, stream } from '../api'
import { notifyAttention } from '../lib/agents'
import { sleep } from '../lib/format'
import { applyKnowledgeEvent } from '../lib/knowledge'
import type { Chat, CpuLevel, DaemonEvent, LiveMetrics, LoggedEvent, MlxStatus, RuntimeState, SystemSample } from '../types'

export interface DownloadProgress {
  done_bytes: number
  total_bytes: number
  bytes_per_sec: number
}

export interface RuntimeStatus {
  state: RuntimeState
  error: string | null
}

const LOG_MAX = 200
/** Live resource samples kept (10 min at one per 2 s). */
const SAMPLES_MAX = 300

interface EventsState {
  connected: boolean
  progress: Record<string, DownloadProgress>
  runtime: Record<string, RuntimeStatus>
  /** Daemon event log, oldest first: the daemon's recent ring plus everything received since. */
  log: LoggedEvent[]
  /** Whole-Mac resource samples, oldest first. */
  samples: SystemSample[]
  /** CPU performance levels and their core indices. */
  topology: CpuLevel[]
}

export const useEvents = create<EventsState>(() => ({
  connected: false,
  progress: {},
  runtime: {},
  log: [],
  samples: [],
  topology: []
}))

function appendLog(event: Exclude<DaemonEvent, { type: 'download.progress' } | { type: 'system.sample' }>): void {
  // Download status repeats while bytes flow; only log transitions.
  useEvents.setState((s) => {
    const last = s.log.at(-1)
    if (last && event.type === 'download.status' && last.type === 'download.status' && last.id === event.id && last.status === event.status) {
      return s
    }
    return { log: [...s.log, { ...event, ts: new Date().toISOString() }].slice(-LOG_MAX) }
  })
}

function handle(event: DaemonEvent, qc: QueryClient): void {
  // Indexing progress is shown on the Knowledge page, MLX install output in Settings and resource
  // samples on the System page, not in the event log.
  const quiet =
    event.type === 'knowledge.document' ||
    event.type === 'knowledge.collection' ||
    (event.type === 'mlx.install' && event.line !== undefined) ||
    event.type === 'agent.harnesses' ||
    event.type === 'agent.activity'
  if (event.type !== 'download.progress' && event.type !== 'system.sample' && !quiet) appendLog(event)
  switch (event.type) {
    case 'download.progress':
      useEvents.setState((s) => ({
        progress: {
          ...s.progress,
          [event.id]: {
            done_bytes: event.done_bytes,
            total_bytes: event.total_bytes,
            bytes_per_sec: event.bytes_per_sec
          }
        }
      }))
      break
    case 'download.status':
      if (event.status !== 'downloading') {
        useEvents.setState((s) => {
          const prev = s.progress[event.id]
          if (!prev) return s
          return { progress: { ...s.progress, [event.id]: { ...prev, bytes_per_sec: 0 } } }
        })
      }
      void qc.invalidateQueries({ queryKey: ['downloads'] })
      if (event.status === 'completed') void qc.invalidateQueries({ queryKey: ['models'] })
      break
    case 'model.added':
    case 'model.removed':
      void qc.invalidateQueries({ queryKey: ['models'] })
      void qc.invalidateQueries({ queryKey: ['runtime'] })
      void qc.invalidateQueries({ queryKey: ['system'] })
      void qc.invalidateQueries({ queryKey: ['model-insights'] })
      break
    case 'runtime.status':
      useEvents.setState((s) => ({
        runtime: { ...s.runtime, [event.model_id]: { state: event.state, error: event.error } }
      }))
      void qc.invalidateQueries({ queryKey: ['models'] })
      void qc.invalidateQueries({ queryKey: ['runtime'] })
      break
    case 'chat.completed':
      void qc.invalidateQueries({ queryKey: ['stats-recent'] })
      void qc.invalidateQueries({ queryKey: ['model-insights'] })
      break
    case 'mlx.install':
      if (event.line !== undefined) {
        const line = event.line
        qc.setQueryData<MlxStatus>(['mlx'], (s) => s && { ...s, installing: true, install_log: [...s.install_log, line].slice(-300) })
      }
      if (event.done) {
        void qc.invalidateQueries({ queryKey: ['mlx'] })
        void qc.invalidateQueries({ queryKey: ['catalog-detail'] })
      }
      break
    case 'chat.updated':
      qc.setQueryData<Chat[]>(['chats'], (list) => list?.map((c) => (c.id === event.id ? { ...c, title: event.title } : c)))
      break
    case 'knowledge.document':
      applyKnowledgeEvent(event, qc)
      break
    case 'knowledge.collection':
      void qc.invalidateQueries({ queryKey: ['collections'] })
      void qc.invalidateQueries({ queryKey: ['documents', event.collection_id] })
      break
    case 'system.sample':
      useEvents.setState((s) => ({ samples: [...s.samples, event.sample].slice(-SAMPLES_MAX) }))
      break
    case 'system.alert':
      if (event.kind === 'low_disk') void qc.invalidateQueries({ queryKey: ['storage'] })
      break
    case 'agent.session':
      void qc.invalidateQueries({ queryKey: ['agent-sessions'] })
      void qc.invalidateQueries({ queryKey: ['agent-folders'] })
      void qc.invalidateQueries({ queryKey: ['agent-arenas'] })
      break
    case 'agent.activity':
      void qc.invalidateQueries({ queryKey: ['agent-sessions'] })
      if (event.activity === 'attention') notifyAttention(event.id, qc)
      break
    case 'agent.harnesses':
      void qc.invalidateQueries({ queryKey: ['agent-harnesses'] })
      break
  }
}

async function loadRecentLog(): Promise<void> {
  try {
    const recent = await api.get<LoggedEvent[]>('/api/events/recent')
    useEvents.setState({ log: recent.slice(-LOG_MAX) })
  } catch {
    // The log is informational; a failed fetch leaves the live tail.
  }
}

async function loadLive(): Promise<void> {
  try {
    const live = await api.get<LiveMetrics>('/api/system/live')
    useEvents.setState({ samples: live.samples.slice(-SAMPLES_MAX), topology: live.topology })
  } catch {
    // Samples keep arriving on the stream; a failed backfill only shortens the chart.
  }
}

let started = false

/** Open the single global `/api/events` subscription; reconnects on failure. */
export function startEvents(qc: QueryClient): void {
  if (started) return
  started = true
  void (async () => {
    for (;;) {
      try {
        await stream<DaemonEvent>('/api/events', {
          method: 'GET',
          onOpen: () => {
            useEvents.setState({ connected: true })
            void loadRecentLog()
            void loadLive()
          },
          onEvent: (e) => handle(e, qc)
        })
      } catch {
        // fall through to reconnect
      }
      useEvents.setState({ connected: false })
      await sleep(2000)
      // Catch up on anything missed while disconnected.
      void qc.invalidateQueries({ queryKey: ['downloads'] })
      void qc.invalidateQueries({ queryKey: ['models'] })
      void qc.invalidateQueries({ queryKey: ['runtime'] })
    }
  })()
}
