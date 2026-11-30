import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useNow } from '../lib/hooks'
import type { RuntimeInstance, Settings } from '../types'

export function logsHref(modelId?: string): string {
  return modelId ? `/logs?source=${encodeURIComponent(`model:${modelId}`)}` : '/logs'
}

export function ViewLogsLink({ modelId, className = '' }: { modelId?: string; className?: string }) {
  return (
    <Link
      to={logsHref(modelId)}
      className={`font-mono text-[10.5px] tracking-[0.08em] text-signal hover:underline ${className}`}
    >
      View logs
    </Link>
  )
}

export function useSettings() {
  return useQuery({ queryKey: ['settings'], queryFn: () => api.get<Settings>('/api/settings') })
}

/** Loaded instances with idle time; refreshed by runtime events and every 15s while shown. */
export function useRuntime() {
  return useQuery({
    queryKey: ['runtime'],
    queryFn: () => api.get<RuntimeInstance[]>('/api/runtime'),
    refetchInterval: 15_000
  })
}

function minutes(seconds: number): string {
  if (seconds < 60) return '<1m'
  const m = Math.floor(seconds / 60)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`
}

/** "in use" / "idle Xm · unloads in Ym" for a loaded model. */
export function IdleHint({ modelId }: { modelId: string }) {
  const runtime = useRuntime()
  const settings = useSettings()
  const now = useNow(10_000)
  const inst = runtime.data?.find((r) => r.model_id === modelId)
  if (!inst || inst.state !== 'ready') return null
  if (inst.leases > 0) return <div className="mt-1 font-mono text-[10px] tracking-[0.06em] text-live">in use</div>
  const idle = inst.idle_seconds + Math.max(0, (now.getTime() - runtime.dataUpdatedAt) / 1000)
  const ttl = (settings.data?.idle_unload_minutes ?? 0) * 60
  return (
    <div className="mt-1 font-mono text-[10px] tracking-[0.06em] text-mute" title="Idle models are unloaded automatically (Settings → Models)">
      idle {minutes(idle)}
      {ttl > 0 && <> · unloads in {minutes(Math.max(0, ttl - idle))}</>}
    </div>
  )
}
