import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { create } from 'zustand'
import { api } from '../api'
import type { AgentFit, AgentFolder, AgentSession, Arena, FileDiff, Harness, SessionChanges } from '../types'

export function useHarnesses() {
  return useQuery({ queryKey: ['agent-harnesses'], queryFn: () => api.get<Harness[]>('/api/agents/harnesses') })
}

export function useAgentSessions() {
  return useQuery({ queryKey: ['agent-sessions'], queryFn: () => api.get<AgentSession[]>('/api/agents/sessions') })
}

export function useAgentFolders() {
  return useQuery({ queryKey: ['agent-folders'], queryFn: () => api.get<AgentFolder[]>('/api/agents/folders') })
}

export interface LaunchRequest {
  harness: string
  model_id: string
  cwd: string
  /** Typed into the harness once it has started. */
  prompt?: string
  /** Session to stop once the new one runs ("Relaunch with…"). */
  replace?: string
}

/** Starts an agent session in a folder; resolves with the new session. */
export function useLaunchAgent() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (req: LaunchRequest) => api.post<AgentSession>('/api/agents/sessions', { ...req, cols: 120, rows: 32 }),
    onSuccess: (s) => {
      // Listed right away, so a pane showing it isn't taken for a stale one before the refetch.
      qc.setQueryData<AgentSession[]>(['agent-sessions'], (list) => [s, ...(list ?? []).filter((x) => x.id !== s.id)])
      void qc.invalidateQueries({ queryKey: ['agent-sessions'] })
      void qc.invalidateQueries({ queryKey: ['agent-folders'] })
      void qc.invalidateQueries({ queryKey: ['agent-arenas'] })
    }
  })
}

/** Runs a harness's install command in a terminal session; resolves with that session. */
export function useInstallHarness() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.post<AgentSession>(`/api/agents/harnesses/${id}/install`, { cols: 120, rows: 32 }),
    onSuccess: (s) => {
      qc.setQueryData<AgentSession[]>(['agent-sessions'], (list) => [s, ...(list ?? []).filter((x) => x.id !== s.id)])
      void qc.invalidateQueries({ queryKey: ['agent-sessions'] })
    }
  })
}

/** Arenas with per-lane diff stats; polled while any exist so the stats stay live. */
export function useArenas() {
  return useQuery({
    queryKey: ['agent-arenas'],
    queryFn: () => api.get<Arena[]>('/api/agents/arenas'),
    refetchInterval: (q) => ((q.state.data?.length ?? 0) > 0 ? 5000 : false)
  })
}

export interface ArenaRequest {
  cwd: string
  prompt: string
  lanes: { harness: string; model_id: string }[]
}

function useArenaMutation<T, R>(fn: (arg: T) => Promise<R>) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: fn,
    // Awaited (the mutate callbacks run after it), so new lane sessions are listed before they are shown.
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ['agent-sessions'] }),
        qc.invalidateQueries({ queryKey: ['agent-arenas'] })
      ])
  })
}

export function useCreateArena() {
  return useArenaMutation((req: ArenaRequest) => api.post<Arena>('/api/agents/arenas', { ...req, cols: 120, rows: 32 }))
}

/** Squash-merges a lane into the repository (staged) and deletes the arena. */
export function useKeepLane() {
  return useArenaMutation(({ arena, lane }: { arena: string; lane: number }) =>
    api.post<{ ok: boolean; repo: string }>(`/api/agents/arenas/${arena}/keep`, { lane })
  )
}

export function useDiscardArena() {
  return useArenaMutation((arena: string) => api.del(`/api/agents/arenas/${arena}`))
}

export function useSessionChanges(id: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['agent-changes', id],
    queryFn: () => api.get<SessionChanges>(`/api/agents/sessions/${id}/changes`),
    enabled: enabled && !!id,
    refetchInterval: 3000
  })
}

export function useSessionDiff(id: string, path: string) {
  return useQuery({
    queryKey: ['agent-diff', id, path],
    queryFn: () => api.get<FileDiff>(`/api/agents/sessions/${id}/diff?path=${encodeURIComponent(path)}`)
  })
}

/** Memory-guard verdict for running agents on `modelIds` next to the running sessions. */
export function useAgentFit(modelIds: string[]) {
  const ids = [...new Set(modelIds)].sort()
  return useQuery({
    queryKey: ['agent-fit', ids],
    queryFn: () => api.post<AgentFit>('/api/agents/fit', { model_ids: ids }),
    enabled: ids.length > 0
  })
}

/** Types `text` into a session and presses Enter. */
export function sendInput(id: string, text: string): Promise<unknown> {
  return api.post(`/api/agents/sessions/${id}/input`, { text })
}

/** Clears a session's `attention` state. */
export function markSeen(id: string): void {
  void api.post(`/api/agents/sessions/${id}/seen`).catch(() => {})
}

export type PaneLayout = 1 | 2 | 4

interface AgentView {
  layout: PaneLayout
  /** Session per pane (always 4 slots; the first `layout` are shown). */
  panes: (string | null)[]
  focus: number
  changesOpen: boolean
  broadcastOpen: boolean
  /** Broadcast recipients. */
  targets: string[]
  show(id: string): void
  setLayout(n: PaneLayout, sessions: AgentSession[]): void
  setFocus(i: number): void
  toggleChanges(): void
  toggleBroadcast(sessions: AgentSession[]): void
  toggleTarget(id: string): void
  showArena(ids: string[]): void
}

/** A session attaches once: every attach sends resizes, so it may sit in only one pane. */
function dedupe(panes: (string | null)[], keep: number): (string | null)[] {
  const id = panes[keep]
  return panes.map((p, i) => (i !== keep && p !== null && p === id ? null : p))
}

/** Mission Control layout: which sessions show in which pane. */
export const useAgentView = create<AgentView>((set) => ({
  layout: 1,
  panes: [null, null, null, null],
  focus: 0,
  changesOpen: false,
  broadcastOpen: false,
  targets: [],
  show: (id) =>
    set((s) => {
      if (s.layout === 1) return { panes: dedupe([id, ...s.panes.slice(1)], 0), focus: 0 }
      const at = s.panes.slice(0, s.layout).indexOf(id)
      if (at >= 0) return { focus: at }
      const panes = [...s.panes]
      panes[s.focus] = id
      return { panes: dedupe(panes, s.focus) }
    }),
  setLayout: (n, sessions) =>
    set((s) => {
      const known = new Set(sessions.map((x) => x.id))
      const panes = s.panes.map((p) => (p && known.has(p) ? p : null))
      const shown = new Set(panes.slice(0, n))
      const spare = sessions.filter((x) => x.status === 'running' && !shown.has(x.id)).map((x) => x.id)
      for (let i = 0; i < n; i++) {
        if (!panes[i]) panes[i] = spare.shift() ?? null
      }
      const visible = new Set(panes.slice(0, n))
      for (let i = n; i < panes.length; i++) if (panes[i] && visible.has(panes[i])) panes[i] = null
      return { layout: n, panes, focus: Math.min(s.focus, n - 1) }
    }),
  setFocus: (i) => set({ focus: i }),
  toggleChanges: () => set((s) => ({ changesOpen: !s.changesOpen })),
  toggleBroadcast: (sessions) =>
    set((s) => {
      if (s.broadcastOpen) return { broadcastOpen: false }
      const visible = new Set(s.panes.slice(0, s.layout))
      const targets = sessions.filter((x) => x.kind === 'agent' && x.status === 'running' && visible.has(x.id)).map((x) => x.id)
      return { broadcastOpen: true, targets }
    }),
  toggleTarget: (id) => set((s) => ({ targets: s.targets.includes(id) ? s.targets.filter((t) => t !== id) : [...s.targets, id] })),
  showArena: (ids) =>
    set({
      layout: ids.length <= 2 ? 2 : 4,
      panes: [...ids, null, null, null, null].slice(0, 4),
      focus: 0,
      broadcastOpen: true,
      targets: ids
    })
}))

/** macOS notification for a session that needs the user, unless it is on screen in a focused window. */
export function notifyAttention(id: string, qc: QueryClient): void {
  // The Quick Ask window runs its own event stream; only the main window notifies.
  if (location.hash.startsWith('#/quick')) return
  const s = qc.getQueryData<AgentSession[]>(['agent-sessions'])?.find((x) => x.id === id)
  if (!s || s.kind !== 'agent') return
  const view = useAgentView.getState()
  const visible = location.hash.startsWith('#/agents') && view.panes.slice(0, view.layout).includes(id)
  if (visible && document.hasFocus()) return
  void window.localllm.agentNotify(`${s.title} needs you`, `${s.model_name ?? harnessName(s.harness)} · ${basename(s.cwd)}`, `/agents?session=${id}`)
}

const NAMES: Record<string, string> = { omp: 'omp', pi: 'pi', opencode: 'opencode' }

export function harnessName(id: string): string {
  return NAMES[id] ?? id
}

export function basename(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() || path
}
