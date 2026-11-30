import { useRef, useState, type ReactNode, type RefObject } from 'react'
import { Link } from 'react-router-dom'
import { api, errorMessage } from '../../api'
import { formatBytes, formatDuration } from '../../lib/format'
import {
  footprint,
  useDismiss,
  useGpuUsage,
  useLoadedModels,
  useModelState,
  usePlacement,
  useStatsSummary,
  type ModelState
} from '../../lib/hooks'
import { loadModel } from '../../lib/preflight'
import type { Model } from '../../types'
import { ContextControl } from '../ContextControl'
import { Icon } from '../Icon'
import { ViewLogsLink } from '../RuntimeHints'
import { Led, loadErrorHeadline } from '../ui'

const STATE_LED: Record<ModelState, { color: 'ok' | 'warn' | 'fault' | 'hollow'; pulse?: boolean }> = {
  ready: { color: 'ok' },
  loading: { color: 'warn', pulse: true },
  error: { color: 'fault' },
  unloaded: { color: 'hollow' }
}

const AVATAR = ['#e5484d', '#3e63dd', '#30a46c', '#f76b15', '#8e4ec6', '#12a594', '#d6409f', '#ffb224']

/** Display name without the quant suffix and the `-GGUF` repo tag. */
export function modelName(m: Model): string {
  let name = m.display_name
  if (m.quant && name.endsWith(m.quant)) name = name.slice(0, -m.quant.length)
  return name.trim().replace(/-GGUF$/i, '')
}

function Avatar({ model, size = 'h-6 w-6' }: { model: Model; size?: string }) {
  const [owner, rest] = model.repo.split('/')
  let h = 0
  for (const ch of rest ? owner : model.source) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return (
    <span
      className={`grid ${size} shrink-0 place-items-center rounded-full text-[11px] font-semibold uppercase text-white`}
      style={{ background: AVATAR[h % AVATAR.length] }}
    >
      {modelName(model).charAt(0)}
    </span>
  )
}

/** Quant (or MLX) tag. */
function QuantTag({ model }: { model: Model }) {
  if (!model.quant && model.format !== 'mlx') return null
  return (
    <span className="shrink-0 rounded-md bg-white/[0.07] px-1.5 py-px font-mono text-[10px] text-[#b4b6af]">
      {model.format === 'mlx' ? `MLX${model.quant ? ` ${model.quant}` : ''}` : model.quant}
    </span>
  )
}

const ACTION = 'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium transition-colors disabled:opacity-50'
const EJECT = `${ACTION} bg-white/[0.07] text-[#b4b6af] hover:bg-white/[0.1] hover:text-fg`
const LOAD = `${ACTION} bg-live/[0.12] text-live hover:bg-live/[0.18]`
const GHOST = `${ACTION} text-mute hover:bg-white/[0.05] hover:text-fg`

interface ModelActions {
  /** Model an action is running for. */
  busy: string | null
  error: string | null
  load: (m: Model) => Promise<void>
  eject: (m: Model) => Promise<void>
}

/** Load (with the memory preflight) and eject; eject also cancels a load in progress. */
function useModelActions(): ModelActions {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  async function run(id: string, fn: () => Promise<unknown>) {
    setBusy(id)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }
  return {
    busy,
    error,
    load: (m: Model) => run(m.id, () => loadModel(m)),
    eject: (m: Model) => run(m.id, () => api.post(`/api/models/${m.id}/unload`))
  }
}

const Sep = () => <span className="h-[3px] w-[3px] shrink-0 rounded-full bg-dim" />

/**
 * Model line under the chat composer: the chat's model with its load light, what it is doing
 * (memory, context, speed of the last reply), and one action for its state (Eject, Cancel, Load,
 * Retry). The name opens a sheet with the running models as cards and the rest of the library.
 * `dockRef` is the positioned box holding the composer and this line; the sheet spans it.
 */
export function ModelStatusLine({
  models,
  value,
  onChange,
  lastRate,
  dockRef
}: {
  models: Model[]
  value: string | null
  onChange: (id: string) => void
  /** Tokens/s of this chat's latest reply. */
  lastRate?: number | null
  dockRef: RefObject<HTMLDivElement | null>
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(ref, open, () => setOpen(false))
  // Keeps the sheet clear of the app's status bar.
  const placement = usePlacement(dockRef, open, 48)
  const model = models.find((m) => m.id === value) ?? null
  const { state, error } = useModelState(model)
  const gpu = useGpuUsage()
  const actions = useModelActions()
  const led = STATE_LED[state]
  const busy = !!model && actions.busy === model.id
  const free = Math.max(0, gpu.budget - gpu.used)

  let facts: ReactNode = null
  let action: ReactNode = null
  if (model) {
    if (state === 'ready') {
      facts = (
        <>
          <span className="text-ok">Loaded</span>
          <Sep />
          <span>
            <b className="font-medium text-[#b4b6af]">{formatBytes(footprint(model).total)}</b> memory
          </span>
          {lastRate != null && lastRate > 0 && (
            <>
              <Sep />
              <span>
                <b className="font-medium text-[#b4b6af]">{lastRate.toFixed(1)} tok/s</b> last reply
              </span>
            </>
          )}
        </>
      )
      action = (
        <button type="button" className={EJECT} disabled={busy} onClick={() => void actions.eject(model)} title="Unload this model and free its memory">
          <Icon name="eject" className="h-3.5 w-3.5" />
          Eject
        </button>
      )
    } else if (state === 'loading') {
      facts = (
        <>
          <span className="text-warn">Loading…</span>
          <span className="h-1 w-20 overflow-hidden rounded-full bg-white/[0.08]">
            <span className="block h-full w-1/2 animate-pulse rounded-full bg-warn" />
          </span>
        </>
      )
      action = (
        <button type="button" className={GHOST} disabled={busy} onClick={() => void actions.eject(model)} title="Stop loading">
          <Icon name="x" className="h-3.5 w-3.5" />
          Cancel
        </button>
      )
    } else if (state === 'error') {
      facts = (
        <>
          <span className="min-w-0 truncate text-fault" title={error ?? undefined}>
            {error ? loadErrorHeadline(error) : 'This model could not be loaded'}
          </span>
        </>
      )
      action = (
        <>
          <ViewLogsLink modelId={model.id} className="px-1.5" />
          <button type="button" className={LOAD} disabled={busy} onClick={() => void actions.load(model)}>
            <Icon name="refresh" className="h-3.5 w-3.5" />
            Retry
          </button>
        </>
      )
    } else {
      facts = (
        <>
          <span>Not loaded</span>
          <Sep />
          <span>
            needs <b className="font-medium text-[#b4b6af]">{formatBytes(footprint(model).total)}</b>
            {gpu.budget > 0 && <> of {formatBytes(free)} free</>}
          </span>
        </>
      )
      action = (
        <button
          type="button"
          className={LOAD}
          disabled={busy}
          onClick={() => void actions.load(model)}
          title="Load into memory now (it also loads with your first message)"
        >
          <Icon name="power" className="h-3.5 w-3.5" strokeWidth={1.9} />
          Load now
        </button>
      )
    }
  }

  return (
    <div ref={ref} className="flex min-w-0 items-center gap-2.5 px-3 pt-2 text-[12px] text-mute">
      <button
        type="button"
        data-model-picker
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Switch model, see what is loaded"
        onClick={() => setOpen((o) => !o)}
        className={`inline-flex h-7 min-w-0 max-w-[280px] shrink-0 items-center gap-2 rounded-lg pl-2 pr-2 text-[12.5px] font-medium text-fg transition-colors hover:bg-white/[0.05] ${
          open ? 'bg-white/[0.07]' : ''
        }`}
      >
        {model ? <Led color={led.color} pulse={led.pulse} /> : <Icon name="layers" className="h-3.5 w-3.5 text-mute" />}
        <span className="truncate">{model ? modelName(model) : 'Choose a model'}</span>
        {model && <QuantTag model={model} />}
        <Icon name="chevd" className={`h-3.5 w-3.5 shrink-0 text-mute transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden whitespace-nowrap">
        {actions.error ? <span className="truncate text-fault">{actions.error}</span> : facts}
      </div>
      {/* Outside the clipped facts so its menu can open. */}
      {model && <ContextControl model={model} />}
      <div className="flex shrink-0 items-center gap-1.5">{action}</div>
      {open && (
        <ModelSheet
          models={models}
          value={value}
          lastRate={lastRate ?? null}
          actions={actions}
          placement={placement}
          onPick={(id) => {
            onChange(id)
            setOpen(false)
          }}
        />
      )}
    </div>
  )
}

function ModelSheet({
  models,
  value,
  lastRate,
  actions,
  placement,
  onPick
}: {
  models: Model[]
  value: string | null
  lastRate: number | null
  actions: ModelActions
  placement: { below: boolean; maxHeight: number }
  onPick: (id: string) => void
}) {
  const [q, setQ] = useState('')
  const gpu = useGpuUsage()
  const running = useLoadedModels()
  const stats = useStatsSummary()
  const runningIds = new Set(running.map((m) => m.id))
  // Running models: this chat's first.
  const cards = [...running].sort((a, b) => Number(b.id === value) - Number(a.id === value))
  const needle = q.trim().toLowerCase()
  // Library: chat models not in memory (embedding-only models cannot chat).
  const library = models.filter(
    (m) =>
      !runningIds.has(m.id) &&
      (!m.is_embedding || m.id === value) &&
      (!needle || `${m.display_name} ${m.repo} ${m.quant ?? ''} ${m.arch ?? ''}`.toLowerCase().includes(needle))
  )
  const free = Math.max(0, gpu.budget - gpu.used)
  // Newest reply speed per model (samples are newest first).
  const speed = (m: Model) =>
    m.id === value && lastRate ? lastRate : (stats.data?.samples.find((s) => s.model_id === m.id)?.tokens_per_sec ?? null)

  return (
    <div
      role="dialog"
      aria-label="Models"
      data-model-menu
      style={{ maxHeight: Math.min(560, placement.maxHeight) }}
      className={`absolute inset-x-0 z-40 grid grid-cols-2 gap-4 overflow-y-auto rounded-2xl border border-white/[0.08] bg-[#151714] p-4 text-fg shadow-[0_28px_70px_-10px_rgba(0,0,0,0.8)] ${
        placement.below ? 'top-full mt-2' : 'bottom-full mb-2'
      }`}
    >
      <div className="min-w-0">
        <SheetHead right={gpu.budget > 0 ? `${formatBytes(gpu.used)} of ${formatBytes(gpu.budget)}` : undefined}>
          Running now · {cards.length}
        </SheetHead>
        <div className="flex flex-col gap-2.5">
          {cards.map((m) => (
            <RunningCard
              key={m.id}
              model={m}
              current={m.id === value}
              speed={speed(m)}
              busy={actions.busy === m.id}
              onUse={() => onPick(m.id)}
              onEject={() => void actions.eject(m)}
            />
          ))}
          {cards.length === 0 && (
            <div className="rounded-2xl border border-dashed border-white/[0.08] px-4 py-6 text-center text-[12.5px] leading-relaxed text-mute">
              No model is in memory. Load one from the library, or just send a message.
            </div>
          )}
        </div>
      </div>
      <div className="min-w-0">
        <SheetHead>Library</SheetHead>
        <label className="mb-2 flex h-9 items-center gap-2.5 rounded-xl bg-white/[0.05] px-3 focus-within:bg-white/[0.07]">
          <Icon name="search" className="h-4 w-4 text-mute" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && library[0]) onPick(library[0].id)
            }}
            placeholder="Search models"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-fg placeholder:text-mute focus:outline-none"
          />
        </label>
        <div className="flex flex-col gap-0.5">
          {library.map((m) => (
            <LibraryRow
              key={m.id}
              model={m}
              current={m.id === value}
              free={free}
              budget={gpu.budget}
              busy={actions.busy === m.id}
              onUse={() => onPick(m.id)}
              onLoad={() => void actions.load(m)}
            />
          ))}
          {library.length === 0 && (
            <div className="px-3 py-4 text-[12.5px] text-mute">
              {needle ? 'No models match.' : models.length === 0 ? 'No models yet.' : 'Every model is running.'}
            </div>
          )}
        </div>
        <div className="mt-3 flex justify-between px-2.5 text-[12px] text-mute">
          <Link to="/library" className="transition-colors hover:text-fg">
            Manage library
          </Link>
          <Link to="/discover" className="transition-colors hover:text-fg">
            Model hub
          </Link>
        </div>
      </div>
      {actions.error && <div className="col-span-2 text-[12px] text-fault">{actions.error}</div>}
    </div>
  )
}

function SheetHead({ children, right }: { children: ReactNode; right?: string }) {
  return (
    <div className="mb-2.5 flex items-center justify-between gap-3">
      <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-mute">{children}</span>
      {right && <span className="text-[11.5px] tabular-nums text-mute">{right}</span>}
    </div>
  )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] text-mute">{label}</div>
      <div className="mt-0.5 truncate text-[13.5px] font-medium tabular-nums text-fg">{children}</div>
    </div>
  )
}

function RunningCard({
  model: m,
  current,
  speed,
  busy,
  onUse,
  onEject
}: {
  model: Model
  current: boolean
  speed: number | null
  busy: boolean
  onUse: () => void
  onEject: () => void
}) {
  const { state } = useModelState(m)
  const led = STATE_LED[state]
  const status =
    state === 'loading' ? <span className="text-warn">Loading…</span> : m.leases > 0 ? 'In use' : m.idle_seconds != null ? `Idle ${formatDuration(m.idle_seconds)}` : 'Ready'
  return (
    <div className={`rounded-2xl border p-3.5 ${current ? 'border-ok/45 bg-ok/[0.05]' : 'border-white/[0.06] bg-white/[0.04]'}`}>
      <div className="flex items-center gap-2.5">
        <Led color={led.color} pulse={led.pulse} />
        <Avatar model={m} />
        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold" title={m.display_name}>
          {modelName(m)}
        </span>
        <QuantTag model={m} />
      </div>
      <div className="my-3 grid grid-cols-3 gap-2">
        <Fact label="Memory">{formatBytes(footprint(m).total)}</Fact>
        <Fact label="Speed">{speed ? `${speed.toFixed(0)} tok/s` : '—'}</Fact>
        <Fact label="Status">{status}</Fact>
      </div>
      <div className="flex items-center gap-1.5">
        {current ? (
          <span className={`${ACTION} bg-ok/10 text-ok`}>
            <Icon name="check" className="h-3.5 w-3.5" strokeWidth={2.2} />
            This chat
          </span>
        ) : (
          <button type="button" data-model-option={m.id} className={EJECT} onClick={onUse}>
            Use here
          </button>
        )}
        <span className="flex-1" />
        <button type="button" className={EJECT} disabled={busy} onClick={onEject} title={state === 'loading' ? 'Stop loading' : 'Unload and free its memory'}>
          <Icon name={state === 'loading' ? 'x' : 'eject'} className="h-3.5 w-3.5" />
          {state === 'loading' ? 'Cancel' : 'Eject'}
        </button>
      </div>
    </div>
  )
}

function LibraryRow({
  model: m,
  current,
  free,
  budget,
  busy,
  onUse,
  onLoad
}: {
  model: Model
  current: boolean
  free: number
  budget: number
  busy: boolean
  onUse: () => void
  onLoad: () => void
}) {
  const need = footprint(m).total
  const fit =
    budget <= 0 || need <= free
      ? { label: 'Fits', cls: 'text-ok' }
      : need <= budget
        ? { label: 'Unloads others', cls: 'text-warn' }
        : { label: 'Too large', cls: 'text-fault' }
  return (
    <div className={`group flex items-center gap-2.5 rounded-xl px-2.5 py-2 transition-colors hover:bg-white/[0.04] ${current ? 'bg-white/[0.05]' : ''}`}>
      <button type="button" data-model-option={m.id} onClick={onUse} title={`Use ${m.display_name} in this chat`} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
        <Led color="hollow" />
        <Avatar model={m} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-fg">
            <span className="truncate">{modelName(m)}</span>
            <QuantTag model={m} />
            {current && <Icon name="check" className="h-3.5 w-3.5 shrink-0 text-ok" strokeWidth={2.2} />}
          </span>
          <span className="block truncate text-[11.5px] text-mute">
            {formatBytes(m.size_bytes)} · needs {formatBytes(need)}
            {m.has_vision ? ' · Vision' : ''}
            {m.is_embedding ? ' · Embedding' : ''}
          </span>
        </span>
      </button>
      <span className={`shrink-0 text-[11.5px] group-focus-within:hidden group-hover:hidden ${fit.cls}`}>{fit.label}</span>
      <button
        type="button"
        className={`${LOAD} hidden group-focus-within:inline-flex group-hover:inline-flex`}
        disabled={busy}
        onClick={onLoad}
        title={`Load into memory (${fit.label.toLowerCase()})`}
      >
        <Icon name="power" className="h-3.5 w-3.5" strokeWidth={1.9} />
        Load
      </button>
    </div>
  )
}
