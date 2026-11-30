import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, errorMessage } from '../../api'
import { formatBytes } from '../../lib/format'
import { useModels } from '../../lib/hooks'
import { formatBps, killProcess } from '../../lib/system'
import type { ProcessInfo } from '../../types'
import { Badge, Button, ErrorText } from '../ui'

export type ProcessSort = 'cpu' | 'mem' | 'name' | 'pid' | 'disk'

const COMPARE: Record<ProcessSort, (a: ProcessInfo, b: ProcessInfo) => number> = {
  cpu: (a, b) => b.cpu_pct - a.cpu_pct,
  mem: (a, b) => b.mem_bytes - a.mem_bytes,
  disk: (a, b) => b.disk_read_bps + b.disk_write_bps - (a.disk_read_bps + a.disk_write_bps),
  name: (a, b) => a.name.localeCompare(b.name),
  pid: (a, b) => a.pid - b.pid
}

const COLUMNS: { key: ProcessSort; label: string; className: string }[] = [
  { key: 'name', label: 'Name', className: 'text-left' },
  { key: 'pid', label: 'PID', className: 'w-[70px] text-right' },
  { key: 'cpu', label: 'CPU', className: 'w-[70px] text-right' },
  { key: 'mem', label: 'Memory', className: 'w-[90px] text-right' },
  { key: 'disk', label: 'Disk R/W', className: 'w-[150px] text-right' }
]

/**
 * Process rows with stop actions: model servers are unloaded, LocalLLM itself and other users'
 * processes have none, anything else gets Quit (SIGTERM) and, if it survives, Force quit.
 */
export function ProcessTable({
  processes,
  sort,
  onSort,
  limit
}: {
  processes: ProcessInfo[]
  sort: ProcessSort
  onSort?: (s: ProcessSort) => void
  limit?: number
}) {
  const qc = useQueryClient()
  const models = useModels()
  const [stubborn, setStubborn] = useState<Set<number>>(new Set())
  const [busy, setBusy] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const rows = [...processes].sort(COMPARE[sort]).slice(0, limit ?? processes.length)
  const modelName = (id: string | null) => models.data?.find((m) => m.id === id)?.display_name ?? id ?? ''

  async function act(p: ProcessInfo, run: () => Promise<unknown>) {
    setBusy(p.pid)
    setError(null)
    try {
      await run()
    } catch (e) {
      setError(`${p.name} (PID ${p.pid}): ${errorMessage(e)}`)
    } finally {
      setBusy(null)
      void qc.invalidateQueries({ queryKey: ['processes'] })
    }
  }

  function quit(p: ProcessInfo, force: boolean) {
    const question = force
      ? `Force quit ${p.name}? It gets no chance to save.`
      : `Quit ${p.name} (PID ${p.pid})? Unsaved work in it may be lost.`
    if (!window.confirm(question)) return
    void act(p, async () => {
      const r = await killProcess(p.pid, force)
      setStubborn((s) => {
        const next = new Set(s)
        if (r.result === 'running') next.add(p.pid)
        else next.delete(p.pid)
        return next
      })
    })
  }

  function action(p: ProcessInfo) {
    if (p.tag === 'model' && p.model_id) {
      const id = p.model_id
      return (
        <Button size="sm" disabled={busy !== null} onClick={() => void act(p, () => api.post(`/api/models/${id}/unload`))}>
          Unload
        </Button>
      )
    }
    if (p.protected || !p.user_owned) return null
    if (stubborn.has(p.pid)) {
      return (
        <Button size="sm" variant="danger" disabled={busy !== null} onClick={() => quit(p, true)}>
          Force quit
        </Button>
      )
    }
    return (
      <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => quit(p, false)}>
        {busy === p.pid ? 'Quitting…' : 'Quit'}
      </Button>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <ErrorText>{error}</ErrorText>
      <table className="w-full table-fixed font-mono text-[11.5px] tabular-nums">
        <thead>
          <tr className="text-[10px] uppercase tracking-[0.08em] text-mute">
            {COLUMNS.map((c) => (
              <th key={c.key} className={`py-1.5 font-normal ${c.className}`}>
                {onSort ? (
                  <button onClick={() => onSort(c.key)} className={sort === c.key ? 'text-signal' : 'hover:text-fg'}>
                    {c.label}
                    {sort === c.key ? ' ↓' : ''}
                  </button>
                ) : (
                  c.label
                )}
              </th>
            ))}
            <th className="w-[96px]" />
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.pid} className={`border-t border-dashed border-[#22251f] ${p.tag ? 'bg-signal/[0.04]' : ''}`}>
              <td className="truncate py-1.5 pr-2 font-sans text-[12.5px]" title={p.exe ?? p.name}>
                <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                  <span className="truncate">{p.name}</span>
                  {p.app && p.app !== p.name && <span className="truncate text-mute">{p.app}</span>}
                  {p.tag === 'model' && <Badge color="signal">MODEL {modelName(p.model_id)}</Badge>}
                  {p.tag === 'localllm' && <Badge color="signal">LOCALLLM</Badge>}
                  {(p.tag === 'app' || p.tag === 'daemon') && <Badge color="live">APP</Badge>}
                </span>
              </td>
              <td className="text-right text-mute">{p.pid}</td>
              <td className="text-right">{p.cpu_pct.toFixed(1)}%</td>
              <td className="text-right">{formatBytes(p.mem_bytes)}</td>
              <td className="truncate text-right text-mute">
                {formatBps(p.disk_read_bps)} / {formatBps(p.disk_write_bps)}
              </td>
              <td className="py-1 text-right">{action(p)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <div className="py-2 text-[13px] text-mute">No processes.</div>}
    </div>
  )
}
