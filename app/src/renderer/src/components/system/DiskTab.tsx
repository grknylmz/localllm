import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, errorMessage } from '../../api'
import { formatBytes } from '../../lib/format'
import { useModels } from '../../lib/hooks'
import {
  LOW_DISK_BYTES,
  deleteCleanup,
  fetchLargest,
  formatBps,
  useCleanup,
  useHistory,
  useLargest,
  useLatestSample,
  useStorage,
  type HistoryRange
} from '../../lib/system'
import type { CleanupItem } from '../../types'
import { Icon } from '../Icon'
import { StackBar } from '../telemetry'
import { Badge, BigNum, Button, ErrorText, SegBar, Spinner, Tile, TileLabel } from '../ui'
import { HistoryChart } from './HistoryChart'

const STORAGE_COLORS = ['bg-signal', 'bg-fg', 'bg-live', 'bg-warn', 'bg-[#8a8e84]', 'bg-[#5a5e55]', 'bg-[#3b3e39]']

function reveal(path: string, onError: (e: string) => void) {
  window.localllm.revealPath(path).catch((e: unknown) => onError(errorMessage(e)))
}

function ago(iso: string): string {
  const days = (Date.now() - new Date(iso).getTime()) / 86_400_000
  if (!Number.isFinite(days)) return iso
  if (days < 1 / 24) return 'just now'
  if (days < 1) return `${Math.floor(days * 24)}h ago`
  if (days < 60) return `${Math.floor(days)}d ago`
  return `${Math.floor(days / 30)}mo ago`
}

function VolumeTile({ range }: { range: HistoryRange }) {
  const latest = useLatestSample()
  const storage = useStorage()
  const history = useHistory(range)
  const total = latest?.disk_total_bytes || storage.data?.volume.total_bytes || 0
  const free = latest?.disk_free_bytes ?? storage.data?.volume.free_bytes ?? 0
  const low = free < LOW_DISK_BYTES
  return (
    <Tile className="gap-3 px-[18px] py-4">
      <TileLabel right={storage.data?.volume.mount}>Volume</TileLabel>
      <BigNum value={formatBytes(free)} unit={`free of ${formatBytes(total)}`} className={`text-[40px] ${low ? 'text-warn' : ''}`} />
      <SegBar value={total ? 1 - free / total : 0} color={low ? 'bg-warn' : 'bg-signal'} />
      <div className="mt-1 grid grid-cols-2 gap-4">
        <HistoryChart label="Read" values={history.map((p) => p.disk_read_bps)} format={formatBps} height={48} />
        <HistoryChart label="Write" values={history.map((p) => p.disk_write_bps)} format={formatBps} stroke="#d6ff3d" height={48} />
      </div>
    </Tile>
  )
}

function StorageTile() {
  const storage = useStorage()
  const [error, setError] = useState<string | null>(null)
  const parts = storage.data?.localllm ?? []
  const total = parts.reduce((s, p) => s + p.bytes, 0)
  return (
    <Tile className="gap-3 px-[18px] py-4">
      <TileLabel right={formatBytes(total)}>LocalLLM storage</TileLabel>
      {storage.isPending && <Spinner />}
      {storage.isError && <ErrorText>{errorMessage(storage.error)}</ErrorText>}
      <StackBar parts={parts.map((p, i) => ({ value: p.bytes, className: STORAGE_COLORS[i % STORAGE_COLORS.length] }))} total={total} />
      <ErrorText>{error}</ErrorText>
      <div>
        {parts.map((p, i) => (
          <div key={p.key} className="flex items-center gap-2 border-t border-dashed border-[#22251f] py-1.5 text-[13px] first:border-t-0">
            <i className={`inline-block h-[7px] w-[7px] rounded-[1px] ${STORAGE_COLORS[i % STORAGE_COLORS.length]}`} />
            <span className="min-w-0 flex-1 truncate" title={p.path}>
              {p.label}
              {p.key === 'app_cache' && <span className="text-mute"> · managed by the app</span>}
            </span>
            <span className="font-mono text-[11.5px] tabular-nums">{formatBytes(p.bytes)}</span>
            <Button size="sm" variant="ghost" title="Reveal in Finder" onClick={() => reveal(p.path, setError)}>
              <Icon name="folder" className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
      </div>
    </Tile>
  )
}

/** Never-used models first, then least recently used. */
function byLastUse(a: CleanupItem, b: CleanupItem): number {
  if (a.last_used_at === b.last_used_at) return a.label.localeCompare(b.label)
  if (!a.last_used_at) return -1
  if (!b.last_used_at) return 1
  return a.last_used_at.localeCompare(b.last_used_at)
}

function CleanupTile() {
  const qc = useQueryClient()
  const cleanup = useCleanup()
  const models = useModels()
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [failures, setFailures] = useState<{ label: string; error: string }[]>([])
  const [freed, setFreed] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const groups = cleanup.data ?? []
  const items = groups.flatMap((g) => g.items)
  const chosen = items.filter((i) => selected.has(i.id))
  const chosenBytes = chosen.reduce((s, i) => s + (i.bytes ?? 0), 0)
  const modelName = (id: string) => models.data?.find((m) => m.id === id)?.display_name ?? id

  function toggle(id: string) {
    setSelected((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function run() {
    if (!window.confirm(`Permanently delete ${chosen.length} items (${formatBytes(chosenBytes)})? This cannot be undone.`)) return
    setBusy(true)
    setFreed(null)
    const fails: { label: string; error: string }[] = []
    let total = 0
    for (const m of chosen.filter((i) => i.action === 'delete_model')) {
      try {
        await api.del(`/api/models/${m.model_id}`)
        total += m.bytes ?? 0
      } catch (e) {
        fails.push({ label: m.label, error: errorMessage(e) })
      }
    }
    const rest = chosen.filter((i) => i.action !== 'delete_model')
    if (rest.length > 0) {
      try {
        const r = await deleteCleanup(rest.map((i) => i.id))
        total += r.freed_bytes
        for (const x of r.results) {
          if (!x.ok) fails.push({ label: rest.find((i) => i.id === x.id)?.label ?? x.id, error: x.error ?? 'failed' })
        }
      } catch (e) {
        fails.push({ label: 'Cleanup', error: errorMessage(e) })
      }
    }
    setFailures(fails)
    setFreed(total)
    setSelected(new Set())
    setBusy(false)
    for (const key of ['cleanup', 'storage', 'models', 'system']) void qc.invalidateQueries({ queryKey: [key] })
  }

  return (
    <Tile className="px-[18px] pt-4">
      <TileLabel
        right={
          <Button size="sm" variant="ghost" disabled={cleanup.isFetching} onClick={() => void cleanup.refetch()}>
            <Icon name="refresh" className="h-3.5 w-3.5" />
            {cleanup.isFetching ? 'Scanning…' : 'Rescan'}
          </Button>
        }
      >
        Clean up
      </TileLabel>
      <p className="mt-1 text-[12.5px] text-mute">Deletion is permanent: nothing goes to the Trash.</p>
      {cleanup.isPending && <Spinner className="m-3" />}
      {cleanup.isError && <ErrorText>{errorMessage(cleanup.error)}</ErrorText>}
      {groups.map((g) => {
        const rows = g.key === 'models' ? [...g.items].sort(byLastUse) : g.items
        return (
          <section key={g.key} className="mt-4">
            <div className="hud-label mb-1">
              {g.label} · {rows.length}
            </div>
            {rows.length === 0 && <div className="py-1.5 text-[13px] text-dim">Nothing to clean up.</div>}
            {rows.map((i) => (
              <label
                key={i.id}
                className="flex cursor-pointer items-center gap-2.5 border-t border-dashed border-[#22251f] py-1.5 text-[13px] first:border-t-0 hover:bg-tile2/40"
              >
                <input type="checkbox" checked={selected.has(i.id)} onChange={() => toggle(i.id)} className="accent-[#ff5b1a]" />
                <span className="min-w-0 flex-1 truncate" title={i.path ?? undefined}>
                  {i.label}
                  {i.detail && <span className="text-mute"> · {i.detail}</span>}
                  {i.kind === 'model' && (
                    <span className="font-mono text-[10.5px] text-mute"> · {i.last_used_at ? `last used ${ago(i.last_used_at)}` : 'never used'}</span>
                  )}
                </span>
                {i.duplicate_of && (
                  <Badge color="amber" title={`Same weights as ${modelName(i.duplicate_of)}`}>
                    ALSO IN LIBRARY
                  </Badge>
                )}
                {i.loaded && <Badge color="live">LOADED</Badge>}
                {i.action === 'truncate' && <Badge>EMPTIED</Badge>}
                <span className="w-[80px] text-right font-mono text-[11.5px] tabular-nums">{formatBytes(i.bytes)}</span>
              </label>
            ))}
          </section>
        )
      })}
      <div className="sticky bottom-0 mt-3 flex flex-col gap-2 border-t border-line bg-tile py-3">
        {failures.length > 0 && (
          <ErrorText>
            {failures.map((f) => (
              <div key={f.label}>
                {f.label}: {f.error}
              </div>
            ))}
          </ErrorText>
        )}
        <div className="flex items-center gap-3">
          <span className="font-mono text-[11px] text-mute">
            {chosen.length} selected
            {freed != null && ` · last run freed ${formatBytes(freed)}`}
          </span>
          <Button className="ml-auto" variant="danger" disabled={busy || chosen.length === 0} onClick={() => void run()}>
            <Icon name="trash" className="h-3.5 w-3.5" />
            {busy ? 'Deleting…' : `Delete selected (${formatBytes(chosenBytes)})`}
          </Button>
        </div>
      </div>
    </Tile>
  )
}

function LargestTile() {
  const qc = useQueryClient()
  const [path, setPath] = useState<string | null>(null)
  const largest = useLargest(path)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const data = largest.data
  const top = Math.max(1, ...(data?.entries.map((e) => e.bytes) ?? [0]))

  async function rescan() {
    if (path === null) return
    setRefreshing(true)
    try {
      const fresh = await fetchLargest(path, true)
      qc.removeQueries({ queryKey: ['largest'] })
      qc.setQueryData(['largest', path], fresh)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setRefreshing(false)
    }
  }

  async function remove(id: string, target: string, bytes: number) {
    if (!window.confirm(`Permanently delete ${target} (${formatBytes(bytes)})? This cannot be undone.`)) return
    setError(null)
    try {
      const r = await deleteCleanup([id])
      const fail = r.results.find((x) => !x.ok)
      if (fail) setError(fail.error ?? 'Delete failed.')
      void qc.invalidateQueries({ queryKey: ['storage'] })
    } catch (e) {
      setError(errorMessage(e))
    }
    await rescan()
  }

  return (
    <Tile className="gap-3 px-[18px] py-4">
      <TileLabel
        right={
          path !== null && (
            <Button size="sm" variant="ghost" disabled={refreshing || largest.isFetching} onClick={() => void rescan()}>
              <Icon name="refresh" className="h-3.5 w-3.5" />
              Rescan
            </Button>
          )
        }
      >
        Largest folders
      </TileLabel>
      {path === null ? (
        <div className="flex items-center gap-3">
          <p className="flex-1 text-[12.5px] text-mute">
            Sizes every folder in your home folder. It can take a few minutes, and macOS may ask for access to Documents,
            Desktop or Downloads.
          </p>
          <Button variant="accent" onClick={() => setPath('')}>
            Scan home folder
          </Button>
        </div>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-2 font-mono text-[11px] text-mute">
            {data?.parent && (
              <Button size="sm" variant="ghost" onClick={() => setPath(data.parent)}>
                <Icon name="up" className="h-3.5 w-3.5" />
                Up
              </Button>
            )}
            <span className="truncate" title={data?.path}>
              {data?.path ?? 'Scanning…'}
            </span>
            {data && data.skipped > 0 && <span className="shrink-0 text-warn">· {data.skipped} items unreadable</span>}
          </div>
          {(largest.isFetching || refreshing) && !data && (
            <div className="flex items-center gap-2 text-[13px] text-mute">
              <Spinner /> Sizing folders…
            </div>
          )}
          <ErrorText>{error ?? (largest.isError ? errorMessage(largest.error) : null)}</ErrorText>
          <div>
            {data?.entries.map((e) => (
              <div key={e.id} className="flex items-center gap-2.5 border-t border-dashed border-[#22251f] py-1.5 text-[13px] first:border-t-0">
                <Icon name={e.is_dir ? 'folder' : 'file'} className="h-3.5 w-3.5 text-mute" />
                {e.is_dir ? (
                  <button className="min-w-0 flex-1 truncate text-left hover:text-live" onClick={() => setPath(e.path)}>
                    {e.name}
                  </button>
                ) : (
                  <span className="min-w-0 flex-1 truncate">{e.name}</span>
                )}
                <div className="h-1.5 w-[160px] shrink-0 overflow-hidden rounded-[2px] bg-[#1c1e1b]">
                  <i className="block h-full bg-signal" style={{ width: `${(e.bytes / top) * 100}%` }} />
                </div>
                <span className="w-[80px] text-right font-mono text-[11.5px] tabular-nums">{formatBytes(e.bytes)}</span>
                <Button size="sm" variant="ghost" title="Reveal in Finder" onClick={() => reveal(e.path, setError)}>
                  <Icon name="eye" className="h-3.5 w-3.5" />
                </Button>
                {e.deletable ? (
                  <Button size="sm" variant="ghost" title="Delete permanently" onClick={() => void remove(e.id, e.path, e.bytes)}>
                    <Icon name="trash" className="h-3.5 w-3.5" />
                  </Button>
                ) : (
                  <span className="w-7" />
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </Tile>
  )
}

export function DiskTab({ range }: { range: HistoryRange }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-3">
        <VolumeTile range={range} />
        <StorageTile />
      </div>
      <CleanupTile />
      <LargestTile />
    </div>
  )
}
