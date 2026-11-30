import { useQuery } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { api } from '../api'
import { useEvents } from '../store/events'
import type { Download, DownloadStatus, HfTokenStatus, Model, ModelInsight, StatsSummary, SystemInfo } from '../types'

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

export function useModels() {
  return useQuery({ queryKey: ['models'], queryFn: () => api.get<Model[]>('/api/models') })
}

/** Speeds and benchmark ranks of library models; refreshed on `chat.completed` and library changes. */
export function useModelInsights() {
  return useQuery({
    queryKey: ['model-insights'],
    queryFn: () => api.get<ModelInsight[]>('/api/models/insights'),
    staleTime: 10 * 60_000
  })
}

export const ACTIVE_DOWNLOAD: DownloadStatus[] = ['queued', 'downloading', 'paused', 'verifying']

export function useDownloads() {
  return useQuery({ queryKey: ['downloads'], queryFn: () => api.get<Download[]>('/api/downloads') })
}

/** Key of one variant of a repo; matches the daemon's duplicate check (source, repo, variant). */
export function variantKey(source: string, repo: string, variant: string): string {
  return `${source}\n${repo}\n${variant}`
}

export interface LocalCopies {
  /** Library models by `variantKey`. */
  models: Map<string, Model>
  /** Active (queued/downloading/paused/verifying) downloads by `variantKey`. */
  downloads: Map<string, Download>
  /** Per `${source}\n${repo}`: installed variant count and active download count. */
  repos: Map<string, { installed: number; downloading: number }>
}

/** What is already on disk or on its way, for marking catalog entries. */
export function useLocalCopies(): LocalCopies {
  const models = useModels()
  const downloads = useDownloads()
  return useMemo(() => {
    const copies: LocalCopies = { models: new Map(), downloads: new Map(), repos: new Map() }
    const repo = (source: string, id: string) => {
      const k = `${source}\n${id}`
      let r = copies.repos.get(k)
      if (!r) {
        r = { installed: 0, downloading: 0 }
        copies.repos.set(k, r)
      }
      return r
    }
    for (const m of models.data ?? []) {
      copies.models.set(variantKey(m.source, m.repo, m.variant), m)
      repo(m.source, m.repo).installed++
    }
    for (const d of downloads.data ?? []) {
      if (!ACTIVE_DOWNLOAD.includes(d.status)) continue
      copies.downloads.set(variantKey(d.source, d.repo, d.variant), d)
      repo(d.source, d.repo).downloading++
    }
    return copies
  }, [models.data, downloads.data])
}

export function useHfToken() {
  return useQuery({
    queryKey: ['hf-token'],
    queryFn: () => api.get<HfTokenStatus>('/api/secrets/hf-token')
  })
}

export function useSystem() {
  return useQuery({ queryKey: ['system'], queryFn: () => api.get<SystemInfo>('/api/system') })
}

/** Assistant reply stats (newest first) and today's totals; refreshed on every `chat.completed`. */
export function useStatsSummary() {
  return useQuery({ queryKey: ['stats-recent'], queryFn: () => api.get<StatsSummary>('/api/stats/recent') })
}

/**
 * GPU memory a model needs at `ctx` tokens: `weights` plus the context-dependent part (`kv`: KV
 * cache and compute buffers). Uses llama.cpp's measured curve when available, else the KV estimate.
 */
export function memoryAt(m: Model, ctx: number): { weights: number; kv: number; total: number } {
  if (m.memory_base_bytes != null && m.memory_per_token_bytes != null) {
    const total = m.memory_base_bytes + m.memory_per_token_bytes * ctx
    return { weights: m.size_bytes, kv: Math.max(0, total - m.size_bytes), total: Math.max(total, m.size_bytes) }
  }
  const kv = m.kv_bytes_per_token ? m.kv_bytes_per_token * ctx : 0
  return { weights: m.size_bytes, kv, total: m.size_bytes + kv }
}

/** Memory a model occupies when loaded at its configured context. */
export function footprint(m: Model): { weights: number; kv: number; total: number } {
  return memoryAt(m, m.load_ctx)
}

/** Models currently registered with the runtime (loading or ready), in library order. */
export function useLoadedModels(): Model[] {
  const models = useModels()
  const runtime = useEvents((s) => s.runtime)
  return useMemo(
    () =>
      (models.data ?? []).filter((m) => {
        const live = runtime[m.id]
        if (live) return live.state === 'loading' || live.state === 'ready'
        return m.loaded && m.state !== 'error'
      }),
    [models.data, runtime]
  )
}

/** GPU-budget usage of all loaded models. */
export function useGpuUsage(): { used: number; budget: number; loaded: Model[] } {
  const system = useSystem()
  const loaded = useLoadedModels()
  return {
    used: loaded.reduce((s, m) => s + footprint(m).total, 0),
    budget: system.data?.gpu_budget_bytes ?? 0,
    loaded
  }
}

/** Sum of live download speeds in bytes/s. */
export function useDownloadRate(): number {
  return useEvents((s) => Object.values(s.progress).reduce((sum, p) => sum + p.bytes_per_sec, 0))
}

/** Current time, re-rendered every `ms`. */
export function useNow(ms = 1000): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

export type ModelState = 'loading' | 'ready' | 'error' | 'unloaded'

/** Live load state of a model: latest runtime event wins over the fetched row. */
export function useModelState(model: Model | null | undefined): { state: ModelState; error: string | null } {
  const live = useEvents((s) => (model ? s.runtime[model.id] : undefined))
  if (!model) return { state: 'unloaded', error: null }
  if (live) return { state: live.state, error: live.error }
  return { state: model.state ?? (model.loaded ? 'ready' : 'unloaded'), error: model.error }
}

export function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(t)
  }, [copied])
  return [
    copied,
    (text: string) => {
      void navigator.clipboard.writeText(text).then(() => setCopied(true))
    }
  ]
}

/** Whether the window is visible (pauses polling while hidden). */
export function useVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible')
  useEffect(() => {
    const on = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])
  return visible
}

/** Closes a popover on a mousedown outside `ref` or on Escape while `open`. */
export function useDismiss(ref: RefObject<HTMLElement | null>, open: boolean, onClose: () => void): void {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) close.current()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close.current()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, ref])
}

/**
 * Where a popover anchored to `ref` fits while `open`: below it when there is more room below
 * than above, with the height available on that side (viewport minus `margin`).
 */
export function usePlacement(ref: RefObject<HTMLElement | null>, open: boolean, margin = 16): { below: boolean; maxHeight: number } {
  const [placement, setPlacement] = useState({ below: false, maxHeight: 480 })
  useLayoutEffect(() => {
    if (!open || !ref.current) return
    const r = ref.current.getBoundingClientRect()
    const above = r.top - margin
    const below = window.innerHeight - r.bottom - margin
    setPlacement({ below: below > above, maxHeight: Math.max(160, Math.floor(Math.max(above, below)) - 8) })
  }, [open, ref, margin])
  return placement
}
