import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { api } from '../api'
import { useEvents } from '../store/events'
import type {
  CleanupDeleteResult,
  CleanupGroup,
  HistoryPoint,
  HistoryResponse,
  KillResult,
  LargestResult,
  ProcessInfo,
  StorageInfo,
  SystemSample,
  Thermal
} from '../types'
import { formatBytes } from './format'

/** Below this much free disk the daemon raises a low-disk alert. */
export const LOW_DISK_BYTES = 10 * 1024 ** 3

export type HistoryRange = '10m' | '1h' | '6h' | '24h'
export const HISTORY_RANGES: HistoryRange[] = ['10m', '1h', '6h', '24h']

const THERMAL_INT: Record<Thermal, number> = { unknown: 0, nominal: 1, fair: 2, serious: 3, critical: 4 }

export function useLatestSample(): SystemSample | null {
  return useEvents((s) => s.samples.at(-1) ?? null)
}

function toPoint(s: SystemSample): HistoryPoint {
  return {
    ts: Math.floor(s.ts / 1000),
    cpu_pct: s.cpu_pct,
    gpu_pct: s.gpu_pct,
    mem_used_bytes: s.mem_used_bytes,
    mem_wired_bytes: s.mem_wired_bytes,
    mem_compressed_bytes: s.mem_compressed_bytes,
    swap_used_bytes: s.swap_used_bytes,
    pressure: s.pressure,
    disk_free_bytes: s.disk_free_bytes,
    disk_read_bps: s.disk_read_bps,
    disk_write_bps: s.disk_write_bps,
    thermal: THERMAL_INT[s.thermal]
  }
}

/** Resource history: the live samples for `10m`, persisted buckets otherwise. */
export function useHistory(range: HistoryRange): HistoryPoint[] {
  const samples = useEvents((s) => s.samples)
  const live = range === '10m'
  const history = useQuery({
    queryKey: ['system-history', range],
    queryFn: () => api.get<HistoryResponse>(`/api/system/history?range=${range}`),
    enabled: !live,
    refetchInterval: 30_000
  })
  return useMemo(() => (live ? samples.map(toPoint) : (history.data?.points ?? [])), [live, samples, history.data])
}

export function useProcesses(enabled: boolean) {
  return useQuery({
    queryKey: ['processes'],
    queryFn: () => api.get<{ processes: ProcessInfo[] }>('/api/system/processes').then((r) => r.processes),
    refetchInterval: enabled ? 2000 : false
  })
}

/** SIGTERM (or SIGKILL with `force`) a process of the user's; model servers are unloaded instead. */
export function killProcess(pid: number, force: boolean): Promise<KillResult> {
  return api.post<KillResult>(`/api/system/processes/${pid}/kill`, { force })
}

export function useStorage() {
  return useQuery({ queryKey: ['storage'], queryFn: () => api.get<StorageInfo>('/api/system/storage') })
}

export function useCleanup() {
  return useQuery({
    queryKey: ['cleanup'],
    queryFn: () => api.get<{ groups: CleanupGroup[] }>('/api/system/cleanup').then((r) => r.groups),
    staleTime: 60_000
  })
}

/** Largest children of `path` (`''` = the home folder). */
export function fetchLargest(path: string, refresh = false): Promise<LargestResult> {
  const q = new URLSearchParams()
  if (path) q.set('path', path)
  if (refresh) q.set('refresh', '1')
  const qs = q.toString()
  return api.get<LargestResult>(`/api/system/largest${qs ? `?${qs}` : ''}`)
}

/** Largest-folder scan of `path`; nothing runs while `path` is null (scans can prompt and take minutes). */
export function useLargest(path: string | null) {
  return useQuery({
    queryKey: ['largest', path],
    queryFn: () => fetchLargest(path ?? ''),
    enabled: path !== null,
    staleTime: Infinity
  })
}

/** Permanently deletes cleanup items registered by the last scan. */
export function deleteCleanup(ids: string[]): Promise<CleanupDeleteResult> {
  return api.post<CleanupDeleteResult>('/api/system/cleanup/delete', { ids })
}

export function formatBps(n: number | null | undefined): string {
  return n == null ? '—' : `${formatBytes(n)}/s`
}

/** Memory pressure (`kern.memorystatus_vm_pressure_level`) label and text colour. */
export function pressureLabel(p: number | null | undefined): { label: string; className: string } {
  if (p === 1) return { label: 'Normal', className: 'text-live' }
  if (p === 2) return { label: 'Warning', className: 'text-warn' }
  if (p === 4) return { label: 'Critical', className: 'text-fault' }
  return { label: '—', className: 'text-mute' }
}

export function thermalLabel(t: Thermal | null | undefined): { label: string; className: string } {
  switch (t) {
    case 'nominal':
      return { label: 'Nominal', className: 'text-live' }
    case 'fair':
      return { label: 'Fair', className: 'text-fg' }
    case 'serious':
      return { label: 'Serious', className: 'text-warn' }
    case 'critical':
      return { label: 'Critical', className: 'text-fault' }
    default:
      return { label: 'Unknown', className: 'text-mute' }
  }
}

/** Something on the Mac needs attention: memory pressure, low disk, or heat. */
export function useSystemWarning(): boolean {
  return useEvents((s) => {
    const l = s.samples.at(-1)
    if (!l) return false
    return (
      l.pressure >= 2 ||
      (l.disk_total_bytes > 0 && l.disk_free_bytes < LOW_DISK_BYTES) ||
      l.thermal === 'serious' ||
      l.thermal === 'critical'
    )
  })
}
