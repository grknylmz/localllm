import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api, errorMessage } from '../api'
import { Icon } from '../components/Icon'
import { PageHeader } from '../components/Page'
import { IdleHint, logsHref } from '../components/RuntimeHints'
import { type DownloadOp, HistoryRow, SOURCE_LABEL, TransferTile } from '../components/Transfers'
import { MemoryMap, StackBar } from '../components/telemetry'
import { Badge, BigNum, Button, ErrorText, LoadError, Modal, Slider, Spinner, StatePill, Tile, TileLabel } from '../components/ui'
import { useCatalogFilters } from '../lib/catalog'
import { formatBytes, formatCtx, formatTps } from '../lib/format'
import {
  ACTIVE_DOWNLOAD,
  footprint,
  memoryAt,
  useDownloadRate,
  useDownloads,
  useGpuUsage,
  useModelInsights,
  useModels,
  useModelState,
  useSystem
} from '../lib/hooks'
import { loadModel } from '../lib/preflight'
import type { Benchmark, Chat, Download, Model, ModelInsight } from '../types'

const GB = 1024 ** 3

/** Bytes as a bare GB number with one decimal ("21.4"). */
function gb(n: number): string {
  return (n / GB).toFixed(1)
}

export default function LibraryPage() {
  const models = useModels()
  const insights = useModelInsights()
  const benchmarks = useCatalogFilters().data?.benchmarks ?? []
  const qc = useQueryClient()
  const downloads = useDownloads()
  const rate = useDownloadRate()
  const [editing, setEditing] = useState<Model | null>(null)
  const [error, setError] = useState<string | null>(null)
  const action = useMutation({
    mutationFn: ({ id, op }: { id: string; op: DownloadOp }) =>
      op === 'remove' ? api.del(`/api/downloads/${id}`) : api.post(`/api/downloads/${id}/${op}`),
    onSettled: () => qc.invalidateQueries({ queryKey: ['downloads'] })
  })
  const list = models.data ?? []
  const total = list.reduce((sum, m) => sum + m.size_bytes, 0)
  const countLabel = `${list.length} model${list.length === 1 ? '' : 's'}`
  const transfers = downloads.data ?? []
  const active = transfers.filter((d) => ACTIVE_DOWNLOAD.includes(d.status))
  const finished = transfers.filter((d) => !ACTIVE_DOWNLOAD.includes(d.status))
  const running = active.filter((d) => d.status === 'downloading').length
  const queued = active.filter((d) => d.status === 'queued').length
  const transferLabel =
    active.length > 0 ? ` · ${running} downloading · ${queued} queued · ↓ ${formatBytes(rate)}/s` : ''

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3.5 pb-3.5 pt-2">
      <PageHeader title="Library" subtitle={`${countLabel} · ${formatBytes(total)} on disk${transferLabel}`} />
      {active.length > 0 && (
        <div className="grid shrink-0 grid-cols-[repeat(auto-fill,minmax(320px,1fr))] gap-3">
          {active.map((d) => (
            <TransferTile key={d.id} d={d} onAction={(op) => action.mutate({ id: d.id, op })} />
          ))}
        </div>
      )}
      <MemoryTile />
      {error && <ErrorText>{error}</ErrorText>}
      {downloads.isError && <ErrorText>{errorMessage(downloads.error)}</ErrorText>}
      {action.isError && <ErrorText>{errorMessage(action.error)}</ErrorText>}
      <Tile className="shrink-0 overflow-hidden">
        <div className="overflow-x-auto">
          {models.isPending && (
            <div className="p-5">
              <Spinner />
            </div>
          )}
          {models.isError && (
            <div className="p-5">
              <ErrorText>{errorMessage(models.error)}</ErrorText>
            </div>
          )}
          {!models.isPending && !models.isError && list.length === 0 && (
            <div className="flex flex-col items-center gap-3 py-16 text-[13px] text-mute">
              <Icon name="library" className="h-6 w-6 text-dim" />
              {active.length > 0 ? (
                <div>Models appear here when their downloads finish.</div>
              ) : (
                <div>
                  Your library is empty.{' '}
                  <Link to="/discover" className="text-signal hover:underline">
                    Find a model to download
                  </Link>
                </div>
              )}
            </div>
          )}
          {list.length > 0 && (
            <table className="w-full border-collapse">
              <thead className="bg-tile">
                <tr className="text-left font-mono text-[10px] uppercase tracking-[0.14em] text-mute">
                  <th className="relative border-b border-line2 py-[11px] pl-12 pr-3 font-normal">
                    <span className="absolute left-4">#</span>Model
                  </th>
                  <th className="border-b border-line2 px-3 py-[11px] font-normal">Quant</th>
                  <th className="border-b border-line2 px-3 py-[11px] font-normal">Size</th>
                  <th className="border-b border-line2 px-3 py-[11px] font-normal">Footprint</th>
                  <th className="border-b border-line2 px-3 py-[11px] font-normal">Ctx</th>
                  <th className="border-b border-line2 px-3 py-[11px] font-normal">Speed</th>
                  <th className="border-b border-line2 px-3 py-[11px] font-normal">Benchmarks</th>
                  <th className="border-b border-line2 px-3 py-[11px] font-normal">State</th>
                  <th className="border-b border-line2 px-3 py-[11px]" />
                </tr>
              </thead>
              <tbody>
                {list.map((m, i) => (
                  <ModelRow
                    key={m.id}
                    index={i + 1}
                    model={m}
                    insight={insights.data?.find((x) => x.model_id === m.id)}
                    insightPending={insights.isPending}
                    benchmarks={benchmarks}
                    onEdit={() => setEditing(m)}
                    onError={setError}
                  />
                ))}
              </tbody>
            </table>
          )}
        </div>
        <footer className="flex h-9 shrink-0 items-center gap-2 border-t border-line px-4 font-mono text-[10.5px] tracking-[0.04em] text-mute">
          <Icon name="library" className="h-3.5 w-3.5" />
          {countLabel} · {formatBytes(total)} on disk
        </footer>
      </Tile>
      {finished.length > 0 && (
        <DownloadHistory
          items={finished}
          onAction={(d, op) => action.mutate({ id: d.id, op })}
          onClear={() => finished.forEach((d) => action.mutate({ id: d.id, op: 'remove' }))}
        />
      )}
      {editing && <ModelSettingsModal model={editing} onClose={() => setEditing(null)} />}
    </div>
  )
}

/** Finished (completed, failed, cancelled) downloads, collapsed by default. */
function DownloadHistory({
  items,
  onAction,
  onClear
}: {
  items: Download[]
  onAction: (d: Download, op: DownloadOp) => void
  onClear: () => void
}) {
  const [open, setOpen] = useState(false)
  const failed = items.filter((d) => d.status === 'failed').length
  return (
    <Tile className="shrink-0 px-[18px] py-4">
      <TileLabel
        icon={<Icon name="refresh" className="h-3.5 w-3.5" />}
        right={
          <span className="flex items-center gap-2">
            {failed > 0 && <span className="text-fault">{failed} failed</span>}
            <span>{items.length} items</span>
            <Button size="sm" variant="ghost" onClick={() => setOpen((o) => !o)}>
              {open ? 'Hide' : 'Show'}
            </Button>
            <Button size="sm" onClick={onClear}>
              <Icon name="trash" className="h-3.5 w-3.5" />
              Clear
            </Button>
          </span>
        }
      >
        Download history
      </TileLabel>
      {open && (
        <div className="mt-1.5">
          {items.map((d) => (
            <HistoryRow key={d.id} d={d} onAction={(op) => onAction(d, op)} />
          ))}
        </div>
      )}
    </Tile>
  )
}

/** GPU-budget usage of the loaded models as a unified-memory cell map. */
function MemoryTile() {
  const { used, budget, loaded } = useGpuUsage()
  const ticks = [0, 0.25, 0.5, 0.75]
  return (
    <Tile className="shrink-0 px-[18px] py-4">
      <TileLabel icon={<Icon name="cpu" className="h-3.5 w-3.5" />} right={budget > 0 ? `${formatBytes(budget)} limit` : undefined}>
        Unified memory · GPU budget
      </TileLabel>
      <div className="mt-2 flex items-end justify-between gap-4">
        <BigNum
          value={gb(used)}
          unit={budget > 0 ? `/ ${gb(budget)} GB ALLOCATED` : 'GB ALLOCATED'}
          className={`text-[34px] ${loaded.length > 0 ? 'text-fg' : 'text-mute'}`}
        />
        <span className="pb-1 font-mono text-[10.5px] tracking-[0.08em] text-mute">
          {loaded.length} HOT{budget > 0 && ` · ${Math.round((used / budget) * 100)}%`}
        </span>
      </div>
      <div className="mt-3.5">
        <MemoryMap models={loaded} budget={budget} columns={60} rows={2} cellClass="h-[22px]" />
      </div>
      {budget > 0 && (
        <div className="mt-1.5 flex justify-between font-mono text-[10px] tracking-[0.08em] text-dim">
          {ticks.map((t) => (
            <span key={t}>{gb(budget * t)}</span>
          ))}
          <span>{gb(budget)} GB LIMIT</span>
        </div>
      )}
    </Tile>
  )
}

const TD = 'border-b border-line px-3 py-[13px] align-middle'

const TPS_ESTIMATE =
  "Estimated from this Mac's memory bandwidth and the weights read per token; real speed varies with context and runtime"

/** Measured decode speed (median of recent chat replies), else the estimate. */
function SpeedCell({ insight, pending }: { insight: ModelInsight | undefined; pending: boolean }) {
  if (!insight) return <span className="text-dim">{pending ? '…' : '—'}</span>
  const { measured_tps: tps, measured_replies: n, est_tps: est } = insight
  if (tps != null) {
    const estLine = est != null ? `\nEstimate ${formatTps(est)}` : ''
    return (
      <span title={`Median of your last ${n} chat repl${n === 1 ? 'y' : 'ies'}${estLine}`}>
        <span className="text-fg">{tps < 10 ? tps.toFixed(1) : Math.round(tps)}</span>
        <span className="text-mute"> tok/s</span>
      </span>
    )
  }
  if (est != null)
    return (
      <span className="text-mute" title={`${TPS_ESTIMATE}. Chat with the model to measure it.`}>
        {formatTps(est)}
      </span>
    )
  return <span className="text-dim">—</span>
}

const RANKS_SHOWN = 2

/** The model's best leaderboard ranks (by share of the board ahead of it); all of them on hover. */
function BenchCell({
  model,
  insight,
  pending,
  benchmarks
}: {
  model: Model
  insight: ModelInsight | undefined
  pending: boolean
  benchmarks: Benchmark[]
}) {
  if (!insight) return <span className="text-dim">{pending ? '…' : '—'}</span>
  if (insight.ranks.length === 0)
    return (
      <span className="text-dim" title="Neither this model nor the models it derives from are on a benchmark leaderboard">
        —
      </span>
    )
  const byId = new Map(benchmarks.map((b) => [b.id, b]))
  const ranks = [...insight.ranks].sort((a, b) => a.rank / a.of - b.rank / b.of)
  const base = insight.ranked_as?.toLowerCase() !== model.repo.toLowerCase() ? insight.ranked_as : null
  const title = [
    ...ranks.map((r) => `${byId.get(r.bench)?.label ?? r.bench}: #${r.rank} of ${r.of} (score ${r.value})`),
    ...(base ? [`Ranks of ${base}, which this model derives from; fine-tuning and quantization change scores`] : [])
  ].join('\n')
  return (
    <div title={title} className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        {ranks.slice(0, RANKS_SHOWN).map((r) => (
          <Badge key={r.bench}>
            {byId.get(r.bench)?.short ?? r.bench} #{r.rank}
          </Badge>
        ))}
        {ranks.length > RANKS_SHOWN && <span className="text-[10.5px] text-mute">+{ranks.length - RANKS_SHOWN}</span>}
      </div>
      {base && <div className="max-w-[200px] truncate text-[10px] text-dim">via {base}</div>}
    </div>
  )
}

function ModelRow({
  model,
  index,
  insight,
  insightPending,
  benchmarks,
  onEdit,
  onError
}: {
  model: Model
  index: number
  insight: ModelInsight | undefined
  insightPending: boolean
  benchmarks: Benchmark[]
  onEdit: () => void
  onError: (e: string | null) => void
}) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { state, error } = useModelState(model)
  const hot = state === 'ready' || state === 'loading'
  const fp = footprint(model)

  const run = useMutation({
    mutationFn: (op: 'load' | 'unload' | 'delete' | 'chat') => {
      switch (op) {
        case 'load':
          return loadModel(model)
        case 'unload':
          return api.post(`/api/models/${model.id}/unload`)
        case 'delete':
          return api.del(`/api/models/${model.id}`)
        case 'chat':
          return api.post<Chat>('/api/chats', { model_id: model.id }).then((chat) => {
            void qc.invalidateQueries({ queryKey: ['chats'] })
            navigate(`/chat/${chat.id}`)
          })
      }
    },
    onMutate: () => onError(null),
    onError: (e) => onError(errorMessage(e)),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['models'] })
      void qc.invalidateQueries({ queryKey: ['runtime'] })
    }
  })

  return (
    <>
      <tr className="font-mono text-[12px] text-[#b7b9b2] transition-colors hover:bg-tile2/60">
        {/* The row index is CSS-generated so the cell's text starts with the model name. */}
        <td
          data-idx={String(index).padStart(2, '0')}
          className={`${TD} relative pl-12 before:absolute before:left-4 before:top-[15px] before:font-mono before:text-[11px] before:tabular-nums before:content-[attr(data-idx)] ${
            hot ? 'before:text-signal' : 'before:text-dim'
          }`}
        >
          <div className="flex items-center gap-2 font-sans text-[13.5px] text-fg">
            <span className="truncate">{model.display_name}</span>
            {model.has_vision && <Badge color="live">Vision</Badge>}
            {model.is_embedding && (
              <Badge color="sky" title="Embedding model: used by Knowledge collections and /v1/embeddings, not for chat">
                Embedding
              </Badge>
            )}
            {model.format === 'mlx' && (
              <Badge color="signal" title="Runs on the MLX engine (mlx_lm.server)">
                MLX
              </Badge>
            )}
          </div>
          <div className="mt-0.5 truncate font-mono text-[10.5px] text-mute">
            {SOURCE_LABEL[model.source] ?? model.source} · {model.repo}
          </div>
        </td>
        <td className={`${TD} text-fg`}>{model.quant ?? '—'}</td>
        <td className={`${TD} whitespace-nowrap tabular-nums`}>{formatBytes(model.size_bytes)}</td>
        <td
          className={`${TD} whitespace-nowrap tabular-nums`}
          title={fp.kv > 0 ? `≈ ${formatBytes(fp.total)} when loaded` : 'KV-cache size unknown'}
        >
          {formatBytes(fp.weights)}
          <span className="text-mute"> + {fp.kv > 0 ? formatBytes(fp.kv) : '?'} KV</span>
        </td>
        <td className={`${TD} whitespace-nowrap tabular-nums`} title={`Max ${model.ctx_max ?? '?'}`}>
          {formatCtx(model.load_ctx)}
          <span className="text-dim"> / {formatCtx(model.ctx_max)}</span>
        </td>
        <td className={`${TD} whitespace-nowrap tabular-nums`}>
          <SpeedCell insight={insight} pending={insightPending} />
        </td>
        <td className={TD}>
          <BenchCell model={model} insight={insight} pending={insightPending} benchmarks={benchmarks} />
        </td>
        <td className={TD}>
          <StatePill state={state} />
          {state === 'ready' && <IdleHint modelId={model.id} />}
        </td>
        <td className={TD}>
          <div className="flex justify-end gap-1.5">
            <Button
              size="sm"
              disabled={model.is_embedding}
              title={model.is_embedding ? 'Embedding models cannot chat; use them in Knowledge collections' : undefined}
              onClick={() => run.mutate('chat')}
            >
              Chat
            </Button>
            {!model.is_embedding && (
              <Button size="sm" variant="ghost" onClick={() => navigate(`/agents?model=${model.id}`)}>
                Agent…
              </Button>
            )}
            {hot ? (
              <Button size="sm" onClick={() => run.mutate('unload')}>
                Unload
              </Button>
            ) : (
              <Button size="sm" variant="accent" onClick={() => run.mutate('load')}>
                Load
              </Button>
            )}
            <Button size="sm" onClick={onEdit}>
              Settings
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="!px-1.5"
              title="Model server logs"
              aria-label="Logs"
              onClick={() => navigate(logsHref(model.id))}
            >
              <Icon name="terminal" className="h-3.5 w-3.5" />
            </Button>
            <Button
              size="sm"
              className="!px-1.5 hover:!border-fault/50 hover:!bg-fault/10 hover:!text-fault"
              title="Delete model and files"
              aria-label="Delete"
              onClick={() =>
                window.confirm(`Delete ${model.display_name} and its files (${formatBytes(model.size_bytes)})?`) &&
                run.mutate('delete')
              }
            >
              <Icon name="trash" className="h-3.5 w-3.5" />
            </Button>
          </div>
        </td>
      </tr>
      {state === 'error' && error && (
        <tr>
          <td colSpan={9} className="border-b border-line px-3 pb-3 pt-1">
            <LoadError error={error} modelId={model.id} />
          </td>
        </tr>
      )}
    </>
  )
}

export function ModelLoadSettings({ model, onSaved }: { model: Model; onSaved?: () => void }) {
  const qc = useQueryClient()
  const budget = useSystem().data?.gpu_budget_bytes ?? 0
  const ctxMax = Math.max(model.ctx_max ?? 32768, 2048)
  const [ctx, setCtx] = useState(Math.min(Math.max(model.load_ctx, 2048), ctxMax))
  const [ngl, setNgl] = useState(model.load_ngl)
  const fit = model.max_ctx_fit != null ? Math.min(model.max_ctx_fit, ctxMax) : null
  const overFit = fit != null && ctx > fit
  const dirty = ctx !== model.load_ctx || ngl !== model.load_ngl
  const { kv, total } = memoryAt(model, ctx)
  const save = useMutation({
    mutationFn: () => api.patch<Model>(`/api/models/${model.id}`, { load_ctx: ctx, load_ngl: ngl }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['models'] })
      onSaved?.()
    }
  })

  return (
    <div className="space-y-4">
      <Slider
        label="Context length"
        value={ctx}
        min={2048}
        max={ctxMax}
        step={ctxMax - 2048 >= 1024 ? 1024 : 1}
        onChange={setCtx}
        format={(v) => `${v.toLocaleString()} tokens`}
      />
      {fit != null && fit >= 2048 && (
        <div className="flex items-center justify-between font-mono text-[11px] text-mute">
          <span>
            Fits up to <span className="text-fg">{fit.toLocaleString()}</span> tokens in GPU memory
          </span>
          <Button size="sm" variant="ghost" disabled={ctx === fit} onClick={() => setCtx(fit)}>
            Max that fits
          </Button>
        </div>
      )}
      {overFit && (
        <div className="flex items-center gap-1.5 font-mono text-[11px] text-fault">
          <Icon name="alert" className="h-3.5 w-3.5" />
          {ctx.toLocaleString()} tokens will not fit in GPU memory; the model would fail to run.
        </div>
      )}
      {model.format === 'mlx' ? (
        <div className="font-mono text-[11px] leading-relaxed text-mute">
          MLX runs the whole model on the GPU and grows its KV cache as needed; the context length caps prompt budgets and reply
          length.
        </div>
      ) : (
        <Slider
          label="GPU layers"
          value={ngl}
          min={0}
          max={999}
          step={1}
          onChange={setNgl}
          format={(v) => (v >= 999 ? 'All (999)' : String(v))}
        />
      )}
      <div className="space-y-2 border-t border-dashed border-[#22251f] pt-3 font-mono text-[11px] tabular-nums text-mute">
        {kv > 0 ? (
          <div>
            Context memory ≈ <span className="text-signal">{formatBytes(kv)}</span> at {ctx.toLocaleString()} tokens
            {model.memory_measured ? ' (measured by llama.cpp: KV cache + compute buffers)' : ' (estimate)'}
          </div>
        ) : (
          <div>Context memory unknown for this model</div>
        )}
        {budget > 0 && (
          <>
            <StackBar
              total={budget}
              parts={[
                { value: model.size_bytes, className: 'bg-fg' },
                { value: kv, className: 'bg-[repeating-linear-gradient(135deg,#ff5b1a_0_2px,transparent_2px_5px)]' }
              ]}
            />
            <div className="flex justify-between">
              <span>
                {formatBytes(model.size_bytes)} + context ≈ <span className={total > budget ? 'text-fault' : 'text-fg'}>{formatBytes(total)}</span>
              </span>
              <span>of {formatBytes(budget)}</span>
            </div>
          </>
        )}
      </div>
      {model.loaded && dirty && (
        <div className="flex items-center gap-1.5 font-mono text-[11px] text-warn">
          <Icon name="alert" className="h-3.5 w-3.5" />
          Applying will reload the model.
        </div>
      )}
      {save.isError && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      <div className="flex justify-end">
        <Button variant="primary" size="sm" disabled={!dirty || overFit || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? <Spinner className="h-3 w-3" /> : 'Apply'}
        </Button>
      </div>
    </div>
  )
}

function ModelSettingsModal({ model, onClose }: { model: Model; onClose: () => void }) {
  return (
    <Modal title={`${model.display_name} · load settings`} onClose={onClose}>
      <ModelLoadSettings model={model} onSaved={onClose} />
    </Modal>
  )
}
